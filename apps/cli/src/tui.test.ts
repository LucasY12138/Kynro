import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentBar, canUseAltScreen, CommandMenu, Composer, drawBox, KeyParser, PromptHistory, renderApprovalCard,
  nextStep, Picker, questionPicker, reviewCommands, addMemberPicker, memberRolePicker, renderMarkdown, sanitizeTerminalText, stripAnsi, style, Transcript, truncateVisible, visibleWidth, wrapVisible,
  type GuideAction, type InputEvent,
} from "./index.js";
import { agentStatus, welcomeLines } from "./tui/navigation.js";
import { AGENT_ROLES, reviewers, type TaskNode, type TeamMember } from "@kynro/protocol";

test("KeyParser reassembles split escapes, UTF-8 and pastes", () => {
  const bytes = Buffer.from("中\x1b[A\x1b[200~line 1\nline 2\r\x1b[201~\x1b[<64;5;5M\r", "utf8");
  const expected: InputEvent[] = [
    { type: "text", text: "中" },
    { type: "key", name: "up" },
    { type: "paste", text: "line 1\nline 2\r" },
    { type: "wheel", direction: "up" },
    { type: "key", name: "enter" },
  ];
  for (let size = 1; size <= bytes.length; size++) {
    const parser = new KeyParser();
    const events: InputEvent[] = [];
    for (let i = 0; i < bytes.length; i += size) events.push(...parser.feed(bytes.subarray(i, i + size)));
    assert.deepEqual(events, expected, `chunk size ${size}`);
  }

  const parser = new KeyParser();
  assert.deepEqual(parser.feed("\x1b"), []);
  assert.equal(parser.pending, true);
  assert.deepEqual(parser.flush(), [{ type: "key", name: "escape" }]);
  assert.deepEqual(parser.feed("\x1b[13;2u"), [{ type: "key", name: "newline" }]);
  assert.deepEqual(parser.feed("\x03"), [{ type: "key", name: "c", ctrl: true }]);
  // Mouse clicks and releases are not text.
  assert.deepEqual(parser.feed("\x1b[<0;5;5M\x1b[<0;5;5m"), []);
});

test("sanitizeTerminalText removes control sequences and bidi overrides", () => {
  assert.equal(sanitizeTerminalText("a\x1b[2Jb\x1b]0;title\x07c\x1b]52;c;eA==\x1b\\d\x9b31me"), "abcde");
  assert.equal(sanitizeTerminalText("rm \u202egnp.exe\x00\x08"), "rm gnp.exe");
  assert.equal(sanitizeTerminalText("a\r\nb\tc"), "a\nb\tc");
  // Even a sequence cut in half cannot leave an ESC behind.
  assert.ok(!sanitizeTerminalText("\x1b]52;c;abc").includes("\x1b"));
});

test("width helpers handle CJK, emoji and styles, and never overflow", () => {
  assert.equal(visibleWidth("中文AB"), 6);
  assert.equal(visibleWidth("e\u0301"), 1);
  assert.equal(visibleWidth("👨‍👩‍👧"), 2);
  assert.equal(stripAnsi(truncateVisible(style.bold("中文測試"), 5)), "中文…");
  assert.ok(truncateVisible(style.bold("abcdef"), 4).includes("\x1b[1m"));

  const sample = "Plain words 中文字沒有空格也要換行 👍 `code` **bold** averyveryverylongtokenwithoutspaces";
  for (const width of [12, 20, 40, 80, 120]) {
    for (const line of wrapVisible(style.bold(sample), width)) assert.ok(visibleWidth(line) <= width);
    for (const line of renderMarkdown(`# ${sample}\n- ${sample}\n> ${sample}\n\`\`\`\n${sample}`, width)) {
      assert.ok(visibleWidth(line) <= width, `${width}: ${stripAnsi(line)}`);
    }
    for (const line of drawBox("A long title for a box", [sample], { columns: width, rightTitle: "right side" }).split("\n")) {
      assert.equal(visibleWidth(line), Math.min(width, 116));
    }
  }
  assert.equal(wrapVisible("hello world", 8).join("|"), "hello|world");
});

