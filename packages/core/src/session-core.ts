import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import {
  PROTOCOL_VERSION,
  type ApprovalRecord,
  type ProviderId,
  type SessionEvent,
  type SessionSnapshot,
  type TurnSummary,
  type UsageReading,
} from "@kynro/protocol";
import { SessionStore } from "@kynro/store";
import { PolicyEngine } from "@kynro/policy";
import {
  buildSanitizedEnv,
  type AdapterRegistry,
  type AgentAdapter,
  type ProbeResult,
  type ToolActionProposal,
  type ToolActionResult,
} from "@kynro/adapters";

const execFileAsync = promisify(execFile);

export class MasterUnavailable extends Error {
  constructor(readonly reason: "quota_exhausted" | "disconnect", message: string) {
    super(message);
  }
}

export interface SessionCoreOptions {
  store: SessionStore;
  registry: AdapterRegistry;
  sessionId: string;
  allowExperimental?: boolean;
  onEvent?: (event: SessionEvent) => void;
}

export interface SwitchMasterResult {
  ok: boolean;
  snapshot: SessionSnapshot;
  resumedNativeSession?: boolean;
  withheldScopes?: Array<{ dataTag: string; reason: string }>;
  reason?: string;
}

export interface ApprovalDecisionResult {
  ok: boolean;
  approval: ApprovalRecord | null;
  executed?: boolean;
  executionOutput?: string;
  reason?: string;
}

export class SessionCore {
  private readonly store: SessionStore;
  private readonly registry: AdapterRegistry;
  readonly sessionId: string;
  private allowExperimental: boolean;
  private readonly eventListeners = new Set<(event: SessionEvent) => void>();
  private activeAdapter: AgentAdapter | null = null;
  private activeProvider: ProviderId | null = null;
  private activeModel: string | null = null;
  private pendingHandoffContext: string | null = null;
  private activeAbort: AbortController | null = null;

  constructor(opts: SessionCoreOptions) {
    this.store = opts.store;
    this.registry = opts.registry;
    this.sessionId = opts.sessionId;
    this.allowExperimental = opts.allowExperimental ?? false;
    if (opts.onEvent) this.eventListeners.add(opts.onEvent);
  }

