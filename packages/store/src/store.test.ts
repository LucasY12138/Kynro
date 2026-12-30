import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { containsCredential, MIGRATIONS, redactCredentials, SessionStore, StoreReadOnlyError } from "./index.js";

function tempDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "kynro-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("migrations up, down rollback, and pre-migration backup work cleanly", (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "kynro.db");

  // Start at migration v1 only
  const store1 = new SessionStore({ dbPath, migrations: MIGRATIONS.slice(0, 1) });
  assert.equal(store1.getSchemaVersion(), 1);
  assert.ok(store1.listTables().includes("sessions"));
  assert.ok(!store1.listTables().includes("action_executions"));
  store1.upsertProject({ rootPath: "/default", allowedProviders: ["codex", "agy"] });
  store1.upsertProject({ rootPath: "/chosen", allowedProviders: ["codex"] });
  store1.close();

  // Upgrade to the latest version -> should create pre-migration backup
  const store2 = new SessionStore({ dbPath, migrations: MIGRATIONS });
  assert.equal(store2.getSchemaVersion(), 6);
  const migrated = (rootPath: string) => store2.upsertProject({ rootPath });
  assert.deepEqual(migrated("/default").allowedProviders, ["codex", "agy", "claude"]);
  assert.deepEqual(migrated("/chosen").allowedProviders, ["codex"], "a list the user chose is kept");
  assert.deepEqual([migrated("/default").allowExperimental, migrated("/default").confirmPlan], [true, false]);
  assert.ok(store2.lastBackupPath && existsSync(store2.lastBackupPath));
  assert.ok(store2.listTables().includes("action_executions"));
  assert.ok(store2.listTables().includes("turns"));
  assert.ok(store2.listTables().includes("team_members"));
  assert.ok(store2.listTables().includes("reviews"));

  // Rollback from v6 -> v1 -> v0 and re-apply
  const revertedTo1 = store2.migrateDown(1);
  assert.deepEqual(revertedTo1, [6, 5, 4, 3, 2]);
  assert.equal(store2.getSchemaVersion(), 1);
  assert.ok(!store2.listTables().includes("action_executions"));
  assert.ok(!store2.listTables().includes("team_members"));

  const revertedTo0 = store2.migrateDown(0);
  assert.deepEqual(revertedTo0, [1]);
  assert.equal(store2.getSchemaVersion(), 0);
  assert.deepEqual(store2.listTables(), ["schema_migrations"]);

  const reapplied = store2.migrateUp();
  assert.deepEqual(reapplied, [1, 2, 3, 4, 5, 6]);
  assert.equal(store2.getSchemaVersion(), 6);
  store2.close();
});

test("corrupted database enters read-only recovery mode instead of overwriting", (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "corrupt.db");
  writeFileSync(dbPath, "NOT A VALID SQLITE DATABASE HEADER !@#$%");

  const store = new SessionStore({ dbPath });
  assert.equal(store.readOnlyRecovery, true);
  assert.ok(store.recoveryReason && store.recoveryReason.length > 0);
  assert.throws(
    () => store.createSession({ projectRoot: dir, masterProvider: "codex" }),
    StoreReadOnlyError,
  );
  store.close();
});

