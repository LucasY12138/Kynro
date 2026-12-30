import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  parseCliInput,
  parseDevArgs,
  parseProviderModelTarget,
  questionsText,
  type MasterReply,
  type RoleInfo,
  type ModelInfo,
  type ProviderId,
  type SessionEvent,
  type SessionSnapshot,
  type TaskDetail,
  type TaskNode,
  type TeamMember,
  type TeamQuestion,
  type TeamReport,
  type TurnSummary,
  type UsageReading,
  type WorkerMethod,
  ROLE_MODES,
} from "@kynro/protocol";
import { SessionStore, type TurnRecord } from "@kynro/store";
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
  planMarkdown,
  renderHelp,
  renderPrompt,
  renderReceipts,
  renderSessionsList,
  renderTasks,
  renderTeam,
  renderTurnSummary,
  renderUsage,
  renderWelcomeBanner,
  reportMarkdown,
} from "./render.js";
import { LiveView } from "./tui/live-view.js";
import { TerminalLauncher } from "./tui/terminal-launcher.js";
import { canUseAltScreen } from "./tui/screen.js";
import { COMMANDS, suggestCommand } from "./tui/command-menu.js";
import { FullscreenApp } from "./tui/fullscreen.js";
import { nextStep } from "./tui/team-guide.js";
import { renderMarkdown } from "./tui/markdown.js";
import { sanitizeDeep, style, supportsColor } from "./tui/theme.js";

/** Commands that run agents wait for the agent or a cancel, not for a client-side deadline. */
const NO_TIMEOUT = 0;
/** How long a provider check stays good enough to fill a menu. */
const PROBE_TTL_MS = 60_000;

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
  styled?: boolean;
  noAltScreen?: boolean;
  autoLaunchTerminals?: boolean;
  write?: (text: string) => void;
}

export interface CommandResult {
  output: string;
  shouldExit?: boolean;
  summary?: TurnSummary;
  /** Goal the Master passed on for planning. */
  goal?: string;
  /** What the Master needs to know first. Full-screen mode asks with menus. */
  questions?: TeamQuestion[];
  /** How far the team got with the plan. */
  outcome?: TeamReport["status"];
  /** The team cannot work until the project has a Git repository with a commit. */
  needsGit?: boolean;
  failed?: boolean;
}

export class KynroCli {
  private readonly projectRoot: string;
  private readonly dbPath: string;
  private readonly runtimeDir: string;
  private readonly registry: AdapterRegistry;
  private readonly allowedProviders?: ProviderId[];
  private readonly fixedColumns: number | undefined;
  private readonly noAltScreen: boolean;
  private styled: boolean;
  private readonly autoLaunchTerminals: boolean;
  private readonly writeFn: (text: string) => void;
  private readonly liveView: LiveView;

  private readonly detached: boolean;
  private worker: SessionWorker | null = null;
  private client: WorkerClient | null = null;
  private currentSocketPath: string | null = null;
  private currentTokenFile: string | null = null;
  private ownTokenFile = false;
  private terminalLauncher: TerminalLauncher | null = null;
  private latestSnapshot: SessionSnapshot | null = null;
  private lastSeq = 0;
  private turns: TurnRecord[] = [];
  /** Receives the output of the first steps of a command while later ones run. Otherwise it joins the final output. */
  onProgress: ((text: string) => void) | null = null;
  /** The installation the team waits for. */
  private installApproval: string | null = null;
  private readonly modelLists = new Map<string, { at: number; result: Promise<ModelInfo[]> }>();
  private probes: { at: number; result: Promise<ProbeResult[]> } | null = null;
  private eventListener: ((event: SessionEvent) => void) | null = null;

  constructor(opts: KynroCliOptions) {
    this.projectRoot = realpathSync(resolve(opts.projectRoot));
    this.dbPath = opts.dbPath ?? join(this.projectRoot, ".kynro", "kynro.db");
    const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
    this.runtimeDir = opts.runtimeDir ?? join(tmpdir(), `kynro-run-${uid}`);
    this.detached = opts.detachedWorker === true && !opts.registry;
    this.registry = opts.registry ?? createDefaultRegistry(this.projectRoot);
    this.allowedProviders = opts.allowedProviders;
    this.fixedColumns = opts.columns;
    this.noAltScreen = opts.noAltScreen ?? false;
    this.styled = opts.styled ?? Boolean(process.stdout.isTTY && supportsColor() && !opts.write);
    this.autoLaunchTerminals = opts.autoLaunchTerminals ?? false;
    this.writeFn = opts.write ?? ((text) => process.stdout.write(`${text}\n`));
    this.liveView = new LiveView({
      enabled: this.styled && !opts.write,
      columns: () => process.stdout.columns || this.columns,
    });
  }

  /** Current width: it changes when the terminal is resized. */
  private get columns(): number {
    return this.fixedColumns ?? (process.stdout.columns || 80);
  }

  get root(): string {
    return this.projectRoot;
  }

