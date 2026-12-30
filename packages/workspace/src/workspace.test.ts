import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initFixtureGitRepo, runGit, WorkspaceManager } from "./index.js";

function setupGitProject(t: test.TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kynro-ws-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initFixtureGitRepo(dir);
  writeFileSync(join(dir, "frontend.ts"), "export const ui = 'v0';\n");
  writeFileSync(join(dir, "backend.ts"), "export const api = 'v0';\n");
  writeFileSync(join(dir, "staged.ts"), "export const staged = 'v0';\n");
  assert.equal(runGit(dir, ["add", "."]).ok, true);
  assert.equal(runGit(dir, ["commit", "-q", "-m", "initial"]).ok, true);
  return dir;
}

test("Phase 2.3: parallel worktrees isolate edits, leases block duplicate claims, non-Git restricts parallel writes", (t) => {
  const nonGitDir = realpathSync(mkdtempSync(join(tmpdir(), "kynro-nongit-")));
  t.after(() => rmSync(nonGitDir, { recursive: true, force: true }));
  const nonGitWs = new WorkspaceManager(nonGitDir);
  assert.equal(nonGitWs.canRunParallelWorktrees().ok, false);

  const dir = setupGitProject(t);
  const ws = new WorkspaceManager(dir);
  t.after(() => ws.cleanupAll());

  // Reserve disjoint leases
  assert.equal(ws.reserve("agent-front", ["frontend.ts"], 1).ok, true);
  // Conflicting lease on frontend.ts rejected!
  const conflict = ws.reserve("agent-back", ["frontend.ts"], 1);
  assert.equal(conflict.ok, false);
  // Disjoint path allowed
  assert.equal(ws.reserve("agent-back", ["backend.ts"], 1).ok, true);

  ws.createWorktree("agent-front");
  ws.createWorktree("agent-back");

  // agent-back cannot write to agent-front's leased file or escape worktree
  assert.equal(ws.writeInWorktree("agent-back", "frontend.ts", "hijack").ok, false);
  assert.equal(ws.writeInWorktree("agent-back", "../escape.ts", "hijack").ok, false);
  assert.equal(ws.writeInWorktree("agent-back", ".env", "SECRET=1").ok, false);

  // Legitimate parallel edits do NOT touch user's original files!
  assert.equal(ws.writeInWorktree("agent-front", "frontend.ts", "export const ui = 'v1';\n").ok, true);
  assert.equal(ws.writeInWorktree("agent-back", "backend.ts", "export const api = 'v1';\n").ok, true);
  assert.equal(readFileSync(join(dir, "frontend.ts"), "utf8"), "export const ui = 'v0';\n");
  assert.equal(readFileSync(join(dir, "backend.ts"), "utf8"), "export const api = 'v0';\n");
});

