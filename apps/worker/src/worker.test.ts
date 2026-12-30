import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initFixtureGitRepo, runGit } from "@kynro/workspace";
import type { SessionEvent, SessionSnapshot } from "@kynro/protocol";
import { SessionStore } from "@kynro/store";
import { AdapterRegistry, FakeAdapter } from "@kynro/adapters";
import { SessionWorker, WorkerClient } from "./index.js";

function tempDir(t: test.TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kynro-worker-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Unix IPC enforces auth token, socket permissions, single controller, and event replay", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "kynro.db");
  const sockPath = join(dir, "run", "sess.sock");

  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter({ provider: "codex", version: "0.180.0" }));
  registry.register(new FakeAdapter({ provider: "agy", version: "1.6.5" }));

  const worker = new SessionWorker({
    dbPath,
    socketPath: sockPath,
    projectRoot: dir,
    registry,
  });
  await worker.start();
  t.after(() => worker.stop());

  // Verify 0700 dir and 0600 socket on POSIX
  if (process.platform !== "win32") {
    assert.equal(statSync(join(dir, "run")).mode & 0o777, 0o700);
    assert.equal(statSync(sockPath).mode & 0o777, 0o600);
  }

  // Bad token rejected
  const badClient = new WorkerClient({ socketPath: sockPath, token: "wrong-token" });
  await assert.rejects(() => badClient.call("ping"), /Invalid worker session token/);
  badClient.close();

  // Controller 1 attaches
  const c1 = new WorkerClient({ socketPath: sockPath, token: worker.token, controllerId: "cli-1" });
  const pushed: SessionEvent[] = [];
  c1.onEvent((e) => pushed.push(e));

  const attached = await c1.call<{ snapshot: SessionSnapshot; events: SessionEvent[] }>("attach", {
    fromSeq: 0,
  });
  assert.equal(attached.snapshot.masterProvider, "codex");
  assert.equal(attached.snapshot.masterEpoch, 1);

  // Controller 2 blocked while controller 1 is attached
  const c2 = new WorkerClient({ socketPath: sockPath, token: worker.token, controllerId: "cli-2" });
  await assert.rejects(() => c2.call("attach", { fromSeq: 0 }), /Only one active controller/);
  c2.close();

  // Switch Master through IPC
  const sw = await c1.call<{ ok: boolean; snapshot: SessionSnapshot }>("master.switch", {
    provider: "agy",
    model: "gemini-2.5-pro",
  });
  assert.equal(sw.ok, true);
  assert.equal(sw.snapshot.masterEpoch, 2);

  // Detach c1 and reconnect from last seq -> only new events replayed
  const lastSeq = sw.snapshot.lastSeq;
  await c1.call("detach");
  c1.close();

  const c3 = new WorkerClient({ socketPath: sockPath, token: worker.token, controllerId: "cli-3" });
  const reattached = await c3.call<{ snapshot: SessionSnapshot; events: SessionEvent[] }>("attach", {
    fromSeq: lastSeq,
  });
  assert.equal(reattached.snapshot.masterProvider, "agy");
  assert.equal(reattached.events.length, 0);
  assert.ok(pushed.some((e) => e.type === "master.switched"));
  c3.close();
});

