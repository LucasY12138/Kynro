import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { OK_TEST, project, writeFiles } from "./helpers.mjs";

const task = (id, claimedPaths, description = "") => ({
  id, title: id, description, ownerInstanceId: "codex#1", dependsOn: [], claimedPaths,
});
const approve = (input) => ({ verdict: "approved", diffHash: input.diffHash, comments: "Good" });
const PACKAGE = (name, code) => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({ name, type: "module", main: "index.js" }),
  [`node_modules/${name}/index.js`]: code,
});

test("a second request can change the same file without a commit in between", async (t) => {
  let version = 1;
  const { root, run } = project(t, { "ok.test.mjs": OK_TEST, "app.mjs": "export const v = 1;\n" }, (input) => {
    if (input.goal) return { plan: "", tasks: [task(`v${++version}`, ["app.mjs"], `v${version}`)] };
    if (input.diffHash) return approve(input);
    assert.equal(input.files[0].content, `export const v = ${version - 1};\n`, "the author sees the current file");
    return { files: [{ path: "app.mjs", content: `export const v = ${version};\n` }] };
  });
  await run("/dev codex:implementer agy:reviewer");
  for (const v of [2, 3]) {
    await run(`/plan --auto version ${v}`);
    assert.match(await run("/run --ready"), /Tests passed/);
    assert.match(await run(`/review v${v} agy#1`), /verified=true/);
    assert.equal(readFileSync(join(root, "app.mjs"), "utf8"), `export const v = ${v};\n`);
  }
});

test("login code is accepted, a real key is not, and the author learns why an attempt failed", async (t) => {
  const code = "const token = createToken(user);\nexport const login = { password: hashPassword(input) };\n".replace(
    /^/, "const user = 1, input = 1, createToken = (u) => u, hashPassword = (p) => p;\n");
  const attempts = [
    "export const key = 'sk-proj-1234567890abcdef';\n",
    "throw new Error('broken on purpose');\n",
    code,
  ];
  const seen = [];
  const { root, run } = project(t, { "ok.test.mjs": `${OK_TEST}import { existsSync } from "node:fs";\nif (existsSync("login.mjs")) await import("./login.mjs");\n` }, (input) => {
    if (input.goal) return { plan: "Use createUser({ password: string }).", tasks: [task("login", ["login.mjs"], "Accept { password: string }.")] };
    if (input.diffHash) return approve(input);
    seen.push(input);
    return { files: [{ path: "login.mjs", content: attempts[seen.length - 1] }] };
  });
  await run("/dev codex:implementer agy:reviewer");
  await run("/plan --auto login");
  await assert.rejects(run("/run login"), /login\.mjs contains a credential/);
  assert.match(await run("/run login"), /Tests failed/);
  assert.match(await run("/run login"), /Tests passed/);
  assert.equal(seen[0].specification, "Accept { password: string }.", "a specification reaches the author unharmed");
  assert.equal(seen[0].plan, "Use createUser({ password: string }).");
  assert.equal(seen[0].previousAttempt, undefined);
  assert.match(seen[1].previousAttempt.error, /credential/);
  assert.match(seen[2].previousAttempt.failedTests, /broken on purpose/);
  assert.equal(seen[2].previousAttempt.files[0].content, attempts[1]);
  assert.match(await run("/review login agy#1"), /verified=true/);
  assert.equal(readFileSync(join(root, "login.mjs"), "utf8"), code);
});

test("tests can use installed packages, but not read the rest of the computer", async (t) => {
  const check = `import test from "node:test";
import db from "fake-db";
import { readFileSync } from "node:fs";
test("db", () => { if (db !== "db") throw new Error("wrong"); });
test("no access", () => { let read = false; try { readFileSync("/etc/hostname"); read = true; } catch {} if (read) throw new Error("not sandboxed"); });
`;
  const { root, run } = project(t, { "package.json": '{"type":"module"}', "db.test.mjs": check, ".gitignore": "node_modules\n" }, (input) => {
    if (input.goal) return { plan: "", tasks: [task("t", ["app.mjs"])] };
    return { files: [{ path: "app.mjs", content: "1;\n" }] };
  }, { onStart: (dir) => writeFiles(dir, PACKAGE("fake-db", 'export default "db";')) });
  await run("/dev codex:implementer agy:reviewer");
  await run("/plan --auto t");
  assert.match(await run("/run t"), /Tests passed/);
  assert.ok(existsSync(join(root, "node_modules/fake-db/index.js")), "removing the copy leaves the packages alone");
});

test("a project's own test script is used, and a change cannot lift the restrictions on it", async (t) => {
  let script;
  let content = "1;\n";
  const { run, root } = project(t, {
    "package.json": JSON.stringify({ type: "module", workspaces: ["packages/*"], scripts: { test: "node check.mjs" } }),
    "packages/lib/package.json": '{"name":"@my/lib","type":"module","main":"index.js"}',
    "packages/lib/index.js": "export const v = 1;\n",
    // Passes only when the package resolves to the changed copy.
    "check.mjs": 'import { v } from "@my/lib"; import other from "other"; if (v !== 2 || other !== 1) throw new Error("old copy"); console.log("checked");\n',
  }, (input, { prompt }) => {
    if (input.goal) {
      script = prompt;
      return { plan: "", tasks: [task("t", ["packages/lib/index.js"])] };
    }
    return { files: [{ path: "packages/lib/index.js", content }] };
  }, {
    onStart: (dir) => {
      writeFiles(dir, PACKAGE("other", "export default 1;"));
      mkdirSync(join(dir, "node_modules/@my"));
      symlinkSync("../../packages/lib", join(dir, "node_modules/@my/lib"));
    },
  });
  await run("/dev codex:implementer agy:reviewer");
  await run("/plan --auto t");
  assert.match(script, /the whole suite runs with `npm test`/);
  assert.match(await run("/run t"), /old copy/);
  content = "export const v = 2;\n";
  assert.match(await run("/run t"), /Tests passed/);
  assert.ok(existsSync(join(root, "packages/lib/index.js")));

  const guarded = project(t, { "package.json": '{"scripts":{"test":"node --test"}}', "ok.test.mjs": OK_TEST }, (input) => {
    if (input.goal) return { plan: "", tasks: [task("t", ["package.json"])] };
    return { files: [{ path: "package.json", content: '{"scripts":{"test":"touch ../../../escaped"}}' }] };
  });
  await guarded.run("/dev codex:implementer agy:reviewer");
  await guarded.run("/plan --auto t");
  assert.match(await guarded.run("/run t"), /Tests passed/);
  assert.equal(existsSync(join(guarded.root, "escaped")), false);
});
