import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterRegistry, FakeAdapter } from "@kynro/adapters";
import {
  buildWatchShellCommand,
  detectTerminalBackend,
  KynroCli,
  LiveView,
  renderDoctor,
  renderHeader,
  renderTeam,
  stripAnsi,
  visibleWidth,
} from "./index.js";

function tempDir(t: test.TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kynro-cli-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("CLI end-to-end: /doctor diagnoses missing CLI, edits sample file, runs tests, switches Master A <-> B, and resumes", async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, ".kynro", "kynro.db");
  const runtimeDir = join(dir, "run");

  writeFileSync(join(dir, "greet.mjs"), 'export const greet = (n) => "hi " + n;\n');
  writeFileSync(
    join(dir, "greet.test.mjs"),
    `import test from "node:test";
import assert from "node:assert/strict";
import { greet } from "./greet.mjs";
test("greets with Hello", () => assert.equal(greet("Kynro"), "Hello, Kynro!"));
`,
  );

  const registry = new AdapterRegistry();
  registry.register(
    new FakeAdapter({
      provider: "codex",
      version: "0.180.0",
      remainingPercent: 80,
      onTurn: async (input) => {
        if (!input.executeTool) return { status: "completed", responseText: "Use AUTH_401." };
        const readRes = await input.executeTool!({ id: "r1", kind: "file_read", path: "greet.mjs" });
        assert.equal(readRes.ok, true);
        const writeRes = await input.executeTool!({
          id: "w1",
          kind: "file_write",
          path: "greet.mjs",
          content: 'export const greet = (n) => `Hello, ${n}!`;\n',
        });
        assert.equal(writeRes.ok, true);
        const testRes = await input.executeTool!({
          id: "t1",
          kind: "command_run",
          command: process.execPath,
          args: ["--test", "greet.test.mjs"],
        });
        assert.equal(testRes.ok, true);
        return { status: "completed", responseText: "Updated greet.mjs and all tests pass." };
      },
    }),
  );
  registry.register(
    new FakeAdapter({
      provider: "agy",
      version: "1.6.5",
      remainingPercent: 95,
      onTurn: async (input) => ({
        status: "completed",
        responseText: `Agy reviewed greet.mjs (handoff=${Boolean(input.handoffContext)})`,
      }),
    }),
  );
  registry.register(
    new FakeAdapter({
      provider: "claude",
      version: null,
      available: false,
    }),
  );

  const cli = new KynroCli({
    projectRoot: dir,
    dbPath,
    runtimeDir,
    registry,
    columns: 60, // test narrow-screen accessible rendering too
  });
  t.after(() => cli.close());

  const initialSnap = await cli.openSession();
  assert.equal(initialSnap.masterProvider, "codex");

  // 1. /doctor diagnoses available providers AND missing CLI with connect guidance
  const doc = await cli.executeInput("/doctor");
  assert.ok(doc.output.includes("codex [OK]"));
  assert.ok(doc.output.includes("agy [OK]"));
  assert.ok(doc.output.includes("claude [MISSING]"));
  assert.ok(doc.output.includes("claude auth login"));

  // 2. Single-agent prompt edits sample file and runs tests
  const turn1 = await cli.executeInput("Fix greet.mjs so greet.test.mjs passes");
  assert.ok(turn1.output.includes("[DONE]"));
  assert.ok(turn1.output.includes("Applied:   greet.mjs"));
  assert.ok(turn1.output.includes("[PASS exit=0]"));
  assert.ok(readFileSync(join(dir, "greet.mjs"), "utf8").includes("Hello, ${n}!"));

  // 3. Switch to missing provider rejected, previous Master preserved
  const badSwitch = await cli.executeInput("/model claude");
  assert.ok(badSwitch.output.includes("[ERR]"));
  assert.ok(badSwitch.output.includes("Current Master unchanged: codex (epoch 1)"));

  // 4. Switch codex -> agy
  const toAgy = await cli.executeInput("/model agy/gemini-2.5-pro");
  assert.ok(toAgy.output.includes("[OK] Switched Master to agy/gemini-2.5-pro (epoch 2)"));

  const turn2 = await cli.executeInput("Review the greeting change");
  assert.ok(turn2.output.includes("handoff=true"));

  // 5. Switch back agy -> codex
  const backToCodex = await cli.executeInput("/model codex");
  assert.ok(backToCodex.output.includes("[OK] Switched Master to codex (epoch 3)"));
  assert.ok(backToCodex.output.includes("Native session resumed: yes"));

  // 6. Usage displays explicit readings and Unknown for unavailable provider
  const usage = await cli.executeInput("/usage");
  assert.ok(usage.output.includes("codex: 80% remaining"));
  assert.ok(usage.output.includes("agy: 95% remaining"));

  // 7. Close CLI & open a new CLI instance and /resume the saved session
  await cli.close();

  const cli2 = new KynroCli({ projectRoot: dir, dbPath, runtimeDir, registry });
  t.after(() => cli2.close());
  const listOut = await cli2.executeInput("/resume");
  assert.ok(listOut.output.includes(initialSnap.sessionId));

  assert.equal(cli2.savedSessions()[0]?.title, "Fix greet.mjs so greet.test.mjs passes");
  const resumed = await cli2.executeInput(`/resume ${initialSnap.sessionId}`);
  assert.ok(resumed.output.includes(`[OK] Resumed session ${initialSnap.sessionId}`));
  assert.ok(resumed.output.includes("epoch 3"));
  assert.deepEqual(cli2.savedSessions(), []);
  await assert.rejects(cli2.executeInput("/resume missing"), /Unknown session/);
  assert.equal((await cli2.refreshSnapshot())?.sessionId, initialSnap.sessionId);
  assert.equal((await cli2.executeInput("/approvals")).output, "No pending approvals.");

  // 8. Phase 2-4 CLI commands: /dev, /agents, /plan, /tasks, /chat, /broadcast, /discuss, /background
  const devOut = await cli2.executeInput("/dev codex:backend agy:frontend");
  assert.ok(devOut.output.includes("codex#1"));
  assert.ok(devOut.output.includes("agy#1"));

  const planOut = await cli2.executeInput("/plan login");
  assert.ok(planOut.output.includes("mode=parallel"));
  assert.ok(planOut.output.includes("api-contract"));

  const tasksOut = await cli2.executeInput("/tasks");
  assert.ok(tasksOut.output.includes("frontend"));
  assert.ok(tasksOut.output.includes("backend"));

  const chatOut = await cli2.executeInput("/chat agy#1 Ready for contract review");
  assert.ok(chatOut.output.includes("[OK] Message"));
  assert.match(chatOut.output, /agy#1:unknown/);
  assert.match(chatOut.output, /Agy reviewed/);

  const bcOut = await cli2.executeInput("/broadcast Standup check");
  assert.ok(bcOut.output.includes("[OK] Broadcast"));

  const discOut = await cli2.executeInput("/discuss Login error schema");
  assert.ok(discOut.output.includes("[OK] Discussion"));
  assert.match(discOut.output, /Use AUTH_401/);

  const bgPrompt = await cli2.executeInput("/background 20");
  assert.ok(bgPrompt.output.includes("[CONFIRM REQUIRED]"));

  const bgOk = await cli2.executeInput("/background 20 --confirm");
  assert.ok(bgOk.output.includes("[OK] Background mode enabled"));
});