test("Phase 3.3: clean apply preserves HEAD and staged index; conflicts pause batch; mid-apply crash resumes safely", async (t) => {
  const dir = setupGitProject(t);
  const headBefore = runGit(dir, ["rev-parse", "HEAD"]);
  assert.equal(headBefore.ok, true);

  // User has an existing staged change in staged.ts that MUST remain intact!
  writeFileSync(join(dir, "staged.ts"), "export const staged = 'user-staged';\n");
  assert.equal(runGit(dir, ["add", "staged.ts"]).ok, true);
  const cachedBefore = runGit(dir, ["diff", "--cached"]);
  assert.equal(cachedBefore.ok, true);

  const ws = new WorkspaceManager(dir);
  t.after(() => ws.cleanupAll());
  ws.reserve("front", ["frontend.ts", "new-file.ts"], 1);
  ws.reserve("back", ["backend.ts"], 1);
  ws.createWorktree("front");
  ws.createWorktree("back");
  ws.writeInWorktree("front", "frontend.ts", "export const ui = 'login-ui';\n");
  ws.writeInWorktree("front", "new-file.ts", "export const created = true;\n");
  ws.writeInWorktree("back", "backend.ts", "export const api = 'login-api';\n");

  const d1 = ws.collect("front");
  const d2 = ws.collect("back");
  const baseline = ws.captureBaseline(["frontend.ts", "backend.ts", "new-file.ts"]);

  const staged = await ws.stageCandidate([d1, d2], async (stageDir) => {
    const ok =
      readFileSync(join(stageDir, "frontend.ts"), "utf8").includes("login-ui") &&
      readFileSync(join(stageDir, "backend.ts"), "utf8").includes("login-api");
    return { ok, output: ok ? "integration tests passed" : "failed" };
  });
  assert.equal(staged.ok, true);

  // 1. User modifies frontend.ts after tests -> entire batch pauses and keeps user edit!
  writeFileSync(join(dir, "frontend.ts"), "export const ui = 'user-edit';\n");
  const paused = ws.apply(staged.combinedChanges, baseline);
  assert.equal(paused.ok, false);
  assert.deepEqual(paused.conflictPaths, ["frontend.ts"]);
  assert.equal(readFileSync(join(dir, "frontend.ts"), "utf8"), "export const ui = 'user-edit';\n");
  assert.equal(readFileSync(join(dir, "backend.ts"), "utf8"), "export const api = 'v0';\n");

  // Restore frontend.ts to baseline, test untracked file conflict on new-file.ts
  writeFileSync(join(dir, "frontend.ts"), "export const ui = 'v0';\n");
  writeFileSync(join(dir, "new-file.ts"), "user-untracked\n");
  const untrackedConflict = ws.apply(staged.combinedChanges, baseline);
  assert.equal(untrackedConflict.ok, false);
  assert.deepEqual(untrackedConflict.conflictPaths, ["new-file.ts"]);
  assert.equal(readFileSync(join(dir, "new-file.ts"), "utf8"), "user-untracked\n");
  rmSync(join(dir, "new-file.ts"));

  // 2. Simulate interrupted write mid-apply after index 0 -> resume skips applied and finishes rest!
  const journalPath = join(dir, ".kynro", "apply-journal.json");
  assert.throws(
    () => ws.apply(staged.combinedChanges, baseline, { journalPath, failAfterIndex: 0 }),
    /Simulated mid-apply interruption/,
  );

  const savedJournal = JSON.parse(readFileSync(journalPath, "utf8"));
  const resumed = ws.resumeApply(savedJournal, journalPath);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.skippedPaths.length, 1);
  assert.equal(resumed.appliedPaths.length, 2);
  assert.equal(readFileSync(join(dir, "frontend.ts"), "utf8"), "export const ui = 'login-ui';\n");
  assert.equal(readFileSync(join(dir, "backend.ts"), "utf8"), "export const api = 'login-api';\n");
  assert.equal(readFileSync(join(dir, "new-file.ts"), "utf8"), "export const created = true;\n");

  // HEAD and Git staging index are completely untouched!
  const headAfter = runGit(dir, ["rev-parse", "HEAD"]);
  const cachedAfter = runGit(dir, ["diff", "--cached"]);
  assert.equal(headAfter.ok && headBefore.ok && headAfter.stdout, headBefore.stdout);
  assert.equal(cachedAfter.ok && cachedBefore.ok && cachedAfter.stdout, cachedBefore.stdout);
});

test("worktrees start from the current files, and leave HEAD, the staging area and branches alone", (t) => {
  const dir = setupGitProject(t);
  const ws = new WorkspaceManager(dir);
  t.after(() => ws.cleanupAll());
  const state = () => [
    runGit(dir, ["rev-parse", "HEAD"]), runGit(dir, ["diff", "--cached"]), runGit(dir, ["status", "--porcelain"]),
    runGit(dir, ["for-each-ref"]), runGit(dir, ["stash", "list"]),
  ];
  const head = (runGit(dir, ["rev-parse", "HEAD"]) as { stdout: string }).stdout.trim();
  assert.equal(ws.snapshotCommit(), head, "without changes, HEAD itself is used");

  writeFileSync(join(dir, ".gitignore"), "build.log\n.kynro/\n");
  writeFileSync(join(dir, "frontend.ts"), "edited\n");
  writeFileSync(join(dir, "staged.ts"), "staged\n");
  assert.ok(runGit(dir, ["add", "staged.ts"]).ok);
  rmSync(join(dir, "backend.ts"));
  writeFileSync(join(dir, "新檔案 one.ts"), "new\n");
  writeFileSync(join(dir, "build.log"), "ignored");
  writeFileSync(join(dir, ".env"), "SECRET=1");
  writeFileSync(join(dir, "data.bin"), "x".repeat(2 * 1024 * 1024));
  symlinkSync("/etc/hostname", join(dir, "link"));
  const before = state();

  const { path } = ws.createWorktree("a");
  const read = (name: string) => readFileSync(join(path, name), "utf8");
  assert.deepEqual([read("frontend.ts"), read("staged.ts"), read("新檔案 one.ts")], ["edited\n", "staged\n", "new\n"]);
  for (const name of ["backend.ts", "build.log", ".env", "data.bin", "link"]) assert.equal(existsSync(join(path, name)), false, name);
  assert.deepEqual(state(), before);

  // Only what the agent changes counts as its work, and the user's uncommitted version can be found again.
  assert.ok(ws.writeInWorktree("a", "frontend.ts", "by the agent\n").ok);
  const diff = ws.collect("a");
  assert.deepEqual(diff.changes.map((c) => c.path), ["frontend.ts"]);
  assert.match(diff.unifiedDiff, /-edited\n\+by the agent/);
  const applied = ws.apply(diff.changes, ws.captureBaseline(["frontend.ts"]));
  assert.ok(applied.ok);
  assert.equal(applied.journal.entries[0]!.previousContent, "edited\n");
});
