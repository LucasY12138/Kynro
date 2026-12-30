import { homedir } from "node:os";
import { join } from "node:path";
import { answersText, parseCliInput, type ApprovalRecord, type ModelInfo, type ProviderId, type SessionEvent, type TaskNode, type TeamQuestion, type TurnSummary, type UsageReading } from "@kynro/protocol";
import type { ProbeResult } from "@kynro/adapters";
import { agentStatus, approvalPicker, connectionPicker, sessionPicker, welcomeLines } from "./navigation.js";
import type { CommandResult, KynroCli } from "../app.js";
import { renderApprovalCard, renderDiff, renderTurnFooter } from "../render.js";
import { AgentBar } from "./agent-bar.js";
import { COMMANDS, CommandMenu } from "./command-menu.js";
import { Composer, PromptHistory } from "./composer.js";
import type { InputEvent } from "./keys.js";
import { Picker } from "./picker.js";
import { Screen, type Frame, type ScreenOptions } from "./screen.js";
import { formatDuration, oneLine, providerColor, sanitizeTerminalText, style, truncateVisible, visibleWidth } from "./theme.js";
import {
  addMemberPicker, assigneePicker, changeModelPicker, gitPicker, goalAsk, memberRolePicker, membersPicker, modelPicker, nextStep, planFailedPicker, providerPicker, questionPicker, reviewerPicker, rolesPicker,
  type GuideAction, type GuidePicker, type GuideStep,
} from "./team-guide.js";
import { Transcript } from "./transcript.js";

const USAGE_REFRESH_MS = 5 * 60_000;
const SPINNER_MS = 100;
/** Keys typed before the user could have read a new approval card or menu must not decide it. */
const APPROVAL_GUARD_MS = 600;
const EXIT_CONFIRM_MS = 2000;
const WHEEL_LINES = 3;
/** Commands after which the next step is offered. */
const TEAM_COMMANDS = new Set(["dev", "plan", "tasks", "run", "review", "assign"]);
const plannedGoal = (input: string) => /^\/plan\s+--auto\s+([\s\S]+)/.exec(input)?.[1] ?? null;

type Ask = Extract<GuideAction, { type: "ask" }>;

export interface FullscreenOptions {
  stdin?: ScreenOptions["stdin"];
  stdout?: ScreenOptions["stdout"];
  now?: () => number;
}

/** Full-screen session: scrolling conversation, fixed prompt, and connected agents below it. */
export class FullscreenApp {
  private readonly screen: Screen;
  private readonly transcript = new Transcript();
  private readonly composer: Composer;
  private readonly menu = new CommandMenu();
  private agents = new AgentBar();
  private probes: ProbeResult[] | null = null;
  private probeFailed = false;
  private probeSequence = 0;
  private readonly now: () => number;

  private busy = false;
  private cancelling = false;
  private ready = false;
  private frame = 0;
  private flash: { text: string; until: number } | null = null;
  private exitArmedUntil = 0;
  private approval: { record: ApprovalRecord; shownAt: number } | null = null;
  /** Approvals the user postponed with Esc; still decidable with /approve and /deny. */
  private readonly postponed = new Set<string>();
  /** Menu shown in place of the prompt; `back` holds the menus it was opened from. */
  private picker: { menu: Picker<GuideAction>; shownAt: number; guarded: boolean; back: GuidePicker[] } | null = null;
  /** The prompt is collecting text for this step instead of a request. */
  private ask: Ask | null = null;
  private tasks: TaskNode[] = [];
  private step: GuideStep | null = null;
  /** What the Master asked, and the answers so far. */
  private questions: { list: readonly TeamQuestion[]; answers: readonly string[] } | null = null;
  /** Goal of the current plan, so that a change request can build on it. */
  private goal: string | null = null;
  /** Response text streamed so far in the current turn. */
  private streamed = "";
  private thinkingSince = 0;
  private finish: (() => void) | null = null;

  constructor(
    private readonly cli: KynroCli,
    opts: FullscreenOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.composer = new Composer(new PromptHistory(join(cli.root, ".kynro", "history")));
    this.screen = new Screen({
      ...(opts.stdin ? { stdin: opts.stdin } : {}),
      ...(opts.stdout ? { stdout: opts.stdout } : {}),
      onInput: (event) => this.onInput(event),
      draw: (columns, rows) => this.draw(columns, rows),
    });
  }

  async run(sessionId?: string, provider?: ProviderId): Promise<void> {
    const done = new Promise<void>((resolve) => (this.finish = resolve));
    const quit = () => this.finish?.();
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    for (const signal of signals) process.on(signal, quit);
    const spinner = setInterval(() => {
      if (!this.busy && this.ready && !this.flash) return;
      this.frame++;
      if (this.flash && this.flash.until < this.now()) this.flash = null;
      this.screen.update();
    }, SPINNER_MS);
    const usageTimer = setInterval(() => this.refreshUsage(this.agents.connected), USAGE_REFRESH_MS);

    this.cli.useExternalRenderer((event) => this.onEvent(event));
    this.screen.enter();
    try {
      await this.cli.openSession(sessionId, provider);
      this.showSession();
      this.ready = true;
      this.screen.update();
      await done;
    } finally {
      clearInterval(spinner);
      clearInterval(usageTimer);
      this.screen.leave();
      for (const signal of signals) process.off(signal, quit);
      const id = this.ready ? this.cli.sessionId : null;
      await this.cli.close();
      if (id) process.stdout.write(`Resume this session: kynro --session ${id}\n`);
    }
  }

