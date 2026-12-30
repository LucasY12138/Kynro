import { homedir } from "node:os";
import { join } from "node:path";
import type { ApprovalRecord, ProviderId, SessionEvent, TurnSummary, UsageReading } from "@kynro/protocol";
import type { KynroCli } from "../app.js";
import { renderApprovalCard, renderTurnFooter } from "../render.js";
import { AgentBar } from "./agent-bar.js";
import { CommandMenu } from "./command-menu.js";
import { Composer, PromptHistory } from "./composer.js";
import type { InputEvent } from "./keys.js";
import { Screen, type Frame, type ScreenOptions } from "./screen.js";
import { formatDuration, oneLine, providerColor, sanitizeTerminalText, style, truncateVisible, visibleWidth } from "./theme.js";
import { Transcript } from "./transcript.js";

const USAGE_REFRESH_MS = 5 * 60_000;
const SPINNER_MS = 100;
/** Keys typed before the user could have read a new approval card must not decide it. */
const APPROVAL_GUARD_MS = 600;
const EXIT_CONFIRM_MS = 2000;
const WHEEL_LINES = 3;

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
  private readonly agents = new AgentBar();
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
    const { history } = this.cli;
    if (history.length === 0) {
      this.transcript.add(
        "notice",
        "New session. Type a request, / for commands, or /dev codex:planner agy:reviewer to start a team.",
      );
    }
    for (const turn of history) {
      this.transcript.add("user", turn.promptSummary);
      const text = turn.summary?.responseText || turn.responseSummary;
      if (text) this.transcript.add("assistant", text, { label: turn.masterProvider });
      if (turn.summary) this.addFooter(turn.summary);
      else this.transcript.add("notice", `Turn ended as ${turn.status}`);
    }
    if (history.length > 0) {
      this.transcript.add("notice", `Resumed ${snap?.sessionId}. Long prompts and responses above are excerpts.`);
    }
    this.nextApproval();
    this.agents.setChecking(true);
    void this.cli
      .checkProviders()
      .catch(() => {})
      .finally(() => {
        this.agents.setChecking(false);
        this.screen.update();
      });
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

  private async submit(input: string): Promise<void> {
    const sessionBefore = this.cli.sessionId;
    this.busy = true;
    this.cancelling = false;
    this.streamed = "";
    this.transcript.add("user", input);
    this.transcript.toBottom();
    let exit = false;
    try {
      const result = await this.cli.executeInput(input, this.contentWidth());
      exit = result.shouldExit ?? false;
      if (this.cli.sessionId !== sessionBefore) this.showSession();
      if (result.summary) {
        this.settleResponse(result.summary);
        this.addFooter(result.summary);
      } else if (result.output) {
        this.transcript.add("styled", result.output);
        if (this.cancelling) this.transcript.add("notice", "Interrupted.");
      }
    } catch (error) {
      if (this.cancelling) this.transcript.add("notice", "Interrupted.");
      else this.transcript.add("error", (error as Error).message);
    }
    this.busy = false;
    this.cancelling = false;
    this.thinkingSince = 0;
    this.cli.live.finishCommand();
    if (exit) {
      this.finish?.();
      return;
    }
    await this.cli.refreshSnapshot().catch(() => null);
    this.nextApproval();
    this.refreshUsage(this.agents.connected);
    this.screen.update();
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
    this.approval = { record, shownAt: this.now() };
    // The full command goes into the conversation, where it wraps and scrolls.
    this.transcript.add("styled", "", {
      view: (width) => renderApprovalCard(record, { styled: true, columns: width }),
    });
    this.transcript.toBottom();
  }

  private decide(approve: boolean): void {
    const { record } = this.approval!;
    // A failed decision leaves it pending; do not show the same card in a loop.
    this.postponed.add(record.id);
    this.approval = null;
    void this.submit(`/${approve ? "approve" : "deny"} ${record.id}`);
  }

  // ---- Input -----------------------------------------------------------------------------

  private onInput(event: InputEvent): void {
    if (event.type === "wheel") {
      this.transcript.scroll(event.direction === "up" ? WHEEL_LINES : -WHEEL_LINES);
      return;
    }
    if (event.type === "text") {
      if (this.approval && !this.busy && !this.composer.text) {
        const key = event.text.toLowerCase();
        if (key === "y" || key === "n") {
          if (this.now() - this.approval.shownAt >= APPROVAL_GUARD_MS) this.decide(key === "y");
          return;
        }
      }
      this.composer.insert(event.text);
    } else if (event.type === "paste") {
      this.composer.insert(event.text);
    } else {
      this.onKey(event);
    }
    this.menu.update(this.composer.text, !this.composer.browsingHistory);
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
    else if (this.busy) this.interrupt();
    else if (this.approval) {
      this.postponed.add(this.approval.record.id);
      this.notify(`Postponed. Decide later with /approve or /deny ${this.approval.record.id}`);
      this.approval = null;
      this.nextApproval();
    } else this.transcript.toBottom();
  }

  private onCtrlC(): void {
    if (this.busy && !this.cancelling) {
      this.interrupt();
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
    const command = this.menu.selected;
    if (command && command.name !== this.composer.text) {
      this.complete();
      if (command.args) return;
    }
    if (!this.ready || this.busy) {
      if (this.composer.text) this.notify(this.busy ? "Still working. Press Esc to interrupt; your draft is kept." : "Starting…");
      return;
    }
    const input = this.composer.submit();
    if (input) void this.submit(input);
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
    const box = this.promptBox(prompt.rows, width);

    let free = height - box.length - 1; // the hint row is always shown
    const bar = this.agents.render(width, Math.max(1, Math.min(4, free - 5)), this.cli.snapshot?.masterProvider ?? null);
    const shownBar = free - bar.length >= 2 ? bar : [];
    free -= shownBar.length;
    const header = free >= 4 ? [this.header(width)] : [];
    free -= header.length;

    const menu = this.menu.isOpen ? this.menu.render(width, Math.max(1, Math.min(8, free - 2))) : [];
    free -= menu.length;
    let status: string[] = [];
    if (this.approval && !this.busy) status = [this.approvalPrompt()];
    else if (!this.ready) status = [style.muted("Starting session…")];
    else if (this.busy) status = this.statusLines(width);
    status = status.slice(0, Math.max(1, Math.floor(free / 3)));
    free -= status.length;
    const team = this.cli.live.teamLines(width, this.frame);
    const shownTeam = this.busy && team.length > 0 && free - team.length >= 5 ? team : [];
    free -= shownTeam.length;

    const view = this.transcript.viewport(width, Math.max(0, free));
    const top = [...header, ...view, ...Array.from({ length: Math.max(0, free - view.length) }, () => "")];
    const above = [...top, ...shownTeam, ...status, ...menu];
    const rows = [...above, ...box, ...shownBar, this.hints(width)].map(pad);
    return { rows, cursor: { row: above.length + 1 + prompt.row, col: 1 + 4 + prompt.col } };
  }

  private statusLines(width: number): string[] {
    const hint = this.cancelling ? " · interrupting…" : " · esc to interrupt";
    const lines = this.cli.live.statusLines(width, hint, this.frame);
    return lines.length > 0 ? lines : [style.muted(`Working…${hint}`)];
  }

  private approvalPrompt(): string {
    const { record } = this.approval!;
    const command = oneLine([record.command, ...record.args].join(" ")) || record.actionKind;
    return `${style.warn("⚠ Approval required")}  ${style.bold("y")} allow  ${style.bold("n")} deny  ${style.bold("esc")} later  ${style.muted(command)}`;
  }

  private header(width: number): string {
    const snap = this.cli.snapshot;
    if (!snap) return style.brand(style.bold("◆ KYNRO"));
    const master = `${snap.masterProvider ?? "no master"}${snap.masterModel ? `/${snap.masterModel}` : ""}`;
    const home = homedir();
    const root = snap.projectRoot.startsWith(`${home}/`) ? `~${snap.projectRoot.slice(home.length)}` : snap.projectRoot;
    const left = `${style.brand(style.bold("◆ KYNRO"))}  ${providerColor(snap.masterProvider ?? "")(master)}  ${style.muted(root)}`;
    const right = style.muted(`${snap.mode === "background" ? "background · " : ""}${snap.sessionId}`);
    const gap = width - visibleWidth(left) - visibleWidth(right);
    return gap >= 2 ? left + " ".repeat(gap) + right : left;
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
    if (this.approval && !this.busy) return "y to allow, n to deny";
    return this.busy ? "Draft your next request" : "Describe a task, or type / for commands";
  }

  private hints(width: number): string {
    if (this.flash) return style.warn(this.flash.text);
    const pending = this.cli.snapshot?.pendingApprovals.length ?? 0;
    const parts = [
      ...(this.transcript.hasUnseen ? [style.accent("↓ new output below")] : []),
      ...(!this.transcript.following ? [style.accent(this.busy ? "scrolled up" : "scrolled up · esc to return")] : []),
      ...(pending > 0 ? [style.warn(`${pending} approval${pending === 1 ? "" : "s"} pending`)] : []),
      ...["enter send", "ctrl+j newline", "pgup/pgdn scroll", "ctrl+c exit"].map((h) => style.muted(h)),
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
