import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { AdapterRegistry, FakeAdapter } from "@kynro/adapters";
import { KynroCli } from "@kynro/cli";
import { runGit } from "@kynro/workspace";
import { OK_TEST, project } from "./helpers.mjs";

const task = (id, ownerInstanceId, extra = {}) =>
  ({ id, title: `Write ${id}`, ownerInstanceId, dependsOn: [], claimedPaths: [`${id}.mjs`, `${id}.test.mjs`], ...extra });
const files = (id, value) => ({ files: [
  { path: `${id}.mjs`, content: `export default ${value};\n` },
  { path: `${id}.test.mjs`, content: `import test from "node:test"; import assert from "node:assert"; import v from "./${id}.mjs"; test("${id}", () => assert.ok(v > 0));\n` },
] });

/** Agents that do as they are told; `on` overrides single kinds of request. */
function agents(on = {}) {
  const seen = [];
  const reply = async (input, { prompt, signal }) => {
    const who = /^You are (\S+)/.exec(prompt)[1];
    const kind = input.message ? "message" : input.goal ? "goal" : input.finished ? "finished" : input.request ? "request"
      : input.diffHash ? "review" : "task";
    seen.push({ who, kind, input });
    const own = await on[kind]?.(input, { who, signal, count: seen.filter((s) => s.kind === kind).length });
    if (own !== undefined) return own;
    switch (kind) {
      case "message": return { action: "delegate", message: "On it", goal: `Brief: ${input.message}`, assumptions: ["Plain numbers"] };
      case "goal": return { plan: "Plan", tasks: [task("a", "codex#1")] };
      case "review": return { verdict: "approved", diffHash: input.diffHash, comments: "Good" };
      case "request": return { verdict: "approved", comments: "" };
      case "finished": return { summary: "It works", howToRun: "`node a.mjs`" };
      default: return files(input.files[0].path.split(".")[0], seen.length);
    }
  };
  return { seen, reply, kinds: () => seen.map((s) => `${s.kind}:${s.who}`) };
}

test("one request goes from chat to a report, with failed tests and rejected reviews corrected on the way", async (t) => {
  const { seen, reply, kinds } = agents({
    goal: (input) => input.finalReview
      ? { plan: "Fix", tasks: [task("sum", "codex#1")] }
      : { plan: "Two parts", tasks: [task("a", "codex#1"), task("b", "agy#1", { dependsOn: ["a"] })] },
    task: (input) => input.task === "Write a" && !input.previousAttempt ? files("a", -1) : undefined,
    review: (input, { count }) => count === 2 ? { verdict: "changes_requested", diffHash: input.diffHash, comments: "Use two\nand more" } : undefined,
    request: (_input, { count }) => count === 1 ? { verdict: "changes_requested", comments: "The sum is missing" } : undefined,
  });
  const { cli, root, log } = project(t, { "ok.test.mjs": OK_TEST }, reply);
  await cli.executeInput("/dev codex:implementer agy:implementer");

  const result = await cli.executeInput("Make numbers");
  assert.equal(result.outcome, "completed");
  assert.deepEqual(kinds(), [
    "message:master", "goal:master",
    "task:codex#1", "task:codex#1", "review:master", // Failed its tests first. Nobody has the role to review, so the Master does.
    "task:agy#1", "review:master", "task:agy#1", "review:master",
    "request:master", "goal:master", "task:codex#1", "review:master", "request:master", "finished:master",
  ]);
  assert.match(seen[3].input.previousAttempt.failedTests, /AssertionError/);
  assert.equal(seen[7].input.previousAttempt.review, "Use two\nand more");
  assert.equal(seen[10].input.finalReview, "The sum is missing");
  assert.deepEqual(seen[9].input.files.map((f) => f.path), ["a.mjs", "a.test.mjs", "b.mjs", "b.test.mjs"]);
  assert.deepEqual(seen.at(-1).input.messages, ["Make numbers"]);

  assert.match(log.join("\n"), /\[team\] ↻ a · the tests failed · attempt 2 of 3/);
  assert.match(log.join("\n"), /\[team\] ↻ b · master asked for changes: Use two · attempt 2 of 3/);
  assert.match(log.join("\n"), /\[team\] ✓ sum · reviewed by master and applied/);
  assert.match(result.output, /\[master\] On it[\s\S]*Plan validated[\s\S]*\[OK\] Done\nIt works[\s\S]*How to run it\n\n`node a\.mjs`/);
  assert.match(result.output, /\*\*Tests:\*\* `node --test` passed\n- \*\*Reviewed by:\*\* the Master \(Kynro\)/);
  assert.match(result.output, /Decided without asking\n\n- Plain numbers/);
  assert.match(result.output, /not committed/);
  assert.ok(["a", "b", "sum"].every((id) => existsSync(join(root, `${id}.mjs`))));
  assert.equal(runGit(root, ["log", "--oneline"]).stdout.trim().split("\n").length, 1);
  await assert.rejects(cli.executeInput("/run --all"), /no unfinished work/);

  // The next request changes the same file without a commit in between.
  assert.equal((await cli.executeInput("Again")).outcome, "completed");
});

