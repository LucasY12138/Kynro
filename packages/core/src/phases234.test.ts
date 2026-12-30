import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "@kynro/store";
import { AdapterRegistry, FakeAdapter } from "@kynro/adapters";
import { initFixtureGitRepo, runGit, WorkspaceManager } from "@kynro/workspace";
import {
  CommsAndReviewEngine,
  FailoverManager,
  SessionCore,
  TeamPlanner,
} from "./index.js";

function setupGitTemp(t: test.TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kynro-p234-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initFixtureGitRepo(dir);
  writeFileSync(join(dir, "contract.ts"), "export type LoginResp = { ok: boolean };\n");
  writeFileSync(join(dir, "frontend.ts"), "export const form = 'v0';\n");
  writeFileSync(join(dir, "backend.ts"), "export const route = 'v0';\n");
  assert.equal(runGit(dir, ["add", "."]).ok, true);
  assert.equal(runGit(dir, ["commit", "-q", "-m", "init"]).ok, true);
  return dir;
}

test("Phase 2.1 & 2.2: /dev handles absent 3rd provider + duplicate provider instances; DAG schedules login example and rejects cycles", async (t) => {
  const dir = setupGitTemp(t);
  const store = new SessionStore({ dbPath: join(dir, ".kynro.db") });
  t.after(() => store.close());
  const ws = new WorkspaceManager(dir);
  t.after(() => ws.cleanupAll());

  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter({ provider: "codex", version: "0.180.0" }));
  registry.register(new FakeAdapter({ provider: "agy", version: "1.6.5" }));
  registry.register(new FakeAdapter({ provider: "claude", available: false }));

  const snap = store.createSession({
    projectRoot: dir,
    masterProvider: "codex",
    allowedProviders: ["codex", "agy", "claude"],
  });

  const planner = new TeamPlanner({ store, registry, workspace: ws, sessionId: snap.sessionId });

  // Launch team with TWO instances of codex + one agy + absent claude
  const dev = await planner.initDevTeam([
    { provider: "codex", role: "backend" },
    { provider: "codex", role: "frontend" },
    { provider: "agy", role: "reviewer" },
    { provider: "claude", role: "qa" },
  ]);

  assert.equal(dev.parallelWorktreesEnabled, true);
  assert.equal(dev.members.length, 3);
  assert.deepEqual(
    dev.members.map((m) => m.instanceId),
    ["codex#1", "codex#2", "agy#1"],
  );
  assert.equal(dev.skipped.length, 1);
  assert.equal(dev.skipped[0]?.provider, "claude");

  // Cyclic plan MUST be rejected!
  const cyclic = planner.proposeAndValidatePlan([
    { id: "a", title: "A", dependsOn: ["b"] },
    { id: "b", title: "B", dependsOn: ["a"] },
  ]);
  assert.equal(cyclic.ok, false);
  assert.ok(cyclic.reason?.includes("Cyclic dependency"));

  // Valid login DAG: contract first -> frontend & backend parallel -> integration last
  const loginPlan = planner.proposeAndValidatePlan([
    { id: "contract", title: "API contract", roleHint: "backend", dependsOn: [], claimedPaths: ["contract.ts"] },
    { id: "frontend", title: "Login UI", roleHint: "frontend", dependsOn: ["contract"], claimedPaths: ["frontend.ts"] },
    { id: "backend", title: "Login API", roleHint: "backend", dependsOn: ["contract"], claimedPaths: ["backend.ts"] },
    { id: "integration", title: "Integration test", roleHint: "reviewer", dependsOn: ["frontend", "backend"] },
  ]);
  assert.equal(loginPlan.ok, true);
  assert.equal(loginPlan.mode, "parallel");
  assert.deepEqual(loginPlan.waves, [["contract"], ["frontend", "backend"], ["integration"]]);
  assert.deepEqual(
    planner.getReadyTasks().map((x) => x.id),
    ["contract"],
  );
});