  get sessionId(): string | null {
    return this.latestSnapshot?.sessionId ?? null;
  }

  /** The most recent snapshot, without contacting the worker. */
  get snapshot(): SessionSnapshot | null {
    return this.latestSnapshot;
  }

  /** Earlier turns of the attached session, oldest first. */
  get history(): readonly TurnRecord[] {
    return this.turns;
  }

  /** Keep session titles local and reuse the already redacted turn summary. */
  savedSessions() {
    const store = new SessionStore({ dbPath: this.dbPath });
    try {
      return store.listSessions(21)
        .filter((s) => s.sessionId !== this.sessionId)
        .slice(0, 20)
        .map((s) => {
          const tasks = store.listTasks(s.sessionId);
          return sanitizeDeep({
            id: s.sessionId, updatedAt: s.updatedAt, status: s.status,
            title: store.firstPrompt(s.sessionId) ?? tasks[0]?.title ?? "Untitled session",
            agent: s.team.length ? `Team of ${s.team.length}` : s.masterProvider ?? "No agent",
            pending: s.pendingApprovals.length,
            review: tasks.some((task) => task.status === "reported"),
          });
        });
    } finally {
      store.close();
    }
  }

  get live(): LiveView {
    return this.liveView;
  }

  /** Hands all drawing to a full-screen renderer. */
  useExternalRenderer(listener: (event: SessionEvent) => void): void {
    this.styled = true;
    this.liveView.disableDrawing();
    this.eventListener = listener;
  }

  async refreshSnapshot(): Promise<SessionSnapshot | null> {
    if (this.client) this.latestSnapshot = await this.rpc<SessionSnapshot>(this.client, "snapshot");
    return this.latestSnapshot;
  }

  /** Probes every provider in the background; results arrive as `usage.updated` events. */
  async checkProviders(): Promise<void> {
    if (this.client) await this.probeProviders(this.client);
  }

  private probeProviders(client: WorkerClient): Promise<ProbeResult[]> {
    const result = this.rpc<ProbeResult[]>(client, "doctor", undefined, NO_TIMEOUT);
    const entry = { at: Date.now(), result };
    this.probes = entry;
    result.catch(() => {
      if (this.probes === entry) this.probes = null;
    });
    return result;
  }

  /** Provider status for menus; reuses a check that is recent or still running. */
  async providers(refresh = false): Promise<ProbeResult[]> {
    if (!refresh && this.probes && Date.now() - this.probes.at < PROBE_TTL_MS) return this.probes.result;
    return this.client ? this.probeProviders(this.client) : [];
  }

  async models(provider: string): Promise<ModelInfo[]> {
    const known = this.modelLists.get(provider);
    if (known && Date.now() - known.at < PROBE_TTL_MS) return known.result;
    if (!this.client) return [];
    const result = this.rpc<ModelInfo[]>(this.client, "models.list", { provider }, NO_TIMEOUT);
    this.modelLists.set(provider, { at: Date.now(), result });
    result.catch(() => this.modelLists.delete(provider));
    return result;
  }

  async roles(): Promise<RoleInfo[]> {
    return this.client ? this.rpc<RoleInfo[]>(this.client, "roles.list") : [];
  }

  async tasks(): Promise<TaskNode[]> {
    return this.client ? this.rpc<TaskNode[]>(this.client, "tasks.list") : [];
  }

  async taskDetail(taskId: string): Promise<TaskDetail> {
    if (!this.client) return { diff: "", reviews: [] };
    return this.rpc<TaskDetail>(this.client, "task.show", { taskId });
  }

  /** Hands a request to the Master, and plans the work when it delegates. */
  private async instruct(client: WorkerClient, message: string, columns: number): Promise<CommandResult> {
    this.liveView.startCommand("The Master is reading your request…");
    let reply: MasterReply;
    try {
      reply = await this.rpc<MasterReply>(client, "team.instruct", { message }, NO_TIMEOUT);
    } finally {
      this.liveView.finishCommand();
    }
    const text = [
      reply.message,
      ...(reply.assumptions ? [["Assumptions:", ...reply.assumptions.map((a) => `- ${a}`)].join("\n")] : []),
    ].filter(Boolean).join("\n\n");
    const said = this.styled ? renderMarkdown(text, columns).join("\n") : `[master] ${text}`;
    if (reply.questions) {
      const { questions } = reply;
      if (this.onProgress) return { output: reply.message && said, questions };
      const asked = `${questionsText(questions)}\nAnswer in your own words, or with letters such as ${questions.map((_, i) => `${i + 1}a`).join(" ")}.`;
      return { output: reply.message ? `${said}\n${asked}` : asked, questions };
    }
    if (!reply.goal) return { output: said };
    const { goal, assumptions } = reply;
    // Shown now, because planning can take minutes.
    const before = this.show(said);
    const plan: CommandResult = await this.createPlan(client, { goal, ...(assumptions ? { assumptions } : {}) }, columns)
      .catch((error: Error) => ({ output: `[ERR] ${error.message}` }));
    if (plan.output.startsWith("[ERR]") || (await this.refreshSnapshot())?.confirmPlan) {
      return { ...plan, output: before + plan.output, goal, failed: plan.output.startsWith("[ERR]") };
    }
    const planned = before + this.show(plan.output);
    return { ...(await this.deliver(client, columns, planned)), goal };
  }