test("the team stops after three attempts and can be told to go on", async (t) => {
  let value = -1;
  const { seen, reply } = agents({
    goal: () => ({ plan: "", tasks: [task("a", "codex#1"), task("b", "codex#1", { dependsOn: ["a"] }), task("c", "agy#1")] }),
    task: (input) => input.task === "Write a" ? files("a", value > 0 ? value++ : value) : undefined,
    review: (_input, { who }) => who === "codex#2" ? "no JSON" : undefined,
    finished: () => "no JSON",
  });
  const { cli, root } = project(t, { "ok.test.mjs": OK_TEST }, reply);
  await cli.executeInput("/dev codex:implementer agy:implementer codex:reviewer");

  const stopped = await cli.executeInput("Make numbers");
  assert.equal(stopped.outcome, "blocked");
  assert.equal(seen.filter((s) => s.input.task === "Write a" && s.kind === "task").length, 3);
  assert.match(stopped.output, /\[STOP\] 2 of 3 tasks not finished/);
  assert.match(stopped.output, /- \*\*a\*\* \(Write a\): the tests failed\n- \*\*b\*\* \(Write b\): waits for a/);
  assert.ok(existsSync(join(root, "c.mjs")) && !existsSync(join(root, "a.mjs")), "finished work is kept, failed work is not applied");
  // The reviewer gave no usable answer, so the Master reviewed.
  assert.deepEqual(seen.filter((s) => s.kind === "review").map((s) => s.who), ["codex#2", "master"]);

  value = 1;
  const done = await cli.executeInput("/run --all");
  assert.equal(done.outcome, "completed");
  assert.match(done.output, /\[OK\] Done\n- \*\*Files:\*\* `a\.mjs`/, "the facts are shown without the Master's words");

  // Tasks of a member that no longer writes code go to someone who does.
  await cli.executeInput("/plan --auto More");
  await cli.executeInput("/team mode codex#1 plan");
  const before = seen.length;
  assert.equal((await cli.executeInput("/run --all")).outcome, "completed");
  assert.deepEqual([...new Set(seen.slice(before).filter((s) => s.kind === "task").map((s) => s.who))], ["agy#1"]);
});

test("cancelling ends the delivery, and it can continue later", async (t) => {
  let hang = true;
  let started;
  const running = new Promise((resolve) => { started = resolve; });
  const { seen, reply } = agents({
    task: (_input, { signal }) => {
      if (!hang) return undefined;
      started();
      return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    },
  });
  const { cli } = project(t, { "ok.test.mjs": OK_TEST }, reply);
  await cli.executeInput("/dev codex:implementer");
  const request = cli.executeInput("Make a");
  await running;
  await cli.cancelActive();
  await assert.rejects(request, /Cancelled/);
  assert.equal(seen.filter((s) => s.kind === "task").length, 1, "a cancelled task is not tried again");
  hang = false;
  assert.equal((await cli.executeInput("/run --all")).outcome, "completed");
});