test("Phase 3.1 & 3.2: outbox dedupe, strict receipts (no fake read), partial broadcast failure, loop cap, and independent cross-review", async (t) => {
  const dir = setupGitTemp(t);
  const store = new SessionStore({ dbPath: join(dir, ".kynro.db") });
  t.after(() => store.close());

  const snap = store.createSession({
    projectRoot: dir,
    masterProvider: "codex",
    allowedProviders: ["codex", "agy"],
  });

  // Transport where agy#1 is online without read receipts, and codex#2 is disconnected!
  const comms = new CommsAndReviewEngine({
    store,
    sessionId: snap.sessionId,
    transport: {
      async deliver(receiver) {
        if (receiver === "codex#2") {
          return { delivered: false, supportsReadReceipt: false, error: "offline" };
        }
        return { delivered: true, supportsReadReceipt: false };
      },
    },
  });

  // Broadcast records per-recipient status: partial failure transparently visible, never fakes `read`!
  const bc = await comms.sendMessage({
    from: "codex#1",
    recipients: ["agy#1", "codex#2"],
    body: "Error code for invalid password is AUTH_401",
    kind: "broadcast",
    dedupeKey: "bc-1",
  });
  assert.equal(bc.ok, true);
  assert.equal(bc.receipts.find((r) => r.receiver === "agy#1")?.status, "unknown");
  assert.equal(bc.receipts.find((r) => r.receiver === "codex#2")?.status, "failed");

  // Duplicate dedupeKey returns deduplicated=true without re-inserting
  const dup = await comms.sendMessage({
    from: "codex#1",
    recipients: ["agy#1", "codex#2"],
    body: "Error code for invalid password is AUTH_401",
    kind: "broadcast",
    dedupeKey: "bc-1",
  });
  assert.equal(dup.deduplicated, true);

  // Out-of-order receipt transition rejected (cannot jump failed -> read directly)
  const badReceipt = comms.confirmReceipt(bc.message!.id, "codex#2", "read");
  assert.equal(badReceipt.ok, false);

  // Loop detection stops repeated discussion replies
  const disc = await comms.runBoundedDiscussion({
    topic: "Auth error code",
    participants: ["codex#1", "agy#1"],
    maxRounds: 4,
    respond: async () => "Same repeated question",
  });
  assert.equal(disc.stoppedReason, "duplicate_loop_detected");

  // Cross-review evidence checks
  store.saveTaskPlan(snap.sessionId, 1, [
    { id: "t-login", title: "Login endpoint", ownerInstanceId: "codex#1", dependsOn: [] },
  ]);

  // 1. Fake completion with failing tests rejected
  const failEv = comms.submitTaskEvidence({
    taskId: "t-login",
    authorInstanceId: "codex#1",
    diffText: "+export const login = () => false;",
    diffHash: "hash-v1",
    testOutput: "1 failing",
    testsPassed: false,
    testCommands: ["npm test"],
  });
  assert.equal(failEv.ok, false);

  // Cannot verify a task whose tests failed
  const verifyFail = comms.verifyCrossReview({
    taskId: "t-login",
    reviewerInstanceId: "agy#1",
    reviewedDiffHash: "hash-v1",
    verdict: "approved",
    comments: "rubber stamp",
  });
  assert.equal(verifyFail.ok, false);

  // 2. Submit passing evidence
  const passEv = comms.submitTaskEvidence({
    taskId: "t-login",
    authorInstanceId: "codex#1",
    diffText: "+export const login = () => true;",
    diffHash: "hash-v2",
    testOutput: "all passed",
    testsPassed: true,
    testCommands: ["npm test"],
  });
  assert.equal(passEv.ok, true);

  // 3. Self-review forbidden!
  const selfRev = comms.verifyCrossReview({
    taskId: "t-login",
    reviewerInstanceId: "codex#1",
    reviewedDiffHash: "hash-v2",
    verdict: "approved",
    comments: "looks good to me",
  });
  assert.equal(selfRev.ok, false);
  assert.ok(selfRev.reason?.includes("Self-review forbidden"));

  // 4. Stale diffHash rejected!
  const staleRev = comms.verifyCrossReview({
    taskId: "t-login",
    reviewerInstanceId: "agy#1",
    reviewedDiffHash: "hash-v1",
    verdict: "approved",
    comments: "reviewed old version",
  });
  assert.equal(staleRev.ok, false);
  assert.ok(staleRev.reason?.includes("Stale review evidence"));

  // 5. Independent reviewer on fresh diffHash succeeds -> task becomes verified!
  const goodRev = comms.verifyCrossReview({
    taskId: "t-login",
    reviewerInstanceId: "agy#1",
    reviewedDiffHash: "hash-v2",
    verdict: "approved",
    comments: "Verified against contract and tests.",
  });
  assert.equal(goodRev.ok, true);
  assert.equal(goodRev.verified, true);
  assert.equal(store.listTasks(snap.sessionId)[0]?.status, "verified");
});