  /** Shows a finished step right away. Returns what is still to be shown when nobody listens. */
  private show(text: string): string {
    this.onProgress?.(text);
    return this.onProgress ? "" : `${text}\n`;
  }

  /** Has the team carry out the plan up to its report. `before` is the output of the steps before. */
  private async deliver(client: WorkerClient, columns: number, before = ""): Promise<CommandResult> {
    this.liveView.startCommand("The team is working…");
    let report: TeamReport;
    try {
      report = await this.rpc<TeamReport>(client, "team.deliver", {}, NO_TIMEOUT);
    } finally {
      this.liveView.finishCommand();
    }
    const { status, tasks, approvalId } = report;
    const say = (heading: string, tone: (text: string) => string, markdown: string) => ({
      output: before + [
        this.styled ? tone(heading) : heading,
        this.styled ? renderMarkdown(markdown, columns).join("\n") : markdown,
      ].filter(Boolean).join("\n"),
      outcome: status,
    });
    if (status === "waiting_approval") {
      this.installApproval = approvalId!;
      return say(
        this.styled ? "○ Waiting for your approval" : "[WAIT] Waiting for your approval", style.warn,
        `The plan needs packages the project does not have: ${report.packages.join(", ")}. The team starts once you approve the installation${this.eventListener ? "" : ` with /approve ${approvalId}`}.`,
      );
    }
    const open = tasks.filter((t) => t.problem).length;
    return status === "completed"
      ? say(this.styled ? "✓ Done" : "[OK] Done", style.success, reportMarkdown(report))
      : say(`${this.styled ? "!" : "[STOP]"} ${open} of ${tasks.length} task${tasks.length === 1 ? "" : "s"} not finished`, style.warn, reportMarkdown(report));
  }

  private async createPlan(
    client: WorkerClient,
    params: { goal: string; assumptions?: string[] } | { tasks: unknown[] },
    columns: number,
  ): Promise<CommandResult> {
    if ("goal" in params) this.liveView.startCommand(`Planning: ${params.goal.replace(/\s+/g, " ")}`);
    let res: PlanValidationResult;
    try {
      res = await this.rpc<PlanValidationResult>(client, "plan.create", params, NO_TIMEOUT);
    } finally {
      this.liveView.finishCommand();
    }
    if (res.needsGit) return { output: `[ERR] ${res.reason}`, needsGit: true };
    if (!res.ok) return { output: `[ERR] Plan rejected: ${res.reason ?? "invalid DAG"}` };
    return {
      output: [
        this.styled
          ? style.success("✓ Plan ready")
          : `[OK] Plan validated (mode=${res.mode}, waves=${res.waves.map((w) => `[${w.join(",")}]`).join(" -> ")})`,
        renderTasks(res.tasks, { styled: this.styled, columns }),
      ].join("\n"),
    };
  }

  /** Next step after a team command, for terminals without the full-screen menus. */
  private async nextStepLine(input: string): Promise<string | null> {
    const snap = await this.refreshSnapshot();
    if (snap?.pendingApprovals.some((a) => a.id === this.installApproval)) return `Next: /approve ${this.installApproval}`;
    const team = snap?.team ?? [];
    const forTeam = input.startsWith("/") ? /^\/(dev|plan|tasks|run|review|assign)\b/.test(input) : team.length > 0;
    if (!forTeam) return null;
    const step = nextStep(team, await this.tasks());
    return step?.command ? `Next: ${step.command}` : null;
  }

  async refreshUsage(providers: string[]): Promise<void> {
    if (this.client && providers.length > 0) {
      await this.rpc(this.client, "usage.read", { providers, background: true });
    }
  }

  /** Interrupts the running turn or team operation. The pending command then settles by itself. */
  async cancelActive(): Promise<void> {
    if (this.client) await this.rpc(this.client, "turn.cancel");
  }

  /** Every worker reply passes through here: agent text must not carry terminal control codes. */
  private async rpc<T>(
    client: WorkerClient,
    method: WorkerMethod,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    return sanitizeDeep(await client.call<T>(method, params, timeoutMs));
  }

  private emit(text: string): void {
    this.liveView.clear();
    this.writeFn(text);
  }

  async openSession(sessionId?: string, initialProvider?: ProviderId): Promise<SessionSnapshot> {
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
    await this.close();
    this.liveView.syncTeamMembers([]);
    if (this.detached) {
      const snap = await this.connectDaemon(options);
      this.configureTerminalLauncher(socketPath, socketPath + ".token", false);
      return snap;
    }

    const worker = new SessionWorker({ ...options, registry: this.registry });
    await worker.start();
    this.worker = worker;
    const tokenFile = socketPath + ".token";
    if (this.autoLaunchTerminals) {
      writeFileSync(tokenFile, worker.token, { mode: 0o600 });
      this.configureTerminalLauncher(socketPath, tokenFile, true);
    }
    return this.attach(new WorkerClient({ socketPath, token: worker.token }));
  }

