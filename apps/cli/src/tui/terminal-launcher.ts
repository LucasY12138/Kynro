import { execFileSync, spawn } from "node:child_process";
import type { TeamMember } from "@kynro/protocol";

export type TerminalBackend = "tmux" | "iterm" | "terminal" | "off";

export interface TerminalLaunchResult {
  instanceId: string;
  launched: boolean;
  backend: TerminalBackend;
  reason?: string;
}

export interface TerminalLauncherOptions {
  binPath: string;
  socketPath: string;
  tokenFile: string;
  projectRoot: string;
  enabled?: boolean;
  preferredBackend?: TerminalBackend | "auto";
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function escapeAppleScript(str: string): string {
  return str.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function detectTerminalBackend(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): TerminalBackend {
  const override = (env.KYNRO_TERMINAL ?? "auto").toLowerCase();
  if (override === "off" || override === "none" || override === "false") return "off";
  if (override === "tmux") return "tmux";
  if (override === "iterm" || override === "iterm2") return "iterm";
  if (override === "terminal") return "terminal";

  // Auto-detect: prefer tmux split pane when already inside tmux
  if (env.TMUX) return "tmux";

  // On macOS, prefer iTerm2 if running, else system Terminal.app
  if (platform === "darwin") {
    if (env.TERM_PROGRAM === "iTerm.app") return "iterm";
    try {
      const out = execFileSync(
        "osascript",
        ["-e", 'tell application "System Events" to (name of processes) contains "iTerm2"'],
        { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"] },
      );
      if (out.trim() === "true") return "iterm";
    } catch {
      // fall through to Terminal.app
    }
    return "terminal";
  }

  return "off";
}

export function buildWatchShellCommand(params: {
  nodePath?: string;
  binPath: string;
  socketPath: string;
  tokenFile: string;
  instanceId: string;
  provider: string;
  role: string;
  worktreePath?: string | null;
}): string {
  const nodeBin = params.nodePath ?? process.execPath;
  const parts = [
    shellQuote(nodeBin),
    shellQuote(params.binPath),
    "watch",
    "--socket",
    shellQuote(params.socketPath),
    "--token-file",
    shellQuote(params.tokenFile),
    "--agent",
    shellQuote(params.instanceId),
    "--provider",
    shellQuote(params.provider),
    "--role",
    shellQuote(params.role),
  ];
  if (params.worktreePath) {
    parts.push("--worktree", shellQuote(params.worktreePath));
  }
  return parts.join(" ");
}

/**
 * Automatically pops up a dedicated live-monitor terminal window/pane for each
 * summoned `/dev` agent, deduplicated per instanceId.
 */
export class TerminalLauncher {
  private readonly launched = new Set<string>();
  private readonly opts: TerminalLauncherOptions;
  /** The lowest monitor in tmux, which the next one goes below. */
  private lastPane: string | null = null;

  constructor(opts: TerminalLauncherOptions) {
    this.opts = opts;
  }

  /** `remaining` counts this member and those still to be launched, so that their monitors share the space evenly. */
  launchForMember(member: TeamMember, remaining = 1): TerminalLaunchResult {
    if (this.opts.enabled === false) {
      return { instanceId: member.instanceId, launched: false, backend: "off", reason: "disabled" };
    }
    if (this.launched.has(member.instanceId)) {
      return { instanceId: member.instanceId, launched: false, backend: "off", reason: "already_open" };
    }

    const backend =
      this.opts.preferredBackend && this.opts.preferredBackend !== "auto"
        ? this.opts.preferredBackend
        : detectTerminalBackend();

    if (backend === "off") {
      return {
        instanceId: member.instanceId,
        launched: false,
        backend: "off",
        reason: "no supported terminal backend detected",
      };
    }

    const watchCmd = buildWatchShellCommand({
      binPath: this.opts.binPath,
      socketPath: this.opts.socketPath,
      tokenFile: this.opts.tokenFile,
      instanceId: member.instanceId,
      provider: member.provider,
      role: member.role,
      worktreePath: member.worktreePath,
    });
    const title = `Kynro · ${member.instanceId} (${member.role})`;

    try {
      if (backend === "tmux") {
        const open = (...where: string[]) => execFileSync(
          "tmux",
          [
            "split-window", ...where, "-d", "-P", "-F", "#{pane_id}",
            "-c", member.worktreePath ?? this.opts.projectRoot,
            `printf '\\033]2;%s\\033\\\\' ${shellQuote(title)}; ${watchCmd}`,
          ],
          { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] },
        ).trim();
        // Monitors stack in a column beside Kynro. Splitting Kynro's own pane each time would leave it no room.
        const beside = () => open("-h", "-l", "45%");
        if (this.lastPane) {
          try {
            this.lastPane = open("-v", "-l", `${Math.floor((100 * remaining) / (remaining + 1))}%`, "-t", this.lastPane);
          } catch {
            this.lastPane = beside(); // The user closed that monitor.
          }
        } else this.lastPane = beside();
        this.launched.add(member.instanceId);
        return { instanceId: member.instanceId, launched: true, backend };
      }

      if (backend === "iterm") {
        const script = [
          'tell application "iTerm2"',
          "  create window with default profile",
          "  tell current session of current window",
          `    set name to "${escapeAppleScript(title)}"`,
          `    write text "${escapeAppleScript(watchCmd)}"`,
          "  end tell",
          "end tell",
        ].join("\n");
        const child = spawn("osascript", ["-e", script], { detached: true, stdio: "ignore" });
        child.unref();
        this.launched.add(member.instanceId);
        return { instanceId: member.instanceId, launched: true, backend };
      }

      if (backend === "terminal") {
        const fullCmd = `printf '\\033]0;%s\\007' ${shellQuote(title)} && ${watchCmd}`;
        const script = [
          'tell application "Terminal"',
          "  activate",
          `  do script "${escapeAppleScript(fullCmd)}"`,
          "end tell",
        ].join("\n");
        const child = spawn("osascript", ["-e", script], { detached: true, stdio: "ignore" });
        child.unref();
        this.launched.add(member.instanceId);
        return { instanceId: member.instanceId, launched: true, backend };
      }

      return { instanceId: member.instanceId, launched: false, backend: "off" };
    } catch (err) {
      return {
        instanceId: member.instanceId,
        launched: false,
        backend,
        reason: (err as Error).message,
      };
    }
  }
}
