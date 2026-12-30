import { Autopilot } from "./autopilot.js";
import { TeamExecution } from "./team-execution.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  PROTOCOL_VERSION,
  validateSchema,
  workerRequestSchema,
  type BackgroundConsent,
  type ProviderId,
  type SessionEvent,
  type WorkerPushFrame,
  type WorkerRequest,
  type WorkerResponse,
} from "@kynro/protocol";
import { SessionStore } from "@kynro/store";
import { WorkspaceManager } from "@kynro/workspace";
import { createDefaultRegistry, type AdapterRegistry } from "@kynro/adapters";
import {
  CommsAndReviewEngine,
  FailoverManager,
  MasterUnavailable,
  SessionCore,
  TeamPlanner,
  type FailoverReason,
  type ProposedTask,
  type TeamMemberSpec,
} from "@kynro/core";

export interface SessionWorkerOptions {
  dbPath: string;
  socketPath: string;
  projectRoot: string;
  sessionId?: string;
  masterProvider?: ProviderId | null;
  masterModel?: string | null;
  allowedProviders?: ProviderId[];
  registry?: AdapterRegistry;
  token?: string;
  stopOnForegroundDisconnect?: boolean;
}

export class SessionWorker {
  readonly socketPath: string;
  readonly token: string;
  readonly store: SessionStore;
  readonly workspace: WorkspaceManager;
  readonly core: SessionCore;
  readonly planner: TeamPlanner;
  readonly comms: CommsAndReviewEngine;
  private readonly registry: AdapterRegistry;
  private readonly team: TeamExecution;
  readonly failover: FailoverManager;
  readonly sessionId: string;
  private readonly server: Server;
  private readonly stopOnForegroundDisconnect: boolean;
  private readonly sockets = new Set<Socket>();
  private readonly observers = new Set<Socket>();
  private activeController: { id: string; socket: Socket } | null = null;
  private stopped = false;
  private readonly inFlight = new Set<Promise<void>>();
  private unsubscribeCore: (() => void) | null = null;
  private backgroundExpiryTimer: NodeJS.Timeout | null = null;

  constructor(opts: SessionWorkerOptions) {
    this.socketPath = opts.socketPath;
    this.token = opts.token ?? randomBytes(24).toString("hex");
    this.stopOnForegroundDisconnect = opts.stopOnForegroundDisconnect ?? false;

    this.store = new SessionStore({ dbPath: opts.dbPath });
    if (this.store.readOnlyRecovery) {
      throw new Error(`Database entered read-only recovery mode: ${this.store.recoveryReason}`);
    }

    let snap = opts.sessionId ? this.store.getSessionSnapshot(opts.sessionId) : null;
    if (!snap) {
      snap = this.store.createSession({
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        projectRoot: opts.projectRoot,
        masterProvider: opts.masterProvider ?? "codex",
        masterModel: opts.masterModel ?? null,
        ...(opts.allowedProviders ? { allowedProviders: opts.allowedProviders } : {}),
      });
    }
    this.sessionId = snap.sessionId;

    const registry = opts.registry ?? createDefaultRegistry(opts.projectRoot);
    this.registry = registry;
    this.workspace = new WorkspaceManager(opts.projectRoot);
    this.core = new SessionCore({
      store: this.store,
      registry,
      sessionId: this.sessionId,
    });
    this.planner = new TeamPlanner({
      store: this.store,
      registry,
      workspace: this.workspace,
      sessionId: this.sessionId,
    });
    this.comms = new CommsAndReviewEngine({
      store: this.store,
      sessionId: this.sessionId,
    });
    this.team = new TeamExecution(
      this.sessionId,
      this.store,
      registry,
      this.planner,
      this.workspace,
      this.comms,
      (type, actor, payload, opts) => {
        if (opts?.persist) {
          const evt = this.store.appendEvent(this.sessionId, type, actor, payload);
          this.pushEvent(evt);
        } else {
          this.core.emitLiveEvent(type, actor, payload);
        }
      },
    );
    this.failover = new FailoverManager({
      store: this.store,
      core: this.core,
      registry,
      sessionId: this.sessionId,
    });

    this.unsubscribeCore = this.core.onEvent((event) => {
      this.pushEvent(event);
    });

    this.server = createServer((socket) => this.handleConnection(socket));
  }

