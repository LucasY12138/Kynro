import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(process.cwd());
const failures = [];

function check(label, fn) {
  try {
    const detail = fn();
    console.log(`[PASS] ${label}${detail ? ` — ${detail}` : ""}`);
  } catch (err) {
    failures.push(`${label}: ${err.message}`);
    console.error(`[FAIL] ${label} — ${err.message}`);
  }
}

check("Required open-source & release files exist", () => {
  const required = [
    "README.md",
    "LICENSE",
    "SECURITY.md",
    "CONTRIBUTING.md",
    "THIRD_PARTY_NOTICES.md",
    "PHASE0.md",
    "docs/architecture.md",
    "docs/compatibility.md",
    "docs/troubleshooting.md",
    "docs/release-checklist.md",
    "docs/providers/matrix.md",
    "examples/custom-adapter/my-adapter.mjs",
    "examples/custom-adapter/adapter-contract.test.mjs",
    "packaging/homebrew/kynro.rb",
    ".github/workflows/ci.yml",
    ".github/workflows/release.yml",
  ];
  const missing = required.filter((f) => !existsSync(join(root, f)));
  if (missing.length > 0) throw new Error(`Missing files: ${missing.join(", ")}`);
  return `${required.length} files verified`;
});

check("Zero third-party runtime npm dependencies", () => {
  const pkgDirs = [
    root,
    ...readdirSync(join(root, "packages")).map((d) => join(root, "packages", d)),
    ...readdirSync(join(root, "apps")).map((d) => join(root, "apps", d)),
  ];
  const bad = [];
  for (const dir of pkgDirs) {
    const pkgPath = join(dir, "package.json");
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      if (!dep.startsWith("@kynro/")) {
        bad.push(`${pkg.name}: ${dep}`);
      }
    }
  }
  if (bad.length > 0) throw new Error(`Unexpected runtime deps: ${bad.join(", ")}`);
  return "0 external runtime dependencies";
});

check("License metadata is MIT", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (pkg.license !== "MIT") throw new Error(`Expected MIT license, got ${pkg.license}`);
  return `version=${pkg.version}, license=${pkg.license}`;
});

check("Build, typecheck, and full test suite (Phases 0-5 + Security + Contract)", () => {
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
  execFileSync("npm", ["run", "typecheck"], { cwd: root, stdio: "inherit" });
  execFileSync("npm", ["run", "test:all"], { cwd: root, stdio: "inherit" });
  return "all checks passed";
});

check("npm pack --dry-run tarball audit", () => {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: root,
    encoding: "utf8",
  });
  const parsed = JSON.parse(out);
  const files = (parsed[0]?.files ?? []).map((f) => f.path);
  const forbidden = files.filter(
    (p) => p.startsWith(".kynro/") || p.endsWith(".db") || p.endsWith(".env"),
  );
  if (forbidden.length > 0) {
    throw new Error(`Tarball contains forbidden files: ${forbidden.join(", ")}`);
  }
  if (!files.includes("apps/cli/dist/bin.js")) {
    throw new Error("Tarball missing CLI entrypoint apps/cli/dist/bin.js");
  }
  return `${files.length} packaged files, clean`;
});

console.log("\n=== Release Gate Summary ===");
console.log("Offline CI Gate:  ", failures.length === 0 ? "PASSED" : `FAILED (${failures.length})`);
console.log("Live Matrix Note:  macOS arm64 verified (codex 0.180.0, agy 1.6.5; claude experimental).");
console.log("                   Linux real-machine native login verification required before stable 1.0.");

if (failures.length > 0) {
  process.exitCode = 1;
}