test("new packages are installed only after the user approves", async (t) => {
  const tools = mkdtempSync(join(tmpdir(), "kynro-npm-"));
  writeFileSync(join(tools, "npm"), `#!/bin/sh
echo "$@" >> npm-calls.txt
if [ "$2" = --save-dev ]; then echo '{"dependencies":{"@x/lib":"1.0.0","ws":"8.0.0"},"devDependencies":{"tool":"1.0.0"}}' > package.json
else echo '{"dependencies":{"@x/lib":"1.0.0","ws":"8.0.0"}}' > package.json; fi
`);
  chmodSync(join(tools, "npm"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${tools}${delimiter}${path}`;
  t.after(() => {
    process.env.PATH = path;
    rmSync(tools, { recursive: true, force: true });
  });
  const { seen, reply } = agents({
    goal: () => ({
      plan: "", tasks: [task("a", "codex#1")],
      dependencies: ["@x/lib", "ws@8", "--global", "../up", "git+ssh://x/y", "https://x.y/z.tgz", 5], devDependencies: ["tool"],
    }),
  });
  const { cli, root, run } = project(t, { "ok.test.mjs": OK_TEST }, reply);
  await run("/dev codex:implementer");

  const asked = await cli.executeInput("Make a");
  assert.equal(asked.outcome, "waiting_approval");
  assert.match(asked.output, /needs packages the project does not have: @x\/lib, ws@8, tool/);
  assert.equal(seen.some((s) => s.kind === "task"), false);
  const pending = async () => (await cli.refreshSnapshot()).pendingApprovals;
  const [first] = await pending();
  assert.deepEqual([first.command, ...first.args], ["npm", "install", "--prefix", ".", "@x/lib", "ws@8"]);
  assert.equal((await cli.executeInput("/run --all")).outcome, "waiting_approval");
  assert.equal((await pending()).length, 1, "asking twice makes one approval");

  const denied = await cli.executeInput(`/deny ${first.id}`);
  assert.equal(denied.outcome, "blocked");
  assert.match(denied.output, /cannot start without these packages/);
  assert.equal(existsSync(join(root, "npm-calls.txt")), false);

  await cli.executeInput("/run --all");
  const tools2 = await cli.executeInput(`/approve ${(await pending())[0].id}`);
  assert.equal(tools2.outcome, "waiting_approval", "tools for development are a second installation");
  const done = await cli.executeInput(`/approve ${(await pending())[0].id}`);
  assert.equal(done.outcome, "completed");
  assert.match(done.output, /\*\*Packages:\*\* `@x\/lib`, `ws@8`, `tool`/);
  assert.equal(readFileSync(join(root, "npm-calls.txt"), "utf8"), "install --prefix . @x/lib ws@8\ninstall --save-dev tool\n");
});

test("with confirm-plan the team waits for the user", async (t) => {
  const { seen, reply } = agents();
  const { cli, run } = project(t, { "ok.test.mjs": OK_TEST }, reply);
  await run("/dev codex:implementer");
  await run("/settings confirm-plan on");
  const planned = await cli.executeInput("Make a");
  assert.equal(planned.outcome, undefined);
  assert.equal(seen.some((s) => s.kind === "task"), false);
  assert.equal((await cli.executeInput("/run --all")).outcome, "completed");
});

test("Git is set up without committing the user's files", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "kynro-nogit-"));
  const { reply } = agents();
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter({ provider: "codex", version: "0.180.0", onTurn: async ({ prompt }, context) => ({
    status: "completed", responseText: JSON.stringify(await reply(JSON.parse(prompt.split("\n").at(-1)), { prompt, ...context })),
  }) }));
  writeFileSync(join(root, "ok.test.mjs"), OK_TEST);
  const cli = new KynroCli({ projectRoot: root, registry, write: () => {} });
  t.after(async () => {
    await cli.close();
    rmSync(root, { recursive: true, force: true });
  });
  assert.equal((await cli.executeInput("/dev codex:implementer")).needsGit, true);
  const refused = await cli.executeInput("Make a");
  assert.equal(refused.needsGit, true);
  assert.match(refused.output, /\/dev --init-git/);

  await cli.executeInput("/dev --init-git");
  await cli.executeInput("/dev --init-git"); // Twice does no harm.
  assert.equal(runGit(root, ["ls-tree", "-r", "HEAD"]).stdout, "");
  assert.equal(runGit(root, ["rev-list", "--count", "HEAD"]).stdout.trim(), "1");
  assert.equal(runGit(root, ["status", "--porcelain"]).stdout, "?? ok.test.mjs\n");
  assert.equal((await cli.executeInput("Make a")).outcome, "completed");
  assert.equal((await cli.executeInput("/dev codex:implementer")).needsGit, undefined);
});
