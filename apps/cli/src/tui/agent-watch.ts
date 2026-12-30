import { existsSync, readFileSync } from "node:fs";
import type { SessionEvent, SessionSnapshot, TaskNode } from "@kynro/protocol";
import { WorkerClient } from "@kynro/worker";
import {
  divider,
  drawBox,
  formatDuration,
  providerColor,
  SPINNER_FRAMES,
  style,
  truncateVisible,
} from "./theme.js";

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
    process.stdout.write("\x1b[2J\x1b[H");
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
    const p = event.payload;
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
    const observed = await client.call<{
      snapshot: SessionSnapshot;
      tasks: TaskNode[];
      events: SessionEvent[];
    }>("observe", { fromSeq: 0 });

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

    // Keep process alive until SIGINT/SIGTERM or worker socket closes
    await new Promise<void>((resolve) => {
      const done = () => {
        stopSpinner();
        closeOpenSections();
        resolve();
      };
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
      // Poll lightweight ping every 5s to detect socket close cleanly
      const keepAlive = setInterval(() => {
        void client.call("ping", undefined, 3000).catch(() => {
          clearInterval(keepAlive);
          done();
        });
      }, 5000);
      keepAlive.unref();
    });

    process.stdout.write(`\n${style.subtle("Session ended. Monitor disconnected.")}\n`);
  } catch (err) {
    process.stderr.write(`${style.error("[ERR]")} Monitor failed: ${(err as Error).message}\n`);
    process.exitCode = 1;
  } finally {
    stopSpinner();
    client.close();
  }
}
