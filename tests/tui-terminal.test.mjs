import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const script = fileURLToPath(new URL("./tui.pty.py", import.meta.url));
const skip = spawnSync("python3", ["-c", "import pty"]).status === 0 ? false : "python3 is required to open a pseudo-terminal";

test("full-screen CLI in a real terminal", { skip, concurrency: true }, async (t) => {
  await Promise.all(
    ["quit", "setup", "palette", "approval", "resume", "model", "team", "plan", "questions", "deliver", "roles", "sigterm", "crash", "inline"].map((scenario) =>
      t.test(scenario, async () => {
        const { stdout } = await run("python3", [script, process.execPath, scenario], { timeout: 60_000 });
        assert.equal(stdout.trim(), "ok");
      }),
    ),
  );
});