test("Phase 4.1: bidirectional automatic failover (A -> B and B -> A), stale Master rejected, fail-closed when no safe candidate", async (t) => {
  const dir = setupGitTemp(t);
  const store = new SessionStore({ dbPath: join(dir, ".kynro.db") });
  t.after(() => store.close());

  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter({ provider: "codex", version: "0.180.0", remainingPercent: 70 }));
  registry.register(new FakeAdapter({ provider: "agy", version: "1.6.5", remainingPercent: 85 }));

  const snap = store.createSession({
    projectRoot: dir,
    masterProvider: "codex",
    allowedProviders: ["codex", "agy"],
    forbidExtraCost: true,
  });

  const core = new SessionCore({ store, registry, sessionId: snap.sessionId });
  const failover = new FailoverManager({
    store,
    core,
    registry,
    sessionId: snap.sessionId,
    maxFailovers: 3,
  });

  // Create a pending approval owned by codex
  const req = core.requestAction({
    actorId: "codex",
    command: "npm",
    args: ["install", "zod"],
  });
  assert.equal(req.status, "ask");

  // 1. Transient disconnect recovered on health check #2 -> NO switch!
  let checks = 0;
  const transient = await failover.handleFailure({
    reason: "disconnect",
    healthCheck: async () => {
      checks += 1;
      return checks === 2;
    },
  });
  assert.equal(transient.switched, false);
  assert.equal(transient.recoveredInPlace, true);
  assert.equal(core.getSnapshot().masterEpoch, 1);

  // 2. Explicit quota exhaustion on codex -> auto-failover codex -> agy (epoch 2)
  const fo1 = await failover.handleFailure({
    reason: "quota_exhausted",
    candidateOrder: ["codex", "agy"],
  });
  assert.equal(fo1.switched, true);
  assert.equal(fo1.newMaster, "agy");
  assert.equal(fo1.newEpoch, 2);
  assert.equal(fo1.preservedApprovalIds.length, 1);

  // Old Master codex returning with stale epoch 1 is REJECTED!
  await assert.rejects(() => core.runTurn("late command from codex", 1), /Stale master epoch/);

  // 3. Reverse direction: agy disconnects (health checks fail) -> auto-failover agy -> codex (epoch 3)
  const fo2 = await failover.handleFailure({
    reason: "disconnect",
    candidateOrder: ["agy", "codex"],
    healthCheck: async () => false,
  });
  assert.equal(fo2.switched, true);
  assert.equal(fo2.newMaster, "codex");
  assert.equal(fo2.newEpoch, 3);

  // 4. All candidates disqualified (overageRisk = possible while forbidExtraCost = true) -> fail closed!
  const registry2 = new AdapterRegistry();
  registry2.register(new FakeAdapter({ provider: "codex", version: "0.180.0", remainingPercent: 0 }));
  registry2.register(
    new FakeAdapter({
      provider: "agy",
      version: "1.6.5",
      remainingPercent: null,
      overageRisk: "possible",
    }),
  );
  const core2 = new SessionCore({ store, registry: registry2, sessionId: snap.sessionId });
  const foClosed = new FailoverManager({
    store,
    core: core2,
    registry: registry2,
    sessionId: snap.sessionId,
  });

  const paused = await foClosed.handleFailure({ reason: "quota_exhausted" });
  assert.equal(paused.switched, false);
  assert.equal(paused.paused, true);
  assert.equal(core2.getSnapshot().status, "paused");
  assert.ok(paused.recoveryHint && paused.recoveryHint.length > 0);
  await core.stop();
});
