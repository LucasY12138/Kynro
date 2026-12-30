import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isPrivateCredentialPath } from "@kynro/policy";

export interface FileChange {
  path: string;
  kind: "add" | "modify" | "delete";
  baseHash: string | null;
  newHash: string | null;
  content: string | null;
}

export interface CollectedDiff {
  agentId: string;
  worktreePath: string;
  baseCommit: string;
  unifiedDiff: string;
  changes: FileChange[];
  diffHash: string;
}

export interface WorkspaceBaseline {
  isGitRepo: boolean;
  headCommit: string | null;
  stagedDiffHash: string;
  fileHashes: Record<string, string | null>;
}

export interface ApplyJournalEntry {
  path: string;
  kind: "add" | "modify" | "delete";
  expectedBaseHash: string | null;
  targetHash: string | null;
  content: string | null;
  /** What the file held before it was written, in case the user wants uncommitted work back. */
  previousContent?: string | null;
  status: "pending" | "applied" | "conflict" | "skipped_already_applied";
}

export interface ApplyJournal {
  applyId: string;
  projectRoot: string;
  createdAt: string;
  status: "pending" | "in_progress" | "completed" | "paused_conflict";
  entries: ApplyJournalEntry[];
  conflictPaths: string[];
}

export interface ApplyResult {
  ok: boolean;
  appliedPaths: string[];
  skippedPaths: string[];
  conflictPaths: string[];
  journal: ApplyJournal;
  reason?: string;
}

/** Untracked files above this size are most likely data or build output, which agents cannot use. */
const MAX_UNTRACKED_BYTES = 1024 * 1024;
/** Author of the unreferenced commits that hold a snapshot. They never reach a branch. */
const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: "Kynro",
  GIT_AUTHOR_EMAIL: "kynro@localhost",
  GIT_COMMITTER_NAME: "Kynro",
  GIT_COMMITTER_EMAIL: "kynro@localhost",
};

export function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function gitEnv(cwd: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? cwd,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

export function runGit(
  cwd: string,
  args: string[],
  opts: { env?: Record<string, string>; input?: string } = {},
): { ok: true; stdout: string } | { ok: false; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    env: { ...gitEnv(cwd), ...opts.env },
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 64 * 1024 * 1024,
    ...(opts.input !== undefined ? { input: opts.input } : {}),
  });
  if (res.status === 0) {
    return { ok: true, stdout: res.stdout };
  }
  return { ok: false, stderr: (res.stderr || res.error?.message || "git failed").trim() };
}

export function isGitRepository(projectRoot: string): boolean {
  const res = runGit(projectRoot, ["rev-parse", "--is-inside-work-tree"]);
  return res.ok && res.stdout.trim() === "true";
}

function hashFileIfExists(absPath: string): string | null {
  if (!existsSync(absPath)) return null;
  const st = lstatSync(absPath);
  if (st.isSymbolicLink() || st.isDirectory()) return null;
  return sha256(readFileSync(absPath));
}

function normalizeRelPath(projectRoot: string, rawPath: string): { ok: true; rel: string; abs: string } | { ok: false; reason: string } {
  const rootReal = realpathSync(projectRoot);
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(rootReal, rawPath);

  // Reject any symlink along the target path or existing parent escaping root
  let check = candidate;
  const parts: string[] = [];
  while (!lstatSync(check, { throwIfNoEntry: false })) {
    const parent = dirname(check);
    if (parent === check) break;
    parts.unshift(check.slice(parent.length + 1));
    check = parent;
  }

  try {
    const st = lstatSync(candidate, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      const targetReal = realpathSync(candidate);
      const relTarget = relative(rootReal, targetReal);
      if (relTarget.startsWith("..") || isAbsolute(relTarget)) {
        return { ok: false, reason: `Symlink '${rawPath}' escapes workspace root` };
      }
    }
    const realBase = realpathSync(check);
    const finalAbs = parts.length > 0 ? resolve(realBase, ...parts) : realBase;
    const rel = relative(rootReal, finalAbs).replaceAll("\\", "/");
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      return { ok: false, reason: `Path '${rawPath}' escapes workspace root` };
    }
    if (isPrivateCredentialPath(finalAbs, rel)) {
      return { ok: false, reason: `Path '${rel}' is a protected credential or Git internal path` };
    }
    return { ok: true, rel, abs: finalAbs };
  } catch {
    return { ok: false, reason: `Failed to validate path '${rawPath}'` };
  }
}

