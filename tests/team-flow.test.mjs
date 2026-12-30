import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
