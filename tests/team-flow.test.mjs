import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KynroCli } from "@kynro/cli";
import { AdapterRegistry, FakeAdapter } from "@kynro/adapters";
import { initFixtureGitRepo, runGit } from "@kynro/workspace";

test("CLI runs claimed changes and only applies the independently reviewed, passing candidate", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "team-flow-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initFixtureGitRepo(root);
  const target = join(root, "value.mjs");
  writeFileSync(target, "export default 1;");
  writeFileSync(
    join(root, "value.test.mjs"),
    `
    import test from "node:test";
    import assert from "node:assert/strict";
    import value from "./value.mjs";
    test("value", () => assert.equal(value, 2));
  `,
  );
  assert.ok(runGit(root, ["add", "."]).ok);
  assert.ok(runGit(root, ["commit", "-qm", "fixture"]).ok);
  let value = 3;
  let verdict = "changes_requested";
  const registry = new AdapterRegistry();
  registry.register(
    new FakeAdapter({
      provider: "codex",
      version: "0.180.0",
      onTurn: async () => ({
        status: "completed",
        responseText: JSON.stringify({
          files: [{ path: "value.mjs", content: `export default ${value};` }],
        }),
      }),
    }),
  );
  registry.register(
    new FakeAdapter({
      provider: "agy",
      version: "1.6.5",
      onTurn: async ({ prompt }) => {
        const { diffHash } = JSON.parse(prompt.split("\n").at(-1));
        return {
          status: "completed",
          responseText: JSON.stringify({ verdict, diffHash, comments: "Checked value" }),
        };
      },
    }),
  );
  const cli = new KynroCli({ projectRoot: root, registry });
  t.after(() => cli.close());
  await cli.executeInput("/dev codex:lead agy:reviewer");
  await cli.executeInput("/plan Set value to two");
  assert.match((await cli.executeInput("/run task-1 value.mjs")).output, /Tests failed/);
  value = 2;
  const run = await cli.executeInput("/run task-1 value.mjs");
  assert.match(run.output, /Tests passed/);
  const sessionId = cli.getSnapshot().sessionId;
  await cli.close();
  await cli.openSession(sessionId);
  await assert.rejects(cli.executeInput("/review task-1 codex#1"), /Self-review/);
  assert.match((await cli.executeInput("/review task-1 agy#1")).output, /verified=false/);
  assert.equal(readFileSync(target, "utf8"), "export default 1;");
  verdict = "approved";
  writeFileSync(target, "user edit");
  await assert.rejects(cli.executeInput("/review task-1 agy#1"), /Workspace changed/);
  assert.equal(readFileSync(target, "utf8"), "user edit");
  writeFileSync(target, "export default 1;");
  assert.match((await cli.executeInput("/review task-1 agy#1")).output, /verified=true/);
  assert.equal(readFileSync(target, "utf8"), "export default 2;");
});

test("Master DAG runs parallel tasks then checks the dependent task against both accepted edits", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "team-dag-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initFixtureGitRepo(root);
  writeFileSync(
    join(root, "check.test.mjs"),
    `
    import test from "node:test";
    import assert from "node:assert/strict";
    import {existsSync} from "node:fs";
    test("dependencies", () => {
      if (existsSync("result.txt")) {
        assert.ok(existsSync("a.txt") && existsSync("b.txt"));
      }
    });
  `,
  );
  assert.ok(runGit(root, ["add", "."]).ok);
  assert.ok(runGit(root, ["commit", "-qm", "fixture"]).ok);
  const registry = new AdapterRegistry();
  const tasks = ["a", "b", "result"].map((id) => ({
    id,
    title: id,
    ownerInstanceId: id === "b" ? "agy#1" : "codex#1",
    dependsOn: id === "result" ? ["a", "b"] : [],
    claimedPaths: [id + ".txt"],
  }));
  for (const provider of ["codex", "agy"]) {
    registry.register(
      new FakeAdapter({
        provider,
        version: provider === "agy" ? "1.6.5" : "0.180.0",
        onTurn: async ({ prompt }) => {
          const input = JSON.parse(prompt.split("\n").at(-1));
          let response;
          if (input.goal) response = { tasks };
          else if (input.diffHash)
            response = { diffHash: input.diffHash, verdict: "approved", comments: "Checked" };
          else response = { files: [{ path: input.files[0].path, content: input.task }] };
          return { status: "completed", responseText: JSON.stringify(response) };
        },
      }),
    );
  }
  const cli = new KynroCli({ projectRoot: root, registry });
  t.after(() => cli.close());
  await cli.executeInput("/dev codex agy");
  assert.match((await cli.executeInput("/plan --auto Build the example")).output, /parallel/);
  await assert.rejects(cli.executeInput("/run result"), /dependencies/);
  assert.match((await cli.executeInput("/run --ready")).output, /Tests passed for b/);
  await cli.executeInput("/review a agy#1");
  await cli.executeInput("/review b codex#1");
  assert.match((await cli.executeInput("/run --ready")).output, /Tests passed for result/);
  await cli.executeInput("/review result agy#1");
  assert.equal(readFileSync(join(root, "result.txt"), "utf8"), "result");
});