  // ---- Session content -------------------------------------------------------------------

  private showSession(): void {
    const snap = this.cli.snapshot;
    this.transcript.clear();
    this.postponed.clear();
    this.approval = null;
    this.picker = null;
    this.ask = null;
    this.goal = null;
    this.questions = null;
    this.tasks = [];
    this.step = null;
    this.agents = new AgentBar();
    this.probes = null;
    this.probeFailed = false;
    void this.refreshStep().then(() => this.screen.update(), () => {});
    const { history } = this.cli;
    for (const turn of history) {
      this.transcript.add("user", turn.promptSummary);
      const text = turn.summary?.responseText || turn.responseSummary;
      if (text) this.transcript.add("assistant", text, { label: turn.masterProvider });
      if (turn.summary) this.addFooter(turn.summary);
      else this.transcript.add("notice", `Turn ended as ${turn.status}`);
    }
    if (!history.length && snap?.team.length) {
      this.transcript.add("notice", "Team ready. Describe a goal or use /tasks to continue.");
    }
    if (history.length > 0) {
      this.transcript.add("notice", `Resumed ${snap?.sessionId}. Long prompts and responses above are excerpts.`);
    }
    this.cli.onProgress = (text) => {
      this.transcript.add("styled", text);
      this.screen.update();
    };
    this.nextApproval();
    void this.checkAgents();
  }

  private async checkAgents(refresh = false): Promise<void> {
    const sequence = ++this.probeSequence;
    this.agents.setChecking(true);
    try {
      const probes = await this.cli.providers(refresh);
      if (sequence !== this.probeSequence) return;
      this.probes = probes;
      this.probeFailed = false;
    } catch {
      if (sequence !== this.probeSequence) return;
      this.probeFailed = true;
      this.probes = null;
    } finally {
      if (sequence === this.probeSequence) {
        this.agents.setChecking(false);
        this.screen.update();
      }
    }
  }

  private get needsSetup(): boolean {
    const snap = this.cli.snapshot;
    if (!snap || !this.probes) {
      return this.probeFailed && !this.agents.connected.includes(snap?.masterProvider ?? "");
    }
    const current = this.probes.find((p) => p.provider === snap.masterProvider);
    return !current || agentStatus(current, snap) !== "ready";
  }

  private async connect(refresh = false): Promise<void> {
    if (refresh || !this.probes) {
      const checked = await this.load("Checking agents…", () => this.checkAgents(refresh));
      if (checked === null) return;
    }
    const snap = this.cli.snapshot;
    if (snap && this.probes) this.open(connectionPicker(this.probes, snap));
    else this.transcript.add("error", "Could not check agents. Run /doctor to diagnose the connection.");
  }

  private async openApprovals(): Promise<void> {
    const snap = await this.load("Checking pending actions…", () => this.cli.refreshSnapshot());
    if (!snap) return;
    const pending = snap.pendingApprovals;
    if (!pending.length) {
      this.approval = null;
      this.transcript.add("notice", "No pending approvals.");
    } else {
      if (this.approval) this.postponed.add(this.approval.record.id);
      this.approval = null;
      this.open(approvalPicker(pending));
    }
    this.screen.update();
  }

  private addFooter(summary: TurnSummary): void {
    this.transcript.add("styled", "", {
      view: (width) => renderTurnFooter(summary, { styled: true, columns: width }),
    });
  }

  private onEvent(event: SessionEvent): void {
    const p = event.payload;
    switch (event.type) {
      case "turn.started":
        this.streamed = "";
        this.thinkingSince = 0;
        break;
      case "turn.thinking":
        this.thinkingSince ||= this.now();
        break;
      case "turn.delta":
        this.endThinking();
        this.streamed += String(p.text ?? "");
        this.transcript.append("assistant", String(p.text ?? ""), event.actor);
        break;
      case "turn.progress":
        this.endThinking();
        this.showTool(String(p.tool ?? "step"), String(p.status ?? ""), oneLine(String(p.detail ?? "")));
        break;
      case "agent.started":
        this.transcript.add("tool", `▸ ${event.actor} ${oneLine([p.phase, p.taskId, p.detail].filter(Boolean).join(" · "))}`);
        break;
      case "agent.completed":
        this.transcript.add("tool", `✓ ${event.actor} finished ${String(p.phase ?? "")}`);
        break;
      case "agent.failed":
        this.transcript.add("tool", `✗ ${event.actor} ${oneLine(String(p.error ?? "failed"))}`);
        break;
      case "team.progress":
        this.transcript.add("tool", String(p.text ?? ""));
        break;
      case "usage.updated":
        if (p.reading) {
          this.agents.update(p.reading as UsageReading, typeof p.connected === "boolean" ? p.connected : undefined);
        }
        break;
    }
    this.screen.update();
  }