export class WorkspaceManager {
  readonly projectRoot: string;
  private git: boolean;
  private readonly worktreesDir: string;
  private readonly activeWorktrees = new Map<string, { path: string; baseCommit: string }>();
  private readonly leases = new Map<string, { agentId: string; epoch: number }>();

  constructor(projectRoot: string, opts: { worktreesDir?: string } = {}) {
    this.projectRoot = realpathSync(projectRoot);
    this.git = isGitRepository(this.projectRoot);
    this.worktreesDir = opts.worktreesDir ?? join(this.projectRoot, ".kynro", "worktrees");
  }

  /** Looks again while there is no repository, because the user may create one at any time. */
  get isGit(): boolean {
    this.git ||= isGitRepository(this.projectRoot);
    return this.git;
  }

  /**
   * Makes the project ready for a team: a repository with a first, empty commit. The user's files and index stay
   * as they are, so nothing is committed on their behalf.
   */
  initRepository(): void {
    const git = (args: string[], opts?: Parameters<typeof runGit>[2]) => {
      const res = runGit(this.projectRoot, args, opts);
      if (!res.ok) throw new Error(`Git could not be set up: ${res.stderr}`);
      return res.stdout.trim();
    };
    if (!this.isGit) git(["init", "-q"]);
    if (!runGit(this.projectRoot, ["rev-parse", "--verify", "-q", "HEAD"]).ok) {
      const commit = ["commit-tree", git(["mktree"], { input: "" }), "-m", "Initial commit"];
      const own = runGit(this.projectRoot, commit);
      // Without a name and email in the Git settings, Kynro signs the empty commit.
      git(["update-ref", "HEAD", own.ok ? own.stdout.trim() : git(commit, { env: SNAPSHOT_IDENTITY })]);
    }
    if (!runGit(this.projectRoot, ["check-ignore", "-q", ".kynro/kynro.db"]).ok) {
      const exclude = resolve(this.projectRoot, git(["rev-parse", "--git-path", "info/exclude"]));
      mkdirSync(dirname(exclude), { recursive: true });
      appendFileSync(exclude, "\n.kynro/\n");
    }
  }

  /**
   * Non-Git fallback guard per ADR-04: without Git, multi-agent parallel writes are disabled.
   */
  canRunParallelWorktrees(): { ok: boolean; reason?: string } {
    if (!this.isGit) {
      return {
        ok: false,
        reason: "Project is not a Git repository; parallel multi-agent worktree writes are restricted to single-agent or read-only mode.",
      };
    }
    const head = runGit(this.projectRoot, ["rev-parse", "HEAD"]);
    if (!head.ok) {
      return {
        ok: false,
        reason: "Git repository has no commits yet; create an initial commit before parallel worktree execution.",
      };
    }
    return { ok: true };
  }

  /**
   * Central write lease reservation: strictly one agent may hold a write lease on a path.
   */
  reserve(
    agentId: string,
    paths: readonly string[],
    masterEpoch: number,
  ): { ok: true; reserved: string[] } | { ok: false; conflicts: Array<{ path: string; holder: string }> } {
    const normalized: string[] = [];
    const conflicts: Array<{ path: string; holder: string }> = [];

    for (const p of paths) {
      const check = normalizeRelPath(this.projectRoot, p);
      if (!check.ok) {
        conflicts.push({ path: p, holder: `INVALID:${check.reason}` });
        continue;
      }
      const existing = this.leases.get(check.rel);
      if (existing && existing.agentId !== agentId) {
        conflicts.push({ path: check.rel, holder: existing.agentId });
      } else {
        normalized.push(check.rel);
      }
    }

    if (conflicts.length > 0) {
      return { ok: false, conflicts };
    }
    for (const rel of normalized) {
      this.leases.set(rel, { agentId, epoch: masterEpoch });
    }
    return { ok: true, reserved: normalized };
  }

  releaseLeases(agentId: string): string[] {
    const released: string[] = [];
    for (const [path, lease] of this.leases.entries()) {
      if (lease.agentId === agentId) {
        this.leases.delete(path);
        released.push(path);
      }
    }
    return released;
  }

  getLeaseHolder(rawPath: string): string | null {
    const check = normalizeRelPath(this.projectRoot, rawPath);
    if (!check.ok) return null;
    return this.leases.get(check.rel)?.agentId ?? null;
  }

