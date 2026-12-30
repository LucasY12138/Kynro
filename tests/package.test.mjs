import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("offline npm installation supports standalone CLI, background reattach and stop", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "kynro-pack-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const tarball = execFileSync("npm", ["pack", "--silent", "--pack-destination", cwd], {
    encoding: "utf8",
  }).trim();
  execFileSync(
    "npm",
    [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--prefix",
      cwd,
      join(cwd, tarball),
    ],
    { cwd },
  );
  const cli = join(cwd, "node_modules", ".bin", "kynro");
  const run = (args, input = "") =>
    execFileSync(cli, args, {
      cwd,
      input,
      encoding: "utf8",
      timeout: 10000,
    });
  assert.match(run(["help"]), /Kynro Commands/);
  const started = run(["--provider", "agy"], "/background 1 --confirm\n/quit\n");
  const id = started.match(/sess_[a-z0-9]+/)?.[0];
  assert.ok(id);
  try {
    assert.match(started, /Master: agy/);
    assert.match(run(["--session", id, "status"]), /Mode: background/);
    assert.equal(run(["sessions"]).match(/sess_/g)?.length, 1);
  } finally {
    assert.match(run(["--session", id], "/stop\n"), /Stopped active session/);
  }
});