  private endThinking(): void {
    if (!this.thinkingSince) return;
    this.transcript.add("tool", `✦ Thought for ${formatDuration(this.now() - this.thinkingSince)}`);
    this.thinkingSince = 0;
  }

  private showTool(tool: string, status: string, detail: string): void {
    const label = `${tool}${detail ? ` ${detail}` : ""}`;
    const mark = /fail|error|denied/i.test(status) ? "✗" : /complete|success|done/i.test(status) ? "✓" : "▸";
    const last = this.transcript.last;
    if (last?.kind === "tool" && last.text === `▸ ${label}`) this.transcript.replaceLast(`${mark} ${label}`);
    else this.transcript.add("tool", `${mark} ${label}`);
  }

  /** Adds the final response unless streaming already showed it. */
  private settleResponse(summary: TurnSummary): void {
    const squash = (s: string) => sanitizeTerminalText(s).replace(/\s+/g, "");
    const final = squash(summary.responseText);
    if (!final || squash(this.streamed).includes(final)) return;
    const last = this.transcript.last;
    if (last?.kind === "assistant" && this.streamed && final.includes(squash(this.streamed))) {
      this.transcript.replaceLast(summary.responseText);
    } else {
      this.transcript.add("assistant", summary.responseText, { label: summary.masterProvider });
    }
  }

  // ---- Commands --------------------------------------------------------------------------

  /** Runs what the user typed, opening a menu for commands that are missing their arguments. */
  private async dispatch(input: string): Promise<unknown> {
    const { ask } = this;
    this.ask = null;
    if (ask && !input.startsWith("/")) return this.perform(ask.then(input));

    const command = parseCliInput(input);
    const team = this.cli.snapshot?.team ?? [];
    switch (command.kind) {
      case "connect":
        if (!command.provider) return this.connect(true);
        break;
      case "resume":
        if (!command.sessionId) {
          const sessions = this.cli.savedSessions();
          if (sessions.length) this.open(sessionPicker(sessions));
          else this.notify("No previous sessions. Type a request to start.");
          return;
        }
        break;
      case "approve":
      case "deny":
        if (!command.approvalId) return this.openApprovals();
        break;
      case "approvals":
        return this.openApprovals();
      case "model":
        if (!command.target) return this.openProviders();
        break;
      case "dev":
        if (command.args.length === 0) return this.openTeam();
        break;
      case "team":
        if (command.args.length === 0) {
          if (team.length === 0) return this.openTeam();
          return this.open(membersPicker(team, await this.cli.roles()));
        }
        if (command.args[0] === "model" && command.args.length === 2) {
          const member = team.find((m) => m.instanceId === command.args[1]);
          if (member) return this.perform({ type: "changeModel", member });
        }
        break;
      case "role":
        if (command.args.length === 0) return this.open(rolesPicker(await this.cli.roles()));
        break;
      case "plan":
        if (command.args.length === 0) return team.length > 0 ? this.perform(goalAsk()) : this.openTeam();
        break;
      case "run":
        if (command.args.length === 0) return this.guide();
        break;
      case "review":
      case "assign": {
        const member = command.kind === "review" ? command.reviewerId : command.instanceId;
        if (member) break;
        await this.refreshStep();
        const task = this.tasks.find((t) => t.id === command.taskId);
        if (!task) return this.guide();
        this.open((command.kind === "review" ? reviewerPicker : assigneePicker)(task, team));
        return;
      }
    }
    return this.submit([input]);
  }

  /** Runs commands in order. Stops at the first failure unless `keepGoing` is set. Returns whether all went well. */
  private async submit(inputs: readonly string[], opts: { keepGoing?: boolean } = {}): Promise<boolean> {
    this.busy = true;
    this.cancelling = false;
    this.picker = null;
    let exit = false;
    let ok = true;
    let result: Partial<CommandResult> = {};
    let input = "";
    for (input of inputs) {
      ({ exit, ok, result } = await this.execute(input));
      if (ok || result.outcome) this.goal = result.goal ?? plannedGoal(input) ?? this.goal;
      if (exit || this.cancelling || (!ok && !opts.keepGoing)) break;
    }
    const cancelled = this.cancelling;
    this.busy = false;
    this.cancelling = false;
    this.thinkingSince = 0;
    this.cli.live.finishCommand();
    if (exit) {
      this.finish?.();
      return false;
    }
    await this.cli.refreshSnapshot().catch(() => null);
    this.nextApproval();
    this.refreshUsage(this.agents.connected);

    const last = parseCliInput(input);
    if (last.kind === "connect" || last.kind === "doctor" || last.kind === "model") {
      void this.checkAgents(last.kind === "model" && ok && this.needsSetup);
    }
    const toMaster = last.kind === "prompt" && (this.cli.snapshot?.team.length ?? 0) > 0;
    const { questions, outcome } = result;
    if (TEAM_COMMANDS.has(last.kind) || toMaster || outcome) {
      const goal = result.goal ?? plannedGoal(input);
      const confirmPlan = this.cli.snapshot?.confirmPlan ?? false;
      // Questions stay open until the Master has read a message, so a failure or an interrupt loses no answers.
      if (goal || (toMaster && ok)) this.questions = questions ? { list: questions, answers: [] } : null;
      // After an answer or a report, the user goes on by typing. A menu would be in the way.
      const settled = outcome === "completed" || (toMaster && !result.goal && !questions);
      if (cancelled || settled) await this.refreshStep().catch(() => {});
      else if (result.needsGit) this.offer(gitPicker(goal, confirmPlan));
      else if (goal && !ok && !outcome) this.offer(planFailedPicker(goal, confirmPlan));
      else await this.guide(true).catch(() => {});
    }
    this.screen.update();
    return ok && !cancelled;
  }