  listLeases(): Array<{ path: string; agentId: string; epoch: number }> {
    return [...this.leases.entries()].map(([path, v]) => ({ path, ...v }));
  }

  /**
   * A commit of the project as it is now: HEAD plus every uncommitted change. Nothing refers to the commit,
   * and it is built in a temporary index, so the user's HEAD, branches and staging area stay as they are.
   * Ignored files, credentials, symlinks and large untracked files are left out.
   */
  snapshotCommit(): string {
    const git = (args: string[], opts?: Parameters<typeof runGit>[2]) => {
      const res = runGit(this.projectRoot, args, opts);
      if (!res.ok) throw new Error(`Cannot read the current files: ${res.stderr}`);
      return res.stdout;
    };
    const head = git(["rev-parse", "HEAD"]).trim();
    const list = (args: string[]) => git(args).split("\0").filter(Boolean);
    const usable = (path: string, untracked: boolean) => {
      if (path.startsWith(".kynro/") || (untracked && /(^|\/)node_modules\//.test(path))) return false;
      const abs = join(this.projectRoot, path);
      if (isPrivateCredentialPath(abs, path)) return false;
      const stat = lstatSync(abs, { throwIfNoEntry: false });
      if (!stat) return !untracked; // Deleted by the user.
      return stat.isFile() && !(untracked && stat.size > MAX_UNTRACKED_BYTES);
    };
    const changed = [
      ...list(["diff", "--name-only", "--relative", "--no-renames", "-z", "HEAD"]).filter((p) => usable(p, false)),
      ...list(["ls-files", "--others", "--exclude-standard", "-z"]).filter((p) => usable(p, true)),
    ];
    if (changed.length === 0) return head;

    mkdirSync(this.worktreesDir, { recursive: true, mode: 0o700 });
    const index = join(this.worktreesDir, `index-${randomUUID().slice(0, 8)}`);
    const env = { GIT_INDEX_FILE: index, ...SNAPSHOT_IDENTITY };
    try {
      git(["read-tree", head], { env });
      git(["update-index", "--add", "--remove", "-z", "--stdin"], { env, input: `${changed.join("\0")}\0` });
      const tree = git(["write-tree"], { env }).trim();
      if (tree === git(["rev-parse", `${head}^{tree}`]).trim()) return head;
      return git(["commit-tree", tree, "-p", head, "-m", "Kynro snapshot"], { env }).trim();
    } finally {
      rmSync(index, { force: true });
      rmSync(`${index}.lock`, { force: true });
    }
  }

  /**
   * Creates an isolated, detached Git worktree for `agentId` that starts from the current files,
   * never modifying the user's working tree, HEAD, or staging index.
   */
  createWorktree(agentId: string): { path: string; baseCommit: string } {
    const check = this.canRunParallelWorktrees();
    if (!check.ok) {
      throw new Error(check.reason);
    }
    const existing = this.activeWorktrees.get(agentId);
    if (existing && existsSync(existing.path)) {
      return existing;
    }

    const baseCommit = this.snapshotCommit();

    mkdirSync(this.worktreesDir, { recursive: true, mode: 0o700 });
    const safeId = agentId.replace(/[^A-Za-z0-9._-]/g, "_");
    const wtPath = join(this.worktreesDir, `${safeId}-${randomUUID().slice(0, 6)}`);

    const add = runGit(this.projectRoot, ["worktree", "add", "-q", "--detach", wtPath, baseCommit]);
    if (!add.ok) {
      throw new Error(`git worktree add failed: ${add.stderr}`);
    }

    const entry = { path: realpathSync(wtPath), baseCommit };
    this.activeWorktrees.set(agentId, entry);
    return entry;
  }

  getWorktreePath(agentId: string): string | null {
    return this.activeWorktrees.get(agentId)?.path ?? null;
  }

  /**
   * Safely writes a file inside an agent's worktree after checking lease & path containment.
   */
  writeInWorktree(agentId: string, relPath: string, content: string): { ok: true; absPath: string } | { ok: false; reason: string } {
    const wt = this.activeWorktrees.get(agentId);
    if (!wt) return { ok: false, reason: `No worktree provisioned for '${agentId}'` };

    const pathCheck = normalizeRelPath(wt.path, relPath);
    if (!pathCheck.ok) return { ok: false, reason: pathCheck.reason };

    const holder = this.leases.get(pathCheck.rel)?.agentId;
    if (holder && holder !== agentId) {
      return {
        ok: false,
        reason: `Path '${pathCheck.rel}' is leased by '${holder}', not '${agentId}'`,
      };
    }

    mkdirSync(dirname(pathCheck.abs), { recursive: true });
    writeFileSync(pathCheck.abs, content, "utf8");
    return { ok: true, absPath: pathCheck.abs };
  }

  /**
   * Collects all added, modified, deleted, and untracked files from an agent's worktree
   * without creating any Git commits.
   */
  collect(agentId: string): CollectedDiff {
    const wt = this.activeWorktrees.get(agentId);
    if (!wt) throw new Error(`No worktree found for agent '${agentId}'`);

    const statusRes = runGit(wt.path, ["status", "--porcelain=v1", "-z", "--no-renames", "-uall"]);
    if (!statusRes.ok) throw new Error(`git status failed: ${statusRes.stderr}`);

    const diffRes = runGit(wt.path, ["diff", wt.baseCommit]);
    const unifiedDiff = diffRes.ok ? diffRes.stdout : "";

    const changes: FileChange[] = [];
    const lines = statusRes.stdout
      .split("\0")
      .filter((l) => l.length > 0);

    for (const line of lines) {
      const code = line.slice(0, 2);
      const file = line.slice(3);
      if (file.startsWith(".kynro/")) continue;
      const pathCheck = normalizeRelPath(wt.path, file);
      if (!pathCheck.ok || pathCheck.rel !== file) throw new Error(`Unsafe path: ${file}`);
      const absInWt = pathCheck.abs;
      const absInRoot = join(this.projectRoot, file);
      const baseHash = hashFileIfExists(absInRoot);

      if (code.includes("D")) {
        changes.push({
          path: file,
          kind: "delete",
          baseHash,
          newHash: null,
          content: null,
        });
      } else {
        const content = readFileSync(absInWt, "utf8");
        const newHash = sha256(content);
        const kind: FileChange["kind"] = code === "??" || baseHash === null ? "add" : "modify";
        changes.push({
          path: file,
          kind,
          baseHash,
          newHash,
          content,
        });
      }
    }

    const diffHash = sha256(
      JSON.stringify(
        changes.map((c) => ({ path: c.path, kind: c.kind, baseHash: c.baseHash, newHash: c.newHash })),
      ),
    );

    return {
      agentId,
      worktreePath: wt.path,
      baseCommit: wt.baseCommit,
      unifiedDiff,
      changes,
      diffHash,
    };
  }

  /**
   * Captures the baseline state of affected files + HEAD + Git staging index before staging/verification.
   */
  captureBaseline(paths: readonly string[]): WorkspaceBaseline {
    const headRes = this.isGit ? runGit(this.projectRoot, ["rev-parse", "HEAD"]) : null;
    const cachedRes = this.isGit ? runGit(this.projectRoot, ["diff", "--cached"]) : null;
    const fileHashes: Record<string, string | null> = {};
    for (const p of paths) {
      const check = normalizeRelPath(this.projectRoot, p);
      if (check.ok) {
        fileHashes[check.rel] = hashFileIfExists(check.abs);
      }
    }
    return {
      isGitRepo: this.isGit,
      headCommit: headRes?.ok ? headRes.stdout.trim() : null,
      stagedDiffHash: sha256(cachedRes?.ok ? cachedRes.stdout : ""),
      fileHashes,
    };
  }

  /**
   * Combines multiple agent diffs into a temporary staging worktree, detecting overlapping conflicts,
   * and optionally runs a verification callback against the combined candidate.
   */
  async stageCandidate(
    diffs: readonly CollectedDiff[],
    verify?: (stagingDir: string) => Promise<{ ok: boolean; output: string }>,
  ): Promise<{
    ok: boolean;
    combinedChanges: FileChange[];
    candidateHash: string;
    conflictPaths: string[];
    verifyOutput?: string;
    reason?: string;
  }> {
    const byPath = new Map<string, { change: FileChange; agentId: string }>();
    const conflicts: string[] = [];

    for (const diff of diffs) {
      for (const ch of diff.changes) {
        const existing = byPath.get(ch.path);
        if (existing && existing.change.newHash !== ch.newHash) {
          conflicts.push(ch.path);
        } else {
          byPath.set(ch.path, { change: ch, agentId: diff.agentId });
        }
      }
    }

    if (conflicts.length > 0) {
      return {
        ok: false,
        combinedChanges: [],
        candidateHash: "",
        conflictPaths: Array.from(new Set(conflicts)),
        reason: `Overlapping conflicting edits detected on: ${Array.from(new Set(conflicts)).join(", ")}`,
      };
    }

    const combinedChanges = [...byPath.values()].map((v) => v.change);
    const candidateHash = sha256(
      JSON.stringify(
        combinedChanges.map((c) => ({ path: c.path, kind: c.kind, newHash: c.newHash })),
      ),
    );

    if (!verify) {
      return { ok: true, combinedChanges, candidateHash, conflictPaths: [] };
    }

    // Create clean temporary integration worktree to test the exact combined candidate
    const stagingId = `stage-${randomUUID().slice(0, 6)}`;
    const stagingWt = this.createWorktree(stagingId);
    try {
      for (const ch of combinedChanges) {
        const check = normalizeRelPath(stagingWt.path, ch.path);
        if (!check.ok || check.rel !== ch.path) throw new Error(`Unsafe staging path: ${ch.path}`);
        const abs = check.abs;
        if (ch.kind === "delete") {
          if (existsSync(abs)) unlinkSync(abs);
        } else {
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, ch.content ?? "", "utf8");
        }
      }
      const res = await verify(stagingWt.path);
      return {
        ok: res.ok,
        combinedChanges,
        candidateHash,
        conflictPaths: [],
        verifyOutput: res.output,
        ...(res.ok ? {} : { reason: `Candidate verification failed: ${res.output.slice(0, 200)}` }),
      };
    } finally {
      this.removeWorktree(stagingId);
    }
  }

  /**
   * Three-way safe apply to the user's working tree:
   * - Pre-checks ALL target paths (path containment, symlink escape, untracked/external edits).
   * - If ANY conflict is found, pauses the entire batch without touching user's files!
   * - Writes file-by-file with a durable ApplyJournal so interruption mid-apply can resume cleanly
   *   via `resumeApply(journal)` (skipping already-applied files and stopping on external edits).
   * - NEVER modifies HEAD or Git staging index (`git diff --cached`), and NEVER calls `git reset`.
   */
  apply(
    changes: readonly FileChange[],
    baseline: WorkspaceBaseline,
    opts: {
      journalPath?: string;
      failAfterIndex?: number; // test hook to simulate mid-apply crash!
    } = {},
  ): ApplyResult {
    const journal: ApplyJournal = {
      applyId: `apply_${randomUUID().slice(0, 8)}`,
      projectRoot: this.projectRoot,
      createdAt: new Date().toISOString(),
      status: "pending",
      entries: changes.map((c) => ({
        path: c.path,
        kind: c.kind,
        expectedBaseHash: baseline.fileHashes[c.path] ?? c.baseHash,
        targetHash: c.newHash,
        content: c.content,
        status: "pending",
      })),
      conflictPaths: [],
    };

    if (baseline.isGitRepo) {
      const current = this.captureBaseline([]);
      if (current.headCommit !== baseline.headCommit || current.stagedDiffHash !== baseline.stagedDiffHash) {
        journal.conflictPaths.push(...changes.map(change => change.path));
      }
    }

    // Phase A: Pre-flight check every single target path BEFORE writing anything!
    const validated: Array<{ entry: ApplyJournalEntry; abs: string }> = [];
    for (const entry of journal.entries) {
      const check = normalizeRelPath(this.projectRoot, entry.path);
      if (!check.ok || check.rel !== entry.path) {
        entry.status = "conflict";
        journal.conflictPaths.push(entry.path);
        continue;
      }
      const currentHash = hashFileIfExists(check.abs);
      if (entry.kind === "add" && entry.expectedBaseHash === null && currentHash !== null) {
        // Untracked/new file appeared in user workspace -> conflict!
        entry.status = "conflict";
        journal.conflictPaths.push(entry.path);
        continue;
      }
      if (currentHash !== entry.expectedBaseHash) {
        // User modified the target file after baseline/tests -> conflict!
        entry.status = "conflict";
        journal.conflictPaths.push(entry.path);
        continue;
      }
      entry.previousContent = currentHash === null ? null : readFileSync(check.abs, "utf8");
      validated.push({ entry, abs: check.abs });
    }

    if (journal.conflictPaths.length > 0) {
      journal.status = "paused_conflict";
      this.persistJournal(opts.journalPath, journal);
      return {
        ok: false,
        appliedPaths: [],
        skippedPaths: [],
        conflictPaths: journal.conflictPaths,
        journal,
        reason: `Paused apply: workspace conflict or external edit detected on ${journal.conflictPaths.join(", ")}`,
      };
    }

    // Phase B: File-by-file journaled apply
    journal.status = "in_progress";
    this.persistJournal(opts.journalPath, journal);

    const appliedPaths: string[] = [];
    for (let i = 0; i < validated.length; i++) {
      const { entry, abs } = validated[i]!;
      if (entry.kind === "delete") {
        if (existsSync(abs)) unlinkSync(abs);
      } else {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, entry.content ?? "", "utf8");
      }
      entry.status = "applied";
      appliedPaths.push(entry.path);
      this.persistJournal(opts.journalPath, journal);

      if (opts.failAfterIndex !== undefined && i === opts.failAfterIndex) {
        throw new Error(`Simulated mid-apply interruption after file #${i} (${entry.path})`);
      }
    }

    journal.status = "completed";
    this.persistJournal(opts.journalPath, journal);
    return {
      ok: true,
      appliedPaths,
      skippedPaths: [],
      conflictPaths: [],
      journal,
    };
  }

