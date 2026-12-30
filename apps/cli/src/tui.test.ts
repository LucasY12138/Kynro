import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentBar, canUseAltScreen, CommandMenu, Composer, drawBox, KeyParser, PromptHistory, renderApprovalCard,
  renderMarkdown, sanitizeTerminalText, stripAnsi, style, Transcript, truncateVisible, visibleWidth, wrapVisible,
  type InputEvent,
} from "./index.js";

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