test("atomic Master switch, event replay, secret redaction, and idempotent executions", (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "session.db");
  const store = new SessionStore({ dbPath });

  const snap = store.createSession({
    projectRoot: dir,
    masterProvider: "codex",
    masterModel: "default",
  });
  assert.equal(snap.masterEpoch, 1);
  assert.equal(snap.lastSeq, 1);

  // Switch epoch 1 -> 2
  const sw = store.switchMasterAtomic({
    sessionId: snap.sessionId,
    expectedEpoch: 1,
    nextProvider: "agy",
    nextModel: "gemini-2.5-pro",
    reason: "user /model",
    actor: "cli",
  });
  assert.equal(sw.ok, true);
  if (sw.ok) {
    assert.equal(sw.newEpoch, 2);
    assert.equal(sw.event.type, "master.switched");
  }

  // Stale epoch rejected
  const stale = store.switchMasterAtomic({
    sessionId: snap.sessionId,
    expectedEpoch: 1,
    nextProvider: "codex",
    nextModel: null,
    reason: "stale",
    actor: "cli",
  });
  assert.deepEqual(stale, { ok: false, reason: "stale_master_epoch" });

  // Event redaction
  const evt = store.appendEvent(snap.sessionId, "turn.started", "agy", {
    note: "api_key=sk-1234567890abcdef123456",
    token: "super-secret-token",
  });
  assert.ok(!JSON.stringify(evt.payload).includes("sk-1234567890"));
  assert.equal(evt.payload.token, "[REDACTED]");

  // Replay since seq 1
  const replayed = store.getEventsSince(snap.sessionId, 1);
  assert.equal(replayed.length, 2);
  assert.equal(replayed[0]?.type, "master.switched");
  assert.equal(replayed[1]?.type, "turn.started");

  // Idempotent action execution claim + simulated SIGKILL recovery
  const claim1 = store.claimActionExecution({
    idempotencyKey: "idem-1",
    sessionId: snap.sessionId,
    masterEpoch: 2,
    actorId: "agy",
    actionKind: "command_run",
    command: "npm",
    args: ["test"],
    cwd: dir,
  });
  assert.equal(claim1.claimed, true);

  // Simulate restart without finishing execution
  const interrupted = store.reconcileInterruptedExecutions(snap.sessionId);
  assert.equal(interrupted.length, 1);
  assert.equal(interrupted[0]?.status, "aborted_unknown");

  // Replay tries to claim same idempotencyKey -> blocked!
  const claim2 = store.claimActionExecution({
    idempotencyKey: "idem-1",
    sessionId: snap.sessionId,
    masterEpoch: 2,
    actorId: "agy",
    actionKind: "command_run",
    command: "npm",
    args: ["test"],
    cwd: dir,
  });
  assert.equal(claim2.claimed, false);
  if (!claim2.claimed) {
    assert.equal(claim2.existing.status, "aborted_unknown");
  }

  // Export redacted & purge
  const exported = store.exportRedactedSession(snap.sessionId);
  assert.ok(exported);
  assert.equal(store.purgeSession(snap.sessionId), true);
  assert.equal(store.getSessionSnapshot(snap.sessionId), null);
  store.close();
});

test("same task names in two sessions keep independent dependencies and evidence", (t) => {
  const projectRoot = tempDir(t);
  const store = new SessionStore({ dbPath: join(projectRoot, "tasks.db") });
  t.after(() => store.close());
  const first = store.createSession({ projectRoot, masterProvider: "codex" }).sessionId;
  const second = store.createSession({ projectRoot, masterProvider: "codex" }).sessionId;
  for (const session of [first, second]) {
    store.saveTaskPlan(session, 1, [
      { id: "api", title: session, dependsOn: [] },
      { id: "ui", title: "UI", dependsOn: ["api"] },
    ]);
  }
  store.updateTask("api", { status: "verified" }, first);
  assert.equal(store.listTasks(first).find(task => task.id === "api")?.title, first);
  assert.equal(store.listTasks(second).find(task => task.id === "api")?.status, "pending");
  assert.deepEqual(store.listTasks(second).find(task => task.id === "ui")?.dependsOn, ["api"]);
  assert.throws(() => store.updateTask("api", { status: "failed" }), /ambiguous/);
});

test("session picker titles use the first redacted team request and skip unrelated events", (t) => {
  const dir = tempDir(t);
  const store = new SessionStore({ dbPath: join(dir, "titles.db") });
  t.after(() => store.close());
  const { sessionId } = store.createSession({ projectRoot: dir, masterProvider: "codex" });
  store.appendEvent(sessionId, "agent.started", "codex#1", { phase: "reviewing", detail: "review" });
  assert.equal(store.firstPrompt(sessionId), null);
  store.appendEvent(sessionId, "agent.started", "master", { phase: "coordinating", detail: "設計登入頁 token=supersecretvalue" });
  store.appendEvent(sessionId, "agent.started", "codex#1", { phase: "planning", detail: "plan" });
  const title = store.firstPrompt(sessionId)!;
  assert.match(title, /^設計登入頁/);
  assert.doesNotMatch(title, /supersecretvalue/);
});

test("ordinary login code is not mistaken for a credential", () => {
  for (const code of ["const token = createToken(user);", "createUser({ password: hashPassword(input) })", "auth: getSession(request)"]) {
    assert.equal(containsCredential(code), false, code);
    assert.equal(redactCredentials(code), code);
  }
  for (const secret of ["sk-proj-1234567890abcdef", "ghp_abcdefghijklmnopqrstuvwxyz", "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----"]) {
    assert.equal(containsCredential(`const key = "${secret}";`), true, secret);
    assert.ok(!redactCredentials(`const key = "${secret}";`).includes(secret));
  }
});