test("Composer edits by grapheme, keeps pasted newlines and recalls history", () => {
  const composer = new Composer();
  composer.insert("a👨‍👩‍👧中");
  composer.backspace();
  composer.backspace();
  assert.equal(composer.text, "a");
  composer.insert("\nsecond\nthird");
  assert.equal(composer.render(20, 6).rows.length, 3);
  composer.up();
  composer.home();
  composer.insert("X");
  assert.equal(composer.text, "a\nXsecond\nthird");
  assert.equal(composer.submit(), "a\nXsecond\nthird");
  assert.equal(composer.text, "");

  composer.insert("draft");
  composer.up();
  assert.equal(composer.text, "a\nXsecond\nthird");
  for (let i = 0; i < 3; i++) composer.down();
  assert.equal(composer.text, "draft");

  composer.setText("continued\\");
  assert.equal(composer.submit(), null);
  assert.equal(composer.text, "continued\n");

  composer.setText("中".repeat(30));
  const view = composer.render(11, 3);
  assert.equal(view.rows.length, 3);
  assert.ok(view.rows.every((r) => visibleWidth(r) <= 10));
  assert.ok(view.row < 3 && view.col <= 10);
});

test("PromptHistory persists privately and redacts secrets", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kynro-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, ".kynro", "history");
  const history = new PromptHistory(file);
  history.add("two\nlines");
  history.add("use token=supersecretvalue");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(file, "utf8").includes("supersecretvalue"));
  assert.equal(new PromptHistory(file).at(0), "two\nlines");
});

test("Transcript follows output, and holds its place when scrolled up", () => {
  const transcript = new Transcript();
  for (let i = 0; i < 30; i++) transcript.add("tool", `line ${i}`);
  assert.match(transcript.viewport(40, 5).at(-1)!, /line 29/);
  transcript.scroll(10);
  const before = transcript.viewport(40, 5);
  transcript.add("tool", "newest");
  assert.deepEqual(transcript.viewport(40, 5), before);
  assert.equal(transcript.hasUnseen, true);
  transcript.toBottom();
  assert.match(transcript.viewport(40, 5).at(-1)!, /newest/);

  // An escape sequence split between streamed chunks is still removed.
  transcript.append("assistant", "safe \x1b]0;ti", "codex");
  transcript.append("assistant", "tle\x07text", "codex");
  assert.match(stripAnsi(transcript.lines(40).join("\n")), /safe text/);
});

test("CommandMenu filters, wraps around and stays closed after dismissal", () => {
  const menu = new CommandMenu();
  menu.update("/re");
  assert.deepEqual([menu.selected?.name, menu.render(80, 8).length], ["/resume", 2]);
  menu.move(-1);
  assert.equal(menu.selected?.name, "/review");
  menu.dismiss();
  menu.update("/re");
  assert.equal(menu.isOpen, false);
  menu.update("/run task-1");
  assert.equal(menu.isOpen, false);
});

test("AgentBar shows connected agents' limits, and keeps old figures when a refresh fails", () => {
  const now = new Date(2026, 11, 30, 12, 0);
  const base = { source: "provider_api", reportedAt: "", usedPercent: null, summary: "", overageRisk: "none_known" } as const;
  const bar = new AgentBar();
  assert.match(stripAnsi(bar.render(80, 3, "codex", now)[0]!), /Checking/);
  bar.update({
    ...base, provider: "agy", remainingPercent: 84, windows: [
      { kind: "weekly", group: "Claude and GPT models", remainingPercent: 1, resetsAt: null },
      { kind: "five_hour", group: "Gemini Models", remainingPercent: 91, resetsAt: new Date(2026, 11, 30, 18, 57).toISOString() },
      { kind: "weekly", group: "Gemini Models", remainingPercent: 84, resetsAt: new Date(2027, 0, 5, 9).toISOString() },
    ],
  }, true);
  bar.update({ ...base, provider: "claude", source: "unknown", remainingPercent: null }, true);
  bar.update({ ...base, provider: "codex", remainingPercent: 5 }, false);
  const rows = bar.render(90, 4, "claude", now).map(stripAnsi);
  assert.equal(rows.length, 2, "codex is not connected");
  assert.match(rows[0]!, /claude\*\s+5h —\s+week —/);
  assert.match(rows[1]!, /agy\s+5h 91% left ↻18:57\s+week 84% left ↻1\/5\s+Gemini/);

  bar.update({ ...base, provider: "agy", source: "unknown", remainingPercent: null });
  assert.match(stripAnsi(bar.render(90, 4, "claude", now)[1]!), /91% left.*outdated/);
  for (const width of [20, 40, 60]) {
    for (const row of bar.render(width, 1, "agy", now)) assert.ok(visibleWidth(row) <= width);
  }
});