test("a new plan replaces unstarted tasks, and discarding keeps verified work", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "team-replan-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initFixtureGitRepo(root);
  writeFileSync(join(root, "ok.test.mjs"), 'import test from "node:test"; test("ok", () => {});');
  assert.ok(runGit(root, ["add", "."]).ok);
  assert.ok(runGit(root, ["commit", "-qm", "fixture"]).ok);
  const registry = new AdapterRegistry();
  for (const provider of ["codex", "agy"]) {
    registry.register(
      new FakeAdapter({
        provider,
        version: provider === "agy" ? "1.6.5" : "0.180.0",
        models: [{ id: `${provider}-large`, name: "Large" }],
        onTurn: async ({ prompt }) => {
          const input = JSON.parse(prompt.split("\n").at(-1));
          let response;
          if (input.goal) {
            response = { tasks: input.goal.split(" ").map((id) => (
              { id, title: id, ownerInstanceId: "codex#1", dependsOn: [], claimedPaths: [id + ".txt"] })) };
          } else if (input.diffHash) response = { diffHash: input.diffHash, verdict: "approved", comments: "Checked" };
          else response = { files: [{ path: input.files[0].path, content: "line\n" }] };
          return { status: "completed", responseText: JSON.stringify(response) };
        },
      }),
    );
  }
  const cli = new KynroCli({ projectRoot: root, registry });
  t.after(() => cli.close());
  const ids = async () => (await cli.tasks()).map((task) => task.id).sort();
  await cli.executeInput("/dev codex:lead agy:reviewer");
  await cli.executeInput("/plan --auto one two");
  await cli.executeInput("/run one");
  assert.match((await cli.taskDetail("one")).diff, /\+\+\+ b\/one\.txt\n\+line\n/, "new files appear in the diff");
  await cli.executeInput("/review one agy#1");
  assert.equal((await cli.taskDetail("one")).reviews.at(-1).comments, "Checked");

  await cli.executeInput("/plan --auto three");
  assert.deepEqual(await ids(), ["one", "three"], "the unstarted task is replaced, the verified one stays");
  assert.match((await cli.executeInput("/plan --discard")).output, /Discarded three/);
  assert.deepEqual(await ids(), ["one"]);
  assert.equal(readFileSync(join(root, "one.txt"), "utf8"), "line\n");

  // A smaller team replaces the old one, so nothing is assigned to a member who left.
  await cli.executeInput("/dev codex:lead codex:general");
  assert.deepEqual((await cli.refreshSnapshot()).team.map((m) => m.instanceId), ["codex#1", "codex#2"]);
  assert.match((await cli.executeInput("/model")).output, /agy: agy-large/);
});