  private async execute(input: string): Promise<{ ok: boolean; exit: boolean; result: Partial<CommandResult> }> {
    const sessionBefore = this.cli.sessionId;
    this.streamed = "";
    this.transcript.add("user", input);
    this.transcript.toBottom();
    let exit = false;
    let ok = true;
    let result: Partial<CommandResult> = {};
    try {
      result = await this.cli.executeInput(input, this.contentWidth());
      exit = result.shouldExit ?? false;
      ok = !result.output?.startsWith("[ERR]") && !result.failed;
      if (this.cli.sessionId !== sessionBefore) {
        this.showSession();
        return { ok, exit, result };
      }
      if (result.summary) {
        this.settleResponse(result.summary);
        this.addFooter(result.summary);
      } else if (result.output) {
        this.transcript.add("styled", result.output);
        if (this.cancelling) this.transcript.add("notice", "Interrupted.");
      }
    } catch (error) {
      ok = false;
      if (this.cancelling) this.transcript.add("notice", "Interrupted.");
      else {
        const message = (error as Error).message;
        this.transcript.add("error", message);
        if (/login|authentication|not signed in|unavailable|not found on PATH/i.test(message)) {
          this.transcript.add("notice", "Use /connect to set up an agent or /model to switch.");
        } else if (input.startsWith("/resume")) {
          this.transcript.add("notice", "Use /resume to choose a saved session.");
        }
      }
    }
    return { ok, exit, result };
  }

  // ---- Menus -----------------------------------------------------------------------------

  private async refreshStep(): Promise<void> {
    this.tasks = await this.cli.tasks();
    const { questions } = this;
    this.step = questions
      ? {
          hint: questions.list.length === 1 ? "answer the question" : `answer ${questions.list.length} questions`,
          command: "",
          picker: questionPicker(questions.list, questions.answers),
        }
      : nextStep(this.cli.snapshot?.team ?? [], this.tasks, this.goal);
  }

  /** Offers the next team step. `automatic` is set when the user did not ask for it. */
  private async guide(automatic = false): Promise<void> {
    await this.refreshStep();
    if (!this.step) {
      if (!automatic) await this.openTeam();
    } else if (this.step.picker) {
      if (automatic) this.offer(this.step.picker);
      else this.open(this.step.picker);
    } else if (!automatic || !this.composer.text) {
      await this.perform(goalAsk());
    }
    this.screen.update();
  }

  /** Opens a menu nobody asked for, unless that would take the keyboard from a draft. */
  private offer(spec: GuidePicker): void {
    if (!this.composer.text && !this.approval) this.open(spec, [], true);
  }

  private open(spec: GuidePicker, back: GuidePicker[] = [], guarded = false): void {
    this.ask = null;
    this.flash = null;
    this.picker = { menu: new Picker(spec), shownAt: this.now(), guarded, back };
    this.transcript.toBottom();
    this.screen.update();
  }

  /** Shows progress while a menu's contents load. Returns null after a failure or an interrupt. */
  private async load<T>(label: string, work: () => Promise<T>): Promise<T | null> {
    this.busy = true;
    this.cancelling = false;
    this.cli.live.startCommand(label);
    this.screen.update();
    try {
      const result = await work();
      return this.cancelling ? null : result;
    } catch (error) {
      this.transcript.add("error", (error as Error).message);
      return null;
    } finally {
      this.busy = false;
      this.cancelling = false;
      this.cli.live.finishCommand();
      this.screen.update();
    }
  }

  private async openTeam(): Promise<void> {
    const probes = await this.load("Checking available agents…", () => this.cli.providers());
    const snap = this.cli.snapshot;
    if (probes && snap) {
      this.probes = probes;
      this.probeFailed = false;
      if (this.needsSetup) {
        this.transcript.add("notice", "Choose the agent that will lead the team, then use /dev to pick its members.");
        this.open(connectionPicker(probes, snap));
      } else await this.perform({ type: "addMember", team: [] });
    }
  }

