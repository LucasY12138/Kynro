import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AdapterRegistry, FakeAdapter } from "@kynro/adapters";
import { KynroCli } from "@kynro/cli";
import { initFixtureGitRepo, runGit } from "@kynro/workspace";

export const OK_TEST = 'import test from "node:test"; test("ok", () => {});\n';

export function writeFiles(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** A committed project and a CLI whose agents answer with `reply(input, { provider, prompt })`. */
export function project(t, files, reply, { providers = ["codex", "agy"], onStart } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kynro-flow-")));
  initFixtureGitRepo(root);
  writeFiles(root, { ".gitignore": "node_modules\n.kynro\n", ...files });
  runGit(root, ["add", "."]);
  runGit(root, ["commit", "-qm", "fixture"]);
  const registry = new AdapterRegistry();
  const versions = { codex: "0.180.0", agy: "1.6.5", claude: "2.1.358" };
  for (const provider of providers) {
    registry.register(new FakeAdapter({
      provider, version: versions[provider],
      onTurn: async ({ prompt }, context) => {
        const input = JSON.parse(prompt.split("\n").at(-1));
        const answer = await reply(input, { provider, prompt, ...context });
        return { status: "completed", responseText: typeof answer === "string" ? answer : JSON.stringify(answer) };
      },
    }));
  }
  onStart?.(root);
  /** What Kynro says while a command runs. */
  const log = [];
  const cli = new KynroCli({ projectRoot: root, registry, write: (text) => log.push(text) });
  t.after(async () => {
    await cli.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, cli, registry, log, run: async (input) => (await cli.executeInput(input)).output };
}
