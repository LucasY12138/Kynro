import type { SessionEvent, TeamMember } from "@kynro/protocol";
import {
  drawBox,
  formatDuration,
  oneLine,
  columnWidth, padVisibleEnd,
  sanitizeTerminalText,
  providerColor,
  SPINNER_FRAMES,
  style,
  truncateVisible,
  visibleWidth,
} from "./theme.js";

export interface AgentLiveState {
  instanceId: string;
  provider: string;
  role: string;
  status: "ready" | "working" | "done" | "failed";
  phase?: string;
  taskId?: string;
  detail?: string;
  startedAt?: number;
  durationMs?: number;
  lastTool?: string;
  thinkingPreview?: string;
  error?: string;
}

export interface LiveViewOptions {
  enabled: boolean;
  columns?: () => number;
  writeRaw?: (chunk: string) => void;
}

/**
 * Manages the live animated bottom region of the interactive Kynro TUI:
 * - Master AI thinking preview (dimmed italic) + spinner + elapsed timer + active tool step
 * - Live /dev Team Dashboard showing which agents are working vs. done vs. ready
 */
export class LiveView {
  private enabled: boolean;
  private readonly getColumns: () => number;
  private readonly writeRaw: (chunk: string) => void;

  private timer: NodeJS.Timeout | null = null;
  private frameIdx = 0;
  private renderedLines = 0;

  // Master turn state
  private turnActive = false;
  private turnProvider = "";
  private turnStartedAt = 0;
  private thinkingBuffer = "";
  private thinkingStartedAt = 0;
  private thinkingCollapsedMs: number | null = null;
  private currentStep = "";
  private responseStarted = false;

  // Dev team state
  private readonly agents = new Map<string, AgentLiveState>();

  constructor(opts: LiveViewOptions) {
    this.enabled = opts.enabled;
    this.getColumns = opts.columns ?? (() => process.stdout.columns || 88);
    this.writeRaw = opts.writeRaw ?? ((s) => process.stdout.write(s));
  }

  /** Stops this view from drawing; state is still tracked for another renderer. */
  disableDrawing(): void {
    this.dispose();
    this.enabled = false;
  }

  get isActive(): boolean {
    return this.turnActive || [...this.agents.values()].some((a) => a.status === "working");
  }

  syncTeamMembers(members: readonly TeamMember[]): void {
    const activeIds = new Set(members.map((m) => m.instanceId));
    for (const key of this.agents.keys()) {
      if (!activeIds.has(key)) this.agents.delete(key);
    }
    for (const m of members) {
      const existing = this.agents.get(m.instanceId);
      if (existing) {
        existing.role = m.role;
        existing.provider = m.provider;
        if (m.status === "busy" && existing.status !== "working") {
          existing.status = "working";
          existing.startedAt = Date.now();
        }
      } else {
        this.agents.set(m.instanceId, {
          instanceId: m.instanceId,
          provider: m.provider,
          role: m.role,
          status: m.status === "busy" ? "working" : "ready",
        });
      }
    }
  }

  getAgentStates(): AgentLiveState[] {
    return [...this.agents.values()];
  }

  /**
   * Starts a transient loading indicator for a synchronous command (e.g. /doctor, /plan, /dev).
   */
  startCommand(label: string): void {
    this.turnActive = true;
    this.turnProvider = "";
    this.turnStartedAt = Date.now();
    this.thinkingBuffer = "";
    this.thinkingStartedAt = 0;
    this.thinkingCollapsedMs = null;
    this.currentStep = label;
    this.responseStarted = false;
    this.startTicker();
    this.render();
  }

  /**
   * Clears the transient bottom region and stops the spinner so permanent output can print cleanly.
   */
  finishCommand(): void {
    this.turnActive = false;
    this.currentStep = "";
    this.thinkingBuffer = "";
    this.thinkingStartedAt = 0;
    this.thinkingCollapsedMs = null;
    this.responseStarted = false;
    this.stopTickerIfIdle();
    this.clear();
  }

  /**
   * Temporarily clears the transient area before printing a permanent line, then re-renders if active.
   */
  printAbove(line: string): void {
    if (!this.enabled) return;
    const wasRendered = this.renderedLines > 0;
    if (wasRendered) this.clear();
    this.writeRaw(`${line}\n`);
    if (this.isActive) this.render();
  }