  private async openProviders(): Promise<void> {
    const probes = await this.load("Checking available agents…", () => this.cli.providers());
    const snap = this.cli.snapshot;
    if (probes && snap) {
      this.probes = probes;
      this.probeFailed = false;
      this.open(this.needsSetup ? connectionPicker(probes, snap) : providerPicker(probes, snap));
    }
  }

  private async openModels(provider: string, back: GuidePicker[]): Promise<void> {
    const models = await this.load(`Loading ${provider} models…`, () => this.cli.models(provider));
    const snap = this.cli.snapshot;
    if (!models || !snap) return;
    const unreviewed = this.tasks.filter((t) => t.status === "reported" || t.status === "in_review").length;
    this.open(modelPicker(provider, models, snap, unreviewed), back);
  }

  /** The models of several agents. One that cannot list its models must not hide the others; its default still works. */
  private async catalog(providers: readonly string[]): Promise<Map<string, ModelInfo[]> | null> {
    return this.load("Loading models…", async () => new Map(await Promise.all(
      providers.map(async (p) => [p, await this.cli.models(p).catch(() => [])] as const),
    )));
  }

  private async showDiffs(taskIds: string[]): Promise<void> {
    for (const id of taskIds) {
      const { diff } = await this.cli.taskDetail(id);
      this.transcript.add("notice", diff ? `Changes in ${id}` : `${id} has no changes to show`);
      if (diff) this.transcript.add("styled", renderDiff(diff));
    }
  }

  /** Carries out a menu choice. `back` is the path of menus that led to it. */
  private async perform(action: GuideAction, back: GuidePicker[] = []): Promise<void> {
    switch (action.type) {
      case "commands":
        if (await this.submit(action.commands, { keepGoing: action.keepGoing ?? false }) && action.then) {
          return this.perform(action.then, back);
        }
        return;
      case "ask":
        this.ask = action;
        if (action.initial) this.composer.setText(action.initial);
        return;
      case "answer": {
        const { questions, answers } = action;
        if (answers.length === questions.length) return void (await this.submit([answersText(questions, answers)]));
        this.questions = { list: questions, answers };
        return this.open(questionPicker(questions, answers), answers.map((_, i) => questionPicker(questions, answers.slice(0, i))));
      }
      case "pick":
        return this.open(action.picker, back);
      case "diff":
        await this.showDiffs(action.taskIds);
        return this.guide();
      case "team":
        return this.openTeam();
      case "addMember": {
        const { probes } = this;
        const snap = this.cli.snapshot;
        if (!probes || !snap) return this.openTeam();
        const models = await this.catalog(probes.filter((p) => agentStatus(p, snap) === "ready").map((p) => p.provider));
        if (models) this.open(addMemberPicker(action.team, probes, snap, models), back);
        else if (back.length > 0) this.open(back.at(-1)!, back.slice(0, -1));
        return;
      }
      case "memberRole": {
        const { team, member } = action;
        const probe = this.probes?.find((p) => p.provider === member.provider);
        const plans = probe?.capabilities.canReadProject !== false;
        return this.open(memberRolePicker(team, member, await this.cli.roles(), plans), back);
      }
      case "changeModel": {
        const { member } = action;
        const models = await this.catalog([member.provider]);
        if (models) this.open(changeModelPicker(member, models.get(member.provider)!), back);
        else if (back.length > 0) this.open(back.at(-1)!, back.slice(0, -1));
        return;
      }
      case "provider":
        return this.openModels(action.provider, back);
      case "inspect": {
        const record = this.cli.snapshot?.pendingApprovals.find((a) => a.id === action.id);
        if (record) this.showApproval(record);
        else this.notify("This request is no longer pending.");
        return;
      }
      case "recheck":
        return this.connect(true);
      case "setup": {
        const p = action.probe;
        const install = !p.binaryFound ? `Install the official ${p.provider} CLI on PATH first. ` : "";
        const failed = p.binaryFound && p.loginStatus !== "unauthenticated";
        const guidance = failed ? p.issues[0] ?? "Agent check failed. Run diagnostics for details." : p.connectHint;
        this.transcript.add("notice", install + guidance);
        this.open({
          title: `Set up ${p.provider} in another terminal`,
          escLabel: "back",
          options: [
            { label: "Check again", value: { type: "recheck" } },
            { label: "Run diagnostics", value: { type: "commands", commands: ["/doctor"] } },
          ],
        }, back);
        return;
      }
      case "close":
        return;
    }
  }

  private onPickerInput(event: InputEvent): void {
    const { menu, back, shownAt, guarded } = this.picker!;
    const result = menu.onInput(event);
    switch (result.type) {
      case "none":
        return;
      case "blocked":
        return this.notify(result.reason);
      case "closed": {
        const previous = back.at(-1);
        if (previous) this.open(previous, back.slice(0, -1));
        else this.picker = null;
        return;
      }
      case "typed":
        this.picker = null;
        this.composer.insert(result.text);
        return;
      case "picked":
        if (guarded && this.now() - shownAt < APPROVAL_GUARD_MS) return;
        this.picker = null;
        void this.perform(result.value, [...back, menu.spec]).catch((error: Error) => {
          this.transcript.add("error", error.message);
          this.screen.update();
        });
    }
  }