  async start(): Promise<void> {
    const sockDir = dirname(this.socketPath);
    mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(sockDir, 0o700);
    } catch {
      // ignore on platforms without POSIX chmod
    }

    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.socketPath, () => {
        this.server.off("error", reject);
        try {
          chmodSync(this.socketPath, 0o600);
        } catch {
          // ignore
        }
        resolve();
      });
    });
    // Defer native login and session startup until a turn actually needs it.
    await this.core.recoverAndResume(false);
    for (const task of this.planner.listTasks()) {
      if (task.status === "running") this.store.updateTask(task.id, { status: "paused" }, this.sessionId);
    }
    if (this.core.getSnapshot().mode === "background") {
      if (!(await this.checkBackgroundExpiry())) this.armBackgroundWatchdog();
    }
  }

  private pushEvent(event: SessionEvent): void {
    const frame: WorkerPushFrame = {
      protocolVersion: PROTOCOL_VERSION,
      kind: "event",
      event,
    };
    const serialized = `${JSON.stringify(frame)}\n`;
    const controller = this.activeController;
    if (controller && !controller.socket.destroyed) {
      try {
        controller.socket.write(serialized);
      } catch {
        // ignore broken pipe
      }
    }
    for (const obs of this.observers) {
      if (obs.destroyed || obs === controller?.socket) {
        if (obs.destroyed) this.observers.delete(obs);
        continue;
      }
      try {
        obs.write(serialized);
      } catch {
        this.observers.delete(obs);
      }
    }
  }

  private verifyToken(candidate: string): boolean {
    const a = Buffer.from(this.token, "utf8");
    const b = Buffer.from(candidate, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  private handleConnection(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("error", () => {});

    const rl = createInterface({ input: socket });
    // readline repeats the socket's errors. Unhandled, a client that vanishes would end the worker.
    rl.on("error", () => {});
    rl.on("line", (line) => {
      if (this.stopped) return;
      const pending = this.handleLine(socket, line);
      this.inFlight.add(pending);
      void pending.finally(() => this.inFlight.delete(pending));
    });

    socket.on("close", () => {
      this.sockets.delete(socket);
      this.observers.delete(socket);
      rl.close();
      if (this.activeController?.socket === socket) {
        this.activeController = null;
        if (!this.stopped) {
          const snap = this.core.getSnapshot();
          if (snap.mode === "foreground") {
            void this.handleForegroundDisconnect();
          }
        }
      }
    });
  }

  /**
   * Checks wall-clock background TTL (safe across OS sleep/hibernate clock jumps).
   * If expired, cancels active turns, reverts to foreground paused state, and logs event.
   */
  async checkBackgroundExpiry(nowMs = Date.now()): Promise<boolean> {
    if (this.stopped) return false;
    const snap = this.core.getSnapshot();
    if (snap.mode !== "background" || !snap.backgroundConsent) return false;
    if (Date.parse(snap.backgroundConsent.expiresAt) > nowMs) return false;

    await this.core.cancelActiveTurn();
    this.store.setBackgroundConsent(this.sessionId, null);
    this.store.updateSessionStatus(this.sessionId, "paused", null);
    this.store.appendEvent(this.sessionId, "background.expired", "worker", {
      expiredAt: snap.backgroundConsent.expiresAt,
      reason: "ttl_elapsed",
    });
    if (this.backgroundExpiryTimer) {
      clearInterval(this.backgroundExpiryTimer);
      this.backgroundExpiryTimer = null;
    }
    if (this.stopOnForegroundDisconnect && !this.activeController) setImmediate(() => void this.stop());
    return true;
  }

  private armBackgroundWatchdog(): void {
    if (this.backgroundExpiryTimer) clearInterval(this.backgroundExpiryTimer);
    this.backgroundExpiryTimer = setInterval(() => {
      void this.checkBackgroundExpiry();
    }, 1000);
    this.backgroundExpiryTimer.unref();
  }

  private async handleForegroundDisconnect(): Promise<void> {
    if (this.stopped) return;
    await this.core.cancelActiveTurn();
    if (this.stopped) return;
    this.store.updateSessionStatus(this.sessionId, "paused", null);
    this.store.appendEvent(this.sessionId, "session.paused", "worker", {
      reason: "foreground_disconnect",
    });
    if (this.stopOnForegroundDisconnect) {
      await this.stop();
    }
  }

  private writeResponse(socket: Socket, resp: WorkerResponse): void {
    if (socket.destroyed) return;
    socket.write(`${JSON.stringify(resp)}\n`);
  }

  private async handleLine(socket: Socket, line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.writeResponse(socket, {
        protocolVersion: PROTOCOL_VERSION,
        id: "unknown",
        ok: false,
        error: { code: "INVALID_JSON", message: "Malformed JSON request" },
      });
      return;
    }

    const validation = validateSchema(parsed, workerRequestSchema);
    if (!validation.valid) {
      const id =
        typeof parsed === "object" && parsed !== null && "id" in parsed
          ? String((parsed as { id: unknown }).id)
          : "unknown";
      this.writeResponse(socket, {
        protocolVersion: PROTOCOL_VERSION,
        id,
        ok: false,
        error: { code: "INVALID_REQUEST", message: validation.errors.join("; ") },
      });
      return;
    }

    const req = parsed as WorkerRequest;
    if (!this.verifyToken(req.token)) {
      this.writeResponse(socket, {
        protocolVersion: PROTOCOL_VERSION,
        id: req.id,
        ok: false,
        error: { code: "UNAUTHORIZED", message: "Invalid worker session token" },
      });
      return;
    }

    // Single active controller enforcement for non-ping/non-snapshot/non-observe calls
    if (
      this.activeController &&
      (this.activeController.id !== req.controllerId || this.activeController.socket !== socket) &&
      req.method !== "ping" &&
      req.method !== "snapshot" &&
      req.method !== "observe"
    ) {
      this.writeResponse(socket, {
        protocolVersion: PROTOCOL_VERSION,
        id: req.id,
        ok: false,
        error: {
          code: "CONTROLLER_LOCKED",
          message: `Session is currently controlled by '${this.activeController.id}'. Only one active controller is permitted.`,
        },
      });
      return;
    }

    try {
      const result = await this.dispatch(socket, req);
      this.writeResponse(socket, {
        protocolVersion: PROTOCOL_VERSION,
        id: req.id,
        ok: true,
        result,
      });
    } catch (err) {
      this.writeResponse(socket, {
        protocolVersion: PROTOCOL_VERSION,
        id: req.id,
        ok: false,
        error: {
          code: "METHOD_FAILED",
          message: (err as Error).message,
        },
      });
    }
  }

  private async dispatch(socket: Socket, req: WorkerRequest): Promise<unknown> {
    const params = req.params ?? {};

    switch (req.method) {
      case "ping":
        return { alive: true, sessionId: this.sessionId, pid: process.pid };

      case "attach": {
        this.activeController = { id: req.controllerId, socket };
        const fromSeq = typeof params.fromSeq === "number" ? params.fromSeq : 0;
        return {
          snapshot: this.core.getSnapshot(),
          events: this.store.getEventsSince(this.sessionId, fromSeq),
          turns: this.store.listTurns(this.sessionId, 50),
        };
      }

      case "observe": {
        this.observers.add(socket);
        const fromSeq = typeof params.fromSeq === "number" ? params.fromSeq : 0;
        return {
          snapshot: this.core.getSnapshot(),
          tasks: this.planner.listTasks(),
          events: this.store.getEventsSince(this.sessionId, fromSeq),
        };
      }

      case "detach": {
        if (this.activeController?.id === req.controllerId) {
          this.activeController = null;
        }
        if (this.stopOnForegroundDisconnect && this.core.getSnapshot().mode === "foreground") {
          setImmediate(() => void this.stop());
        }
        return { detached: true };
      }

      case "snapshot":
        return this.core.getSnapshot();

      case "events.since": {
        const fromSeq = typeof params.fromSeq === "number" ? params.fromSeq : 0;
        return this.store.getEventsSince(this.sessionId, fromSeq);
      }

      case "doctor":
        return this.core.doctor();

      case "usage.read":
        return this.core.readUsage({
          ...(Array.isArray(params.providers) ? { providers: params.providers.map(String) } : {}),
          background: params.background === true,
        });

      case "models.list": {
        const adapter = this.registry.get(String(params.provider ?? "") as ProviderId);
        return (await adapter?.listModels?.()) ?? [];
      }

      case "master.switch": {
        const provider = String(params.provider ?? "") as ProviderId;
        const model = typeof params.model === "string" ? params.model : null;
        const reason = typeof params.reason === "string" ? params.reason : "user_switch";
        return this.core.switchMaster({ provider, model, reason });
      }

      case "turn.submit": {
        const prompt = String(params.prompt ?? "");
        const expectedEpoch =
          typeof params.expectedEpoch === "number" ? params.expectedEpoch : undefined;
        const epoch = this.core.getSnapshot().masterEpoch;
        const healthCheck = async (provider: ProviderId) => {
          const probe = await this.registry.get(provider)?.probe().catch(() => undefined);
          return Boolean(probe?.available && probe.usage.remainingPercent !== 0);
        };
        try {
          const summary = await this.core.runTurn(prompt, expectedEpoch);
          if (this.stopped || summary.status !== "failed" || !summary.failureReason || this.core.getSnapshot().masterEpoch !== epoch) {
            return summary;
          }
          // A started turn might have side effects. Transfer authority without replaying it.
          const outcome = await this.failover.handleFailure({ reason: summary.failureReason, healthCheck });
          return { ...summary, failoverNotice: [outcome.reason, outcome.recoveryHint].filter(Boolean).join(" ") };
        } catch (error) {
          if (this.stopped || !(error instanceof MasterUnavailable) || this.core.getSnapshot().masterEpoch !== epoch) throw error;
          const outcome = await this.failover.handleFailure({ reason: error.reason, healthCheck });
          if (outcome.paused) throw new Error(`${outcome.reason} ${outcome.recoveryHint}`);
          const summary = await this.core.runTurn(prompt, outcome.newEpoch);
          return { ...summary, failoverNotice: outcome.reason };
        }
      }

      case "turn.cancel": {
        await Promise.all([this.core.cancelActiveTurn(), this.team.cancelActive()]);
        return { cancelled: true };
      }

      case "approval.decide": {
        const approvalId = String(params.approvalId ?? "");
        const approve = Boolean(params.approve);
        const note = typeof params.note === "string" ? params.note : undefined;
        return this.core.decideApproval({
          approvalId,
          approve,
          ...(note ? { note } : {}),
        });
      }

      case "settings.get":
        return this.core.getSnapshot();

      case "settings.update": {
        return this.core.updateSettings({
          ...(Array.isArray(params.allowedProviders)
            ? { allowedProviders: params.allowedProviders as ProviderId[] }
            : {}),
          ...(typeof params.forbidExtraCost === "boolean"
            ? { forbidExtraCost: params.forbidExtraCost }
            : {}),
          ...(typeof params.allowExperimental === "boolean"
            ? { allowExperimental: params.allowExperimental }
            : {}),
          ...(typeof params.confirmPlan === "boolean" ? { confirmPlan: params.confirmPlan } : {}),
        });
      }

      case "team.dev": {
        const specs = Array.isArray(params.specs) ? (params.specs as TeamMemberSpec[]) : undefined;
        const result = await this.planner.initDevTeam(specs);
        this.core.emitLiveEvent("team.updated", "core", {
          memberIds: result.members.map((m) => m.instanceId),
        });
        return result;
      }

      case "team.list":
        return this.planner.listMembers();

      case "team.update": {
        const instanceId = String(params.instanceId ?? "");
        if (params.model !== undefined) {
          return this.planner.updateMemberModel(instanceId, params.model === null ? null : String(params.model));
        }
        if (params.mode !== undefined) return this.planner.updateMemberMode(instanceId, String(params.mode));
        return this.planner.updateMemberRole(instanceId, String(params.role ?? "general"));
      }

      case "plan.create": {
        if (typeof params.goal === "string") {
          const { goal } = params;
          const assumptions = Array.isArray(params.assumptions) ? params.assumptions.map(String) : [];
          return this.team.cancellable(() => this.team.plan(goal, { assumptions }));
        }
        const tasks = Array.isArray(params.tasks) ? (params.tasks as ProposedTask[]) : [];
        return this.planner.proposeAndValidatePlan(tasks);
      }

      case "plan.discard":
        return this.planner.discardPlan();

      case "team.instruct":
        return this.team.cancellable(() => this.team.instruct(String(params.message ?? "")));

      case "team.deliver":
        return this.team.cancellable(() =>
          new Autopilot(this.sessionId, this.workspace.projectRoot, this.store, this.planner, this.core, this.team).run(),
        );

      case "workspace.init":
        this.workspace.initRepository();
        return { ok: true };

      case "roles.list":
        return this.planner.listRoles();

      case "role.save":
        return this.planner.saveRole(String(params.name ?? ""), String(params.mode ?? ""), String(params.instructions ?? ""));

      case "role.remove":
        return this.planner.removeRole(String(params.name ?? ""));

      case "plan.show":
        return this.team.currentPlan();

      case "task.show":
        return this.team.show(String(params.taskId ?? ""));

      case "tasks.list":
        return this.planner.listTasks();

      case "task.assign": {
        const taskId = String(params.taskId ?? "");
        const instanceId = String(params.instanceId ?? "");
        return this.planner.assignTask(taskId, instanceId);
      }

      case "message.send": {
        const from = String(params.from ?? "user");
        const to = String(params.to ?? "");
        const body = String(params.body ?? "");
        return this.team.cancellable(() => this.team.send({
          from,
          recipients: [to],
          body,
          ...(typeof params.threadId === "string" ? { threadId: params.threadId } : {}),
          ...(typeof params.taskId === "string" ? { taskId: params.taskId } : {}),
          ...(typeof params.dataTag === "string" ? { dataTag: params.dataTag } : {}),
        }));
      }

      case "message.broadcast": {
        const from = String(params.from ?? "user");
        const body = String(params.body ?? "");
        const members = this.planner.listMembers();
        const recipients = Array.isArray(params.recipients)
          ? (params.recipients as string[])
          : members.map((m) => m.instanceId);
        return this.team.cancellable(() => this.team.send({
          from,
          recipients,
          body,
          kind: "broadcast",
        }));
      }

      case "message.discuss": {
        const topic = String(params.topic ?? "");
        const maxRounds = typeof params.maxRounds === "number" ? params.maxRounds : 2;
        const members = this.planner.listMembers();
        if (!members.length) throw new Error("Use /dev to initialize a team first");
        const participants = members.map(m => m.instanceId);
        return this.team.cancellable(() => this.comms.runBoundedDiscussion({
          topic,
          participants,
          maxRounds,
          respond: (participant, round, history) => this.team.ask(participant, JSON.stringify({
            topic, round, history: history.map(({ from, body }) => ({ from, body })),
          })),
        }));
      }

      case "task.run":
        if (params.taskId === "--ready") return this.team.cancellable(() => this.team.runReady());
        return this.team.cancellable(() =>
          this.team.run(String(params.taskId ?? ""), Array.isArray(params.paths) ? params.paths.map(String) : []),
        );

      case "review.run":
        return this.team.cancellable(() =>
          this.team.review(String(params.taskId ?? ""), String(params.reviewerInstanceId ?? "")),
        );

      case "background.enable": {
        const confirmed = params.confirmed === true;
        if (!confirmed) {
          throw new Error(
            "Explicit user confirmation (--confirm) is required to enable background mode.",
          );
        }
        const ttlMinutes = Math.min(Math.max(Number(params.ttlMinutes ?? 30), 1), 480);
        const snap = this.core.getSnapshot();
        const now = new Date();
        const consent: BackgroundConsent = {
          consentedBy: req.controllerId,
          consentedAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + ttlMinutes * 60_000).toISOString(),
          ttlMinutes,
          budgetCapSummary: String(params.budgetCapSummary ?? snap.budgetSummary),
          allowedProviders: snap.allowedProviders,
        };
        this.store.setBackgroundConsent(this.sessionId, consent);
        this.store.appendEvent(this.sessionId, "background.enabled", req.controllerId, {
          ttlMinutes,
          expiresAt: consent.expiresAt,
          allowedProviders: consent.allowedProviders,
        });
        this.armBackgroundWatchdog();
        return this.core.getSnapshot();
      }

      case "failover.trigger": {
        const reason = String(params.reason ?? "quota_exhausted") as FailoverReason;
        return this.failover.handleFailure({ reason });
      }

      case "session.stop": {
        setImmediate(() => {
          void this.stop();
        });
        return { stopping: true };
      }
    }
  }

  get hasController(): boolean {
    return this.activeController !== null;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.backgroundExpiryTimer) {
      clearInterval(this.backgroundExpiryTimer);
      this.backgroundExpiryTimer = null;
    }
    this.unsubscribeCore?.();
    this.unsubscribeCore = null;
    this.activeController = null;
    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();
    this.store.setBackgroundConsent(this.sessionId, null);
    await this.team.stop();
    await this.core.stop();
    await Promise.allSettled(this.inFlight);
    this.workspace.cleanupAll();
    if (this.server.listening) {
      await new Promise<void>((resolve) => {
        this.server.close(() => resolve());
      });
    }
    this.store.close();
  }
}

export function defaultWorkerSocketPath(runtimeDir: string, sessionId: string): string {
  return join(runtimeDir, `${sessionId}.sock`);
}
