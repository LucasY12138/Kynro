import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  parseCliInput,
  parseProviderModelTarget,
  type AgentRole,
  type ProviderId,
  type SessionEvent,
  type SessionSnapshot,
  type TaskNode,
  type TeamMember,
  type TurnSummary,
  type UsageReading,
} from "@kynro/protocol";
import { SessionStore } from "@kynro/store";
import {
  createDefaultRegistry,
  getConnectGuidance,
  type AdapterRegistry,
  type ProbeResult,
} from "@kynro/adapters";
import type {
  ApprovalDecisionResult,
  DevTeamResult,
  DiscussResult,
  PlanValidationResult,
  SendMessageResult,
  SwitchMasterResult,
  TeamMemberSpec,
} from "@kynro/core";
import { defaultWorkerSocketPath, SessionWorker, WorkerClient, type SessionWorkerOptions } from "@kynro/worker";
import {
  renderApprovalCard,
  renderDoctor,
  renderHeader,
  renderHelp,
  renderReceipts,
  renderSessionsList,
  renderTasks,
  renderTeam,
  renderTurnSummary,
  renderUsage,
} from "./render.js";

export interface KynroCliOptions {
  projectRoot: string;
  dbPath?: string;
  runtimeDir?: string;
  sessionId?: string;
  initialProvider?: ProviderId;
  allowedProviders?: ProviderId[];
  registry?: AdapterRegistry;
  detachedWorker?: boolean;
  columns?: number;
  write?: (text: string) => void;
}

export class KynroCli {
  private readonly projectRoot: string;
  private readonly dbPath: string;
  private readonly runtimeDir: string;
  private readonly registry: AdapterRegistry;
  private readonly allowedProviders?: ProviderId[];
  private readonly columns: number;
  private readonly writeFn: (text: string) => void;

  private readonly detached: boolean;
  private worker: SessionWorker | null = null;
  private client: WorkerClient | null = null;
  private lastSeq = 0;

  constructor(opts: KynroCliOptions) {
    this.projectRoot = realpathSync(resolve(opts.projectRoot));
    this.dbPath = opts.dbPath ?? join(this.projectRoot, ".kynro", "kynro.db");
    const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
    this.runtimeDir = opts.runtimeDir ?? join(tmpdir(), `kynro-run-${uid}`);
    this.detached = opts.detachedWorker === true && !opts.registry;
    this.registry = opts.registry ?? createDefaultRegistry(this.projectRoot);
    this.allowedProviders = opts.allowedProviders;
    this.columns = opts.columns ?? (process.stdout.columns || 80);
    this.writeFn = opts.write ?? ((text) => process.stdout.write(`${text}\n`));
  }

  private emit(text: string): void {
    this.writeFn(text);
  }

  async openSession(sessionId?: string, initialProvider?: ProviderId): Promise<SessionSnapshot> {
    await this.close();
    mkdirSync(this.runtimeDir, { recursive: true, mode: 0o700 });

    const id = sessionId ?? `sess_${randomUUID().slice(0, 8)}`;
    const name = createHash("sha256").update(JSON.stringify([this.dbPath, id])).digest("hex").slice(0, 24);
    const socketPath = defaultWorkerSocketPath(this.runtimeDir, name);
    const options = {
      dbPath: this.dbPath, socketPath, projectRoot: this.projectRoot, sessionId: id,
      masterProvider: initialProvider ?? this.allowedProviders?.[0] ?? "codex",
      allowedProviders: this.allowedProviders,
    };
    if (sessionId) {
      const store = new SessionStore({ dbPath: this.dbPath });
      try {
        if (!store.getSessionSnapshot(id)) throw new Error(`Unknown session: ${id}`);
      } finally {
        store.close();
      }
    }
    if (this.detached) return this.connectDaemon(options);

    const worker = new SessionWorker({ ...options, registry: this.registry });
    await worker.start();
    this.worker = worker;
    return this.attach(new WorkerClient({ socketPath, token: worker.token }));
  }