test("approval cards show the whole command, however narrow the terminal", () => {
  const args = ["push", "origin", "a-very-long-branch-name-that-does-not-fit", "--force"];
  const card = renderApprovalCard(
    {
      id: "appr_1", actorId: "codex", masterEpoch: 1, actionKind: "git_push", command: "git", args, cwd: "/tmp",
      scopeSummary: "Push", denialConsequence: "Nothing", expiresAt: "",
    } as unknown as Parameters<typeof renderApprovalCard>[0],
    { styled: true, columns: 40 },
  );
  const text = stripAnsi(card).replace(/[│\s]/g, "");
  assert.ok(text.includes("gitpushorigina-very-long-branch-name-that-does-not-fit--force"));
});

test("alternate screen is used only on capable interactive terminals", () => {
  const tty = { isTTY: true, columns: 80, rows: 24 };
  const use = (env: NodeJS.ProcessEnv, stdout: object = tty, noAltScreen = false) =>
    canUseAltScreen({ env, stdin: tty, stdout, noAltScreen });
  assert.equal(use({ TERM: "xterm" }), true);
  assert.equal(use({ TERM: "dumb" }), false);
  assert.equal(use({}, { ...tty, isTTY: false }), false);
  assert.equal(use({}, { ...tty, columns: 30 }), false);
  assert.equal(use({}, tty, true), false);
  assert.equal(use({ KYNRO_ALT_SCREEN: "never" }), false);
  assert.equal(use({ ZELLIJ: "0" }), false);
  assert.equal(use({ ZELLIJ: "0", KYNRO_ALT_SCREEN: "always" }), true);
});

test("Picker selects, filters, explains blocked options and gives way to typing", () => {
  const spec = {
    title: "Pick",
    note: "A note",
    options: [
      { label: "Alpha", description: "first", value: "a" },
      { label: "Beta 中文", value: "b", disabled: "not signed in" },
      { label: "Gamma", value: "c" },
    ],
  };
  const key = (name: string) => ({ type: "key", name }) as InputEvent;
  const text = (t: string) => ({ type: "text", text: t }) as InputEvent;
  const menu = new Picker(spec);
  menu.onInput(key("up"));
  assert.deepEqual(menu.onInput(key("enter")), { type: "picked", value: "c" });
  assert.deepEqual(menu.onInput(text("2")), { type: "blocked", reason: "not signed in" });
  assert.deepEqual(menu.onInput(text("9")), { type: "none" });
  assert.deepEqual(menu.onInput(text("hi")), { type: "typed", text: "hi" });
  assert.deepEqual(menu.onInput(key("escape")), { type: "closed" });

  const filtered = new Picker({ ...spec, filter: true });
  filtered.onInput(text("gam"));
  assert.equal(filtered.selected?.value, "c");
  filtered.onInput(text("zzz"));
  assert.deepEqual(filtered.onInput(key("enter")), { type: "none" });
  assert.deepEqual(filtered.onInput(key("escape")), { type: "none" }, "the first Esc only clears the filter");
  assert.equal(filtered.selected?.value, "a");

  const many = Array.from({ length: 40 }, (_, i) => ({ label: `Model ${i} 中文字`, description: "d".repeat(80), value: i }));
  for (const width of [38, 60, 118]) {
    for (const rows of [5, 8, 14]) {
      const lines = new Picker({ title: "T".repeat(90), note: "n", options: many, initial: 39, filter: true }).render(width, rows);
      assert.ok(lines.length <= rows, `${lines.length} rows for ${rows}`);
      assert.ok(lines.every((l) => visibleWidth(l) === width));
      assert.match(stripAnsi(lines.join("\n")), /❯ Model 39/);
    }
  }
});