test("SIGKILL crash recovery never replays side effects and denied commands leave zero execution records", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "crash.db");
  const markerFile = join(dir, "side-effect.log");

  // Run a child process that claims & executes an approved side effect, then gets SIGKILLed mid-flight
  const childScript = `
    import { appendFileSync } from "node:fs";
    import { SessionStore } from ${JSON.stringify(new URL("../../../packages/store/dist/index.js", import.meta.url).href)};
    const store = new SessionStore({ dbPath: process.argv[1] });
    const snap = store.createSession({ projectRoot: process.argv[2], masterProvider: "codex" });
    const appr = store.createApproval({
      sessionId: snap.sessionId,
      actorId: "codex",
      masterEpoch: 1,
      actionKind: "command_run",
      command: "node",
      args: ["-e", "append"],
      cwd: process.argv[2],
      scopeSummary: "Append once to marker",
      denialConsequence: "Skipped",
      contentHash: "h1",
      policyVersion: "1.0",
      idempotencyKey: "side-effect-key-1",
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    });
    const claim = store.claimActionExecution({
      idempotencyKey: appr.idempotencyKey,
      sessionId: snap.sessionId,
      approvalId: appr.id,
      masterEpoch: 1,
      actorId: "codex",
      actionKind: "command_run",
      command: "node",
      args: ["-e", "append"],
      cwd: process.argv[2],
    });
    if (claim.claimed) {
      appendFileSync(process.argv[3], "EXECUTED\\n");
    }
    // Signal parent ready to SIGKILL BEFORE completeActionExecution is written!
    process.stdout.write(snap.sessionId + "\\n");
    setInterval(() => {}, 1000);
  `;

  const child = spawn(process.execPath, ["--input-type=module", "-e", childScript, dbPath, dir, markerFile], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  const sessionId = await new Promise<string>((resolve, reject) => {
    let err = "";
    child.stderr.on("data", (d) => (err += d.toString()));
    child.stdout.once("data", (d) => resolve(d.toString().trim()));
    child.once("exit", (code) => reject(new Error(`child exited early (${code}): ${err}`)));
  });

  // Force-kill the worker process mid-flight!
  child.kill("SIGKILL");
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));

  // Restart a fresh worker on the same DB
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter({ provider: "codex", version: "0.180.0" }));
  const worker = new SessionWorker({
    dbPath,
    socketPath: join(dir, "recover.sock"),
    projectRoot: dir,
    sessionId,
    registry,
  });
  await worker.start();
  t.after(() => worker.stop());

  // Interrupted execution was reconciled to aborted_unknown
  const execRecord = worker.store.getActionExecution("side-effect-key-1");
  assert.equal(execRecord?.status, "aborted_unknown");

  // Replaying the same idempotencyKey MUST NOT re-run the side effect!
  const replay = await worker.core.executeCommandIdempotent({
    idempotencyKey: "side-effect-key-1",
    approvalId: null,
    masterEpoch: 1,
    actorId: "codex",
    actionKind: "command_run",
    command: process.execPath,
    args: ["-e", `require('fs').appendFileSync(${JSON.stringify(markerFile)}, 'REPLAYED\\n')`],
    cwd: dir,
  });
  assert.equal(replay.skippedReplay, true);
  assert.equal(readFileSync(markerFile, "utf8"), "EXECUTED\n");

  // Denied command leaves ZERO execution records
  const denied = worker.core.requestAction({
    actorId: "codex",
    command: "cat",
    args: [".env"],
  });
  assert.equal(denied.status, "denied");
  const allExecs = worker.store.listActionExecutions(sessionId);
  assert.equal(allExecs.length, 1); // Only the original side-effect-key-1, never the denied command!

  // Double-check DB directly via fresh SessionStore
  const verifyStore = new SessionStore({ dbPath });
  assert.equal(verifyStore.listActionExecutions(sessionId).length, 1);
  verifyStore.close();
});