  handleEvent(event: SessionEvent): void {
    const p = event.payload;
    switch (event.type) {
      case "turn.started": {
        this.turnActive = true;
        this.turnProvider = String(p.masterProvider ?? event.actor);
        this.turnStartedAt = Date.now();
        this.thinkingBuffer = "";
        this.thinkingStartedAt = 0;
        this.thinkingCollapsedMs = null;
        this.currentStep = "Waiting for response…";
        this.responseStarted = false;
        this.startTicker();
        this.render();
        break;
      }

      case "turn.thinking": {
        const chunk = String(p.text ?? "");
        if (chunk) {
          if (!this.thinkingStartedAt) this.thinkingStartedAt = Date.now();
          this.thinkingBuffer = (this.thinkingBuffer + chunk).slice(-1200);
          this.currentStep = "Thinking…";
          this.render();
        }
        break;
      }

      case "turn.progress": {
        const tool = String(p.tool ?? "step");
        const status = String(p.status ?? "running");
        const detail = p.detail ? ` ${String(p.detail)}` : "";
        const icon =
          tool === "file_write" || tool === "file_edit"
            ? "✎"
            : tool === "file_read"
              ? "◎"
              : tool === "command_run" || tool === "command"
                ? "⚡"
                : "▸";
        this.currentStep = `${icon} ${tool} (${status})${detail}`;
        this.render();
        break;
      }

      case "turn.delta": {
        if (!this.responseStarted) {
          this.responseStarted = true;
          if (this.thinkingStartedAt && this.thinkingCollapsedMs === null) {
            this.thinkingCollapsedMs = Date.now() - this.thinkingStartedAt;
          }
          this.currentStep = "Streaming response…";
          this.render();
        }
        break;
      }

      case "turn.completed":
      case "turn.cancelled":
      case "turn.failed": {
        this.finishCommand();
        break;
      }

      case "agent.started": {
        const id = String(p.instanceId ?? event.actor);
        const provider = String(p.provider ?? id.split("#")[0] ?? "agent");
        const role = String(p.role ?? "general");
        this.agents.set(id, {
          instanceId: id,
          provider,
          role,
          status: "working",
          phase: String(p.phase ?? "working"),
          ...(p.taskId ? { taskId: String(p.taskId) } : {}),
          ...(p.detail ? { detail: String(p.detail) } : {}),
          startedAt: Date.now(),
        });
        this.startTicker();
        this.render();
        break;
      }

      case "agent.thinking": {
        const id = String(p.instanceId ?? event.actor);
        const agent = this.agents.get(id);
        if (agent) {
          const prev = agent.thinkingPreview ?? "";
          agent.thinkingPreview = (prev + String(p.text ?? "")).replace(/\s+/g, " ").slice(-120);
          this.render();
        }
        break;
      }

      case "agent.tool": {
        const id = String(p.instanceId ?? event.actor);
        const agent = this.agents.get(id);
        if (agent) {
          const detail = p.detail ? ` ${String(p.detail)}` : "";
          agent.lastTool = `${String(p.tool ?? "tool")}${detail}`;
          this.render();
        }
        break;
      }

      case "agent.completed": {
        const id = String(p.instanceId ?? event.actor);
        const existing = this.agents.get(id);
        this.agents.set(id, {
          instanceId: id,
          provider: String(p.provider ?? existing?.provider ?? "agent"),
          role: String(p.role ?? existing?.role ?? "general"),
          status: "done",
          phase: String(p.phase ?? existing?.phase ?? "done"),
          ...(p.taskId ? { taskId: String(p.taskId) } : existing?.taskId ? { taskId: existing.taskId } : {}),
          ...(p.detail ? { detail: String(p.detail) } : existing?.detail ? { detail: existing.detail } : {}),
          durationMs: typeof p.durationMs === "number" ? p.durationMs : existing?.startedAt ? Date.now() - existing.startedAt : 0,
        });
        this.stopTickerIfIdle();
        this.render();
        break;
      }

      case "agent.failed": {
        const id = String(p.instanceId ?? event.actor);
        const existing = this.agents.get(id);
        this.agents.set(id, {
          instanceId: id,
          provider: String(p.provider ?? existing?.provider ?? "agent"),
          role: String(p.role ?? existing?.role ?? "general"),
          status: "failed",
          phase: String(p.phase ?? existing?.phase ?? "failed"),
          ...(p.taskId ? { taskId: String(p.taskId) } : {}),
          error: String(p.error ?? "failed"),
          durationMs: typeof p.durationMs === "number" ? p.durationMs : 0,
        });
        this.stopTickerIfIdle();
        this.render();
        break;
      }
    }
  }

  /**
   * Builds the current frame lines (pure function, also useful for unit tests).
   */
  buildFrameLines(columns = this.getColumns()): string[] {
    return [...this.statusLines(columns), ...this.teamLines(columns)];
  }