  private async connectDaemon(options: SessionWorkerOptions): Promise<SessionSnapshot> {
    const { socketPath } = options;
    const tokenFile = socketPath + ".token";
    if (existsSync(tokenFile)) {
      const client = new WorkerClient({ socketPath, token: readFileSync(tokenFile, "utf8") });
      try {
        return await this.attach(client);
      } catch (error) {
        client.close();
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ECONNREFUSED") throw error;
        rmSync(tokenFile, { force: true });
        rmSync(socketPath, { force: true });
      }
    }
    const child = fork(new URL("./daemon.js", import.meta.url), [], {
      detached: true, stdio: "ignore", execArgv: [],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", () => reject(new Error("Worker exited before startup")));
        child.once("message", (reply: { ready?: boolean; error?: string }) => {
          if (reply.ready) resolve();
          else reject(new Error(reply.error ?? "Worker startup failed"));
        });
        child.send(options);
      });
      return await this.attach(new WorkerClient({ socketPath, token: readFileSync(tokenFile, "utf8") }));
    } finally {
      if (child.connected) child.disconnect();
      child.unref();
    }
  }

  private async attach(client: WorkerClient): Promise<SessionSnapshot> {
    client.onEvent((evt) => this.handleWorkerEvent(evt));
    const attached = await client.call<{ snapshot: SessionSnapshot; events: SessionEvent[] }>(
      "attach", { fromSeq: 0 },
    );
    this.client = client;
    this.lastSeq = attached.snapshot.lastSeq;
    return attached.snapshot;
  }

  private handleWorkerEvent(event: SessionEvent): void {
    if (event.seq > this.lastSeq) {
      this.lastSeq = event.seq;
    }
    if (event.type === "approval.requested") {
      if (!this.worker && this.client) {
        void this.client.call<SessionSnapshot>("snapshot").then((snapshot) => {
          const approval = snapshot.pendingApprovals.find(a => a.id === event.payload.approvalId);
          if (approval) this.emit(renderApprovalCard(approval));
        }).catch(() => {});
        return;
      }
      const snap = this.worker?.core.getSnapshot();
      const apprId = String(event.payload.approvalId ?? "");
      const appr = snap?.pendingApprovals.find((a) => a.id === apprId);
      if (appr) {
        this.emit(renderApprovalCard(appr));
      }
    }
  }

  getSnapshot(): SessionSnapshot | null {
    return this.worker?.core.getSnapshot() ?? null;
  }

  async executeInput(rawInput: string): Promise<{ output: string; shouldExit?: boolean }> {
    const parsed = parseCliInput(rawInput);
    if (parsed.kind === "help") return { output: renderHelp() };
    if (parsed.kind === "resume") {
      if (parsed.sessionId) {
        const snap = await this.openSession(parsed.sessionId);
        return { output: `[OK] Resumed session ${snap.sessionId}\n${renderHeader(snap, this.columns)}` };
      }
      if (!existsSync(this.dbPath)) return { output: renderSessionsList([]) };
      const store = new SessionStore({ dbPath: this.dbPath });
      try {
        return { output: renderSessionsList(store.listSessions(20)) };
      } finally {
        store.close();
      }
    }
    if (!this.client) await this.openSession();
    const client = this.client!;

    switch (parsed.kind) {
      case "quit":
        return { output: "Detached from session.", shouldExit: true };

      case "doctor": {
        const probes = await client.call<ProbeResult[]>("doctor");
        return { output: renderDoctor(probes, this.columns) };
      }

      case "connect": {
        const probes = await client.call<ProbeResult[]>("doctor");
        const filtered = parsed.provider
          ? probes.filter((p) => p.provider === parsed.provider)
          : probes;
        if (parsed.provider && filtered.length === 0) {
          return { output: getConnectGuidance(parsed.provider) };
        }
        const lines = ["Official Login & Connect Guide (no API keys required):"];
        for (const p of filtered) {
          lines.push(`- ${p.provider}: login=${p.loginStatus} (${p.loginDetails})`);
          lines.push(`  ${p.connectHint}`);
        }
        return { output: lines.join("\n") };
      }

      case "model": {
        if (!parsed.target) {
          const snap = await client.call<SessionSnapshot>("snapshot");
          const probes = await client.call<ProbeResult[]>("doctor");
          return {
            output: [renderHeader(snap, this.columns), "", renderDoctor(probes, this.columns)].join("\n"),
          };
        }
        const { provider, model } = parseProviderModelTarget(parsed.target);
        const res = await client.call<SwitchMasterResult>("master.switch", {
          provider,
          model,
          reason: "user /model",
        });
        if (!res.ok) {
          return {
            output: [
              `[ERR] Switch to '${parsed.target}' rejected: ${res.reason ?? "unknown reason"}`,
              `Current Master unchanged: ${res.snapshot.masterProvider ?? "none"} (epoch ${res.snapshot.masterEpoch})`,
            ].join("\n"),
          };
        }
        const lines = [
          `[OK] Switched Master to ${res.snapshot.masterProvider}${res.snapshot.masterModel ? `/${res.snapshot.masterModel}` : ""} (epoch ${res.snapshot.masterEpoch})`,
          `     Native session resumed: ${res.resumedNativeSession ? "yes" : "no (fresh native session)"}`,
        ];
        if (res.withheldScopes && res.withheldScopes.length > 0) {
          lines.push(
            `     Withheld data scopes: ${res.withheldScopes.map((w) => w.dataTag).join(", ")}`,
          );
        }
        return { output: lines.join("\n") };
      }

      case "status": {
        const snap = await client.call<SessionSnapshot>("snapshot");
        const parts = [renderHeader(snap, this.columns)];
        if (snap.team.length > 0) {
          parts.push("", renderTeam(snap.team));
        }
        for (const appr of snap.pendingApprovals) {
          parts.push("", renderApprovalCard(appr));
        }
        return { output: parts.join("\n") };
      }

      case "dev": {
        const specs: TeamMemberSpec[] = parsed.args.map((arg, idx) => {
          const [provider, role] = arg.split(":");
          return {
            provider: (provider ?? "codex") as ProviderId,
            ...(role ? { role: role as AgentRole } : {}),
            priority: idx + 1,
          };
        });
        const res = await client.call<DevTeamResult>("team.dev", {
          ...(specs.length > 0 ? { specs } : {}),
        });
        const lines = [
          `[OK] /dev initialized ${res.members.length} team member(s) (parallelWorktrees=${res.parallelWorktreesEnabled})`,
          renderTeam(res.members),
        ];
        if (res.worktreeNotice) {
          lines.push(`[NOTE] ${res.worktreeNotice}`);
        }
        for (const s of res.skipped) {
          lines.push(`[SKIP] ${s.provider}: ${s.reason}`);
        }
        return { output: lines.join("\n") };
      }

      case "agents": {
        const members = await client.call<TeamMember[]>("team.list");
        return { output: renderTeam(members) };
      }

      case "team": {
        const [sub, instanceId, role] = parsed.args;
        if (sub === "role" && instanceId && role) {
          const updated = await client.call<TeamMember>("team.update", { instanceId, role });
          return { output: `[OK] Updated ${updated.instanceId} role -> ${updated.role}` };
        }
        const members = await client.call<TeamMember[]>("team.list");
        return {
          output: [
            renderTeam(members),
            "Update role with: /team role <instanceId> <lead|frontend|backend|reviewer|qa|general>",
          ].join("\n"),
        };
      }

      case "plan": {
        const template = parsed.args[0] ?? "login";
        const tasks =
          template === "login"
            ? [
                {
                  id: "api-contract",
                  title: "Define login API contract & error codes",
                  roleHint: "lead",
                  dependsOn: [],
                  claimedPaths: ["contract.ts"],
                },
                {
                  id: "frontend",
                  title: "Implement login frontend form",
                  roleHint: "frontend",
                  dependsOn: ["api-contract"],
                  claimedPaths: ["frontend.ts"],
                },
                {
                  id: "backend",
                  title: "Implement login backend endpoint",
                  roleHint: "backend",
                  dependsOn: ["api-contract"],
                  claimedPaths: ["backend.ts"],
                },
                {
                  id: "integration",
                  title: "Run cross-layer login integration tests",
                  roleHint: "reviewer",
                  dependsOn: ["frontend", "backend"],
                  claimedPaths: ["integration.test.ts"],
                },
              ]
            : [
                {
                  id: "task-1",
                  title: parsed.args.join(" "),
                  roleHint: "lead",
                  dependsOn: [],
                  claimedPaths: [],
                },
              ];
        const goal = parsed.args.slice(1).join(" ");
        if (template === "--auto" && !goal) return { output: "[ERR] Usage: /plan --auto <goal>" };
        const res = await client.call<PlanValidationResult>("plan.create",
          template === "--auto" ? { goal } : { tasks }, 300000);
        if (!res.ok) {
          return { output: `[ERR] Plan rejected: ${res.reason ?? "invalid DAG"}` };
        }
        return {
          output: [
            `[OK] Plan validated (mode=${res.mode}, waves=${res.waves.map((w) => `[${w.join(",")}]`).join(" -> ")})`,
            renderTasks(res.tasks),
          ].join("\n"),
        };
      }

      case "assign": {
        if (!parsed.taskId || !parsed.instanceId) {
          return { output: "[ERR] Usage: /assign <taskId> <instanceId>" };
        }
        const task = await client.call<TaskNode>("task.assign", {
          taskId: parsed.taskId,
          instanceId: parsed.instanceId,
        });
        return { output: `[OK] Assigned ${task.id} -> ${task.ownerInstanceId}` };
      }

      case "tasks": {
        const tasks = await client.call<TaskNode[]>("tasks.list");
        return { output: renderTasks(tasks) };
      }

      case "chat": {
        if (!parsed.to || !parsed.message) {
          return { output: "[ERR] Usage: /chat <instanceId> <message>" };
        }
        const res = await client.call<SendMessageResult>("message.send", {
          from: "user",
          to: parsed.to,
          body: parsed.message,
        }, 900000);
        if (!res.ok) return { output: `[ERR] Message blocked: ${res.reason}` };
        return {
          output: [
            `[OK] Message ${res.message?.id} -> ${renderReceipts(res.receipts)}`,
            ...(res.replies ?? []).map(reply => `[${reply.from}] ${reply.body}`),
            ...(res.reason ? [res.reason] : []),
          ].join("\n"),
        };
      }

      case "broadcast": {
        if (!parsed.message) {
          return { output: "[ERR] Usage: /broadcast <message>" };
        }
        const res = await client.call<SendMessageResult>("message.broadcast", {
          from: "user",
          body: parsed.message,
        }, 900000);
        if (!res.ok) return { output: `[ERR] Broadcast failed: ${res.reason}` };
        return {
          output: [
            `[OK] Broadcast ${res.message?.id} -> ${renderReceipts(res.receipts)}`,
            ...(res.replies ?? []).map(reply => `[${reply.from}] ${reply.body}`),
            ...(res.reason ? [res.reason] : []),
          ].join("\n"),
        };
      }

      case "discuss": {
        if (!parsed.topic) {
          return { output: "[ERR] Usage: /discuss <topic>" };
        }
        const res = await client.call<DiscussResult>("message.discuss", {
          topic: parsed.topic,
          maxRounds: 2,
        }, 900000);
        return {
          output: [
            `[OK] Discussion ${res.threadId} finished (${res.roundsCompleted} rounds, stop=${res.stoppedReason}):`,
            ...res.messages.map((m) => `  - [${m.from}] ${m.body}`),
          ].join("\n"),
        };
      }

      case "run": {
        const [taskId, ...paths] = parsed.args;
        if (!taskId) return { output: "[ERR] Usage: /run <taskId> [paths...]" };
        const result = await client.call<{ ok: boolean; output: string }>("task.run", { taskId, paths }, 300000);
        return { output: `${result.ok ? "[OK]" : "[ERR]"} ${result.output}` };
      }

      case "review": {
        if (!parsed.taskId || !parsed.reviewerId) {
          return { output: "[ERR] Usage: /review <taskId> <reviewerId>" };
        }
        const res = await client.call<{ ok: boolean; verified: boolean; reason?: string; comments?: string }>(
          "review.run",
          { taskId: parsed.taskId, reviewerInstanceId: parsed.reviewerId },
          300000,
        );
        if (!res.ok) return { output: `[ERR] Cross-review rejected: ${res.reason}` };
        return {
          output: `[OK] Cross-review recorded for ${parsed.taskId} (verified=${res.verified})\n${res.comments ?? ""}`,
        };
      }

      case "background": {
        const confirmed = parsed.args.includes("--confirm");
        const ttlArg = parsed.args.find((a) => /^\d+$/.test(a));
        const ttlMinutes = ttlArg ? Number(ttlArg) : 30;
        if (!confirmed) {
          return {
            output: [
              "[CONFIRM REQUIRED] Enabling background mode allows this session to continue after disconnecting.",
              `  Proposed TTL: ${ttlMinutes} minutes`,
              "  Pending approvals will pause only their dependent task until you reconnect.",
              `  Confirm with: /background ${ttlMinutes} --confirm`,
            ].join("\n"),
          };
        }
        const snap = await client.call<SessionSnapshot>("background.enable", {
          confirmed: true,
          ttlMinutes,
        });
        return {
          output: `[OK] Background mode enabled until ${snap.backgroundConsent?.expiresAt} (providers: ${snap.allowedProviders.join(", ")})`,
        };
      }

      case "usage": {
        const readings = await client.call<UsageReading[]>("usage.read");
        return { output: renderUsage(readings) };
      }

      case "approve": {
        if (!parsed.approvalId) {
          return { output: "[ERR] Usage: /approve <approvalId>" };
        }
        const res = await client.call<ApprovalDecisionResult>("approval.decide", {
          approvalId: parsed.approvalId,
          approve: true,
        });
        if (!res.ok) {
          return { output: `[ERR] Approval failed: ${res.reason ?? res.executionOutput ?? "error"}` };
        }
        return {
          output: [
            `[OK] Approved ${parsed.approvalId} (executed=${Boolean(res.executed)})`,
            ...(res.executionOutput ? [res.executionOutput] : []),
          ].join("\n"),
        };
      }

      case "deny": {
        if (!parsed.approvalId) {
          return { output: "[ERR] Usage: /deny <approvalId> [reason]" };
        }
        const res = await client.call<ApprovalDecisionResult>("approval.decide", {
          approvalId: parsed.approvalId,
          approve: false,
          ...(parsed.reason ? { note: parsed.reason } : {}),
        });
        if (!res.ok) {
          return { output: `[ERR] Deny failed: ${res.reason ?? "error"}` };
        }
        return { output: `[OK] Denied ${parsed.approvalId}. Action was not executed.` };
      }

      case "stop": {
        if (this.detached) {
          await client.call("session.stop");
          client.close();
          this.client = null;
        } else {
          await client.call("turn.cancel");
        }
        await this.close();
        return { output: "[OK] Stopped active session and cleaned up subprocesses.", shouldExit: true };
      }

      case "settings": {
        const [key, value] = parsed.args;
        if (!key) {
          const snap = await client.call<SessionSnapshot>("settings.get");
          return {
            output: [
              "Project Settings:",
              `  allowedProviders: ${snap.allowedProviders.join(", ")}`,
              `  forbidExtraCost:  ${snap.forbidExtraCost}`,
              `  mode:             ${snap.mode}`,
              `  Update with: /settings forbid-extra-cost on|off | /settings allow-experimental on|off | /settings allow-provider <name>`,
            ].join("\n"),
          };
        }
        if (key === "forbid-extra-cost" && (value === "on" || value === "off")) {
          const snap = await client.call<SessionSnapshot>("settings.update", {
            forbidExtraCost: value === "on",
          });
          return { output: `[OK] forbidExtraCost = ${snap.forbidExtraCost}` };
        }
        if (key === "allow-experimental" && (value === "on" || value === "off")) {
          await client.call<SessionSnapshot>("settings.update", {
            allowExperimental: value === "on",
          });
          return { output: `[OK] allowExperimental = ${value === "on"}` };
        }
        if (key === "allow-provider" && value) {
          const current = await client.call<SessionSnapshot>("settings.get");
          const next = Array.from(new Set([...current.allowedProviders, value as ProviderId]));
          const snap = await client.call<SessionSnapshot>("settings.update", {
            allowedProviders: next,
          });
          return { output: `[OK] allowedProviders = ${snap.allowedProviders.join(", ")}` };
        }
        return { output: `[ERR] Unrecognized setting: /settings ${parsed.args.join(" ")}` };
      }

      case "prompt": {
        if (!parsed.text) return { output: "" };
        const summary = await client.call<TurnSummary>("turn.submit", { prompt: parsed.text }, 300000);
        return { output: renderTurnSummary(summary) };
      }

      case "unknown":
        return {
          output: `[ERR] Unknown command '${parsed.command}'. Type /help for Phase 1 commands.`,
        };
    }
  }

  async runRepl(sessionId?: string, provider?: ProviderId): Promise<void> {
    const snap = await this.openSession(sessionId, provider);
    this.emit(renderHeader(snap, this.columns));
    this.emit("Type /help for commands, or enter a coding request.");

    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: "kynro> ",
    });

    let closed = false;
    rl.once("close", () => { closed = true; });
    const shutdown = () => {
      rl.close();
      void this.close();
    };
    const signals = ["SIGINT", "SIGHUP", "SIGTERM"] as const;
    for (const signal of signals) process.once(signal, shutdown);
    try {
      if (process.stdin.isTTY) rl.prompt();
      for await (const line of rl) {
        try {
          const res = await this.executeInput(line.trim());
          if (res.output) this.emit(res.output);
          if (res.shouldExit) break;
        } catch (err) {
          this.emit(`[ERR] ${(err as Error).message}`);
        }
        if (process.stdin.isTTY && !closed) rl.prompt();
      }
    } finally {
      for (const signal of signals) process.off(signal, shutdown);
      rl.close();
      await this.close();
    }
  }

  async close(): Promise<void> {
    if (this.client) {
      const client = this.client;
      this.client = null;
      try {
        await client.call("detach", undefined, 2000);
      } catch {
        // ignore
      }
      client.close();
    }
    if (this.worker) {
      await this.worker.stop();
      this.worker = null;
    }
  }
}