test("nextStep follows a plan from running to review, fixes and completion", () => {
  const member = (instanceId: string) =>
    ({ instanceId, provider: instanceId.split("#")[0], role: "general", status: "ready" }) as TeamMember;
  const task = (id: string, status: string, owner: string | null, extra: Partial<TaskNode> = {}) =>
    ({ id, title: id, status, ownerInstanceId: owner, dependsOn: [], claimedPaths: [`${id}.mjs`], reviewRound: 0, ...extra }) as TaskNode;
  const team = [member("codex#1"), member("codex#2"), member("agy#1")];
  const first = (tasks: TaskNode[], members = team) => nextStep(members, tasks)?.picker?.options[0]?.value;
  const commands = (action: GuideAction | undefined) => (action?.type === "commands" ? action.commands : action?.type);

  assert.equal(nextStep([], []), null);
  assert.equal(nextStep(team, [])?.picker, null, "a new team needs a goal");
  assert.deepEqual(first([task("a", "pending", null)], []), { type: "team" });
  assert.deepEqual(commands(first([task("a", "pending", "codex#1")])), ["/run --all"]);
  assert.equal(commands(first([task("a", "pending", "codex#1", { claimedPaths: [] })])), "ask");
  assert.equal(commands(first([task("a", "pending", "gone#1")])), "pick");
  assert.deepEqual(commands(first([task("a", "failed", "codex#1"), task("b", "pending", "agy#1")])), ["/run --all"]);

  const reported = ["a", "b", "c"].map((id, i) => task(id, "reported", team[i]!.instanceId));
  assert.deepEqual(reviewCommands(reported, team), ["/review a agy#1", "/review b agy#1", "/review c codex#1"]);
  assert.deepEqual(commands(first([reported[0]!], [team[0]!])), ["/review a master"], "nobody may review their own work");

  assert.deepEqual(commands(first([task("a", "in_review", "codex#1", { reviewRound: 1 })])), ["/run --all"]);
  assert.match(nextStep(team, [task("a", "verified", "codex#1")])!.picker!.title, /verified and applied/);
});

