import { existsSync, readFileSync } from "node:fs";
import type { SessionEvent, SessionSnapshot, TaskNode } from "@kynro/protocol";
import { WorkerClient } from "@kynro/worker";
import {
  divider,
  drawBox,
  formatDuration,
  oneLine,
  providerColor,
  sanitizeDeep,
  sanitizeTerminalText,
  SPINNER_FRAMES,
  style,
  truncateVisible,
} from "./theme.js";
import { canUseAltScreen, Screen, type Frame } from "./screen.js";
import { Transcript } from "./transcript.js";

export interface AgentWatchOptions {
  socketPath: string;
  tokenFile: string;
  instanceId: string;
  provider: string;
  role: string;
  worktreePath?: string;
}

/**
 * Dedicated live-monitor TUI (`kynro watch`) that runs inside each popped-up
 * agent terminal window/pane. Connects read-only via `observe` RPC to stream
 * the agent's thinking, tool calls, tasks, and output in real time.
 */
export async function runAgentWatch(opts: AgentWatchOptions): Promise<void> {
  if (!existsSync(opts.tokenFile)) {
    process.stderr.write(`${style.error("[ERR]")} Session token not found: ${opts.tokenFile}\n`);
    process.exitCode = 1;
    return;
  }

  const token = readFileSync(opts.tokenFile, "utf8").trim();
  const client = new WorkerClient({
    socketPath: opts.socketPath,
    token,
    controllerId: `watch_${opts.instanceId}_${process.pid}`,
  });

  try {
    if (canUseAltScreen()) await watchFullscreen(client, opts);
    else await watchInline(client, opts);
  } catch (err) {
    process.stderr.write(`${style.error("[ERR]")} Monitor failed: ${sanitizeTerminalText((err as Error).message)}\n`);
    process.exitCode = 1;
  } finally {
    client.close();
  }
}

interface Observed {
  snapshot: SessionSnapshot;
  tasks: TaskNode[];
  events: SessionEvent[];
}

/** Resolves on Ctrl+C / SIGTERM, or when the worker goes away. */
function untilSessionEnds(client: WorkerClient, onStop?: (stop: () => void) => void): Promise<void> {
  return new Promise((resolve) => {
    const keepAlive = setInterval(() => {
      void client.call("ping", undefined, 3000).catch(done);
    }, 2000);
    function done(): void {
      clearInterval(keepAlive);
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, done);
      resolve();
    }
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, done);
    onStop?.(done);
  });
}

async function watchFullscreen(client: WorkerClient, opts: AgentWatchOptions): Promise<void> {
  const transcript = new Transcript();
  const color = providerColor(opts.provider);
  let status: "ready" | "working" | "done" | "failed" = "ready";
  let phase = "Waiting for assignment…";
  let startedAt = 0;
  let frame = 0;
  let sessionId = "";
  let stop: () => void = () => {};

  const apply = (event: SessionEvent) => {
    const p = event.payload;
    if (String(p.instanceId ?? p.ownerInstanceId ?? event.actor ?? "") !== opts.instanceId) return;
    const text = String(p.text ?? "");
    switch (event.type) {
      case "task.assigned":
        transcript.add("notice", `Task assigned: ${String(p.taskId ?? "")}`);
        break;
      case "agent.started":
        status = "working";
        startedAt = Date.parse(event.timestamp) || Date.now();
        phase = oneLine([p.phase ?? "working", p.taskId, p.detail].filter(Boolean).join(" · "));
        transcript.add("user", phase);
        break;
      case "agent.thinking":
        if (text) transcript.append("thinking", text);
        break;
      case "agent.delta":
        if (text) transcript.append("assistant", text, opts.provider);
        break;
      case "agent.tool":
        transcript.add("tool", `▸ ${String(p.tool ?? "tool")} ${String(p.detail ?? p.status ?? "")}`);
        break;
      case "agent.completed":
        status = "done";
        transcript.add(
          "notice",
          `✓ Completed ${String(p.phase ?? "")}${typeof p.durationMs === "number" ? ` in ${formatDuration(p.durationMs)}` : ""}`,
        );
        break;
      case "agent.failed":
        status = "failed";
        transcript.add("error", String(p.error ?? "unknown error"));
        break;
    }
  };

  const draw = (columns: number, height: number): Frame => {
    const width = Math.max(10, columns - 2);
    const tone = { ready: "accent", working: "warn", done: "success", failed: "error" } as const;
    const elapsed = status === "working" ? style.muted(` (${formatDuration(Date.now() - startedAt)})`) : "";
    const spinner = status === "working" ? `${style.accent(SPINNER_FRAMES[frame % SPINNER_FRAMES.length]!)} ` : "";
    const header = [
      `${color(style.bold(opts.instanceId))}  ${style.muted(opts.role)}  ${style.pill(status.toUpperCase(), tone[status])}  ${style.muted(sessionId)}`,
      style.muted(oneLine(opts.worktreePath ?? "")),
    ];
    const footer = [`${spinner}${phase}${elapsed}`, style.muted("pgup/pgdn scroll · q close")];
    const room = Math.max(1, height - header.length - footer.length - 1);
    const view = transcript.viewport(width, room);
    const blank = Array.from({ length: room - view.length }, () => "");
    const rows = [...header, "", ...view, ...blank, ...footer];
    return { rows: rows.map((l) => ` ${truncateVisible(l, width)}`), cursor: null };
  };

  const screen = new Screen({
    draw,
    onInput: (event) => {
      if (event.type === "wheel") transcript.scroll(event.direction === "up" ? 3 : -3);
      else if (event.type === "text" && event.text === "q") stop();
      else if (event.type === "key") {
        if (event.ctrl && (event.name === "c" || event.name === "d")) stop();
        else if (event.name === "pageup") transcript.page(1);
        else if (event.name === "pagedown") transcript.page(-1);
        else if (event.name === "up") transcript.scroll(1);
        else if (event.name === "down") transcript.scroll(-1);
      }
    },
  });

  // Live events can arrive before the backlog does; apply them after it.
  let queued: SessionEvent[] | null = [];
  client.onEvent((event) => {
    if (queued) queued.push(event);
    else apply(event);
    screen.update();
  });
  const observed = await client.call<Observed>("observe", { fromSeq: 0 });
  sessionId = observed.snapshot.sessionId;
  for (const t of observed.tasks.filter((t) => t.ownerInstanceId === opts.instanceId)) {
    transcript.add("notice", `Task ${t.id}: ${t.title} [${t.status}]`);
  }
  for (const event of observed.events) apply(event);
  const seen = new Set(observed.events.map((e) => e.eventId));
  for (const event of queued) if (!seen.has(event.eventId)) apply(event);
  queued = null;

  const ticker = setInterval(() => {
    frame++;
    if (status === "working") screen.update();
  }, 100);
  screen.enter();
  try {
    await untilSessionEnds(client, (fn) => (stop = fn));
  } finally {
    clearInterval(ticker);
    screen.leave();
  }
  // The alternate screen is gone now; leave the agent's output in the normal scrollback.
  const lines = transcript.lines(Math.max(10, (process.stdout.columns || 80) - 1));
  process.stdout.write(`${lines.join("\n")}\n\n${style.subtle("Monitor disconnected.")}\n`);
}

