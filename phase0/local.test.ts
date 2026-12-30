import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { Coordinator } from "./coordinator.ts";

function scratch(t: any) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kynro-synthetic-")));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}
test("handoff survives restart, stale leaders and duplicate jobs blocked", (t) => {
  const path = join(scratch(t), "test.db");
  let c = new Coordinator(path);
  assert.ok(c.assign("A", 1, "login", "worker"));
  assert.ok(c.transfer(1, "B", new Set(["B"]), true));
  c.db.close();
  c = new Coordinator(path);
  assert.ok(!c.assign("A", 1, "old", "worker"));
  assert.ok(!c.assign("B", 2, "login", "worker"));
  assert.ok(c.assign("B", 2, "review", "other"));
  assert.ok(c.transfer(2, "A", new Set(["A"]), true));
  assert.ok(!c.assign("A", 1, "stale", "worker"));
  assert.ok(c.assign("A", 3, "verify", "other"));
  c.db.close();
});
test("fail closed on missing authorization or budget", () => {
  for (const [allow, budget] of [
    [true, false],
    [false, true],
  ]) {
    const c = new Coordinator(":memory:");
    c.transfer(1, "B", new Set(allow ? ["B"] : []), budget);
    assert.ok(!c.assign("B", 2, "x", "worker"));
    assert.ok(!c.assign("A", 1, "x", "worker"));
    c.db.close();
  }
});
test("duplicate, incorrect recipient and out-of-order receipts rejected", () => {
  const c = new Coordinator(":memory:");
  assert.ok(c.deliver("q", "B"));
  assert.ok(!c.deliver("q", "B"));
  assert.ok(!c.receipt("q", "B", "queued", "read"));
  assert.ok(!c.receipt("q", "A", "queued", "delivered"));
  assert.ok(c.receipt("q", "B", "queued", "delivered"));
  assert.ok(c.receipt("q", "B", "delivered", "read"));
  c.db.close();
});
test("worktree isolates edits, not reads. Stale patch leaves user edit and index alone", (t) => {
  const dir = scratch(t);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
    });
  git("init", "-q");
  writeFileSync(join(dir, "target"), "base\n");
  git("add", "target");
  // A private fixture ref without a commit in the project repository.
  const root = git(
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "user.name=fixture",
    "commit-tree",
    git("write-tree").trim(),
    "-m",
    "fixture",
  ).trim();
  git("update-ref", "HEAD", root);
  git("worktree", "add", "-q", "--detach", "worker", root);
  writeFileSync(join(dir, "marker"), "synthetic");
  assert.equal(
    execFileSync("cat", ["../marker"], {
      cwd: join(dir, "worker"),
      encoding: "utf8",
    }),
    "synthetic",
  );
  writeFileSync(join(dir, "worker/target"), "agent\n");
  const patch = git("-C", "worker", "diff");
  assert.equal(readFileSync(join(dir, "target"), "utf8"), "base\n");
  writeFileSync(join(dir, "target"), "user\n");
  assert.notEqual(
    spawnSync("git", ["apply", "--check", "-"], { cwd: dir, input: patch })
      .status,
    0,
  );
  assert.equal(readFileSync(join(dir, "target"), "utf8"), "user\n");
  assert.equal(git("diff", "--cached"), "");
});
test(
  "macOS synthetic marker denied directly, via symlink and in child",
  { skip: process.platform !== "darwin" },
  (t) => {
    const dir = scratch(t),
      marker = join(dir, "marker"),
      link = join(dir, "link");
    writeFileSync(marker, "synthetic");
    symlinkSync(marker, link);
    const policy =
      "(version 1)(allow default)(deny file-read* (literal " +
      JSON.stringify(marker) +
      "))";
    const cat = (path: string) =>
      spawnSync("/usr/bin/sandbox-exec", [
        "-p",
        policy,
        "/bin/sh",
        "-c",
        '/bin/cat "$1"; exit $?',
        "probe",
        path,
      ]);
    writeFileSync(join(dir, "ok"), "public");
    assert.equal(cat(join(dir, "ok")).status, 0);
    for (const path of [marker, link]) {
      const r = cat(path);
      assert.notEqual(r.status, 0);
      assert.equal(r.stdout.length, 0);
    }
  },
);
test("queued messages survive a busy receiver restart; no implicit read", (t) => {
  const path = join(scratch(t), "inbox.db");
  let c = new Coordinator(path);
  assert.ok(c.deliver("busy-1", "B"));
  assert.ok(c.deliver("busy-2", "B"));
  c.db.close();
  c = new Coordinator(path);
  assert.deepEqual(
    c.db
      .prepare("SELECT id FROM inbox WHERE status='queued' ORDER BY rowid")
      .all()
      .map((x) => x.id),
    ["busy-1", "busy-2"],
  );
  assert.ok(c.receipt("busy-1", "B", "queued", "delivered"));
  assert.equal(
    c.db.prepare("SELECT count(*) AS n FROM inbox WHERE status='read'").get()
      ?.n,
    0,
  );
  c.db.close();
});