test("a team is put together member by member, or started from a template", () => {
  const probe = (provider: string, extra: object = {}, available = true) =>
    ({ provider, available, binaryFound: true, capabilities: { tier: "primary", ...extra } }) as Probe;
  type Probe = Parameters<typeof addMemberPicker>[1][number];
  const snap = (masterProvider: string, allowExperimental = true) =>
    ({ masterProvider, allowExperimental, allowedProviders: ["codex", "agy", "claude"] }) as Parameters<typeof addMemberPicker>[2];
  const claude = probe("claude", { tier: "experimental", canReadProject: false });
  const all = [probe("codex"), probe("agy"), claude];
  const run = (action: GuideAction | undefined) => (action?.type === "commands" ? action.commands[0] : undefined);
  const recommended = (probes: Probe[], master: string) => run(addMemberPicker([], probes, snap(master)).options[0]!.value);
  assert.equal(recommended(all, "codex"), "/dev codex:planner codex:implementer agy:reviewer");
  assert.equal(recommended(all, "claude"), "/dev codex:planner claude:implementer codex:reviewer", "only an agent that can read plans");
  assert.equal(recommended([probe("agy")], "agy"), "/dev agy:planner agy:implementer agy:reviewer");
  assert.equal(recommended([claude], "claude"), "/dev claude:implementer claude:reviewer");
  assert.deepEqual(
    addMemberPicker([], [probe("codex", {}, false)], snap("codex")).options.map((o) => o.label), ["Connect an agent", "codex"]);
  assert.match(addMemberPicker([], all, snap("codex", false)).options.at(-1)!.disabled!, /allow-experimental/);

  // Agent, then role, then the next member. The team can start once somebody writes code.
  const roles = [...AGENT_ROLES, { role: "critic", mode: "review", summary: "Look for clutter", custom: true }] as const;
  const models = new Map([["codex", [{ id: "big-1", name: "Big One" }]]]);
  const menu = (spec: ReturnType<typeof addMemberPicker>) => new Picker(spec);
  const type = (picker: Picker<GuideAction>, text: string) => picker.onInput({ type: "text", text } as InputEvent);
  const press = (picker: Picker<GuideAction>, name: string) => picker.onInput({ type: "key", name } as InputEvent);
  const picked = (picker: Picker<GuideAction>) => {
    const result = press(picker, "enter");
    assert.equal(result.type, "picked");
    return (result as Extract<typeof result, { type: "picked" }>).value;
  };
  const first = menu(addMemberPicker([], all, snap("codex"), models));
  type(first, "big");
  assert.deepEqual(picked(first), { type: "memberRole", team: [], member: { provider: "codex", model: "big-1" } });

  const role = menu(memberRolePicker([], { provider: "codex", model: "big-1" }, roles));
  type(role, "crit");
  const critic = picked(role) as Extract<GuideAction, { type: "addMember" }>;
  assert.deepEqual(critic.team, [{ provider: "codex", model: "big-1", role: "critic", roleMode: "review" }]);
  const alone = addMemberPicker(critic.team, all, snap("codex"));
  assert.match(alone.options[0]!.disabled!, /implementer/);
  assert.equal(new Picker(alone).selected?.label, "codex · Default");

  // Tab turns on Plan mode and keeps what was typed.
  const second = menu(memberRolePicker(critic.team, { provider: "agy" }, roles));
  type(second, "implementer");
  assert.equal(second.selected?.label, "implementer", "a name comes before a mention in a description");
  press(second, "tab");
  assert.match(second.spec.note!, /Plan mode/);
  const planned = picked(second) as Extract<GuideAction, { type: "addMember" }>;
  assert.equal(planned.team[1]!.mode, "plan");
  assert.ok(addMemberPicker(planned.team, all, snap("codex")).options[0]!.disabled, "Plan mode writes no code");
  const team = [...planned.team, { provider: "agy", role: "backend" }];
  const start = addMemberPicker(team, all, snap("codex")).options[0]!;
  assert.equal(start.label, "Start with 3 members");
  assert.equal(run(start.value), "/dev codex/big-1:critic agy:implementer:plan agy:backend");

  // A name that is not in the list becomes a new role.
  const own = menu(memberRolePicker([], { provider: "codex" }, roles));
  type(own, "Data base");
  assert.equal(own.selected?.label, 'Create role "data-base"');
  const work = picked(own) as Extract<GuideAction, { type: "pick" }>;
  const created = work.picker.options[0]!.value as Extract<GuideAction, { type: "commands" }>;
  assert.match(created.commands[0]!, /^\/role add data-base implement You are the data-base of this team/);
  assert.deepEqual(created.then, { type: "addMember", team: [{ provider: "codex", role: "data-base", roleMode: "implement" }] });
  const bad = menu(memberRolePicker([], { provider: "codex" }, roles));
  type(bad, "9lives");
  assert.equal(press(bad, "enter").type, "blocked");

  // An agent that cannot read the project is never offered to plan.
  const blind = memberRolePicker([], { provider: "claude" }, roles, false);
  assert.equal(blind.tab, undefined);
  assert.match(blind.options.find((o) => o.label === "planner")!.disabled!, /cannot read the project/);
});

