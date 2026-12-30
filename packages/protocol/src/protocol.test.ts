import test from "node:test";
import assert from "node:assert/strict";
import {
  PROTOCOL_VERSION,
  sessionEventSchema,
  workerRequestSchema,
  validateSchema,
  parseCliInput,
  parseProviderModelTarget,
} from "./index.js";

test("validates versioned session events and rejects wrong protocol version", () => {
  const good = {
    protocolVersion: PROTOCOL_VERSION,
    eventId: "evt_1",
    sessionId: "S1",
    seq: 1,
    masterEpoch: 1,
    type: "session.created",
    actor: "worker",
    timestamp: new Date().toISOString(),
    payload: { projectRoot: "/tmp/demo" },
  };
  assert.equal(validateSchema(good, sessionEventSchema).valid, true);

  const badVersion = { ...good, protocolVersion: "2.0" };
  const res = validateSchema(badVersion, sessionEventSchema);
  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes("protocolVersion")));

  const unknownType = { ...good, type: "made.up" };
  assert.equal(validateSchema(unknownType, sessionEventSchema).valid, false);
});

test("validates worker IPC request envelopes strictly", () => {
  const req = {
    protocolVersion: PROTOCOL_VERSION,
    id: "req_1",
    token: "secret-token",
    controllerId: "cli_1",
    method: "master.switch",
    params: { provider: "agy" },
  };
  assert.equal(validateSchema(req, workerRequestSchema).valid, true);

  const extraField = { ...req, injected: true };
  assert.equal(validateSchema(extraField, workerRequestSchema).valid, false);
});

test("parses Phase 1 CLI commands and provider/model targets", () => {
  assert.deepEqual(parseCliInput("fix login bug"), { kind: "prompt", text: "fix login bug" });
  assert.deepEqual(parseCliInput("/doctor"), { kind: "doctor" });
  assert.deepEqual(parseCliInput("/connect codex"), { kind: "connect", provider: "codex" });
  assert.deepEqual(parseCliInput("/model agy/gemini-2.5-pro"), {
    kind: "model",
    target: "agy/gemini-2.5-pro",
  });
  assert.deepEqual(parseCliInput("/deny appr_1 too risky"), {
    kind: "deny",
    approvalId: "appr_1",
    reason: "too risky",
  });
  assert.deepEqual(parseProviderModelTarget("Codex/gpt-5"), {
    provider: "codex",
    model: "gpt-5",
  });
  assert.deepEqual(parseProviderModelTarget("agy"), { provider: "agy", model: null });
});