  private configureTerminalLauncher(socketPath: string, tokenFile: string, ownTokenFile: boolean): void {
    this.currentSocketPath = socketPath;
    this.currentTokenFile = tokenFile;
    this.ownTokenFile = ownTokenFile;
    const binPath = fileURLToPath(new URL("./bin.js", import.meta.url));
    this.terminalLauncher = new TerminalLauncher({
      binPath,
      socketPath,
      tokenFile,
      projectRoot: this.projectRoot,
      enabled: this.autoLaunchTerminals,
    });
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
    const attached = await this.rpc<{ snapshot: SessionSnapshot; turns?: TurnRecord[] }>(
      client, "attach", { fromSeq: Number.MAX_SAFE_INTEGER },
    );
    this.turns = attached.turns ?? [];
    this.client = client;
    this.lastSeq = attached.snapshot.lastSeq;
    this.latestSnapshot = attached.snapshot;
    this.liveView.syncTeamMembers(attached.snapshot.team);
    return attached.snapshot;
  }

  private handleWorkerEvent(raw: SessionEvent): void {
    const streamed = /\.(delta|thinking)$/.test(raw.type);
    // Streamed text may split an escape sequence, so renderers clean it after joining the chunks.
    const event = streamed ? raw : { ...raw, payload: sanitizeDeep(raw.payload) };
    if (event.seq > this.lastSeq) {
      this.lastSeq = event.seq;
    }
    this.liveView.handleEvent(event);
    if (this.eventListener) {
      this.eventListener(event);
      return;
    }

    if (event.type === "team.progress") {
      const text = String(event.payload.text ?? "");
      if (this.styled) this.liveView.printAbove(style.muted(text));
      else this.emit(`[team] ${text}`);
    }
    if (event.type === "approval.requested") {
      if (!this.worker && this.client) {
        void this.rpc<SessionSnapshot>(this.client, "snapshot").then((snapshot) => {
          this.latestSnapshot = snapshot;
          const approval = snapshot.pendingApprovals.find(a => a.id === event.payload.approvalId);
          if (approval) {
            const card = renderApprovalCard(approval, { styled: this.styled });
            if (this.styled) this.liveView.printAbove(card);
            else this.emit(card);
          }
        }).catch(() => {});
        return;
      }
      const snap = this.worker ? sanitizeDeep(this.worker.core.getSnapshot()) : undefined;
      const apprId = String(event.payload.approvalId ?? "");
      const appr = snap?.pendingApprovals.find((a) => a.id === apprId);
      if (appr) {
        const card = renderApprovalCard(appr, { styled: this.styled });
        if (this.styled) this.liveView.printAbove(card);
        else this.emit(card);
      }
    }
  }

  getSnapshot(): SessionSnapshot | null {
    return this.worker?.core.getSnapshot() ?? null;
  }

