// Runs the real CLI against scripted agents, for terminal tests: node tests/tui-fixture.mjs <projectRoot> [--no-alt-screen] [--monitors]
import { AdapterRegistry, FakeAdapter } from "@kynro/adapters";
import { KynroCli } from "@kynro/cli";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const root = process.argv[2];
const windows = (five, week) => [
  { kind: "five_hour", remainingPercent: five, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
  { kind: "weekly", remainingPercent: week, resetsAt: new Date(Date.now() + 5 * 86_400_000).toISOString() },
];
const registry = new AdapterRegistry();
registry.register(
  new FakeAdapter({
    provider: "codex",
    version: "0.180.0",
    remainingPercent: 64,
    windows: windows(64, 91),
    onTurn: async (input, { emit, signal }) => {
      const { prompt } = input;
      if (prompt.includes("approve")) {
        await input.executeTool({ id: "c1", kind: "command_run", command: "git", args: ["commit", "--allow-empty", "-m", "x"] });
        return { status: "completed", responseText: "Asked to commit." };
      }
      if (prompt.includes("slow")) {
        emit({ type: "thinking", text: "Considering the options" });
        for (let i = 0; i < 600 && !signal.aborted; i++) await sleep(50);
        return { status: "cancelled", responseText: "" };
      }
      if (prompt.includes("crash")) setTimeout(() => { throw new Error("fixture crash"); }, 50);
      emit({ type: "thinking", text: "Reading the request" });
      await sleep(100);
      const text = `## Result\n\nHandled **${JSON.stringify(prompt)}** 中文測試\n\n- item one\n- \`code\`\n\n\`\`\`js\nconst a = 1;\n\`\`\`\n\x1b[2J\x1b]0;PWNED\x07done`;
      for (const part of text.match(/[\s\S]{1,9}/g)) {
        emit({ type: "delta", text: part });
        await sleep(5);
      }
      return { status: "completed", responseText: text };
    },
  }),
);
registry.register(new FakeAdapter({ provider: "agy", version: "1.6.5", remainingPercent: 8, windows: windows(8, 40) }));
registry.register(new FakeAdapter({ provider: "claude", version: null, available: false }));

const cli = new KynroCli({
  projectRoot: root,
  runtimeDir: join(root, "run"),
  registry,
  autoLaunchTerminals: process.argv.includes("--monitors"),
  noAltScreen: process.argv.includes("--no-alt-screen"),
});
await cli.runRepl();
