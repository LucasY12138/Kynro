import test from "node:test";
import assert from "node:assert/strict";
import { KynroCli } from "@kynro/cli";
import { OK_TEST, project } from "./helpers.mjs";

const task = (id, ownerInstanceId, extra = {}) => ({ id, title: id, ownerInstanceId, dependsOn: [], claimedPaths: [`${id}.mjs`], ...extra });

test("Plan mode keeps a member to planning, and other planners comment before work starts", async (t) => {
  const seen = [];
  const { cli, run } = project(t, { "ok.test.mjs": OK_TEST }, (input, { prompt }) => {
    const who = /^You are (\S+)/.exec(prompt)[1];
    seen.push({ who, input });
    if (input.draft && !input.comments) return who === "agy#2" ? "not JSON" : { comments: "Name the file b.mjs" };
    if (input.goal) return { plan: input.comments ? "Second" : "First", tasks: [task(input.comments ? "b" : "a", "codex#1")] };
    return { files: [{ path: input.files[0].path, content: "1;\n" }] };
  });
  const dev = await run("/dev codex:backend:plan codex:implementer agy:planner agy:planner codex:qa:nap");
  assert.match(dev, /\[SKIP\] codex: Unknown mode 'nap'/);
  await run("/plan --auto Make a file");
  assert.deepEqual(seen.map((s) => s.who), ["codex#1", "agy#1", "agy#2", "codex#1"]);
  assert.deepEqual(seen[0].input.members.map((m) => m.instanceId), ["codex#2"], "a member in Plan mode receives no tasks");
  assert.equal(seen[1].input.draft.overview, "First");
  assert.deepEqual(seen[3].input.comments, [{ from: "agy#1", comments: "Name the file b.mjs" }]);
  const [planned] = await cli.tasks();
  assert.deepEqual([planned.id, planned.ownerInstanceId], ["b", "codex#2"]);

  // A change of mode counts at once, and is kept when the role changes.
  await run("/team mode codex#2 plan");
  await assert.rejects(run("/run b"), /codex#2 no longer writes code/);
  await assert.rejects(run("/plan --auto Again"), /Nobody on this team writes code/);
  await assert.rejects(run("/assign b codex#2"), /in Plan mode/);
  await run("/team role codex#2 qa");
  assert.equal((await cli.refreshSnapshot()).team.find((m) => m.instanceId === "codex#2").mode, "plan");
  await assert.rejects(run("/team mode codex#2 nap"), /Unknown mode/);
  await run("/team mode codex#2 default");
  assert.match(await run("/run b"), /Tests passed/);
});

test("Claude can join teams by default but never plans, and the setting survives a restart", async (t) => {
  const prompts = [];
  const { cli, root, registry, run } = project(t, { "ok.test.mjs": OK_TEST, "package.json": '{"name":"shop"}' }, (input, { prompt, provider }) => {
    prompts.push({ prompt, provider });
    if (input.goal) return { plan: "", tasks: [task("a", "claude#1")] };
    if (input.message) return { action: "answer", message: "Hi" };
    return { files: [{ path: "a.mjs", content: "1;\n" }] };
  }, { providers: ["codex", "agy", "claude"] });
  const dev = await run("/dev claude:implementer claude:planner claude:backend:plan");
  assert.match(dev, /initialized 1 team member/);
  assert.equal(dev.match(/\[SKIP\] claude: claude cannot read the project, so it cannot plan/g).length, 2);
  await assert.rejects(run("/team mode claude#1 plan"), /cannot plan/);
  await assert.rejects(run("/team role claude#1 planner"), /cannot plan/);
  await run("/plan --auto a");
  assert.match(await run("/run a"), /Tests passed/);

  // As the Master, Claude is told what the project contains, because it cannot open files.
  assert.match(await run("/model claude"), /Switched Master to claude/);
  await run("hello");
  assert.equal(prompts.at(-1).provider, "claude");
  assert.match(prompts.at(-1).prompt, /You cannot open files[\s\S]*ok\.test\.mjs[\s\S]*"name":"shop"/);
  assert.doesNotMatch(prompts[0].prompt, /You cannot open files/);

  await run("/model codex");
  assert.match(await run("/settings"), /allowExperimental: true[\s\S]*confirmPlan: +false/);
  await run("/settings allow-experimental off");
  await run("/settings confirm-plan on");
  await cli.close();
  const again = new KynroCli({ projectRoot: root, registry });
  t.after(() => again.close());
  assert.match((await again.executeInput("/dev codex:implementer claude:reviewer")).output, /\[SKIP\] claude: .*experimental/);
  assert.equal(again.getSnapshot().confirmPlan, true);
});