/** Line-by-line monitor for terminals without an alternate screen. */
async function watchInline(client: WorkerClient, opts: AgentWatchOptions): Promise<void> {
  const pColor = providerColor(opts.provider);
  const cols = () => process.stdout.columns || 88;
  let status: "ready" | "working" | "done" | "failed" = "ready";
  let currentPhase = "Waiting for assignment…";
  let startedAt = 0;
  let thinkingOpen = false;
  let outputOpen = false;
  let spinnerFrame = 0;
  let spinnerTimer: NodeJS.Timeout | null = null;
  let statusLineShown = false;

  const clearSpinnerLine = () => {
    if (!statusLineShown) return;
    process.stdout.write("\r\x1b[2K");
    statusLineShown = false;
  };

  const renderSpinnerLine = () => {
    if (status !== "working") return;
    const frame = SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length]!;
    const elapsed = startedAt ? formatDuration(Date.now() - startedAt) : "0s";
    const line = `${style.accent(frame)} ${pColor(style.bold(opts.instanceId))} ${style.muted("·")} ${style.text(truncateVisible(currentPhase, Math.max(24, cols() - 32)))} ${style.muted(`(${elapsed})`)}`;
    process.stdout.write(`\r\x1b[2K${line}`);
    statusLineShown = true;
  };

  const startSpinner = () => {
    if (spinnerTimer) return;
    spinnerTimer = setInterval(() => {
      spinnerFrame = (spinnerFrame + 1) % SPINNER_FRAMES.length;
      renderSpinnerLine();
    }, 80);
    spinnerTimer.unref();
  };

  const stopSpinner = () => {
    if (spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
    clearSpinnerLine();
  };

  const closeOpenSections = () => {
    if (thinkingOpen) {
      process.stdout.write("\n");
      thinkingOpen = false;
    }
    if (outputOpen) {
      process.stdout.write("\n");
      outputOpen = false;
    }
  };

  const renderHeader = (snap: SessionSnapshot) => {
    const statusPill =
      status === "working"
        ? style.pill("WORKING", "warn")
        : status === "done"
          ? style.pill("DONE", "success")
          : status === "failed"
            ? style.pill("FAILED", "error")
            : style.pill("READY", "accent");

    const lines = [
      `${style.muted("Agent:")}    ${pColor(style.bold(opts.instanceId))}  ${style.pill(opts.role.toUpperCase(), "brand")}  ${statusPill}`,
      `${style.muted("Provider:")} ${pColor(opts.provider)}   ${style.muted("Session:")} ${style.text(snap.sessionId)}`,
      `${style.muted("Worktree:")} ${style.subtle(opts.worktreePath ?? snap.projectRoot)}`,
    ];
    process.stdout.write(
      `${drawBox(style.brand(style.bold("Kynro Agent Monitor")), lines, { columns: cols() })}\n\n`,
    );
  };

  const handleEvent = (event: SessionEvent) => {
    const p = sanitizeDeep(event.payload);
    const targetId = String(p.instanceId ?? p.ownerInstanceId ?? event.actor ?? "");

    if (event.type === "task.assigned" && targetId === opts.instanceId) {
      clearSpinnerLine();
      closeOpenSections();
      process.stdout.write(
        `${style.accent("▸")} ${style.bold("Task assigned:")} ${style.text(String(p.taskId ?? ""))}\n`,
      );
      renderSpinnerLine();
      return;
    }

    if (targetId !== opts.instanceId) return;

    switch (event.type) {
      case "agent.started": {
        clearSpinnerLine();
        closeOpenSections();
        status = "working";
        startedAt = Date.now();
        const phase = String(p.phase ?? "working");
        const detail = p.detail ? ` — ${String(p.detail)}` : "";
        const taskTag = p.taskId ? ` [${String(p.taskId)}]` : "";
        currentPhase = `${phase}${taskTag}${detail}`;
        process.stdout.write(
          `\n${divider(`${pColor(opts.instanceId)} · ${phase}${taskTag}`, cols())}\n`,
        );
        if (p.detail) {
          process.stdout.write(`${style.muted("▸")} ${style.text(String(p.detail))}\n`);
        }
        startSpinner();
        renderSpinnerLine();
        break;
      }

      case "agent.thinking": {
        const chunk = String(p.text ?? "");
        if (!chunk) break;
        clearSpinnerLine();
        if (outputOpen) {
          process.stdout.write("\n");
          outputOpen = false;
        }
        if (!thinkingOpen) {
          process.stdout.write(`${style.subtle("✦ Thinking")}\n  `);
          thinkingOpen = true;
        }
        process.stdout.write(style.muted(style.italic(chunk.replace(/\n/g, "\n  "))));
        break;
      }

      case "agent.tool": {
        clearSpinnerLine();
        closeOpenSections();
        const tool = String(p.tool ?? "tool");
        const st = String(p.status ?? "running");
        const detail = p.detail ? ` ${style.muted(String(p.detail))}` : "";
        currentPhase = `${tool}: ${String(p.detail ?? st)}`;
        process.stdout.write(`  ${style.warn("⚡")} ${style.text(tool)} ${style.subtle(`(${st})`)}${detail}\n`);
        renderSpinnerLine();
        break;
      }

      case "agent.delta": {
        const chunk = String(p.text ?? "");
        if (!chunk) break;
        clearSpinnerLine();
        if (thinkingOpen) {
          process.stdout.write("\n");
          thinkingOpen = false;
        }
        if (!outputOpen) {
          process.stdout.write(`${style.accent("▸ Output")}\n`);
          outputOpen = true;
        }
        process.stdout.write(style.text(chunk));
        break;
      }

      case "agent.completed": {
        stopSpinner();
        closeOpenSections();
        status = "done";
        const dur = typeof p.durationMs === "number" ? formatDuration(p.durationMs) : "";
        process.stdout.write(
          `\n${style.success("✓ Completed")} ${style.muted(String(p.phase ?? ""))}${dur ? ` ${style.subtle(`in ${dur}`)}` : ""}\n`,
        );
        break;
      }

      case "agent.failed": {
        stopSpinner();
        closeOpenSections();
        status = "failed";
        const err = String(p.error ?? "unknown error");
        process.stdout.write(`\n${style.error("✗ Failed:")} ${style.error(err)}\n`);
        break;
      }
    }
  };

  try {
    client.onEvent(handleEvent);
    const observed = sanitizeDeep(await client.call<Observed>("observe", { fromSeq: 0 }));

    renderHeader(observed.snapshot);

    const myTasks = observed.tasks.filter((t) => t.ownerInstanceId === opts.instanceId);
    if (myTasks.length > 0) {
      process.stdout.write(`${style.muted("Assigned tasks:")}\n`);
      for (const t of myTasks) {
        process.stdout.write(`  ${style.accent("•")} ${style.bold(t.id)} — ${t.title} ${style.subtle(`[${t.status}]`)}\n`);
      }
      process.stdout.write("\n");
    } else {
      process.stdout.write(
        `${style.muted("Connected & listening for live work from Kynro…")}\n`,
      );
    }

    await untilSessionEnds(client);
    stopSpinner();
    closeOpenSections();
    process.stdout.write(`\n${style.subtle("Session ended. Monitor disconnected.")}\n`);
  } finally {
    stopSpinner();
  }
}