  /**
   * Resumes an interrupted ApplyJournal:
   * - Skips files whose current disk hash already matches `targetHash`.
   * - Applies remaining pending files ONLY if their current disk hash matches `expectedBaseHash`.
   * - Immediately stops on any externally modified file without overwriting user edits!
   */
  resumeApply(journal: ApplyJournal, journalPath?: string): ApplyResult {
    const appliedPaths: string[] = [];
    const skippedPaths: string[] = [];
    const conflictPaths: string[] = [];

    for (const entry of journal.entries) {
      const check = normalizeRelPath(this.projectRoot, entry.path);
      if (!check.ok || check.rel !== entry.path) {
        entry.status = "conflict";
        conflictPaths.push(entry.path);
        break;
      }

      const currentHash = hashFileIfExists(check.abs);
      if (currentHash === entry.targetHash) {
        entry.status = "skipped_already_applied";
        skippedPaths.push(entry.path);
        continue;
      }

      if (currentHash !== entry.expectedBaseHash) {
        entry.status = "conflict";
        conflictPaths.push(entry.path);
        journal.conflictPaths = Array.from(new Set([...journal.conflictPaths, entry.path]));
        journal.status = "paused_conflict";
        this.persistJournal(journalPath, journal);
        return {
          ok: false,
          appliedPaths,
          skippedPaths,
          conflictPaths,
          journal,
          reason: `Stopped resume: external modification detected on '${entry.path}'`,
        };
      }

      if (entry.kind === "delete") {
        if (existsSync(check.abs)) unlinkSync(check.abs);
      } else {
        mkdirSync(dirname(check.abs), { recursive: true });
        writeFileSync(check.abs, entry.content ?? "", "utf8");
      }
      entry.status = "applied";
      appliedPaths.push(entry.path);
      this.persistJournal(journalPath, journal);
    }

    journal.status = conflictPaths.length > 0 ? "paused_conflict" : "completed";
    this.persistJournal(journalPath, journal);
    return {
      ok: conflictPaths.length === 0,
      appliedPaths,
      skippedPaths,
      conflictPaths,
      journal,
    };
  }

