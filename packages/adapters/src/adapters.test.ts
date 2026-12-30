import test from "node:test";
import assert from "node:assert/strict";
import {
  buildSanitizedEnv,
  evaluateCapabilities,
  FakeAdapter,
  AdapterRegistry,
  CodexAdapter,
  parseAgyModels,
} from "./index.js";

test("buildSanitizedEnv strips provider API keys and preserves minimal shell vars", () => {
  const env = buildSanitizedEnv({
    HOME: "/Users/test",
    PATH: "/usr/bin",
    OPENAI_API_KEY: "sk-should-not-leak",
    ANTHROPIC_API_KEY: "sk-ant-should-not-leak",
    GEMINI_API_KEY: "AIza-should-not-leak",
    GOOGLE_API_KEY: "AIza-should-not-leak-2",
    AWS_SECRET_ACCESS_KEY: "secret",
  });
  assert.equal(env.HOME, "/Users/test");
  assert.equal(env.PATH, "/usr/bin");
  assert.equal("OPENAI_API_KEY" in env, false);
  assert.equal("ANTHROPIC_API_KEY" in env, false);
  assert.equal("GEMINI_API_KEY" in env, false);
  assert.equal("GOOGLE_API_KEY" in env, false);
  assert.equal("AWS_SECRET_ACCESS_KEY" in env, false);
});

test("unknown or out-of-range CLI versions disable high-risk capabilities", () => {
  const verified = evaluateCapabilities({
    provider: "codex",
    version: "0.180.0",
    officialLoginVerified: true,
    canReadUsage: true,
    canResumeSession: true,
  });
  assert.equal(verified.tier, "primary");
  assert.equal(verified.highRiskDisabled, false);
  assert.equal(verified.canEditFiles, true);

  const unknownVer = evaluateCapabilities({
    provider: "codex",
    version: "9.9.9",
    officialLoginVerified: true,
    canReadUsage: true,
    canResumeSession: true,
  });
  assert.equal(unknownVer.tier, "experimental");
  assert.equal(unknownVer.highRiskDisabled, true);
  assert.equal(unknownVer.canEditFiles, false);
  assert.equal(unknownVer.canRunCommands, false);

  const missing = evaluateCapabilities({
    provider: "agy",
    version: null,
    officialLoginVerified: false,
    canReadUsage: false,
    canResumeSession: false,
  });
  assert.equal(missing.tier, "unsupported");
  assert.equal(missing.highRiskDisabled, true);

  const claude = evaluateCapabilities({
    provider: "claude",
    version: "2.1.358",
    officialLoginVerified: true,
    canReadUsage: false,
    canResumeSession: false,
  });
  assert.equal(claude.tier, "experimental");
  assert.equal(claude.highRiskDisabled, true);
});

test("missing CLI binary is cleanly diagnosed via probe", async () => {
  const missingCodex = new CodexAdapter({ binary: "nonexistent-codex-binary-kynro-test" });
  const probe = await missingCodex.probe();
  assert.equal(probe.available, false);
  assert.equal(probe.binaryFound, false);
  assert.equal(probe.capabilities.tier, "unsupported");
  assert.ok(probe.issues.length > 0);
  assert.ok(probe.connectHint.includes("codex login"));
});

test("FakeAdapter supports start, resume, cancel, and registry probeAll", async () => {
  const registry = new AdapterRegistry();
  const fakeA = new FakeAdapter({ provider: "codex", version: "0.180.0", remainingPercent: 75 });
  const fakeB = new FakeAdapter({ provider: "agy", version: "1.6.5", available: false });
  registry.register(fakeA);
  registry.register(fakeB);

  const probes = await registry.probeAll();
  assert.equal(probes.length, 2);
  assert.equal(probes[0]?.available, true);
  assert.equal(probes[1]?.available, false);

  const h1 = await fakeA.start({ cwd: process.cwd() });
  const h2 = await fakeA.resume(h1.nativeSessionRef, { cwd: process.cwd() });
  assert.equal(h2.resumed, true);
  assert.deepEqual(fakeA.resumedRefs, [h1.nativeSessionRef]);
  await registry.closeAll();
});

test("parseAgyModels skips the progress message and blank lines", () => {
  assert.deepEqual(parseAgyModels("Fetching available models...\ngemini-x-high\tGemini X (High)\n\n"), [
    { id: "gemini-x-high", name: "Gemini X (High)" },
  ]);
});