test("narrow-terminal rendering uses clear text badges without relying on ANSI colors", async () => {
  const probes = await new AdapterRegistry().probeAll();
  assert.ok(renderDoctor(probes, 50).includes("Provider Diagnostics"));
  const header = renderHeader(
    {
      protocolVersion: "1.0",
      sessionId: "S1",
      projectRoot: "/tmp/p",
      status: "active",
      mode: "foreground",
      backgroundConsent: null,
      masterProvider: "codex",
      masterModel: "default",
      masterEpoch: 2,
      lastSeq: 5,
      budgetSummary: "Standard subscription",
      forbidExtraCost: true,
      pendingApprovals: [],
      activeTurnId: null,
      allowedProviders: ["codex", "agy"],
      allowExperimental: true,
      confirmPlan: false,
      dataScopes: {},
      team: [],
      updatedAt: new Date().toISOString(),
    },
    50,
  );
  assert.ok(header.includes("=== Kynro Session S1 ==="));
  assert.ok(!header.includes("\u001b["));
});

test("normal CLI turn switches on exhausted quota and never replays a started turn", async t => {
  const dir = tempDir(t);
  for (const preflight of [true, false]) {
    const registry = new AdapterRegistry();
    const codex = new FakeAdapter({
      provider: "codex", version: "0.180.0", remainingPercent: preflight ? 0 : 20,
      onTurn: async () => ({ status: "failed", responseText: "", failureReason: "quota_exhausted" }),
    });
    const agy = new FakeAdapter({ provider: "agy", version: "1.6.5" });
    registry.register(codex);
    registry.register(agy);
    const cli = new KynroCli({ projectRoot: dir, registry });
    try {
      const turn = await cli.executeInput("Do this once");
      assert.match(turn.output, /Auto-failover/);
      assert.equal(cli.getSnapshot()?.masterProvider, "agy");
      assert.equal(codex.history.length, preflight ? 0 : 1);
      assert.equal(agy.history.length, preflight ? 1 : 0);
    } finally {
      await cli.close();
    }
  }
});

