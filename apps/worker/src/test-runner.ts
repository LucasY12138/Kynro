import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { buildSanitizedEnv } from "@kynro/adapters";
import { redactText } from "@kynro/store";

const SANDBOXED_TIMEOUT_MS = 60_000;
/** A project's own script may build the project first. */
const SCRIPT_TIMEOUT_MS = 5 * 60_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export interface TestCommand {
  /** What the user, the planner and the evidence are told. */
  label: string;
  /** Arguments for `node`, run under its permission model. Null runs `npm test` instead. */
  nodeArgs: string[] | null;
}

export interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  workspaces?: unknown;
}

export function readPackageJson(dir: string): PackageJson | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as PackageJson) : null;
  } catch {
    return null;
  }
}

const PLAIN_ARGUMENT = /^[\w@./*{},=:+-]+$/;
const SAFE_FLAG = /^--(?:test(?:-[\w-]+)?(?:=.*)?|experimental-strip-types|experimental-test-[\w-]+|no-warnings|enable-source-maps)$/;
/** Kynro sets these itself. */
const OWN_FLAG = /^--test(?:-reporter(?:-destination)?|-isolation)?(?:=.*)?$/;

/** The arguments of a script that only runs `node --test`, or null when the script does anything else. */
function plainNodeTest(script: string): string[] | null {
  const [binary, ...args] = script.trim().split(/\s+/).map((a) => a.replace(/^(["'])(.*)\1$/, "$2"));
  if (binary !== "node" || !args.includes("--test")) return null;
  const plain = args.every((a) => PLAIN_ARGUMENT.test(a) && (!a.startsWith("-") || SAFE_FLAG.test(a)));
  return plain ? args.filter((a) => !OWN_FLAG.test(a)) : null;
}

/** How a project runs its tests: with its own `test` script, or with `node --test` when it has none. */
export function testCommand(dir: string): TestCommand & { custom: boolean } {
  const scripts = readPackageJson(dir)?.scripts ?? {};
  const { test } = scripts;
  // `npm init` writes a script that only reports that there are no tests.
  if (!test?.trim() || /no test specified/.test(test)) return { label: "node --test", nodeArgs: [], custom: false };
  const args = scripts.pretest || scripts.posttest ? null : plainNodeTest(test);
  if (args) return { label: ["node --test", ...args].join(" "), nodeArgs: args, custom: true };
  return { label: "npm test", nodeArgs: null, custom: true };
}

/**
 * The project decides how its tests run, so a change cannot lift the restrictions on its own tests.
 * Only a project without a test script takes the one that the change adds.
 */
export function testCommandFor(projectRoot: string, candidateDir: string): TestCommand {
  const own = testCommand(projectRoot);
  return own.custom ? own : testCommand(candidateDir);
}

/**
 * Node finds the project's `node_modules` by itself, because copies are made inside the project. In a monorepo
 * that folder also links to the user's own packages, so those links must lead to the copies being tested.
 */
export function linkWorkspacePackages(projectRoot: string, candidateDir: string): void {
  const modules = join(projectRoot, "node_modules");
  const target = join(candidateDir, "node_modules");
  if (!readPackageJson(projectRoot)?.workspaces || !existsSync(modules) || existsSync(target)) return;
  const link = (from: string, to: string) => {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) {
      const source = join(from, name);
      if (name.startsWith("@") && !lstatSync(source).isSymbolicLink()) {
        link(source, join(to, name));
        continue;
      }
      let real: string;
      try {
        real = realpathSync(source);
      } catch {
        continue; // A broken link.
      }
      const inProject = relative(projectRoot, real);
      const own = !inProject.startsWith("..") && !isAbsolute(inProject) && !inProject.startsWith("node_modules");
      symlinkSync(own ? join(candidateDir, inProject) : source, join(to, name));
    }
  };
  link(modules, target);
}

export async function runTests(
  command: TestCommand,
  opts: { cwd: string; projectRoot: string; signal: AbortSignal },
): Promise<{ ok: boolean; output: string; ranTests: boolean }> {
  const { cwd, projectRoot, signal } = opts;
  linkWorkspacePackages(projectRoot, cwd);
  const modules = join(projectRoot, "node_modules");
  const [file, args, env, timeout] = command.nodeArgs
    ? [
        process.execPath,
        [
          "--permission",
          `--allow-fs-read=${cwd}`,
          ...(existsSync(modules) ? [`--allow-fs-read=${modules}`] : []),
          "--test",
          "--test-isolation=none",
          "--test-reporter=tap",
          ...command.nodeArgs,
        ],
        { PATH: process.env.PATH },
        SANDBOXED_TIMEOUT_MS,
      ] as const
    : ["npm", ["test"], { ...buildSanitizedEnv(), CI: "1" }, SCRIPT_TIMEOUT_MS] as const;
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { cwd, encoding: "utf8", env, timeout, signal, maxBuffer: MAX_OUTPUT_BYTES },
      (error, stdout, stderr) => {
        const all = `${stdout}${stderr}${error?.message ?? ""}`;
        // The end of the output says what failed.
        const output = redactText(all.slice(-50_000), 60_000);
        if (command.nodeArgs) {
          const ranTests = !/^# tests 0$/m.test(stdout);
          resolve({ ok: !error && (!ranTests || /^# pass [1-9]/m.test(stdout)), output, ranTests });
        } else {
          const none = Boolean(error) && /no tests? (?:files? )?found/i.test(all);
          resolve({ ok: !error || none, output, ranTests: !none });
        }
      },
    );
  });
}