  onEvent(listener: (event: SessionEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emitEvent(
    type: SessionEvent["type"],
    actor: string,
    payload: Record<string, unknown>,
  ): SessionEvent {
    const evt = this.store.appendEvent(this.sessionId, type, actor, payload);
    for (const listener of this.eventListeners) {
      listener(evt);
    }
    return evt;
  }

  /**
   * Emits a high-frequency live streaming event (thinking/delta/progress) directly to listeners
   * without bloating the SQLite event log.
   */
  emitLiveEvent(
    type: SessionEvent["type"],
    actor: string,
    payload: Record<string, unknown>,
  ): SessionEvent {
    const snap = this.store.getSessionSnapshot(this.sessionId);
    const evt: SessionEvent = {
      protocolVersion: PROTOCOL_VERSION,
      eventId: `live_${randomUUID().slice(0, 8)}`,
      sessionId: this.sessionId,
      seq: snap?.lastSeq ?? 0,
      masterEpoch: snap?.masterEpoch ?? 0,
      type,
      actor,
      timestamp: new Date().toISOString(),
      payload,
    };
    for (const listener of this.eventListeners) {
      listener(evt);
    }
    return evt;
  }

  getSnapshot(): SessionSnapshot {
    const snap = this.store.getSessionSnapshot(this.sessionId);
    if (!snap) throw new Error(`Session not found: ${this.sessionId}`);
    return snap;
  }

  private buildPolicy(snap: SessionSnapshot): PolicyEngine {
    return new PolicyEngine({
      projectRoot: snap.projectRoot,
      allowedProviders: snap.allowedProviders,
      dataScopes: snap.dataScopes,
      forbidExtraCost: snap.forbidExtraCost,
    });
  }

  async doctor(): Promise<ProbeResult[]> {
    const probes = await Promise.all(
      this.registry.listProviders().map(async (provider) => {
        const probe = await this.registry.get(provider)!.probe();
        // Report each provider as soon as it answers; one slow CLI must not hold back the rest.
        this.emitLiveEvent("usage.updated", "core", { reading: probe.usage, connected: probe.available });
        return probe;
      }),
    );
    for (const probe of probes) this.store.recordUsage(this.sessionId, probe.usage);
    return probes;
  }

  /**
   * Reads quotas without a full probe. `background` refreshes are only pushed to clients,
   * so periodic polling does not grow the event log.
   */
  async readUsage(opts: { providers?: ProviderId[]; background?: boolean } = {}): Promise<UsageReading[]> {
    const providers = this.registry.listProviders().filter((p) => opts.providers?.includes(p) ?? true);
    const readings = await Promise.all(
      providers.map(async (provider) => {
        const reading = await this.registry.get(provider)!.readUsage();
        this.emitLiveEvent("usage.updated", "core", { reading });
        return reading;
      }),
    );
    if (!opts.background) {
      for (const reading of readings) this.store.recordUsage(this.sessionId, reading);
      this.emitEvent("usage.updated", "core", { count: readings.length });
    }
    return readings;
  }

  updateSettings(updates: {
    allowedProviders?: ProviderId[];
    dataScopes?: Record<string, string[]>;
    forbidExtraCost?: boolean;
    allowExperimental?: boolean;
  }): SessionSnapshot {
    if (updates.allowExperimental !== undefined) {
      this.allowExperimental = updates.allowExperimental;
    }
    return this.store.updateProjectSettings(this.sessionId, {
      ...(updates.allowedProviders ? { allowedProviders: updates.allowedProviders } : {}),
      ...(updates.dataScopes ? { dataScopes: updates.dataScopes } : {}),
      ...(updates.forbidExtraCost !== undefined ? { forbidExtraCost: updates.forbidExtraCost } : {}),
    });
  }

  /**
   * Reconciles interrupted actions after crash/restart and resumes the current Master
   * session (attempting native session resume only on matching provider + version).
   */
  async recoverAndResume(startNative = true): Promise<{
    snapshot: SessionSnapshot;
    interruptedExecutions: number;
    resumedNative: boolean;
  }> {
    const interrupted = this.store.reconcileInterruptedExecutions(this.sessionId);
    const snap = this.getSnapshot();
    let resumedNative = false;

    if (startNative && snap.masterProvider) {
      const adapter = this.registry.get(snap.masterProvider);
      if (adapter) {
        const probe = await adapter.probe();
        if (probe.available) {
          resumedNative = await this.ensureAdapterStarted(adapter, snap, probe);
        }
      }
    }

    this.store.updateSessionStatus(this.sessionId, "active", null);
    this.emitEvent("session.resumed", "core", {
      masterProvider: snap.masterProvider,
      interruptedExecutions: interrupted.length,
      resumedNative,
    });

    return {
      snapshot: this.getSnapshot(),
      interruptedExecutions: interrupted.length,
      resumedNative,
    };
  }

  private async ensureAdapterStarted(
    adapter: AgentAdapter,
    snap: SessionSnapshot,
    probe: ProbeResult,
  ): Promise<boolean> {
    if (this.activeAdapter === adapter && this.activeProvider === adapter.provider && this.activeModel === snap.masterModel) {
      return false;
    }

    if (this.activeAdapter) {
      await this.activeAdapter.close();
      this.activeAdapter = null;
      this.activeProvider = null;
    }

    const savedAgent = this.store.getAgentSession(this.sessionId, adapter.provider);
    const canTryNativeResume =
      savedAgent?.nativeSessionRef &&
      probe.capabilities.canResumeSession &&
      savedAgent.nativeVersion === probe.version;

    const handle = canTryNativeResume
      ? await adapter.resume(savedAgent.nativeSessionRef!, {
          cwd: snap.projectRoot,
          model: snap.masterModel,
        })
      : await adapter.start({
          cwd: snap.projectRoot,
          model: snap.masterModel,
        });

    this.store.upsertAgentSession({
      sessionId: this.sessionId,
      provider: adapter.provider,
      model: handle.model,
      capabilities: probe.capabilities,
      nativeSessionRef: handle.nativeSessionRef,
      nativeVersion: handle.nativeVersion,
      status: "active",
    });

    this.activeAdapter = adapter;
    this.activeProvider = adapter.provider;
    this.activeModel = snap.masterModel;
    return handle.resumed;
  }

  /**
   * Builds a safe, policy-filtered handoff summary for the incoming Master.
   * Never copies raw credentials or hidden reasoning.
   */
  private buildFilteredHandoffContext(
    snap: SessionSnapshot,
    nextProvider: ProviderId,
  ): { text: string; withheld: Array<{ dataTag: string; reason: string }> } {
    const policy = this.buildPolicy(snap);
    const turns = this.store.listTurns(this.sessionId, 10);
    const items: Array<{ dataTag: string; content: string }> = turns.map((t) => ({
      dataTag: "workspace",
      content: `Turn ${t.id} (${t.masterProvider}, epoch ${t.masterEpoch}, status=${t.status}): prompt="${t.promptSummary}" -> result="${t.responseSummary ?? ""}"`,
    }));

    const pending = this.store.listApprovals(this.sessionId, "pending");
    for (const appr of pending) {
      items.push({
        dataTag: "workspace",
        content: `Pending approval ${appr.id} (actor=${appr.actorId}): ${appr.scopeSummary}`,
      });
    }

    const { allowed, withheld } = policy.filterContextForProvider(nextProvider, items);
    const lines = [
      `[Kynro Master Handoff — Session ${snap.sessionId}, Epoch ${snap.masterEpoch + 1}]`,
      `Previous Master: ${snap.masterProvider ?? "none"}`,
      ...allowed.map((i) => `- ${i.content}`),
    ];
    if (withheld.length > 0) {
      lines.push(
        `Withheld scopes (not authorized for ${nextProvider}): ${withheld.map((w) => w.dataTag).join(", ")}`,
      );
    }
    return { text: lines.join("\n"), withheld };
  }

  /**
   * Preflights and atomically switches Master to `nextProvider` / `nextModel`.
   * If preflight fails, the previous Master remains completely untouched.
   */
  async switchMaster(params: {
    provider: ProviderId;
    model?: string | null;
    reason?: string;
  }): Promise<SwitchMasterResult> {
    const snap = this.getSnapshot();
    const adapter = this.registry.get(params.provider);
    if (!adapter) {
      const reason = `Unknown provider '${params.provider}'. Available: ${this.registry.listProviders().join(", ")}`;
      this.emitEvent("master.switch_rejected", "core", {
        targetProvider: params.provider,
        reason,
      });
      return { ok: false, snapshot: snap, reason };
    }

    const probe = await adapter.probe({ model: params.model ?? null });
    const policy = this.buildPolicy(snap);
    const check = policy.checkMasterSwitchEligibility({
      provider: params.provider,
      capabilities: probe.capabilities,
      usage: probe.usage,
      allowExperimental: this.allowExperimental,
    });

    if (!check.ok) {
      this.emitEvent("master.switch_rejected", "core", {
        targetProvider: params.provider,
        reason: check.reason,
      });
      return { ok: false, snapshot: snap, reason: check.reason };
    }

    // Build filtered handoff context before incrementing epoch
    const handoff = this.buildFilteredHandoffContext(snap, params.provider);

    // Confirm that the target session can actually start before transferring authority.
    let resumedNative: boolean;
    try {
      resumedNative = await this.ensureAdapterStarted(adapter, {
        ...snap, masterProvider: params.provider, masterModel: params.model ?? null,
      }, probe);
    } catch (error) {
      await adapter.close().catch(() => {});
      const reason = (error as Error).message;
      this.emitEvent("master.switch_rejected", "core", { targetProvider: params.provider, reason });
      return { ok: false, snapshot: this.getSnapshot(), reason };
    }

    // Atomic epoch increment in SQLite
    const switched = this.store.switchMasterAtomic({
      sessionId: this.sessionId,
      expectedEpoch: snap.masterEpoch,
      nextProvider: params.provider,
      nextModel: params.model ?? null,
      reason: params.reason ?? "user_switch",
      actor: "cli",
    });

    if (!switched.ok) {
      this.emitEvent("master.switch_rejected", "core", {
        targetProvider: params.provider,
        reason: switched.reason,
      });
      return { ok: false, snapshot: this.getSnapshot(), reason: switched.reason };
    }

    for (const listener of this.eventListeners) {
      listener(switched.event);
    }

    this.store.updateSessionStatus(this.sessionId, "active", null);
    this.pendingHandoffContext = handoff.text;

    return {
      ok: true,
      snapshot: this.getSnapshot(),
      resumedNativeSession: resumedNative,
      withheldScopes: handoff.withheld,
    };
  }

  /**
   * Executes a single coding turn with the current Master.
   * Rejects stale-epoch commands; mediates every tool call through PolicyEngine + execution ledger.
   */
  async runTurn(prompt: string, expectedEpoch?: number): Promise<TurnSummary> {
    // Registered before preflight so that a cancel is honored while the provider is still starting.
    const abort = new AbortController();
    this.activeAbort = abort;
    try {
      return await this.executeTurn(prompt, expectedEpoch, abort);
    } finally {
      if (this.activeAbort === abort) this.activeAbort = null;
    }
  }

  private async executeTurn(
    prompt: string,
    expectedEpoch: number | undefined,
    abort: AbortController,
  ): Promise<TurnSummary> {
    const startTime = Date.now();
    const snap = this.getSnapshot();
    if (!snap.masterProvider) {
      throw new Error("No Master provider configured. Use /model <provider> first.");
    }
    if (expectedEpoch !== undefined && expectedEpoch !== snap.masterEpoch) {
      throw new Error(`Stale master epoch: expected ${expectedEpoch}, current is ${snap.masterEpoch}`);
    }

    const adapter = this.registry.get(snap.masterProvider);
    if (!adapter) {
      throw new Error(`Adapter '${snap.masterProvider}' is not registered.`);
    }

    if (snap.status !== "active") throw new Error("Session paused. Select an authorized Master with /model.");
    const policy = this.buildPolicy(snap);
    const sharing = policy.authorize({
      actorId: "user", kind: "data_share", provider: snap.masterProvider,
      dataTag: "workspace", masterEpoch: snap.masterEpoch,
    });
    if (sharing.decision !== "allow") throw new Error(sharing.reason);
    const probe = await adapter.probe(snap.masterModel ? { model: snap.masterModel } : {});
    if (abort.signal.aborted) throw new Error("Turn cancelled");
    if (!probe.available) throw new MasterUnavailable("disconnect", "Master unavailable");
    if (probe.usage.remainingPercent === 0) throw new MasterUnavailable("quota_exhausted", "Master quota exhausted");
    const check = policy.checkMasterSwitchEligibility({
      provider: snap.masterProvider,
      capabilities: probe.capabilities,
      usage: probe.usage,
      allowExperimental: this.allowExperimental,
    });
    if (!check.ok) {
      throw new Error(check.reason);
    }

    await this.ensureAdapterStarted(adapter, snap, probe);
    if (abort.signal.aborted) throw new Error("Turn cancelled");

    const turnEpoch = snap.masterEpoch;
    const provider = snap.masterProvider;
    const turn = this.store.createTurn({
      sessionId: this.sessionId,
      masterProvider: provider,
      masterModel: snap.masterModel,
      masterEpoch: turnEpoch,
      promptSummary: prompt,
    });

    this.emitEvent("turn.started", provider, {
      turnId: turn.id,
      masterProvider: provider,
      masterEpoch: turnEpoch,
    });

    const appliedChanges: string[] = [];
    const unappliedChanges: string[] = [];
    const failedActions: string[] = [];
    const pendingApprovals: string[] = [];
    const testsRun: Array<{ command: string; passed: boolean; exitCode: number }> = [];

    const executeTool = async (proposal: ToolActionProposal): Promise<ToolActionResult> => {
      const toolDetail =
        proposal.kind === "command_run"
          ? [proposal.command, ...(proposal.args ?? [])].filter(Boolean).join(" ")
          : (proposal.path ?? "");
      this.emitLiveEvent("turn.progress", provider, {
        turnId: turn.id,
        tool: proposal.kind,
        status: "started",
        detail: toolDetail,
      });

      // Single-commander check before every single tool execution!
      if (!this.store.verifyMasterEpoch(this.sessionId, provider, turnEpoch)) {
        this.emitEvent("tool.denied", provider, {
          toolId: proposal.id,
          reason: "stale_master_epoch",
        });
        return { ok: false, status: "denied", error: "Stale master epoch rejected." };
      }

      const currentSnap = this.getSnapshot();
      const currentPolicy = this.buildPolicy(currentSnap);

      if (proposal.kind === "file_read") {
        const decision = currentPolicy.authorize({
          actorId: provider,
          masterEpoch: turnEpoch,
          kind: "file_read",
          ...(proposal.path ? { targetPath: proposal.path } : {}),
        });
        if (decision.decision !== "allow") {
          this.emitEvent("tool.denied", provider, {
            kind: "file_read",
            path: proposal.path,
            ruleId: decision.ruleId,
            reason: decision.reason,
          });
          failedActions.push(`read ${proposal.path ?? ""}: ${decision.reason}`);
          return { ok: false, status: "denied", error: decision.reason };
        }
        const absPath = isAbsolute(proposal.path!)
          ? proposal.path!
          : resolve(currentSnap.projectRoot, proposal.path!);
        const content = readFileSync(absPath, "utf8");
        this.emitEvent("tool.authorized", provider, {
          kind: "file_read",
          path: proposal.path,
        });
        return { ok: true, status: "allowed", output: content };
      }

      if (proposal.kind === "file_write") {
        if (probe.capabilities.highRiskDisabled) {
          const reason = probe.capabilities.highRiskDisabledReason ?? "File writes disabled for this CLI version.";
          this.emitEvent("tool.denied", provider, { kind: "file_write", path: proposal.path, reason });
          return { ok: false, status: "denied", error: reason };
        }
        const decision = currentPolicy.authorize({
          actorId: provider,
          masterEpoch: turnEpoch,
          kind: "file_write",
          ...(proposal.path ? { targetPath: proposal.path } : {}),
        });
        if (decision.decision !== "allow") {
          this.emitEvent("tool.denied", provider, {
            kind: "file_write",
            path: proposal.path,
            ruleId: decision.ruleId,
            reason: decision.reason,
          });
          unappliedChanges.push(proposal.path ?? "unknown");
          return { ok: false, status: "denied", error: decision.reason };
        }

        const absPath = isAbsolute(proposal.path!)
          ? proposal.path!
          : resolve(currentSnap.projectRoot, proposal.path!);
        const idemKey = createHash("sha256")
          .update(`${this.sessionId}:${turn.id}:${proposal.id}:write:${absPath}`)
          .digest("hex");

        const claim = this.store.claimActionExecution({
          idempotencyKey: idemKey,
          sessionId: this.sessionId,
          masterEpoch: turnEpoch,
          actorId: provider,
          actionKind: "file_write",
          command: "file_write",
          args: [proposal.path!],
          cwd: currentSnap.projectRoot,
        });
        if (!claim.claimed) {
          return {
            ok: false,
            status: "denied",
            error: `Duplicate/replayed file write blocked (${claim.existing.status})`,
          };
        }

        try {
          mkdirSync(dirname(absPath), { recursive: true });
          writeFileSync(absPath, proposal.content ?? "", "utf8");
          this.store.completeActionExecution(idemKey, "succeeded", 0, `Wrote ${proposal.path}`);
          appliedChanges.push(proposal.path!);
          this.emitEvent("tool.executed", provider, {
            kind: "file_write",
            path: proposal.path,
            status: "succeeded",
          });
          return { ok: true, status: "allowed", output: `Wrote ${proposal.path}` };
        } catch (err) {
          this.store.completeActionExecution(idemKey, "failed", 1, (err as Error).message);
          failedActions.push(`write ${proposal.path}: ${(err as Error).message}`);
          return { ok: false, status: "error", error: (err as Error).message };
        }
      }

      // command_run
      const cmd = proposal.command ?? "";
      const args = proposal.args ?? [];
      const cwd = proposal.cwd ?? currentSnap.projectRoot;
      const decision = currentPolicy.authorize({
        actorId: provider,
        masterEpoch: turnEpoch,
        kind: "command_run",
        command: cmd,
        args,
        cwd,
      });

      if (decision.decision === "deny") {
        // CRITICAL: Denied commands must NEVER create an action_executions record!
        this.emitEvent("tool.denied", provider, {
          kind: "command_run",
          command: cmd,
          args,
          ruleId: decision.ruleId,
          reason: decision.reason,
        });
        failedActions.push(`${cmd} ${args.join(" ")}: denied (${decision.reason})`);
        return { ok: false, status: "denied", error: decision.reason };
      }

      if (decision.decision === "ask" && decision.approval) {
        const idemKey = createHash("sha256")
          .update(`${this.sessionId}:${turn.id}:${proposal.id}:${cmd}:${JSON.stringify(args)}`)
          .digest("hex");
        const approval = this.store.createApproval({
          sessionId: this.sessionId,
          actorId: provider,
          masterEpoch: turnEpoch,
          idempotencyKey: idemKey,
          ...decision.approval,
        });
        pendingApprovals.push(approval.id);
        this.emitEvent("approval.requested", provider, {
          approvalId: approval.id,
          actionKind: approval.actionKind,
          command: approval.command,
          args: approval.args,
          scopeSummary: approval.scopeSummary,
          denialConsequence: approval.denialConsequence,
        });
        return {
          ok: false,
          status: "waiting_approval",
          approvalId: approval.id,
          error: `Approval required (${approval.id}): ${approval.scopeSummary}`,
        };
      }

      // Allowed command -> claim durable idempotent execution before running
      const idemKey = createHash("sha256")
        .update(`${this.sessionId}:${turn.id}:${proposal.id}:cmd:${cmd}:${JSON.stringify(args)}`)
        .digest("hex");
      const execRes = await this.executeCommandIdempotent({
        idempotencyKey: idemKey,
        approvalId: null,
        masterEpoch: turnEpoch,
        actorId: provider,
        actionKind: "command_run",
        command: cmd,
        args,
        cwd,
      });
      testsRun.push({
        command: [cmd, ...args].join(" ").trim(),
        passed: execRes.ok,
        exitCode: execRes.exitCode,
      });
      if (!execRes.ok) {
        failedActions.push(`${cmd} ${args.join(" ")} exited with ${execRes.exitCode}`);
      }
      return {
        ok: execRes.ok,
        status: execRes.ok ? "allowed" : "error",
        output: execRes.output,
        ...(execRes.ok ? {} : { error: execRes.output }),
      };
    };

    const handoffToSend = this.pendingHandoffContext ?? undefined;
    this.pendingHandoffContext = null;

    let result;
    try {
      result = await adapter.send(
        {
          prompt,
          ...(handoffToSend ? { handoffContext: handoffToSend } : {}),
          executeTool,
        },
        (ev) => {
          if (ev.type === "thinking") {
            this.emitLiveEvent("turn.thinking", provider, { turnId: turn.id, text: ev.text });
          } else if (ev.type === "delta") {
            this.emitLiveEvent("turn.delta", provider, { turnId: turn.id, text: ev.text });
          } else if (ev.type === "tool_status") {
            this.emitLiveEvent("turn.progress", provider, {
              turnId: turn.id,
              tool: ev.tool,
              status: ev.status,
              ...(ev.detail ? { detail: ev.detail } : {}),
            });
          } else if (ev.type === "notice") {
            this.emitLiveEvent("turn.progress", provider, {
              turnId: turn.id,
              tool: "notice",
              status: "running",
              detail: ev.message,
            });
          }
        },
      );
    } catch (err) {
      result = {
        status: abort.signal.aborted ? ("cancelled" as const) : ("failed" as const),
        responseText: "",
        error: (err as Error).message,
      };
    } finally {
      if (this.activeAbort === abort) {
        this.activeAbort = null;
      }
    }

    if (abort.signal.aborted) result.status = "cancelled";
    if (result.failureReason && this.activeAdapter === adapter) {
      this.activeAdapter = null;
      this.activeProvider = null;
      await adapter.close();
    }
    const finalStatus =
      pendingApprovals.length > 0 && result.status === "completed"
        ? "waiting_approval"
        : result.status;

    const summary: TurnSummary = {
      turnId: turn.id,
      masterProvider: provider,
      masterModel: snap.masterModel,
      masterEpoch: turnEpoch,
      status: finalStatus,
      responseText: result.responseText,
      appliedChanges,
      unappliedChanges,
      failedActions: result.error ? [...failedActions, result.error] : failedActions,
      pendingApprovals,
      testsRun,
      durationMs: Date.now() - startTime,
      ...(result.failureReason ? { failureReason: result.failureReason } : {}),
    };

    this.store.finishTurn(turn.id, finalStatus, summary);
    this.emitEvent(
      finalStatus === "cancelled"
        ? "turn.cancelled"
        : finalStatus === "failed"
          ? "turn.failed"
          : "turn.completed",
      provider,
      {
        turnId: turn.id,
        status: finalStatus,
        appliedChanges,
        pendingApprovals,
        testsRun,
        durationMs: summary.durationMs,
      },
    );

    return summary;
  }

  async executeCommandIdempotent(params: {
    idempotencyKey: string;
    approvalId: string | null;
    masterEpoch: number;
    actorId: string;
    actionKind: ApprovalRecord["actionKind"];
    command: string;
    args: string[];
    cwd: string;
  }): Promise<{ ok: boolean; exitCode: number; output: string; skippedReplay?: boolean }> {
    const claim = this.store.claimActionExecution({
      idempotencyKey: params.idempotencyKey,
      sessionId: this.sessionId,
      approvalId: params.approvalId,
      masterEpoch: params.masterEpoch,
      actorId: params.actorId,
      actionKind: params.actionKind,
      command: params.command,
      args: params.args,
      cwd: params.cwd,
    });

    if (!claim.claimed) {
      return {
        ok: claim.existing.status === "succeeded",
        exitCode: claim.existing.exitCode ?? -1,
        output: `Skipped duplicate/replayed execution (prior status: ${claim.existing.status})`,
        skippedReplay: true,
      };
    }

    try {
      const { stdout, stderr } = await execFileAsync(params.command, params.args, {
        cwd: params.cwd,
        env: buildSanitizedEnv(),
        encoding: "utf8",
        timeout: 60000,
      });
      const combined = [stdout, stderr].filter(Boolean).join("\n").trim();
      this.store.completeActionExecution(params.idempotencyKey, "succeeded", 0, combined);
      this.emitEvent("tool.executed", params.actorId, {
        command: params.command,
        args: params.args,
        exitCode: 0,
        status: "succeeded",
      });
      return { ok: true, exitCode: 0, output: combined };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number | string };
      const exitCode = typeof e.code === "number" ? e.code : 1;
      const combined = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n").trim();
      this.store.completeActionExecution(params.idempotencyKey, "failed", exitCode, combined);
      this.emitEvent("tool.executed", params.actorId, {
        command: params.command,
        args: params.args,
        exitCode,
        status: "failed",
      });
      return { ok: false, exitCode, output: combined };
    }
  }

  /**
   * Approves or denies a pending approval request.
   * Re-validates actor/command/args/cwd/script binding and enforces single-use idempotency.
   */
  async decideApproval(params: {
    approvalId: string;
    approve: boolean;
    note?: string;
    executeIfApproved?: boolean;
  }): Promise<ApprovalDecisionResult> {
    const approval = this.store.getApproval(params.approvalId);
    if (!approval || approval.sessionId !== this.sessionId) {
      return { ok: false, approval: null, reason: `Approval '${params.approvalId}' not found.` };
    }

    if (approval.status !== "pending") {
      return {
        ok: false,
        approval,
        reason: `Approval '${approval.id}' is already '${approval.status}' (single-use enforced).`,
      };
    }

    if (!params.approve) {
      const changed = this.store.transitionApproval(approval.id, ["pending"], "denied", params.note);
      if (!changed) {
        return { ok: false, approval: this.store.getApproval(approval.id), reason: "Approval state changed concurrently." };
      }
      this.emitEvent("approval.denied", "user", {
        approvalId: approval.id,
        command: approval.command,
        note: params.note ?? null,
      });
      return { ok: true, approval: this.store.getApproval(approval.id), executed: false };
    }

    // Validate binding before approving & executing
    const snap = this.getSnapshot();
    const policy = this.buildPolicy(snap);
    const binding = policy.validateApprovalBinding(approval, {
      actorId: approval.actorId,
      command: approval.command,
      args: approval.args,
      cwd: approval.cwd,
    });
    if (!binding.valid) {
      this.store.transitionApproval(approval.id, ["pending"], "invalidated", binding.reason);
      this.emitEvent("approval.invalidated", "policy", {
        approvalId: approval.id,
        reason: binding.reason,
      });
      return {
        ok: false,
        approval: this.store.getApproval(approval.id),
        reason: `Approval invalidated before execution: ${binding.reason}`,
      };
    }

    const approvedOk = this.store.transitionApproval(approval.id, ["pending"], "approved", params.note);
    if (!approvedOk) {
      return { ok: false, approval: this.store.getApproval(approval.id), reason: "Duplicate approval rejected." };
    }

    this.emitEvent("approval.approved", "user", {
      approvalId: approval.id,
      command: approval.command,
      args: approval.args,
    });

    if (params.executeIfApproved === false) {
      return { ok: true, approval: this.store.getApproval(approval.id), executed: false };
    }

    this.store.transitionApproval(approval.id, ["approved"], "executing");
    const execRes = await this.executeCommandIdempotent({
      idempotencyKey: approval.idempotencyKey,
      approvalId: approval.id,
      masterEpoch: approval.masterEpoch,
      actorId: approval.actorId,
      actionKind: approval.actionKind,
      command: approval.command,
      args: approval.args,
      cwd: approval.cwd,
    });

    this.store.transitionApproval(
      approval.id,
      ["executing"],
      execRes.ok ? "executed" : "failed",
      execRes.output.slice(0, 200),
    );

    return {
      ok: execRes.ok,
      approval: this.store.getApproval(approval.id),
      executed: !execRes.skippedReplay,
      executionOutput: execRes.output,
    };
  }

  /**
   * Direct policy-checked action request helper (useful for tests and worker commands).
   */
  requestAction(params: {
    actorId: string;
    command: string;
    args: string[];
    cwd?: string;
    idempotencyKey?: string;
  }): { status: "allowed" | "denied" | "ask"; approval?: ApprovalRecord; reason: string } {
    const snap = this.getSnapshot();
    const policy = this.buildPolicy(snap);
    const decision = policy.authorize({
      actorId: params.actorId,
      masterEpoch: snap.masterEpoch,
      kind: "command_run",
      command: params.command,
      args: params.args,
      cwd: params.cwd ?? snap.projectRoot,
    });
    if (decision.decision === "deny") {
      this.emitEvent("tool.denied", params.actorId, {
        command: params.command,
        args: params.args,
        reason: decision.reason,
      });
      return { status: "denied", reason: decision.reason };
    }
    if (decision.decision === "ask" && decision.approval) {
      const approval = this.store.createApproval({
        sessionId: this.sessionId,
        actorId: params.actorId,
        masterEpoch: snap.masterEpoch,
        idempotencyKey: params.idempotencyKey ?? `appr_key_${randomUUID()}`,
        ...decision.approval,
      });
      this.emitEvent("approval.requested", params.actorId, {
        approvalId: approval.id,
        command: approval.command,
        args: approval.args,
      });
      return { status: "ask", approval, reason: decision.reason };
    }
    return { status: "allowed", reason: decision.reason };
  }

  async cancelActiveTurn(): Promise<void> {
    this.activeAbort?.abort();
    if (this.activeAdapter) {
      await this.activeAdapter.cancel();
    }
  }

  async stop(): Promise<void> {
    await this.cancelActiveTurn();
    await this.registry.closeAll();
    this.activeAdapter = null;
    this.activeProvider = null;
    this.store.updateSessionStatus(this.sessionId, "stopped", null);
    this.emitEvent("session.stopped", "core", { reason: "stopped" });
  }
}
