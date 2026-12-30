import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionSnapshot } from "@kynro/protocol";
import { AdapterRegistry, FakeAdapter } from "@kynro/adapters";
import { SessionWorker, WorkerClient } from "./index.js";

function tempDir(t: test.TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kynro-bg-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Phase 4.2: foreground disconnects pause session; opt-in background survives disconnect, tracks pending approvals, and expires on TTL", async (t) => {
  const dir = tempDir(t);
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter({ provider: "codex", version: "0.180.0" }));

  // 1. Foreground control group: disconnecting pauses session
  const fgWorker = new SessionWorker({
    dbPath: join(dir, "fg.db"),
    socketPath: join(dir, "run", "fg.sock"),
    projectRoot: dir,
    registry,
  });
  await fgWorker.start();
  t.after(() => fgWorker.stop());

  const fgClient = new WorkerClient({ socketPath: fgWorker.socketPath, token: fgWorker.token });
  await fgClient.call("attach", { fromSeq: 0 });
  fgClient.close();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(fgWorker.core.getSnapshot().status, "paused");

  // 2. Background mode requires explicit confirmation
  const bgWorker = new SessionWorker({
    dbPath: join(dir, "bg.db"),
    socketPath: join(dir, "run", "bg.sock"),
    projectRoot: dir,
    registry,
  });
  await bgWorker.start();
  t.after(() => bgWorker.stop());

  const c1 = new WorkerClient({ socketPath: bgWorker.socketPath, token: bgWorker.token, controllerId: "cli-1" });
  await c1.call("attach", { fromSeq: 0 });
  await assert.rejects(() => c1.call("background.enable", { confirmed: false }), /Explicit user confirmation/);

  const enabled = await c1.call<SessionSnapshot>("background.enable", {
    confirmed: true,
    ttlMinutes: 15,
  });
  assert.equal(enabled.mode, "background");
  assert.ok(enabled.backgroundConsent?.expiresAt);

  // Queue an approval-gated action (npm install) while allowing unrelated work to run
  const apprReq = bgWorker.core.requestAction({
    actorId: "codex",
    command: "npm",
    args: ["install", "express"],
  });
  assert.equal(apprReq.status, "ask");

  // Client disconnects (closing terminal) -> worker stays ACTIVE in background!
  c1.close();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(bgWorker.core.getSnapshot().status, "active");
  assert.equal(bgWorker.core.getSnapshot().mode, "background");

  // Unrelated approved task runs while disconnected; approval-gated npm install stays pending
  const unrelatedExec = await bgWorker.core.executeCommandIdempotent({
    idempotencyKey: "bg-test-once",
    approvalId: null,
    masterEpoch: 1,
    actorId: "codex",
    actionKind: "command_run",
    command: process.execPath,
    args: ["-v"],
    cwd: dir,
  });
  assert.equal(unrelatedExec.ok, true);
  assert.equal(bgWorker.store.listApprovals(bgWorker.sessionId, "pending").length, 1);

  // Reconnect from a new CLI window -> sees same session, pending approval, and completed test!
  const c2 = new WorkerClient({ socketPath: bgWorker.socketPath, token: bgWorker.token, controllerId: "cli-2" });
  const reattached = await c2.call<{ snapshot: SessionSnapshot }>("attach", { fromSeq: 0 });
  assert.equal(reattached.snapshot.mode, "background");
  assert.equal(reattached.snapshot.pendingApprovals.length, 1);
  c2.close();

  // Simulated OS sleep past TTL -> checkBackgroundExpiry halts & reverts to paused foreground!
  const futureMs = Date.parse(enabled.backgroundConsent!.expiresAt) + 5000;
  const expired = await bgWorker.checkBackgroundExpiry(futureMs);
  assert.equal(expired, true);
  assert.equal(bgWorker.core.getSnapshot().status, "paused");
  assert.equal(bgWorker.core.getSnapshot().mode, "foreground");
});
