import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "@kynro/store";
import { AdapterRegistry, FakeAdapter } from "@kynro/adapters";
import { SessionCore } from "./index.js";

function tempWorkspace(t: test.TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kynro-core-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("single-agent coding, test execution, bidirectional Master switch (A <-> B), and resume", async (t) => {
  const dir = tempWorkspace(t);
  const dbPath = join(dir, ".kynro.db");

  // Create a tiny sample JS module + node:test file
  writeFileSync(join(dir, "math.mjs"), "export function add(a, b) { return a - b; }\n");
  writeFileSync(
    join(dir, "math.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { add } from "./math.mjs";
test("add sums numbers", () => { assert.equal(add(2, 3), 5); });
`,
  );

  const codexFake = new FakeAdapter({
    provider: "codex",
    version: "0.180.0",
    remainingPercent: 85,
    onTurn: async (input, ctx) => {
      if (input.prompt.includes("fix add")) {
        const readRes = await input.executeTool!({ id: "t1", kind: "file_read", path: "math.mjs" });
        assert.equal(readRes.ok, true);
        assert.ok(readRes.output?.includes("a - b"));

        const writeRes = await input.executeTool!({
          id: "t2",
          kind: "file_write",
          path: "math.mjs",
          content: "export function add(a, b) { return a + b; }\n",
        });
        assert.equal(writeRes.ok, true);

        const testRes = await input.executeTool!({
          id: "t3",
          kind: "command_run",
          command: process.execPath,
          args: ["--test", "math.test.mjs"],
        });
        assert.equal(testRes.ok, true);
        ctx.emit({ type: "delta", text: "Fixed add() and verified tests pass." });
        return { status: "completed", responseText: "Fixed add() and verified tests pass." };
      }
      return {
        status: "completed",
        responseText: `Codex resumed with context: ${Boolean(input.handoffContext)}`,
      };
    },
  });

  const agyFake = new FakeAdapter({
    provider: "agy",
    version: "1.6.5",
    remainingPercent: 90,
    onTurn: async (input) => {
      const testRes = await input.executeTool!({
        id: "t4",
        kind: "command_run",
        command: process.execPath,
        args: ["--test", "math.test.mjs"],
      });
      assert.equal(testRes.ok, true);
      return {
        status: "completed",
        responseText: `Agy verified tests after handoff=${Boolean(input.handoffContext)}`,
      };
    },
  });

  const claudeFake = new FakeAdapter({
    provider: "claude",
    version: "2.1.358",
    available: true,
    loginVerified: true,
  });

  const registry = new AdapterRegistry();
  registry.register(codexFake);
  registry.register(agyFake);
  registry.register(claudeFake);

  const store = new SessionStore({ dbPath });
  const snap = store.createSession({
    projectRoot: dir,
    masterProvider: "codex",
    allowedProviders: ["codex", "agy"],
  });

  const core = new SessionCore({ store, registry, sessionId: snap.sessionId });

  // 1. Codex reads, fixes, and tests the sample file
  const turn1 = await core.runTurn("Please fix add in math.mjs");
  assert.equal(turn1.status, "completed");
  assert.deepEqual(turn1.appliedChanges, ["math.mjs"]);
  assert.equal(turn1.testsRun.length, 1);
  assert.equal(turn1.testsRun[0]?.passed, true);
  assert.ok(readFileSync(join(dir, "math.mjs"), "utf8").includes("a + b"));

  // 2. Switching to unauthorized/experimental provider fails and preserves previous Master!
  const badSwitch = await core.switchMaster({ provider: "claude" });
  assert.equal(badSwitch.ok, false);
  assert.equal(core.getSnapshot().masterProvider, "codex");
  assert.equal(core.getSnapshot().masterEpoch, 1);

  // 3. Switch A (codex) -> B (agy)
  const swToAgy = await core.switchMaster({ provider: "agy", model: "gemini-2.5-pro" });
  assert.equal(swToAgy.ok, true);
  assert.equal(swToAgy.snapshot.masterProvider, "agy");
  assert.equal(swToAgy.snapshot.masterEpoch, 2);

  // Stale epoch rejected
  await assert.rejects(() => core.runTurn("stale command", 1), /Stale master epoch/);

  const turn2 = await core.runTurn("Verify math tests");
  assert.equal(turn2.status, "completed");
  assert.ok(turn2.responseText.includes("handoff=true"));

  // 4. Switch back B (agy) -> A (codex) — should resume codex's saved native session!
  const swBackToCodex = await core.switchMaster({ provider: "codex" });
  assert.equal(swBackToCodex.ok, true);
  assert.equal(swBackToCodex.snapshot.masterEpoch, 3);
  assert.equal(swBackToCodex.resumedNativeSession, true);

  const turn3 = await core.runTurn("Continue on codex");
  assert.equal(turn3.status, "completed");
  assert.ok(turn3.responseText.includes("context: true"));

  await core.stop();
  store.close();

  // 5. Re-open DB from disk and verify session resume preserves epoch & history
  const store2 = new SessionStore({ dbPath });
  const core2 = new SessionCore({ store: store2, registry, sessionId: snap.sessionId });
  const recovered = await core2.recoverAndResume();
  assert.equal(recovered.snapshot.masterProvider, "codex");
  assert.equal(recovered.snapshot.masterEpoch, 3);
  assert.equal(recovered.resumedNative, true);

  await core2.stop();
  store2.close();
});

test("denied commands leave zero execution records; approvals are single-use and non-replayable", async (t) => {
  const dir = tempWorkspace(t);
  const store = new SessionStore({ dbPath: join(dir, "kynro.db") });
  const snap = store.createSession({
    projectRoot: dir,
    masterProvider: "codex",
    allowedProviders: ["codex", "agy"],
  });

  const registry = new AdapterRegistry();
  const codexFake = new FakeAdapter({
    provider: "codex",
    version: "0.180.0",
    onTurn: async (input) => {
      // Attempt reading forbidden .env -> denied!
      const envRead = await input.executeTool!({ id: "deny1", kind: "file_read", path: ".env" });
      assert.equal(envRead.status, "denied");

      // Attempt git commit -> requires approval!
      const commitAsk = await input.executeTool!({
        id: "ask1",
        kind: "command_run",
        command: "git",
        args: ["commit", "-m", "should ask"],
      });
      assert.equal(commitAsk.status, "waiting_approval");
      return { status: "waiting_approval", responseText: "Waiting for approval." };
    },
  });
  registry.register(codexFake);

  const core = new SessionCore({ store, registry, sessionId: snap.sessionId });
  const turn = await core.runTurn("try forbidden read and commit");
  assert.equal(turn.status, "waiting_approval");
  assert.equal(turn.pendingApprovals.length, 1);

  // Zero execution records for denied file_read or unapproved git commit!
  assert.equal(store.listActionExecutions(snap.sessionId).length, 0);

  // Deny the approval -> still zero execution records!
  const apprId = turn.pendingApprovals[0]!;
  const denied = await core.decideApproval({ approvalId: apprId, approve: false, note: "not yet" });
  assert.equal(denied.ok, true);
  assert.equal(denied.executed, false);
  assert.equal(store.listActionExecutions(snap.sessionId).length, 0);

  // Duplicate approval on already-denied request rejected
  const dup = await core.decideApproval({ approvalId: apprId, approve: true });
  assert.equal(dup.ok, false);
  assert.equal(store.listActionExecutions(snap.sessionId).length, 0);

  await core.stop();
  store.close();
});