  private refreshUsage(providers: string[]): void {
    void this.cli.refreshUsage(providers).catch(() => {});
  }

  private interrupt(): void {
    if (this.cancelling) return;
    this.cancelling = true;
    void this.cli.cancelActive().catch((error: Error) => {
      this.cancelling = false;
      this.notify(`Could not interrupt: ${error.message}`);
    });
  }

  private nextApproval(): void {
    const record = this.cli.snapshot?.pendingApprovals.find((a) => !this.postponed.has(a.id));
    if (!record) {
      this.approval = null;
      return;
    }
    if (this.approval?.record.id === record.id) return;
    this.showApproval(record);
  }

  private showApproval(record: ApprovalRecord): void {
    this.postponed.delete(record.id);
    this.flash = null;
    this.approval = { record, shownAt: this.now() };
    // The full command goes into the conversation, where it wraps and scrolls.
    this.transcript.add("styled", "", {
      view: (width) => renderApprovalCard(record, { styled: true, columns: width, interactive: true }),
    });
    this.transcript.toBottom();
  }

  private decide(approve: boolean): void {
    const { record } = this.approval!;
    // A failed decision leaves it pending; do not show the same card in a loop.
    this.postponed.add(record.id);
    this.approval = null;
    void this.submit([`/${approve ? "approve" : "deny"} ${record.id}`]);
  }

  // ---- Input -----------------------------------------------------------------------------

  /** An approval always comes first, and running work owns the screen. */
  private get pickerActive(): boolean {
    return this.picker !== null && !this.busy && !this.approval;
  }

  private onInput(event: InputEvent): void {
    if (event.type !== "wheel") this.flash = null;
    if (event.type === "wheel") {
      this.transcript.scroll(event.direction === "up" ? WHEEL_LINES : -WHEEL_LINES);
      return;
    }
    if (this.pickerActive && !(event.type === "key" && (event.ctrl ? !["n", "p"].includes(event.name) : /^page/.test(event.name)))) {
      this.onPickerInput(event);
      this.updateMenu();
      return;
    }
    if (event.type === "text") {
      if (this.approval && !this.busy && !this.composer.text) {
        const key = event.text.toLowerCase();
        if (key === "y" || key === "n") {
          if (this.transcript.following && this.now() - this.approval.shownAt >= APPROVAL_GUARD_MS) this.decide(key === "y");
          return;
        }
      }
      this.composer.insert(event.text);
    } else if (event.type === "paste") {
      this.composer.insert(event.text);
    } else {
      this.onKey(event);
    }
    this.updateMenu();
  }

  private updateMenu(): void {
    this.menu.update(this.composer.text, !this.composer.browsingHistory && !this.pickerActive, {
      needsSetup: this.needsSetup,
      pending: Boolean(this.cli.snapshot?.pendingApprovals.length),
      team: Boolean(this.cli.snapshot?.team.length),
      tasks: this.tasks.length > 0,
    });
  }

  private onKey(key: Extract<InputEvent, { type: "key" }>): void {
    const { composer, menu, transcript } = this;
    if (key.ctrl) {
      switch (key.name) {
        case "c": return this.onCtrlC();
        case "d": return composer.text ? composer.delete() : this.finish?.();
        case "l": return this.screen.redraw();
        case "z": return this.screen.suspend();
        case "a": return composer.home();
        case "e": return composer.end();
        case "u": return composer.deleteToLineStart();
        case "k": return composer.deleteToLineEnd();
        case "w": return composer.deleteWord();
        case "b": return composer.left();
        case "f": return composer.right();
        case "p": return composer.up();
        case "n": return composer.down();
        case "left": return composer.wordLeft();
        case "right": return composer.wordRight();
        case "home": return transcript.scroll(Number.MAX_SAFE_INTEGER);
        case "end": return transcript.toBottom();
        default: return;
      }
    }
    if (key.alt) {
      if (key.name === "backspace") composer.deleteWord();
      else if (key.name === "b" || key.name === "left") composer.wordLeft();
      else if (key.name === "f" || key.name === "right") composer.wordRight();
      return;
    }
    switch (key.name) {
      case "enter": return this.onEnter();
      case "newline": return composer.insert("\n");
      case "backspace": return composer.backspace();
      case "delete": return composer.delete();
      case "left": return composer.left();
      case "right": return composer.right();
      case "home": return composer.home();
      case "end": return composer.end();
      case "pageup": return transcript.page(1);
      case "pagedown": return transcript.page(-1);
      case "up": return menu.isOpen ? menu.move(-1) : composer.up();
      case "down": return menu.isOpen ? menu.move(1) : composer.down();
      case "tab":
        if (menu.selected) this.complete();
        return;
      case "escape": return this.onEscape();
    }
  }

  private complete(): void {
    const command = this.menu.selected!;
    this.composer.setText(command.args ? `${command.name} ` : command.name);
  }

