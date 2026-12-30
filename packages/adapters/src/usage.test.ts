import test from "node:test";
import assert from "node:assert/strict";
import { parseAgyUsage, parseClaudeRateLimit, parseCodexUsage, withoutExpiredWindows } from "./usage.js";

const fiveHour = (usedPercent: number) => ({ usedPercent, windowDurationMins: 300, resetsAt: 1798613454 });
const weekly = (usedPercent: number) => ({ usedPercent, windowDurationMins: 10080, resetsAt: 1799200254 });

test("Codex: windows are identified by duration and the tightest one counts", () => {
  const usage = parseCodexUsage({ rateLimits: { primary: fiveHour(30), secondary: weekly(100) } });
  assert.equal(usage.remainingPercent, 0, "an exhausted weekly limit exhausts Codex");
  assert.deepEqual(usage.windows, [
    { kind: "five_hour", remainingPercent: 70, resetsAt: new Date(1798613454_000).toISOString() },
    { kind: "weekly", remainingPercent: 0, resetsAt: new Date(1799200254_000).toISOString() },
  ]);
  const swapped = parseCodexUsage({ rateLimits: { primary: weekly(10), secondary: fiveHour(20) } });
  assert.deepEqual(swapped.windows?.map((w) => [w.kind, w.remainingPercent]), [["weekly", 90], ["five_hour", 80]]);
  assert.deepEqual(parseCodexUsage({ rateLimits: { primary: weekly(16), secondary: null } }).windows?.length, 1);
  assert.equal(parseCodexUsage({ rateLimits: { primary: fiveHour(99.6) } }).remainingPercent, 1);
  for (const bad of [null, {}, { rateLimits: null }]) assert.equal(parseCodexUsage(bad).source, "unknown");
});

test("agy: only the current model's group counts", () => {
  const group = (name: string, five: number, week: number) => ({
    name,
    buckets: [
      { window: "weekly", remaining_fraction: week, reset_time: "2027-01-05T06:49:11Z" },
      { window: "5h", remaining_fraction: five },
    ],
  });
  const json = JSON.stringify({
    status: "SUCCESS",
    command: { data: { groups: [group("Gemini Models", 0.9086, 0.8425), group("Claude and GPT models", 0, 1)] } },
  });
  const gemini = parseAgyUsage(json, "gemini-2.5-pro");
  assert.deepEqual([gemini.remainingPercent, gemini.activeGroup], [84, "Gemini Models"]);
  assert.equal(parseAgyUsage(json, "claude-opus-5-5").remainingPercent, 0);
  assert.equal(parseAgyUsage(json, null).remainingPercent, 84, "not exhausted while one group has quota");
  assert.equal(gemini.windows?.length, 4);
});

test("agy: text rows from older versions are still understood", () => {
  const response = "Gemini Models\tWeekly Limit Remaining\t84%\t2027-01-05T06:49:11Z\nGemini Models\tFive Hour Limit Remaining\t91%\t\n";
  const usage = parseAgyUsage(JSON.stringify({ status: "SUCCESS", response }));
  assert.deepEqual(usage.windows?.map((w) => [w.kind, w.remainingPercent, w.resetsAt]), [
    ["weekly", 84, "2027-01-05T06:49:11Z"],
    ["five_hour", 91, null],
  ]);
  for (const bad of ["", "null", "{}", '{"status":"SUCCESS"}']) assert.equal(parseAgyUsage(bad).source, "unknown");
});

test("Claude: rate_limit_event figures, and expiry once a window resets", () => {
  const usage = parseClaudeRateLimit({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      unifiedWindows: {
        five_hour: { utilization: 1, resetsAt: 1798629000 },
        seven_day: { utilization: 0.19, resetsAt: 1799020800 },
      },
    },
  })!;
  assert.deepEqual(usage.windows?.map((w) => [w.kind, w.remainingPercent]), [["five_hour", 0], ["weekly", 81]]);
  assert.equal(withoutExpiredWindows(usage, 1798628999_000)?.remainingPercent, 0);
  assert.equal(withoutExpiredWindows(usage, 1798629001_000)?.remainingPercent, 81);
  assert.equal(withoutExpiredWindows(usage, 1799020801_000), null);
  assert.equal(parseClaudeRateLimit({ rate_limit_info: { status: "allowed" } }), null);
});
