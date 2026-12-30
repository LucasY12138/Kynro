import test from "node:test";
import assert from "node:assert/strict";
import {
  PROTOCOL_VERSION,
  sessionEventSchema,
  workerRequestSchema,
  validateSchema,
  parseCliInput,
  parseDevArgs,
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

test("parseDevArgs supports spaced colons, planner role, and --no-terminal", () => {
  const spaced = parseDevArgs(["codex:", "planner", "agy:", "reviewer"]);
  assert.equal(spaced.noTerminal, false);
  assert.deepEqual(spaced.specs, [
    { provider: "codex", role: "planner", priority: 1 },
    { provider: "agy", role: "reviewer", priority: 2 },
  ]);

  const compact = parseDevArgs(["--no-terminal", "codex:planner", "claude", ":", "backend"]);
  assert.equal(compact.noTerminal, true);
  assert.deepEqual(compact.specs, [
    { provider: "codex", role: "planner", priority: 1 },
    { provider: "claude", role: "backend", priority: 2 },
  ]);

  assert.deepEqual(
    parseDevArgs(["codex:plan", "codex:implement", "agy:Review"]).specs.map((s) => s.role),
    ["planner", "implementer", "reviewer"],
  );
  assert.deepEqual(parseDevArgs(["Codex/GPT-x.1:lead", "agy/gemini-y"]).specs, [
    { provider: "codex", role: "lead", model: "GPT-x.1", priority: 1 },
    { provider: "agy", model: "gemini-y", priority: 2 },
  ]);
});

test("validates live thinking/agent events and read-only observe method", () => {
  for (const type of ["turn.thinking", "turn.progress", "agent.started", "agent.thinking", "agent.completed", "agent.failed"]) {
    const res = validateSchema(
      {
        protocolVersion: PROTOCOL_VERSION,
        eventId: "evt_live",
        sessionId: "S1",
        seq: 1,
        masterEpoch: 1,
        type,
        actor: "codex#1",
        timestamp: new Date().toISOString(),
        payload: { instanceId: "codex#1" },
      },
      sessionEventSchema,
    );
    assert.equal(res.valid, true, `Expected ${type} to be valid`);
  }

  const obsReq = validateSchema(
    {
      protocolVersion: PROTOCOL_VERSION,
      id: "req_obs",
      token: "tok",
      controllerId: "watch_1",
      method: "observe",
      params: { fromSeq: 0 },
    },
    workerRequestSchema,
  );
  assert.equal(obsReq.valid, true);
});