  private onEscape(): void {
    if (this.menu.isOpen) this.menu.dismiss();
    else if (!this.busy && !this.transcript.following) this.transcript.toBottom();
    else if (this.ask && !this.busy) {
      if (this.ask.initial === this.composer.text) this.composer.setText("");
      this.ask = null;
    }
    else if (this.busy) this.interrupt();
    else if (this.approval) {
      this.postponed.add(this.approval.record.id);
      this.notify("Postponed. Use /approvals to decide later.");
      this.approval = null;
      this.nextApproval();
    } else this.transcript.toBottom();
  }

  private onCtrlC(): void {
    if (this.busy && !this.cancelling) {
      this.interrupt();
      return;
    }
    if (this.pickerActive) {
      this.picker = null;
      return;
    }
    if (!this.busy && this.composer.text) {
      this.composer.setText("");
      return;
    }
    if (this.exitArmedUntil > this.now()) {
      this.finish?.();
      return;
    }
    this.exitArmedUntil = this.now() + EXIT_CONFIRM_MS;
    this.notify("Press Ctrl+C again to exit");
  }

  private onEnter(): void {
    if (!this.ready || this.busy) {
      if (this.composer.text) this.notify(this.busy ? "Still working. Esc interrupts. Draft kept." : "Starting…");
      return;
    }
    const command = this.menu.selected;
    if (command && command.name !== this.composer.text.toLowerCase()) {
      this.complete();
      // Required arguments and lifecycle commands always need deliberate input.
      if (command.args.startsWith("<") || ["/background", "/stop", "/quit"].includes(command.name)) return;
    }
    const draft = this.composer.text;
    if (!this.ask && !this.approval && !draft.trimStart().startsWith("/")) {
      if (this.needsSetup) {
        void this.connect();
        return;
      }
      if (draft.trim() && !this.probes && !this.agents.connected.includes(this.cli.snapshot?.masterProvider ?? "")) {
        // Enter may arrive before the first probe. Never send a draft edited during the wait.
        void this.load("Checking agents…", () => this.checkAgents()).then((checked) => {
          if (checked === null || draft !== this.composer.text) return;
          if (this.probeFailed) this.notify("Check failed. Use /doctor to retry.");
          else this.onEnter();
        });
        return;
      }
    }
    const input = this.composer.submit();
    if (input) {
      void this.dispatch(input).catch((error: Error) => {
        this.transcript.add("error", error.message);
        this.screen.update();
      });
    }
  }

  private notify(text: string): void {
    this.flash = { text, until: this.now() + EXIT_CONFIRM_MS };
  }

  // ---- Layout ----------------------------------------------------------------------------

  private contentWidth(): number {
    return Math.max(10, this.screen.columns - 2);
  }

  private draw(columns: number, height: number): Frame {
    const width = Math.max(10, columns - 2);
    const pad = (line: string) => ` ${truncateVisible(line, width)}`;

    const prompt = this.composer.render(width - 6, Math.max(1, Math.min(6, height - 7)));
    const picker = this.pickerActive ? this.picker!.menu : null;
    // Give a pending command the full viewport. Typing brings the editor back.
    const deciding = this.approval && !this.busy && !this.composer.text;
    const box = picker
      ? picker.render(width, Math.max(5, Math.min(14, height - 6)))
      : deciding ? [] : this.promptBox(prompt.rows, width);

    let free = height - box.length - 1; // the hint row is always shown
    const snap = this.cli.snapshot;
    const bar = this.probeFailed && !this.agents.connected.length
      ? [style.warn("Agent check failed · /doctor")]
      : this.agents.render(width, Math.max(1, Math.min(4, free - 5)), snap?.masterProvider ?? null);
    const shownBar = !picker && !this.approval && free - bar.length >= 2 ? bar : [];
    free -= shownBar.length;
    const header = free >= 4 ? [this.header(width)] : [];
    free -= header.length;

    const menu = this.menu.isOpen && !picker ? this.menu.render(width, Math.max(1, Math.min(8, free - 2))) : [];
    free -= menu.length;
    let status: string[] = [];
    if (this.approval && !this.busy) status = [this.approvalPrompt()];
    else if (!this.ready) status = [style.muted("Starting session…")];
    else if (this.busy) status = this.statusLines(width);
    else if (this.ask) status = [`${style.accent("◆")} ${style.bold(this.ask.title)}`];
    else if (!picker && !menu.length && this.composer.text.startsWith("/")) {
      const name = this.composer.text.split(/\s/)[0]!.toLowerCase();
      const command = COMMANDS.find((c) => c.name === name);
      if (command?.args) status = [style.muted(`${command.name} ${command.args}`)];
    }
    status = status.slice(0, Math.max(1, Math.floor(free / 3)));
    free -= status.length;
    const shownTeam = this.busy ? this.cli.live.teamLines(width, this.frame, Math.max(0, free - 3)) : [];
    free -= shownTeam.length;

    const view = this.transcript.viewport(width, Math.max(0, free));
    if (!this.transcript.last && snap && this.ready && !picker && !this.menu.isOpen && !this.busy && !snap.team.length && free > 0) {
      view.push(...welcomeLines(snap, this.probes, this.probeFailed && this.needsSetup, width, free));
    }
    const top = [...header, ...view, ...Array.from({ length: Math.max(0, free - view.length) }, () => "")];
    const above = [...top, ...shownTeam, ...status, ...menu];
    const rows = [...above, ...box, ...shownBar, this.hints(width)].map(pad);
    if (picker || deciding) return { rows, cursor: null };
    return { rows, cursor: { row: above.length + 1 + prompt.row, col: 1 + 4 + prompt.col } };
  }

