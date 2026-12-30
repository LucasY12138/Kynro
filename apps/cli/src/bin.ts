#!/usr/bin/env node
import type { ProviderId } from "@kynro/protocol";
import { KynroCli } from "./app.js";
import { runAgentWatch } from "./tui/agent-watch.js";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === "watch") {
    let socketPath = "";
    let tokenFile = "";
    let instanceId = "";
    let provider = "codex";
    let role = "general";
    let worktreePath: string | undefined;
    for (let i = 1; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--socket" && args[i + 1]) socketPath = args[++i]!;
      else if (a === "--token-file" && args[i + 1]) tokenFile = args[++i]!;
      else if (a === "--agent" && args[i + 1]) instanceId = args[++i]!;
      else if (a === "--provider" && args[i + 1]) provider = args[++i]!;
      else if (a === "--role" && args[i + 1]) role = args[++i]!;
      else if (a === "--worktree" && args[i + 1]) worktreePath = args[++i]!;
    }
    if (!socketPath || !tokenFile || !instanceId) {
      process.stderr.write("[ERR] Usage: kynro watch --socket <path> --token-file <path> --agent <id>\n");
      process.exitCode = 1;
      return;
    }
    await runAgentWatch({ socketPath, tokenFile, instanceId, provider, role, ...(worktreePath ? { worktreePath } : {}) });
    return;
  }
  let projectRoot = process.cwd();
  let sessionId: string | undefined;
  let provider: ProviderId | undefined;
  let monitors = false;
  let noAltScreen = false;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--cwd" && args[i + 1]) {
      projectRoot = args[++i]!;
    } else if (arg === "--session" && args[i + 1]) {
      sessionId = args[++i]!;
    } else if (arg === "--provider" && args[i + 1]) {
      provider = args[++i]! as ProviderId;
    } else if (arg === "--monitors") {
      monitors = true;
    } else if (arg === "--no-alt-screen") {
      noAltScreen = true;
    } else {
      positional.push(arg);
    }
  }

  const cli = new KynroCli({ projectRoot, detachedWorker: true, noAltScreen, autoLaunchTerminals: monitors });
  const sub = positional[0];

  if (!sub) {
    await cli.runRepl(sessionId, provider);
    return;
  }

  try {
    if (!["help", "--help", "-h", "sessions", "resume"].includes(sub)) {
      await cli.openSession(sessionId, provider);
    }
    let command: string;
    switch (sub) {
      case "help":
      case "--help":
      case "-h":
        command = "/help";
        break;
      case "doctor":
        command = "/doctor";
        break;
      case "connect":
        command = positional[1] ? `/connect ${positional[1]}` : "/connect";
        break;
      case "status":
        command = "/status";
        break;
      case "usage":
        command = "/usage";
        break;
      case "sessions":
        command = "/resume";
        break;
      case "resume":
        command = positional[1] ? `/resume ${positional[1]}` : "/resume";
        break;
      case "run":
        command = positional.slice(1).join(" ");
        break;
      default:
        command = positional.join(" ");
        break;
    }

    const res = await cli.executeInput(command);
    if (/^\[(ERR|FAILED)\]/m.test(res.output)) process.exitCode = 1;
    if (res.output) {
      process.stdout.write(`${res.output}\n`);
    }
  } finally {
    await cli.close();
  }
}

main().catch((err: Error) => {
  process.stderr.write(`[ERR] ${err.message}\n`);
  process.exitCode = 1;
});