  async executeInput(
    rawInput: string,
    columns = this.columns,
  ): Promise<CommandResult> {
    const parsed = parseCliInput(rawInput);
    const renderOpts = { styled: this.styled, columns };
    if (parsed.kind === "help") return { output: renderHelp(renderOpts) };
    if (parsed.kind === "resume") {
      if (parsed.sessionId) {
        const snap = await this.openSession(parsed.sessionId);
        return {
          output: `[OK] Resumed session ${snap.sessionId}\n${renderHeader(snap, columns, renderOpts)}`,
        };
      }
      if (!existsSync(this.dbPath)) return { output: renderSessionsList([], renderOpts) };
      const store = new SessionStore({ dbPath: this.dbPath });
      try {
        return { output: renderSessionsList(store.listSessions(20), renderOpts) };
      } finally {
        store.close();
      }
    }
    if (!this.client) await this.openSession();
    const client = this.client!;

    switch (parsed.kind) {
      case "quit":
        return { output: this.styled ? style.muted("Detached from session.") : "Detached from session.", shouldExit: true };

      case "doctor": {
        this.liveView.startCommand("Probing native CLIs & quotas…");
        try {
          const probes = await this.probeProviders(client);
          this.liveView.finishCommand();
          return { output: renderDoctor(probes, columns, renderOpts) };
        } finally {
          this.liveView.finishCommand();
        }
      }

      case "connect": {
        const probes = await this.probeProviders(client);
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
          const snap = await this.rpc<SessionSnapshot>(client, "snapshot");
          this.latestSnapshot = snap;
          const probes = await this.probeProviders(client);
          const available = await Promise.all(
            probes.filter((p) => p.available).map(async (p) => {
              const ids = (await this.models(p.provider).catch(() => [])).map((m) => m.id);
              return ids.length > 0 ? [`${p.provider}: ${ids.join(", ")}`] : [];
            }),
          );
          const models = available.flat();
          return {
            output: [
              renderHeader(snap, columns, renderOpts),
              "",
              renderDoctor(probes, columns, renderOpts),
              ...(models.length > 0 ? ["", "Models (switch with /model <provider>/<model>):", ...models] : []),
            ].join("\n"),
          };
        }
        const { provider, model } = parseProviderModelTarget(parsed.target);
        this.liveView.startCommand(`Switching Master to ${parsed.target}…`);
        let res: SwitchMasterResult;
        try {
          res = await this.rpc<SwitchMasterResult>(client, "master.switch", {
            provider,
            model,
            reason: "user /model",
          });
        } finally {
          this.liveView.finishCommand();
        }
        this.latestSnapshot = res.snapshot;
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
        const snap = await this.rpc<SessionSnapshot>(client, "snapshot");
        this.latestSnapshot = snap;
        this.liveView.syncTeamMembers(snap.team);
        const parts = [renderHeader(snap, columns, renderOpts)];
        if (snap.team.length > 0) {
          parts.push(
            "",
            renderTeam(snap.team, {
              ...renderOpts,
              liveStates: this.liveView.getAgentStates(),
              columns,
            }),
          );
        }
        for (const appr of snap.pendingApprovals) {
          parts.push("", renderApprovalCard(appr, renderOpts));
        }
        return { output: parts.join("\n") };
      }

      case "dev": {
        if (parsed.args[0] === "--init-git") {
          await this.rpc(client, "workspace.init");
          return { output: "[OK] Git is set up with an empty first commit. Your own files are not committed yet." };
        }
        const { specs: parsedSpecs, noTerminal } = parseDevArgs(parsed.args);
        const specs: TeamMemberSpec[] = parsedSpecs.map((s) => ({
          provider: s.provider,
          ...(s.role ? { role: s.role } : {}),
          ...(s.mode ? { mode: s.mode } : {}),
          ...(s.model ? { model: s.model } : {}),
          priority: s.priority,
        }));
        this.liveView.startCommand("Initializing /dev multi-agent team…");
        let res: DevTeamResult;
        try {
          res = await this.rpc<DevTeamResult>(client, "team.dev", {
            ...(specs.length > 0 ? { specs } : {}),
          });
        } finally {
          this.liveView.finishCommand();
        }
        this.liveView.syncTeamMembers(res.members);
        if (this.latestSnapshot) {
          this.latestSnapshot = { ...this.latestSnapshot, team: res.members };
        }

        const launchedNotes: string[] = [];
        if (this.terminalLauncher && this.autoLaunchTerminals && !noTerminal) {
          for (const [i, member] of res.members.entries()) {
            const launch = this.terminalLauncher.launchForMember(member, res.members.length - i);
            if (launch.launched) {
              launchedNotes.push(
                this.styled
                  ? `${style.accent("↗")} Opened ${style.bold(launch.backend)} monitor for ${style.bold(member.instanceId)} ${style.muted(`(${member.role})`)}`
                  : `[TERMINAL] Opened ${launch.backend} monitor for ${member.instanceId} (${member.role})`,
              );
            }
          }
        }

        const lines = [
          this.styled
            ? `${style.success("✓")} ${res.members.length} team members · ${res.parallelWorktreesEnabled ? "isolated worktrees" : "parallel worktrees unavailable"}`
            : `[OK] /dev initialized ${res.members.length} team member(s) (parallelWorktrees=${res.parallelWorktreesEnabled})`,
          renderTeam(res.members, {
            ...renderOpts,
            liveStates: this.liveView.getAgentStates(),
            columns,
          }),
          ...launchedNotes,
        ];
        if (res.worktreeNotice) {
          lines.push(`[NOTE] ${res.worktreeNotice}`);
        }
        for (const s of res.skipped) {
          lines.push(`[SKIP] ${s.provider}: ${s.reason}`);
        }
        return { output: lines.join("\n"), ...(res.parallelWorktreesEnabled ? {} : { needsGit: true }) };
      }

      case "agents": {
        const members = await this.rpc<TeamMember[]>(client, "team.list");
        this.liveView.syncTeamMembers(members);
        return {
          output: renderTeam(members, {
            ...renderOpts,
            liveStates: this.liveView.getAgentStates(),
            columns,
          }),
        };
      }

      case "team": {
        const [sub, instanceId, role] = parsed.args;
        if (sub === "model" && instanceId && role) {
          const updated = await this.rpc<TeamMember>(client, "team.update", {
            instanceId,
            model: role === "default" ? null : role,
          }, NO_TIMEOUT);
          return { output: `[OK] ${updated.instanceId} now uses ${updated.model ?? "its default model"}` };
        }
        if (sub === "role" && instanceId && role) {
          const updated = await this.rpc<TeamMember>(client, "team.update", { instanceId, role });
          return { output: `[OK] Updated ${updated.instanceId} role -> ${updated.role}` };
        }
        if (sub === "mode" && instanceId && role) {
          const updated = await this.rpc<TeamMember>(client, "team.update", { instanceId, mode: role });
          return {
            output: updated.mode === "plan"
              ? `[OK] ${updated.instanceId} is in Plan mode: it plans and writes no code`
              : `[OK] ${updated.instanceId} works normally as ${updated.role}`,
          };
        }
        const members = await this.rpc<TeamMember[]>(client, "team.list");
        this.liveView.syncTeamMembers(members);
        return {
          output: [
            renderTeam(members, {
              ...renderOpts,
              liveStates: this.liveView.getAgentStates(),
              columns,
            }),
            "Update model with: /team model <instanceId> <model|default>",
            "Update role with: /team role <instanceId> <role> (see /role)",
            "Update mode with: /team mode <instanceId> <plan|default>",
          ].join("\n"),
        };
      }

      case "role": {
        const [sub, name, mode] = parsed.args;
        if (sub === "add") {
          const instructions = parsed.args.slice(3).join(" ");
          if (!name || !mode || !instructions) {
            return { output: `[ERR] Usage: /role add <name> <${ROLE_MODES.map((m) => m.mode).join("|")}> <what the role does>` };
          }
          const saved = await this.rpc<RoleInfo>(client, "role.save", { name, mode, instructions });
          return { output: `[OK] Saved role ${saved.role} (${saved.mode}). Use it in /dev or give it to a member with /team.` };
        }
        if (sub === "remove" && name) {
          return { output: `[OK] Removed role ${await this.rpc<string>(client, "role.remove", { name })}` };
        }
        const roles = await this.roles();
        return {
          output: [
            ...roles.map((r) => `${r.role} | mode=${r.mode}${r.custom ? " | yours" : ""} | ${r.summary}`),
            "Create one with: /role add <name> <mode> <what the role does>",
          ].join("\n"),
        };
      }

      case "plan": {
        const template = parsed.args[0] ?? "login";
        if (template === "--show") {
          const [overview, planned] = await Promise.all([this.rpc<string>(client, "plan.show"), this.tasks()]);
          if (planned.length === 0) return { output: "There is no plan yet. Create one with /plan --auto <goal>." };
          const markdown = planMarkdown(overview, planned);
          return { output: this.styled ? renderMarkdown(markdown, columns).join("\n") : markdown };
        }
        if (template === "--discard") {
          const dropped = await this.rpc<string[]>(client, "plan.discard");
          return {
            output: dropped.length > 0 ? `[OK] Discarded ${dropped.join(", ")}` : "[OK] There were no unfinished tasks to discard.",
          };
        }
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
        return this.createPlan(client, template === "--auto" ? { goal } : { tasks }, columns);
      }

      case "assign": {
        if (!parsed.taskId || !parsed.instanceId) {
          return { output: "[ERR] Usage: /assign <taskId> <instanceId>" };
        }
        const task = await this.rpc<TaskNode>(client, "task.assign", {
          taskId: parsed.taskId,
          instanceId: parsed.instanceId,
        });
        return { output: `[OK] Assigned ${task.id} -> ${task.ownerInstanceId}` };
      }

      case "tasks": {
        const tasks = await this.rpc<TaskNode[]>(client, "tasks.list");
        return { output: renderTasks(tasks, { ...renderOpts, columns }) };
      }

      case "chat": {
        if (!parsed.to || !parsed.message) {
          return { output: "[ERR] Usage: /chat <instanceId> <message>" };
        }
        const res = await this.rpc<SendMessageResult>(client, "message.send", {
          from: "user",
          to: parsed.to,
          body: parsed.message,
        }, NO_TIMEOUT);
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
        const res = await this.rpc<SendMessageResult>(client, "message.broadcast", {
          from: "user",
          body: parsed.message,
        }, NO_TIMEOUT);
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
        const res = await this.rpc<DiscussResult>(client, "message.discuss", {
          topic: parsed.topic,
          maxRounds: 2,
        }, NO_TIMEOUT);
        return {
          output: [
            `[OK] Discussion ${res.threadId} finished (${res.roundsCompleted} rounds, stop=${res.stoppedReason}):`,
            ...res.messages.map((m) => `  - [${m.from}] ${m.body}`),
          ].join("\n"),
        };
      }

      case "run": {
        const [taskId, ...paths] = parsed.args;
        if (!taskId) return { output: "[ERR] Usage: /run <taskId> [paths...], /run --ready or /run --all" };
        if (taskId === "--all") return this.deliver(client, columns);
        this.liveView.startCommand(`Running ${taskId === "--ready" ? "ready tasks in parallel" : `task ${taskId}`}…`);
        let result: { ok: boolean; output: string };
        try {
          result = await this.rpc<{ ok: boolean; output: string }>(client, "task.run", { taskId, paths }, NO_TIMEOUT);
        } finally {
          this.liveView.finishCommand();
        }
        return { output: `${result.ok ? "[OK]" : "[ERR]"} ${result.output}` };
      }

      case "review": {
        if (!parsed.taskId || !parsed.reviewerId) {
          return { output: "[ERR] Usage: /review <taskId> <reviewerId>" };
        }
        this.liveView.startCommand(`Cross-reviewing ${parsed.taskId} with ${parsed.reviewerId}…`);
        let res: { ok: boolean; verified: boolean; reason?: string; comments?: string; appliedPaths?: string[] };
        try {
          res = await this.rpc<typeof res>(client, "review.run",
            { taskId: parsed.taskId, reviewerInstanceId: parsed.reviewerId },
            NO_TIMEOUT,
          );
        } finally {
          this.liveView.finishCommand();
        }
        if (!res.ok) return { output: `[ERR] Cross-review rejected: ${res.reason}` };
        if (this.styled) {
          const status = res.verified
            ? style.success(`✓ ${parsed.taskId} · tests passed · reviewed and applied`)
            : style.warn(`○ ${parsed.taskId} · changes requested · not applied`);
          return { output: [status, ...(res.appliedPaths ?? []).map((path) => `  ${path}`), res.comments].filter(Boolean).join("\n") };
        }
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
        const snap = await this.rpc<SessionSnapshot>(client, "background.enable", {
          confirmed: true,
          ttlMinutes,
        });
        return {
          output: `[OK] Background mode enabled until ${snap.backgroundConsent?.expiresAt} (providers: ${snap.allowedProviders.join(", ")})`,
        };
      }

      case "usage": {
        const readings = await this.rpc<UsageReading[]>(client, "usage.read");
        return { output: renderUsage(readings, renderOpts) };
      }

      case "approvals": {
        const pending = (await this.refreshSnapshot())?.pendingApprovals ?? [];
        return { output: pending.map((a) => renderApprovalCard(a, renderOpts)).join("\n") || "No pending approvals." };
      }

      case "approve": {
        if (!parsed.approvalId) {
          return { output: "[ERR] Usage: /approve <approvalId>" };
        }
        const res = await this.rpc<ApprovalDecisionResult>(client, "approval.decide", {
          approvalId: parsed.approvalId,
          approve: true,
        }, NO_TIMEOUT);
        const forTeam = parsed.approvalId === this.installApproval;
        if (!res.ok) {
          return {
            output: `[ERR] Approval failed: ${res.reason ?? res.executionOutput ?? "error"}`,
            ...(forTeam ? { outcome: "blocked" as const } : {}),
          };
        }
        const output = [
          `[OK] Approved ${parsed.approvalId} (executed=${Boolean(res.executed)})`,
          ...(res.executionOutput ? [res.executionOutput] : []),
        ].join("\n");
        if (!forTeam) return { output };
        this.installApproval = null;
        return this.deliver(client, columns, this.show(output));
      }

      case "deny": {
        if (!parsed.approvalId) {
          return { output: "[ERR] Usage: /deny <approvalId> [reason]" };
        }
        const res = await this.rpc<ApprovalDecisionResult>(client, "approval.decide", {
          approvalId: parsed.approvalId,
          approve: false,
          ...(parsed.reason ? { note: parsed.reason } : {}),
        });
        if (!res.ok) {
          return { output: `[ERR] Deny failed: ${res.reason ?? "error"}` };
        }
        const output = `[OK] Denied ${parsed.approvalId}. Action was not executed.`;
        if (parsed.approvalId !== this.installApproval) return { output };
        this.installApproval = null;
        return {
          output: `${output}\nThe team cannot start without these packages. Tell the Master what to use instead, or continue with /run --all to be asked again.`,
          outcome: "blocked",
        };
      }

      case "stop": {
        if (this.detached) {
          await this.rpc(client, "session.stop");
          client.close();
          this.client = null;
        } else {
          await this.rpc(client, "turn.cancel");
        }
        await this.close();
        return { output: "[OK] Stopped active session and cleaned up subprocesses.", shouldExit: true };
      }

      case "settings": {
        const [key, value] = parsed.args;
        if (!key) {
          const snap = await this.rpc<SessionSnapshot>(client, "settings.get");
          return {
            output: [
              "Project Settings:",
              `  allowedProviders:  ${snap.allowedProviders.join(", ")}`,
              `  forbidExtraCost:   ${snap.forbidExtraCost}`,
              `  allowExperimental: ${snap.allowExperimental}`,
              `  confirmPlan:       ${snap.confirmPlan}`,
              `  mode:              ${snap.mode}`,
              "  Update with: /settings forbid-extra-cost|allow-experimental|confirm-plan on|off",
              "               /settings allow-provider <name>",
            ].join("\n"),
          };
        }
        if (key === "forbid-extra-cost" && (value === "on" || value === "off")) {
          const snap = await this.rpc<SessionSnapshot>(client, "settings.update", {
            forbidExtraCost: value === "on",
          });
          return { output: `[OK] forbidExtraCost = ${snap.forbidExtraCost}` };
        }
        if (key === "allow-experimental" && (value === "on" || value === "off")) {
          const snap = await this.rpc<SessionSnapshot>(client, "settings.update", {
            allowExperimental: value === "on",
          });
          return { output: `[OK] allowExperimental = ${snap.allowExperimental}` };
        }
        if (key === "confirm-plan" && (value === "on" || value === "off")) {
          const snap = await this.rpc<SessionSnapshot>(client, "settings.update", { confirmPlan: value === "on" });
          return {
            output: `[OK] confirmPlan = ${snap.confirmPlan} (${snap.confirmPlan ? "you confirm each plan before work starts" : "the team starts as soon as a plan is ready"})`,
          };
        }
        if (key === "allow-provider" && value) {
          const current = await this.rpc<SessionSnapshot>(client, "settings.get");
          const next = Array.from(new Set([...current.allowedProviders, value as ProviderId]));
          const snap = await this.rpc<SessionSnapshot>(client, "settings.update", {
            allowedProviders: next,
          });
          return { output: `[OK] allowedProviders = ${snap.allowedProviders.join(", ")}` };
        }
        return { output: `[ERR] Unrecognized setting: /settings ${parsed.args.join(" ")}` };
      }

      case "prompt":
      case "solo": {
        if (!parsed.text) return { output: parsed.kind === "solo" ? "[ERR] Usage: /solo <message>" : "" };
        if (parsed.kind === "prompt" && (this.latestSnapshot?.team.length ?? 0) > 0) {
          return this.instruct(client, parsed.text, columns);
        }
        this.liveView.startCommand("Thinking…");
        let summary: TurnSummary;
        try {
          summary = await this.rpc<TurnSummary>(client, "turn.submit", { prompt: parsed.text }, NO_TIMEOUT);
        } finally {
          this.liveView.finishCommand();
        }
        return { output: renderTurnSummary(summary, renderOpts), summary };
      }

      case "unknown": {
        const suggestion = suggestCommand(parsed.command);
        const hint = suggestion ? `Did you mean ${suggestion}?` : "Type /help for commands.";
        return { output: `[ERR] Unknown command '${parsed.command}'.\n${hint}` };
      }
    }
  }

  async runRepl(sessionId?: string, provider?: ProviderId): Promise<void> {
    if (canUseAltScreen({ noAltScreen: this.noAltScreen })) {
      await new FullscreenApp(this).run(sessionId, provider);
      return;
    }
    const snap = await this.openSession(sessionId, provider);
    this.emit(renderWelcomeBanner(snap, this.columns, { styled: this.styled }));

    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
      prompt: renderPrompt(snap, this.styled),
      completer: (line: string) => {
        if (!line.startsWith("/")) return [[], line];
        const names = COMMANDS.map((c) => c.name);
        const hits = names.filter((c) => c.startsWith(line));
        return [hits.length > 0 ? hits : names, line];
      },
    });

    let closed = false;
    let running = false;
    rl.once("close", () => { closed = true; });
    rl.on("SIGINT", () => {
      if (running) {
        this.liveView.printAbove(style.muted("Interrupting…"));
        void this.cancelActive().catch(() => {});
      } else if (rl.line) {
        rl.write(null, { ctrl: true, name: "e" });
        rl.write(null, { ctrl: true, name: "u" });
      } else {
        rl.close();
      }
    });
    const shutdown = () => {
      this.liveView.dispose();
      rl.close();
      void this.close();
    };
    const signals = ["SIGINT", "SIGHUP", "SIGTERM"] as const;
    for (const signal of signals) process.once(signal, shutdown);
    try {
      if (process.stdin.isTTY) rl.prompt();
      for await (const line of rl) {
        running = true;
        try {
          const res = await this.executeInput(line.trim());
          if (res.output) this.emit(res.output);
          if (res.shouldExit) break;
          const next = res.questions ? null : await this.nextStepLine(line.trim());
          if (next) this.emit(this.styled ? style.accent(next) : next);
        } catch (err) {
          this.liveView.finishCommand();
          this.emit(this.styled ? `${style.error("✗")} ${style.error((err as Error).message)}` : `[ERR] ${(err as Error).message}`);
        }
        running = false;
        rl.setPrompt(renderPrompt(this.latestSnapshot, this.styled));
        if (process.stdin.isTTY && !closed) rl.prompt();
      }
    } finally {
      for (const signal of signals) process.off(signal, shutdown);
      this.liveView.dispose();
      rl.close();
      await this.close();
    }
  }

  async close(): Promise<void> {
    this.liveView.dispose();
    if (this.ownTokenFile && this.currentTokenFile) {
      try {
        rmSync(this.currentTokenFile, { force: true });
      } catch {
        // ignore
      }
      this.ownTokenFile = false;
    }
    this.currentSocketPath = null;
    this.currentTokenFile = null;
    this.terminalLauncher = null;
    this.probes = null;
    this.modelLists.clear();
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
