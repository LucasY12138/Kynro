import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TerminalLauncher } from "@kynro/cli";

test("tmux monitors stack beside Kynro and share the space", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kynro-tmux-"));
  const { PATH } = process.env;
  t.after(() => {
    process.env.PATH = PATH;
    rmSync(dir, { recursive: true, force: true });
  });
  // Numbers its panes, and refuses to split %2, as if the user had closed it.
  writeFileSync(join(dir, "tmux"), `#!/bin/sh
echo "$@" | head -n 1 >> "${dir}/log"
case "$*" in *"-t %2 "*) exit 1;; esac
echo "%$(wc -l < "${dir}/log" | tr -d ' ')"
`);
  chmodSync(join(dir, "tmux"), 0o755);
  process.env.PATH = `${dir}:${PATH}`;

  const launcher = new TerminalLauncher({
    binPath: "bin.js", socketPath: "s", tokenFile: "t", projectRoot: dir, preferredBackend: "tmux",
  });
  const member = (instanceId) => ({ instanceId, provider: "codex", role: "implementer", worktreePath: null });
  for (const [i, id] of ["codex#1", "codex#2", "codex#3"].entries()) {
    assert.equal(launcher.launchForMember(member(id), 3 - i).launched, true);
  }
  assert.equal(launcher.launchForMember(member("codex#1")).reason, "already_open");
  const places = readFileSync(join(dir, "log"), "utf8").trim().split("\n").map((l) => /^split-window (.*?) -d /.exec(l)[1]);
  assert.deepEqual(places, ["-h -l 45%", "-v -l 66% -t %1", "-v -l 50% -t %2", "-h -l 45%"]);
});