  /** Spinner, current step and thinking preview of the running command; empty when idle. */
  statusLines(columns: number, hint = "", frameIdx = this.frameIdx): string[] {
    const lines: string[] = [];
    const frame = SPINNER_FRAMES[frameIdx % SPINNER_FRAMES.length]!;
    const maxW = Math.min(columns, 116);

    if (this.turnActive) {
      const elapsed = formatDuration(Date.now() - this.turnStartedAt);
      const who = this.turnProvider
        ? `${providerColor(this.turnProvider)(style.bold(this.turnProvider))} ${style.subtle("·")} `
        : "";
      const headerLine = `${style.accent(frame)} ${who}${style.text(truncateVisible(oneLine(this.currentStep) || "Working…", Math.max(8, maxW - 24 - visibleWidth(hint))))} ${style.muted(`(${elapsed})${hint}`)}`;
      lines.push(truncateVisible(headerLine, maxW));

      if (this.thinkingBuffer && !this.responseStarted) {
        const thoughtLines = sanitizeTerminalText(this.thinkingBuffer)
          .trim()
          .split(/\r?\n/)
          .filter((l) => l.trim().length > 0)
          .slice(-3);
        if (thoughtLines.length > 0) {
          lines.push(`  ${style.subtle("✦ Thinking")}`);
          for (const tl of thoughtLines) {
            lines.push(`  ${style.border("│")} ${style.muted(style.italic(truncateVisible(tl.trim(), maxW - 6)))}`);
          }
        }
      } else if (this.thinkingCollapsedMs !== null) {
        lines.push(`  ${style.subtle(`✦ Thought for ${formatDuration(this.thinkingCollapsedMs)}`)}`);
      }
    }
    return lines;
  }

  /** Team dashboard; empty when no team member has worked yet. */
  teamLines(columns: number, frameIdx = this.frameIdx, maxRows = Infinity): string[] {
    if (maxRows < 1) return [];
    const lines: string[] = [];
    const frame = SPINNER_FRAMES[frameIdx % SPINNER_FRAMES.length]!;
    const maxW = Math.min(columns, 116);

    if (this.agents.size > 0 && (this.isActive || [...this.agents.values()].some((a) => a.status === "done" || a.status === "failed"))) {
      const agentLines: string[] = [];
      const members = [...this.agents.values()];
      const roleWidth = Math.min(16, columnWidth(members.map((a) => a.role)) + 2);
      const compact = columns < 72 || members.length + 2 > maxRows;
      if (compact) members.sort((a, b) => Number(b.status === "working") - Number(a.status === "working"));
      let workingCount = 0;
      let doneCount = 0;
      for (const a of members) {
        if (a.status === "working") workingCount++;
        if (a.status === "done") doneCount++;
        const icon =
          a.status === "working"
            ? style.accent(frame)
            : a.status === "done"
              ? style.success("✓")
              : a.status === "failed"
                ? style.error("✗")
                : style.subtle("○");
        const name = padVisibleEnd(providerColor(a.provider)(style.bold(a.instanceId)), 11);
        const role = padVisibleEnd(style.muted(`[${a.role}]`), roleWidth);
        let statusText: string;
        if (a.status === "working") {
          const el = a.startedAt ? formatDuration(Date.now() - a.startedAt) : "0s";
          const activity = oneLine(a.lastTool ?? a.detail ?? a.phase ?? "working");
          statusText = `${style.warn("working")} ${style.subtle("·")} ${style.text(activity)} ${style.muted(`(${el})`)}`;
        } else if (a.status === "done") {
          const el = a.durationMs ? formatDuration(a.durationMs) : "";
          const activity = oneLine(a.detail ?? a.phase ?? "completed");
          statusText = `${style.success("done")} ${style.subtle("·")} ${style.muted(activity)}${el ? ` ${style.subtle(`(${el})`)}` : ""}`;
        } else if (a.status === "failed") {
          statusText = `${style.error("failed")} ${style.subtle("·")} ${style.error(oneLine(a.error ?? "error"))}`;
        } else {
          statusText = style.subtle("ready");
        }
        const label = compact ? padVisibleEnd(truncateVisible(a.role, roleWidth), roleWidth) : `${name} ${role}`;
        agentLines.push(`${icon} ${label} ${statusText}`);
      }
      const rightSummary = style.muted(
        `${workingCount} working · ${doneCount}/${this.agents.size} done`,
      );
      const phases = [...new Set(members.filter((a) => a.status === "working").map((a) => a.phase).filter(Boolean))];
      const title = style.brand(style.bold(["Dev Team", ...phases].join(" · ")));
      if (compact) {
        return [`${title}  ${rightSummary}`, ...agentLines.slice(0, maxRows - 1)].map((l) => truncateVisible(l, maxW));
      }
      lines.push(
        ...drawBox(title, agentLines, {
          columns: maxW,
          rightTitle: rightSummary,
        }).split("\n"),
      );
    }

    return lines;
  }

  render(): void {
    if (!this.enabled) return;
    const lines = this.buildFrameLines();
    this.clear();
    if (lines.length === 0) return;
    const output = lines.join("\n");
    const lineCount = output.split("\n").length;
    this.writeRaw(`${output}\n`);
    this.renderedLines = lineCount;
  }

  clear(): void {
    if (!this.enabled || this.renderedLines === 0) return;
    // Move cursor up N lines, return to col 0, clear to end of screen
    this.writeRaw(`\x1b[${this.renderedLines}A\r\x1b[J`);
    this.renderedLines = 0;
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.clear();
  }

  private startTicker(): void {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => {
      this.frameIdx = (this.frameIdx + 1) % SPINNER_FRAMES.length;
      this.render();
    }, 80);
    this.timer.unref();
  }

  private stopTickerIfIdle(): void {
    if (!this.isActive && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