  private persistJournal(journalPath: string | undefined, journal: ApplyJournal): void {
    if (!journalPath) return;
    mkdirSync(dirname(journalPath), { recursive: true, mode: 0o700 });
    writeFileSync(journalPath, JSON.stringify(journal, null, 2), { mode: 0o600 });
  }

  removeWorktree(agentId: string): void {
    const wt = this.activeWorktrees.get(agentId);
    if (!wt) return;
    this.activeWorktrees.delete(agentId);
    runGit(this.projectRoot, ["worktree", "remove", "--force", wt.path]);
    if (existsSync(wt.path)) {
      rmSync(wt.path, { recursive: true, force: true });
    }
  }

  cleanupAll(): void {
    for (const agentId of [...this.activeWorktrees.keys()]) {
      this.removeWorktree(agentId);
    }
    this.leases.clear();
    if (existsSync(this.worktreesDir)) {
      try {
        if (readdirSync(this.worktreesDir).length === 0) {
          rmSync(this.worktreesDir, { recursive: true, force: true });
        }
      } catch {
        // ignore
      }
    }
  }
}

export function initFixtureGitRepo(dir: string): string {
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      env: gitEnv(dir),
      encoding: "utf8",
    }).trim();
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "user.name", "Kynro Test"]);
  return dir;
}
