import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterRegistry } from "@kynro/adapters";
import { SessionStore } from "@kynro/store";
import { SessionCore } from "@kynro/core";
import { ExampleCustomAdapter } from "./my-adapter.mjs";

/**
 * Phase 5.2 Adapter Contract Test:
 * Verifies that a contributor's custom adapter satisfies the full AgentAdapter contract
 * and integrates cleanly with SessionCore, including probe, start, send, resume, and close.
 */
test("custom adapter passes full AgentAdapter contract and integrates with SessionCore", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kynro-custom-adapter-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const adapter = new ExampleCustomAdapter();
  const probe = await adapter.probe();
  assert.equal(probe.available, true);
  assert.equal(probe.capabilities.canLead, true);
  assert.equal(probe.usage.source, "unknown");
  assert.equal(probe.usage.remainingPercent, null);

  const handle1 = await adapter.start({ cwd: dir });
  assert.ok(handle1.nativeSessionRef);
  assert.equal(handle1.resumed, false);

  const handle2 = await adapter.resume(handle1.nativeSessionRef, { cwd: dir });
  assert.equal(handle2.resumed, true);
  assert.equal(handle2.nativeSessionRef, handle1.nativeSessionRef);

  const registry = new AdapterRegistry();
  registry.register(adapter);
  const store = new SessionStore({ dbPath: join(dir, "custom.db") });
  t.after(() => store.close());

  const snap = store.createSession({
    projectRoot: dir,
    masterProvider: "custom-echo",
    allowedProviders: ["custom-echo"],
  });
  const core = new SessionCore({ store, registry, sessionId: snap.sessionId });
  const turn = await core.runTurn("Hello from contributor contract test");
  assert.equal(turn.status, "completed");
  assert.ok(turn.responseText.includes("Hello from contributor contract test"));

  await core.stop();
});