  private statusLines(width: number): string[] {
    const hint = this.cancelling ? " · interrupting…" : "";
    const lines = this.cli.live.statusLines(width, hint, this.frame);
    return lines.length > 0 ? lines : [style.muted(`Working…${hint}`)];
  }

  private approvalPrompt(): string {
    const { record } = this.approval!;
    const command = oneLine([record.command, ...record.args].join(" ")) || record.actionKind;
    return `${style.warn("⚠ Approval required")}  ${style.bold(command)}`;
  }

  private header(width: number): string {
    const snap = this.cli.snapshot;
    if (!snap) return style.brand(style.bold("◆ KYNRO"));
    const master = `${snap.masterProvider ?? "no master"}${snap.masterModel ? `/${snap.masterModel}` : ""}`;
    const home = homedir();
    const root = snap.projectRoot.startsWith(`${home}/`) ? `~${snap.projectRoot.slice(home.length)}` : snap.projectRoot;
    const title = `${style.brand(style.bold("◆ KYNRO"))}  ${providerColor(snap.masterProvider ?? "")(master)}`;
    const mode = snap.team.length ? `Team of ${snap.team.length}` : "Solo";
    const right = style.muted(snap.mode === "background" ? `Background · ${mode}` : mode);
    const room = width - visibleWidth(right) - 2;
    const path = visibleWidth(title) + visibleWidth(root) + 2 <= room ? root : root.split("/").at(-1) || root;
    const left = truncateVisible(`${title}  ${style.muted(oneLine(path))}`, room);
    return left + " ".repeat(Math.max(2, width - visibleWidth(left) - visibleWidth(right))) + right;
  }

  private promptBox(rows: readonly string[], width: number): string[] {
    const tone = this.approval && !this.busy ? style.warn : style.border;
    const inner = width - 4;
    const line = "─".repeat(Math.max(0, width - 2));
    const body = rows.map((text, i) => {
      const empty = !this.composer.text;
      const shown = empty ? style.muted(truncateVisible(this.placeholder(), inner - 2)) : text;
      const padding = " ".repeat(Math.max(0, inner - 2 - visibleWidth(shown)));
      return `${tone("│")} ${i === 0 ? style.brand("›") : " "} ${shown}${padding} ${tone("│")}`;
    });
    return [tone(`╭${line}╮`), ...body, tone(`╰${line}╯`)];
  }

  private placeholder(): string {
    if (this.ask && !this.busy) return this.ask.placeholder;
    if (this.busy) return "Draft your next request";
    return this.needsSetup ? "Enter to set up an agent" : "Describe a task, or type / for commands";
  }

  private hints(width: number): string {
    if (this.flash) return style.warn(this.flash.text);
    if (this.pickerActive) return style.muted(this.picker!.menu.hints(width));
    if (this.menu.isOpen) return style.muted(width < 44
      ? "↑↓ move  enter pick  tab fill  esc end"
      : width < 60 ? "↑↓ move · enter pick · tab fill · esc close"
      : "↑↓ navigate · enter select · tab complete · esc close");
    if (this.busy) return style.muted(this.cancelling ? "Interrupting…" : "esc to interrupt · pgup/pgdn scroll");
    if (!this.ready) return "";
    if (!this.transcript.following) {
      return style.accent(`${this.transcript.hasUnseen ? "↓ new output" : "scrolled up"} · esc to return`);
    }
    if (this.approval) return style.warn(this.composer.text
      ? "esc later · ctrl+c clear draft"
      : width >= 47 ? "y allow once · n deny · esc later · pgup scroll" : "y allow once · n deny · esc later");
    if (this.ask) return style.muted("enter continue · esc cancel");
    const pending = this.cli.snapshot?.pendingApprovals.length ?? 0;
    const parts = [
      ...(pending ? [style.warn(`${pending} pending · /approvals`)] : []),
      ...(this.step?.hint ? [style.accent(`next: ${this.step.hint}${this.step.picker ? " · /tasks" : ""}`)] : []),
      ...[this.needsSetup && !this.composer.text.startsWith("/") ? "enter setup" : "enter send",
        "/ commands", "ctrl+j newline", "pgup/pgdn scroll", "ctrl+c exit"].map((h) => style.muted(h)),
    ];
    let row = "";
    for (const part of parts) {
      const next = row ? `${row}${style.muted(" · ")}${part}` : part;
      if (visibleWidth(next) > width) break;
      row = next;
    }
    return row;
  }
}