test("each team member runs on its own model", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "team-models-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const started = [];
  class RecordingAdapter extends FakeAdapter {
    createInstance() {
      return new RecordingAdapter({ provider: this.provider, version: "0.180.0", models });
    }
    async start(opts) {
      started.push(opts.model);
      return super.start(opts);
    }
  }
  const models = [{ id: "large", name: "Large" }, { id: "small", name: "Small" }];
  const registry = new AdapterRegistry();
  registry.register(new RecordingAdapter({ provider: "codex", version: "0.180.0", models }));
  const cli = new KynroCli({ projectRoot: root, registry });
  t.after(() => cli.close());

  const dev = await cli.executeInput("/dev codex/large:lead codex:general codex/missing:qa");
  assert.match(dev.output, /codex#1 .*model=large/);
  assert.match(dev.output, /codex#2 .*model=default/);
  assert.match(dev.output, /\[SKIP\] codex: 'missing' is not a model/);
  await cli.executeInput("/team model codex#2 small");
  await cli.executeInput("/broadcast hello");
  assert.deepEqual(started.sort(), ["large", "small"]);

  await assert.rejects(cli.executeInput("/team model codex#2 missing"), /not a model/);
  await cli.executeInput("/team role codex#2 reviewer");
  assert.equal((await cli.refreshSnapshot()).team[1].model, "small", "changing the role keeps the model");
  assert.match((await cli.executeInput("/team model codex#2 default")).output, /default model/);
  assert.equal((await cli.refreshSnapshot()).team[1].model, null);
});

test("the planner reads the project and writes a plan that implementers and reviewers receive", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "team-roles-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initFixtureGitRepo(root);
  writeFileSync(join(root, "existing.mjs"), "export const existing = 1;\n");
  writeFileSync(join(root, "ok.test.mjs"), 'import test from "node:test"; test("ok", () => {});');
  assert.ok(runGit(root, ["add", "."]).ok);
  assert.ok(runGit(root, ["commit", "-qm", "fixture"]).ok);
  writeFileSync(join(root, ".env"), "SECRET=1");
  const seen = [];
  class Agent extends FakeAdapter {
    createInstance() {
      return new Agent({ provider: this.provider, version: this.provider === "agy" ? "1.6.5" : "0.180.0" });
    }
    async start(opts) {
      this.cwd = opts.cwd;
      return super.start(opts);
    }
    async send({ prompt, timeoutMs }) {
      const input = JSON.parse(prompt.split("\n").at(-1));
      const has = (name) => existsSync(join(this.cwd, name));
      seen.push({ provider: this.provider, prompt, input, timeoutMs, cwd: this.cwd, project: has("existing.mjs"), env: has(".env") });
      if (input.goal) {
        writeFileSync(join(this.cwd, "existing.mjs"), "stray edit");
        // Agents that use tools talk before answering, and may assign work to the planner itself.
        return { status: "completed", responseText: `I read {the project}.\n\`\`\`json\n${JSON.stringify({
          plan: "## Interfaces\n`feature` is the number 2.",
          tasks: [{
            id: "feature", title: "Add feature", description: "Export feature from feature.mjs.",
            ownerInstanceId: "codex#1", dependsOn: [], claimedPaths: ["feature.mjs"],
          }],
        }, null, 2)}\n\`\`\`` };
      }
      const reply = input.diffHash
        ? { verdict: "approved", diffHash: input.diffHash, comments: "Matches the plan" }
        : { files: [{ path: "feature.mjs", content: "export const feature = 2;\n" }] };
      return { status: "completed", responseText: JSON.stringify(reply) };
    }
  }
  const registry = new AdapterRegistry();
  registry.register(new Agent({ provider: "codex", version: "0.180.0" }));
  registry.register(new Agent({ provider: "agy", version: "1.6.5" }));
  const cli = new KynroCli({ projectRoot: root, registry });
  t.after(() => cli.close());

  // The planner need not be the Master (codex).
  const dev = await cli.executeInput("/dev codex:reviewer agy:planner codex:implement codex:wizard");
  assert.match(dev.output, /codex#2 .*role=implementer/);
  assert.match(dev.output, /\[SKIP\] codex: Unknown role 'wizard'/);
  await cli.executeInput("/plan --auto Add a feature");
  const [planning] = seen;
  assert.equal(planning.provider, "agy");
  assert.match(planning.prompt, /plan mode/);
  assert.deepEqual([planning.project, planning.env], [true, false], "sees committed files only");
  assert.ok(planning.timeoutMs > 120_000);
  assert.deepEqual(planning.input.members.map((m) => [m.instanceId, m.role]), [["codex#2", "implementer"]]);
  assert.equal(existsSync(planning.cwd), false, "the copy is deleted");
  assert.equal(readFileSync(join(root, "existing.mjs"), "utf8"), "export const existing = 1;\n");
  assert.equal((await cli.tasks())[0].ownerInstanceId, "codex#2", "work goes to an implementer");
  const shown = (await cli.executeInput("/plan --show")).output;
  assert.match(shown, /## Interfaces/);
  assert.match(shown, /Export feature from feature\.mjs/);

  await assert.rejects(cli.executeInput("/assign feature codex#1"), /is a reviewer and does not implement/);
  await cli.executeInput("/run feature");
  await cli.executeInput("/review feature codex#1");
  for (const { input, project } of seen.slice(1)) {
    assert.equal(input.specification, "Export feature from feature.mjs.");
    assert.match(input.plan, /`feature` is the number 2/);
    assert.equal(project, false);
  }
  assert.equal(readFileSync(join(root, "feature.mjs"), "utf8"), "export const feature = 2;\n");

  // A changed goal reaches the planner together with the plan it replaces.
  await cli.executeInput("/plan --auto Another feature");
  assert.equal(seen.at(-1).input.previousPlan, undefined);
  assert.deepEqual(seen.at(-1).input.finishedTasks, ["feature"]);
  await cli.executeInput("/plan --auto Another feature, but smaller");
  assert.match(seen.at(-1).input.previousPlan.plan, /Interfaces/);
});

test("the Master delegates to a designer and a role the user created", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "team-master-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initFixtureGitRepo(root);
  assert.ok(runGit(root, ["commit", "-qm", "fixture", "--allow-empty"]).ok);
  const seen = [];
  class Agent extends FakeAdapter {
    createInstance() {
      return new Agent({ provider: this.provider, version: "0.180.0" });
    }
    async start(opts) {
      this.cwd = opts.cwd;
      return super.start(opts);
    }
    async send({ prompt }) {
      let input;
      try { input = JSON.parse(prompt.split("\n").at(-1)); } catch { return { status: "completed", responseText: "solo reply" }; }
      seen.push({ prompt, input, design: existsSync(join(this.cwd, "docs/design.md")) });
      let reply;
      if (input.message === "What is this?") return { status: "completed", responseText: "Plain words" };
      if (input.message) reply = { action: "delegate", message: "The designer starts", goal: `Brief: ${input.message}` };
      else if (input.goal) {
        const owner = (role) => input.members.find((m) => m.role === role).instanceId;
        reply = { plan: "Design first", tasks: [
          { id: "design", title: "Design", description: "Design it", ownerInstanceId: owner("designer"), dependsOn: [], claimedPaths: ["docs/design.md"] },
          { id: "page", title: "Page", description: "Build it", ownerInstanceId: owner("動畫師"), dependsOn: ["design"], claimedPaths: ["page.mjs", "page.test.mjs"] },
        ] };
      } else if (input.diffHash) reply = { verdict: "approved", diffHash: input.diffHash, comments: "Good" };
      else reply = { files: input.files.map(({ path }) => ({
        path, content: path.includes("test") ? 'import test from "node:test"; test("ok", () => {});\n' : "blue #00f\n".replace(/^/, path.endsWith("mjs") ? "// " : ""),
      })) };
      return { status: "completed", responseText: JSON.stringify(reply) };
    }
  }
  const registry = new AdapterRegistry();
  registry.register(new Agent({ provider: "codex", version: "0.180.0" }));
  const cli = new KynroCli({ projectRoot: root, registry });
  t.after(() => cli.close());

  await assert.rejects(cli.executeInput("/role add planner implement Mine"), /built-in name/);
  await assert.rejects(cli.executeInput("/role add x sleep Nap"), /Unknown mode 'sleep'/);
  await cli.executeInput("/role add 動畫師 implement Add motion with CSS");
  await cli.executeInput("/role add critic review Look for clutter");
  assert.match((await cli.executeInput("/role")).output, /critic \| mode=review \| yours \| Look for clutter/);

  // No planner on the team: the Master writes the plan. The reviewer by custom role takes no tasks.
  await cli.executeInput("/dev codex:designer codex:動畫師 codex:critic");
  await cli.executeInput("/settings confirm-plan on");
  const asked = await cli.executeInput("Make a page");
  assert.match(asked.output, /\[master\] The designer starts[\s\S]*Plan validated/);
  assert.equal(asked.goal, "Brief: Make a page");
  assert.match(seen[0].prompt, /^You are master/);
  assert.deepEqual(seen[0].input.team.map((m) => m.role), ["designer", "動畫師", "critic"]);
  assert.equal(seen[1].input.goal, "Brief: Make a page");
  assert.deepEqual(seen[1].input.members.map((m) => m.role), ["designer", "動畫師"]);
  await assert.rejects(cli.executeInput("/assign page codex#3"), /does not implement/);

  // A design needs no tests, and the next task receives its files.
  assert.match((await cli.executeInput("/run design")).output, /passed/);
  assert.match(seen.at(-1).prompt, /product designer/);
  await cli.executeInput("/review design codex#3");
  assert.match(seen.at(-1).prompt, /Look for clutter/);
  await cli.executeInput("/run page");
  assert.match(seen.at(-1).prompt, /Add motion with CSS/);
  assert.deepEqual(seen.at(-1).input.dependencies[0].files, [{ path: "docs/design.md", content: "blue #00f\n" }]);

  // Answers create no plan. The Master remembers the conversation and sees applied, uncommitted work.
  assert.equal((await cli.executeInput("What is this?")).output, "[master] Plain words");
  assert.equal(seen.at(-1).input.conversation[0].user, "Make a page");
  assert.equal(seen.at(-1).design, true);
  assert.match((await cli.executeInput("/solo hi")).output, /solo reply/);

  await assert.rejects(cli.executeInput("/role remove critic"), /codex#3 still has this role/);
  await cli.executeInput("/team role codex#3 reviewer");
  await cli.executeInput("/role remove critic");
  assert.doesNotMatch((await cli.executeInput("/role")).output, /critic/);
});
