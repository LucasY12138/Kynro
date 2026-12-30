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
/** Answers the JSON prompts that team members receive. Task "b" is sent back on its first review. */
let reviewsOfB = 0;
function teamReply(prompt) {
  let input;
  try { input = JSON.parse(prompt.split("\n").at(-1)); } catch { return null; }
  let reply;
  if (input.message) {
    reply = input.message.includes("hello")
      ? { action: "answer", message: "Hello from the Master" }
      : input.message.includes("chat app")
        ? { action: "ask", message: "Two things to settle first.", questions: [
            { question: "Which database should it use?", options: [{ label: "SQLite", description: "No server to run" }, "PostgreSQL"] },
            { question: "Who can sign in?", options: ["Anyone", "Invited people"] },
          ] }
      : { action: "delegate", message: "The planner starts now", goal: `Goal: ${input.message}` };
  } else if (input.goal) {
    const split = input.goal.includes("merge") ? ["c"] : ["a", "b"];
    reply = { plan: "# Approach\n\nKeep it small.", dependencies: input.goal.includes("package") ? ["left-lib"] : [], tasks: split.map((id, i) => ({
      id, title: `write ${id}`, description: `Export the number one from ${id}.mjs.`, dependsOn: [], claimedPaths: [`${id}.mjs`, `${id}.test.mjs`],
      ownerInstanceId: input.members[i % input.members.length].instanceId,
    })) };
  } else if (input.finished) {
    reply = { summary: "Both files export the number **one**.", howToRun: "Run `node a.mjs`." };
  } else if (input.request) {
    reply = { verdict: "approved", comments: "Complete" };
  } else if (input.diffHash) {
    const again = input.task === "write b" && reviewsOfB++ === 0;
    reply = { diffHash: input.diffHash, verdict: again ? "changes_requested" : "approved", comments: again ? "Rename it" : "Good" };
  } else if (input.files) {
    reply = { files: input.files.map(({ path }) => ({
      path, content: path.includes("test") ? 'import test from "node:test";\ntest("ok", () => {});\n' : "export default 1;\n",
    })) };
  } else return null;
  return { status: "completed", responseText: JSON.stringify(reply) };
}
const registry = new AdapterRegistry();
registry.register(
  new FakeAdapter({
    provider: "codex",
    version: "0.180.0",
    available: !process.argv.includes("--missing-master"),
    remainingPercent: 64,
    windows: windows(64, 91),
    models: [{ id: "big-1", name: "Big One", isDefault: true }, { id: "small-1", name: "Small One" }],
    onTurn: async (input, { emit, signal }) => {
      const { prompt } = input;
      const reply = teamReply(prompt);
      if (reply) return reply;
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
registry.register(new FakeAdapter({ provider: "agy", version: "1.6.5", remainingPercent: 8, windows: windows(8, 40),
  models: [{ id: "flash-1", name: "Flash One" }],
  onTurn: async ({ prompt }) => teamReply(prompt) ?? { status: "completed", responseText: "Understood" } }));
registry.register(new FakeAdapter({ provider: "claude", version: null, available: false }));

const cli = new KynroCli({
  projectRoot: root,
  runtimeDir: join(root, "run"),
  registry,
  autoLaunchTerminals: process.argv.includes("--monitors"),
  noAltScreen: process.argv.includes("--no-alt-screen"),
});
await cli.runRepl();