test("read-only observe client receives live agent events while mutating RPCs stay locked", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, "obs.db");
  const sockPath = join(dir, "run", "obs.sock");

  const registry = new AdapterRegistry();
  registry.register(
    new FakeAdapter({
      provider: "codex",
      version: "0.180.0",
      onTurn: async () => ({ status: "completed", responseText: "Plan ready." }),
    }),
  );

  const worker = new SessionWorker({ dbPath, socketPath: sockPath, projectRoot: dir, registry });
  await worker.start();
  t.after(() => worker.stop());

  const controller = new WorkerClient({ socketPath: sockPath, token: worker.token, controllerId: "main-cli" });
  await controller.call("attach", { fromSeq: 0 });
  t.after(() => controller.close());

  const observer = new WorkerClient({ socketPath: sockPath, token: worker.token, controllerId: "watch-codex#1" });
  const observedEvents: SessionEvent[] = [];
  observer.onEvent((e) => observedEvents.push(e));
  t.after(() => observer.close());

  const obsInit = await observer.call<{ snapshot: SessionSnapshot }>("observe", { fromSeq: 0 });
  assert.equal(obsInit.snapshot.masterProvider, "codex");

  // Observer must NOT be allowed to mutate session state
  await assert.rejects(() => observer.call("turn.submit", { prompt: "hijack" }), /Only one active controller/);

  // Controller initializes team and sends message to codex#1
  await controller.call("team.dev", { specs: [{ provider: "codex", role: "planner", priority: 1 }] });
  await controller.call("message.send", { from: "user", to: "codex#1", body: "Outline steps" });

  // Wait briefly for separate observer Unix socket to flush pushed frames
  const deadline = Date.now() + 1000;
  while (
    Date.now() < deadline &&
    !observedEvents.some((e) => e.type === "agent.completed" && e.payload.instanceId === "codex#1")
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }

  assert.ok(observedEvents.some((e) => e.type === "agent.started" && e.payload.instanceId === "codex#1"));
  assert.ok(observedEvents.some((e) => e.type === "agent.completed" && e.payload.instanceId === "codex#1"));
});

test("turn.cancel stops Master turns and team work, and the session stays usable", { timeout: 20_000 }, async (t) => {
  const dir = tempDir(t);
  initFixtureGitRepo(dir);
  runGit(dir, ["commit", "--allow-empty", "-qm", "x"]);
  const registry = new AdapterRegistry();
  let started: () => void = () => {};
  registry.register(
    new FakeAdapter({
      provider: "codex",
      version: "0.180.0",
      onTurn: async (input, { signal }) => {
        if (!input.prompt.includes("wait")) return { status: "completed", responseText: "ok" };
        started();
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        return { status: "cancelled", responseText: "" };
      },
    }),
  );
  const worker = new SessionWorker({
    dbPath: join(dir, "kynro.db"), socketPath: join(dir, "run", "s.sock"), projectRoot: dir, registry,
  });
  await worker.start();
  t.after(() => worker.stop());
  const client = new WorkerClient({ socketPath: worker.socketPath, token: worker.token });
  t.after(() => client.close());
  await client.call("attach");

  const running = () => new Promise<void>((resolve) => (started = resolve));
  let ready = running();
  const turn = client.call<{ status: string }>("turn.submit", { prompt: "wait here" }, 0);
  await ready;
  await client.call("turn.cancel");
  assert.equal((await turn).status, "cancelled");
  assert.equal((await client.call<{ status: string }>("turn.submit", { prompt: "next" })).status, "completed");

  await client.call("team.dev", { specs: [{ provider: "codex", role: "lead", priority: 1 }] });
  ready = running();
  const events: SessionEvent[] = [];
  client.onEvent((e) => events.push(e));
  const plan = client.call("plan.create", { goal: "wait for it" }, 0);
  const rejected = assert.rejects(plan, /Cancelled|Incomplete/);
  await ready;
  await client.call("turn.cancel");
  await rejected;
  assert.equal(events.find((e) => e.type === "agent.failed")?.payload.error, "Cancelled");

  // The next team operation is not affected by the earlier cancel.
  const reply = await client.call<{ replies: Array<{ body: string }> }>("message.send", { to: "codex#1", body: "hello" });
  assert.equal(reply.replies[0]?.body, "ok");

  // Reattaching returns the conversation so far.
  await client.call("detach");
  const again = await client.call<{ turns: Array<{ promptSummary: string }> }>("attach");
  assert.deepEqual(again.turns.map((x) => x.promptSummary), ["wait here", "next"]);
});