test("TUI styled rendering, CJK width alignment, LiveView thinking/team progress, and terminal launcher", async (t) => {
  const dir = tempDir(t);
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter({ provider: "codex", version: "0.180.0" }));
  registry.register(new FakeAdapter({ provider: "agy", version: "1.6.5" }));

  // 1. `/dev codex: planner agy: reviewer` (space after colon) parses roles accurately
  const cli = new KynroCli({ projectRoot: dir, registry, autoLaunchTerminals: false });
  t.after(() => cli.close());
  const devRes = await cli.executeInput("/dev codex: planner agy: reviewer");
  assert.ok(devRes.output.includes("codex#1"));
  assert.ok(devRes.output.includes("role=planner"));
  assert.ok(devRes.output.includes("agy#1"));
  assert.ok(devRes.output.includes("role=reviewer"));

  // 2. Styled rendering uses ANSI box drawing & CJK-aware width
  const snap = cli.getSnapshot()!;
  const styledHeader = renderHeader(snap, 88, { styled: true });
  assert.ok(styledHeader.includes("\u001b["));
  assert.ok(styledHeader.includes("╭─"));
  assert.equal(visibleWidth("中文AB"), 6);

  const styledTeam = renderTeam(snap.team, { styled: true, columns: 88 });
  assert.ok(stripAnsi(styledTeam).includes("codex#1"));
  assert.ok(stripAnsi(styledTeam).includes("[planner]"));

  // 3. LiveView tracks Master thinking -> collapsed summary & Dev Team working -> done
  const live = new LiveView({ enabled: false });
  live.syncTeamMembers(snap.team);
  live.handleEvent({
    protocolVersion: "1.0",
    eventId: "e1",
    sessionId: snap.sessionId,
    seq: 1,
    masterEpoch: 1,
    type: "turn.started",
    actor: "codex",
    timestamp: new Date().toISOString(),
    payload: { masterProvider: "codex" },
  });
  live.handleEvent({
    protocolVersion: "1.0",
    eventId: "e2",
    sessionId: snap.sessionId,
    seq: 1,
    masterEpoch: 1,
    type: "turn.thinking",
    actor: "codex",
    timestamp: new Date().toISOString(),
    payload: { text: "Analyzing architecture" },
  });
  const thinkingFrame = stripAnsi(live.buildFrameLines(88).join("\n"));
  assert.ok(thinkingFrame.includes("Thinking"));
  assert.ok(thinkingFrame.includes("Analyzing architecture"));

  live.handleEvent({
    protocolVersion: "1.0",
    eventId: "e3",
    sessionId: snap.sessionId,
    seq: 2,
    masterEpoch: 1,
    type: "agent.started",
    actor: "codex#1",
    timestamp: new Date().toISOString(),
    payload: { instanceId: "codex#1", provider: "codex", role: "planner", phase: "planning", detail: "Build DAG" },
  });
  const workingFrame = stripAnsi(live.buildFrameLines(88).join("\n"));
  assert.ok(workingFrame.includes("Dev Team"));
  assert.ok(workingFrame.includes("working"));
  assert.ok(workingFrame.includes("1 working"));
  const compact = live.teamLines(48, 1, 2);
  assert.equal(compact.length, 2);
  assert.ok(compact.every((line) => visibleWidth(line) <= 48));
  assert.match(stripAnsi(compact.join("\n")), /planning.*1 working.*\n.*planner.*Build DAG/);

  live.handleEvent({
    protocolVersion: "1.0",
    eventId: "e4",
    sessionId: snap.sessionId,
    seq: 3,
    masterEpoch: 1,
    type: "agent.completed",
    actor: "codex#1",
    timestamp: new Date().toISOString(),
    payload: { instanceId: "codex#1", provider: "codex", role: "planner", phase: "planning", durationMs: 1200 },
  });
  const doneFrame = stripAnsi(live.buildFrameLines(88).join("\n"));
  assert.ok(doneFrame.includes("done"));
  assert.ok(doneFrame.includes("1/2 done"));

  // 4. Terminal backend auto-detection and watch shell command quoting
  assert.equal(detectTerminalBackend({ TMUX: "/tmp/tmux-1000/default,123,0" }, "darwin"), "tmux");
  assert.equal(detectTerminalBackend({ KYNRO_TERMINAL: "off", TMUX: "1" }, "darwin"), "off");
  assert.equal(detectTerminalBackend({ TERM_PROGRAM: "iTerm.app" }, "darwin"), "iterm");
  const cmd = buildWatchShellCommand({
    nodePath: "/usr/bin/node",
    binPath: "/app/bin.js",
    socketPath: "/tmp/s.sock",
    tokenFile: "/tmp/s.sock.token",
    instanceId: "codex#1",
    provider: "codex",
    role: "planner",
  });
  assert.ok(cmd.includes("watch --socket '/tmp/s.sock'"));
  assert.ok(cmd.includes("--agent 'codex#1'"));
  assert.ok(cmd.includes("--role 'planner'"));
});