test("questions show the recommendation first and accept any answer", () => {
  const questions = [
    { question: "Which database?", options: [{ label: "SQLite", description: "No server" }, { label: "PostgreSQL" }] },
    { question: "Who can sign in?", options: [{ label: "Anyone" }, { label: "Invited people" }] },
  ];
  const picker = new Picker(questionPicker(questions));
  assert.equal(picker.spec.note, "Question 1 of 2");
  assert.deepEqual(picker.spec.options.map((o) => [o.label, o.description]), [
    ["SQLite", "Recommended · No server"], ["PostgreSQL", ""], ["Type my own answer", undefined],
    ["Use the recommended answers", "For all 2 questions that are left"],
  ]);
  const answers = (result: ReturnType<typeof picker.onInput>) =>
    (result as { value: Extract<GuideAction, { type: "answer" }> }).value.answers;
  assert.deepEqual(answers(picker.onInput({ type: "text", text: "2" })), ["PostgreSQL"]);
  assert.deepEqual(answers(picker.onInput({ type: "text", text: "4" })), ["SQLite", "Anyone"]);
  // Typing starts an answer in the user's own words, but a command stays a command.
  const typed = picker.onInput({ type: "text", text: "M" }) as { value: Extract<GuideAction, { type: "ask" }> };
  assert.equal(typed.value.initial, "M");
  assert.deepEqual(typed.value.then("MySQL"), { type: "answer", questions, answers: ["MySQL"] });
  assert.equal(picker.onInput({ type: "text", text: "/" }).type, "typed");
  const last = questionPicker(questions, ["MySQL"]);
  assert.equal(last.title, "Who can sign in?");
  assert.equal(last.options.length, 3, "one question left needs no shortcut");
});

test("reviewers review first, and the Master when nobody else can", () => {
  const member = (instanceId: string, role: string) =>
    ({ instanceId, provider: instanceId.split("#")[0], role, status: "ready" }) as TeamMember;
  const team = [member("agy#1", "planner"), member("codex#1", "implementer"), member("codex#2", "reviewer")];
  assert.deepEqual(reviewers(team, "codex#1"), ["codex#2", "master"], "planners and implementers do not review");
  const pair = [member("codex#1", "lead"), member("agy#1", "general"), { ...member("agy#2", "general"), mode: "plan" as const }];
  assert.deepEqual(reviewers(pair, "codex#1"), ["agy#1", "master"]);
  const reported = ["a", "b"].map((id) => ({ id, status: "reported", ownerInstanceId: "codex#1", dependsOn: [] }) as unknown as TaskNode);
  assert.deepEqual(reviewCommands(reported, team.slice(0, 2)), ["/review a master", "/review b master"]);
});

test("command palette ranks actions by context and keeps arguments out of narrow menus", () => {
  const menu = new CommandMenu();
  for (const [context, name] of [
    [{}, "/dev"],
    [{ needsSetup: true }, "/connect"],
    [{ needsSetup: true, pending: true }, "/approvals"],
    [{ team: true, tasks: true }, "/tasks"],
  ] as const) {
    menu.update("/", true, context);
    assert.equal(menu.selected?.name, name);
    const lines = menu.render(48, 8);
    assert.ok(lines.every((line) => visibleWidth(line) <= 48));
    assert.doesNotMatch(stripAnsi(lines.join("\n")), /\[provider|<id>|…/);
  }
  for (const [text, name] of Object.entries({
    "/history": "/resume", "/login": "/connect", "/quota": "/usage",
    "/apply": "/review", "/approve": "/approve", "/approvals": "/approvals",
  })) {
    menu.update(text);
    assert.equal(menu.selected?.name, name);
  }
  for (const text of ["/modle", "/exit", "/review abc"]) {
    menu.update(text);
    assert.equal(menu.isOpen, false);
  }
});

test("onboarding distinguishes installation, login, probe failure and project policy", () => {
  const snap = { masterProvider: "codex", allowedProviders: ["codex"] } as Parameters<typeof agentStatus>[1];
  const probe = { provider: "codex", available: false, binaryFound: true, loginStatus: "unknown" } as Parameters<typeof agentStatus>[0];
  assert.equal(agentStatus(probe, snap), "check failed");
  assert.equal(agentStatus({ ...probe, binaryFound: false }, snap), "not installed");
  assert.equal(agentStatus({ ...probe, loginStatus: "unauthenticated" }, snap), "not signed in");
  assert.equal(agentStatus({ ...probe, available: true, provider: "agy" }, snap), "blocked by project");
  for (const [width, height] of [[38, 2], [48, 8], [78, 16], [118, 32]] as const) {
    const lines = welcomeLines(snap, [probe], false, width, height);
    assert.ok(lines.length <= height && lines.every((l) => visibleWidth(l) <= width));
    assert.match(stripAnsi(lines.join("\n")), /Press Enter/);
    assert.match(stripAnsi(welcomeLines(snap, null, true, width, height).join("\n")), /doctor/);
  }
});
