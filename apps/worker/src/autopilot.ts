import { existsSync } from "node:fs";
import { join } from "node:path";
import type { SessionCore, TeamPlanner } from "@kynro/core";
import {
  implementers, MASTER, MAX_REVIEW_ROUNDS, memberMode, NO_IMPLEMENTER, reviewers, type TaskNode, type TeamReport,
} from "@kynro/protocol";
import type { SessionStore } from "@kynro/store";
import { DESIGN_FILE, OutdatedCandidate, type Brief, type TeamExecution } from "./team-execution.js";
import { readPackageJson } from "./test-runner.js";

/** Failed tests and rejected reviews both use up an attempt, so a task never has more reviews than this. */
const MAX_ATTEMPTS = MAX_REVIEW_ROUNDS;
const OTHER_LOCKFILES = { "pnpm-lock.yaml": "pnpm", "yarn.lock": "yarn", "bun.lock": "bun", "bun.lockb": "bun" };

const firstLine = (text: string) => {
  const line = text.trim().split("\n", 1)[0]!;
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
};

/**
 * Carries out the current plan: installs packages the user approves, runs the tasks, has them reviewed, sends them
 * back with the reasons, and reports. Everything it needs is in the store, so it can stop and be started again.
 */
export class Autopilot {
  private readonly attempts = new Map<string, number>();
  /** Why a task is not finished. */
  private readonly problems = new Map<string, string>();
  /** Tasks that passed their tests, but that nobody was able to review. */
  private readonly unreviewed = new Set<string>();
  private readonly reviewLoad = new Map<string, number>();
  private brief: Brief | null;
  private scope: ReadonlySet<string>;

  constructor(
    private readonly sessionId: string,
    private readonly projectRoot: string,
    private readonly store: SessionStore,
    private readonly planner: TeamPlanner,
    private readonly core: SessionCore,
    private readonly team: TeamExecution,
  ) {
    this.brief = team.brief();
    const open = planner.listTasks().filter((t) => t.status !== "verified").map((t) => t.id);
    // Results of an earlier plan that the user left alone stay alone.
    if (!this.brief?.tasks.some((id) => open.includes(id))) this.brief = null;
    this.scope = new Set(this.brief?.tasks ?? open);
  }

  async run(): Promise<TeamReport> {
    if (this.scope.size === 0) throw new Error("There is no unfinished work. Tell the Master what you need.");
    this.prepare();
    const waiting = this.installPackages();
    if (waiting) return waiting;
    await this.carryOut();
    if (!this.finished()) return this.report("blocked");

    let remarks = await this.finalReview();
    if (remarks && this.brief && !this.brief.corrected) {
      this.team.progress(`↻ The final review found something to correct: ${firstLine(remarks)}`);
      try {
        this.brief = await this.team.planCorrections(this.brief, remarks);
      } catch (error) {
        this.team.assertActive();
        this.team.progress(`✗ The corrections could not be planned: ${firstLine((error as Error).message)}`);
        return this.completed(remarks);
      }
      this.scope = new Set(this.brief.tasks);
      const more = this.installPackages();
      if (more) return more;
      await this.carryOut();
      if (!this.finished()) return this.report("blocked", remarks);
      remarks = await this.finalReview();
    }
    return this.completed(remarks);
  }

  private tasks(): TaskNode[] {
    return this.planner.listTasks().filter((t) => this.scope.has(t.id));
  }

  private finished(): boolean {
    return this.tasks().every((t) => t.status === "verified");
  }

  /** The user asked to go on, so stopped tasks get a new set of attempts, and tasks without an owner get one. */
  private prepare(): void {
    const { team } = this.core.getSnapshot();
    const able = implementers(team).filter((m) => m.status !== "unavailable").map((m) => m.instanceId);
    if (able.length === 0) throw new Error(NO_IMPLEMENTER);
    const tasks = this.tasks();
    const load = new Map(able.map((id) => [id, tasks.filter((t) => t.ownerInstanceId === id).length]));
    for (const task of tasks) {
      if (task.status === "verified" || task.status === "reported") continue;
      if (task.claimedPaths.length === 0) {
        throw new Error(`Say which files ${task.id} may change: /run ${task.id} <files>`);
      }
      const update = { ...(task.reviewRound > 0 ? { reviewRound: 0 } : {}) };
      if (!task.ownerInstanceId || !load.has(task.ownerInstanceId)) {
        const [owner] = [...load].sort((a, b) => a[1] - b[1])[0]!;
        load.set(owner, load.get(owner)! + 1);
        Object.assign(update, { ownerInstanceId: owner });
      }
      if (Object.keys(update).length > 0) this.store.updateTask(task.id, update, this.sessionId);
    }
  }

  // ---- Packages ----------------------------------------------------------------------------

  /** Packages the plan needs and the project does not have. */
  private missing(names: readonly string[] = []): string[] {
    const known = readPackageJson(this.projectRoot);
    const listed = { ...known?.dependencies, ...known?.devDependencies, ...known?.optionalDependencies, ...known?.peerDependencies };
    return names.filter((name) => !(name.replace(/(?<=.)@.*$/, "") in listed));
  }

  /** Asks the user to approve an installation. Returns null when there is nothing to install. */
  private installPackages(): TeamReport | null {
    const packages = this.missing(this.brief?.dependencies);
    const devPackages = this.missing(this.brief?.devDependencies);
    // npm saves packages as one kind at a time, so tools for development are asked for afterwards.
    const names = packages.length > 0 ? packages : devPackages;
    if (names.length === 0) return null;
    const lockfile = Object.entries(OTHER_LOCKFILES).find(([file]) => existsSync(join(this.projectRoot, file)));
    if (lockfile) {
      throw new Error(`This project uses ${lockfile[1]}. Add ${names.join(", ")} with it, then continue with /run --all.`);
    }
    const args = [
      "install",
      // Without a package.json here, npm would install into a folder above the project.
      ...(readPackageJson(this.projectRoot) ? [] : ["--prefix", "."]),
      ...(names === devPackages ? ["--save-dev"] : []),
      ...names,
    ];
    const pending = this.core.getSnapshot().pendingApprovals
      .find((a) => a.command === "npm" && a.args.join(" ") === args.join(" "));
    if (pending) return this.report("waiting_approval", "", pending.id);
    const { approval, reason } = this.core.requestAction({ actorId: MASTER, command: "npm", args });
    if (!approval) throw new Error(`${names.join(", ")} cannot be installed: ${reason}`);
    return this.report("waiting_approval", "", approval.id);
  }

  // ---- Tasks -------------------------------------------------------------------------------

  private async carryOut(): Promise<void> {
    for (;;) {
      const batch = this.nextBatch();
      const waiting = this.reviewable();
      if (batch.length === 0 && waiting.length === 0) return;
      for (const task of batch) this.attempts.set(task.id, (this.attempts.get(task.id) ?? 0) + 1);
      for (const result of await this.team.runAll(batch)) {
        if (result.ok) this.problems.delete(result.id);
        else this.sentBack(result.id, result.testsFailed ? "the tests failed" : firstLine(result.output));
      }
      this.team.assertActive();
      // One after the other, because each approval changes the project.
      for (const task of this.reviewable()) await this.review(task);
    }
  }

  private reviewable(): TaskNode[] {
    return this.tasks().filter((t) => t.status === "reported" && !this.unreviewed.has(t.id));
  }

  /** Tasks that can run now without touching each other's files. */
  private nextBatch(): TaskNode[] {
    const all = this.planner.listTasks();
    const verified = new Set(all.filter((t) => t.status === "verified").map((t) => t.id));
    const claimed = new Set(this.reviewable().flatMap((t) => t.claimedPaths));
    return this.tasks().filter((task) => {
      if (["verified", "reported", "running"].includes(task.status)) return false;
      if ((this.attempts.get(task.id) ?? 0) >= MAX_ATTEMPTS) return false;
      if (!task.dependsOn.every((id) => verified.has(id))) return false;
      if (task.claimedPaths.some((path) => claimed.has(path))) return false;
      for (const path of task.claimedPaths) claimed.add(path);
      return true;
    });
  }

  private sentBack(taskId: string, reason: string): void {
    this.problems.set(taskId, reason);
    const attempt = this.attempts.get(taskId) ?? 0;
    const next = attempt < MAX_ATTEMPTS ? `attempt ${attempt + 1} of ${MAX_ATTEMPTS}` : `stopped after ${MAX_ATTEMPTS} attempts`;
    this.team.progress(`${attempt < MAX_ATTEMPTS ? "↻" : "✗"} ${taskId} · ${reason} · ${next}`);
  }

  private async review(task: TaskNode): Promise<void> {
    const author = task.evidence?.reportedBy ?? task.ownerInstanceId ?? "";
    let problem = "";
    for (const reviewer of reviewers(this.core.getSnapshot().team, author, this.reviewLoad)) {
      this.reviewLoad.set(reviewer, (this.reviewLoad.get(reviewer) ?? 0) + 1);
      try {
        const result = await this.team.review(task.id, reviewer);
        if (result.verified) {
          this.problems.delete(task.id);
          this.team.progress(`✓ ${task.id} · reviewed by ${reviewer} and applied`);
        } else {
          this.sentBack(task.id, `${reviewer} asked for changes: ${firstLine(result.comments)}`);
        }
        return;
      } catch (error) {
        this.team.assertActive();
        const message = (error as Error).message;
        if (error instanceof OutdatedCandidate) {
          this.team.sendBack(task.id, message);
          return this.sentBack(task.id, firstLine(message));
        }
        problem = `${reviewer} could not review it: ${firstLine(message)}`;
        this.team.progress(`✗ ${task.id} · ${problem}`);
      }
    }
    this.unreviewed.add(task.id);
    this.problems.set(task.id, problem);
  }

  /** Checks the finished project against the request as a whole. Returns what is wrong, or nothing. */
  private async finalReview(): Promise<string> {
    if (!this.brief || this.brief.tasks.length < 2) return "";
    const { team } = this.core.getSnapshot();
    const reviewer = team.find(
      (m) => memberMode(m) === "review" && m.capabilities.canReadProject !== false && m.status !== "unavailable",
    )?.instanceId ?? MASTER;
    try {
      return await this.team.reviewResult(reviewer, this.brief);
    } catch (error) {
      this.team.assertActive();
      return `The final review could not run: ${firstLine((error as Error).message)}`;
    }
  }

  // ---- Report ------------------------------------------------------------------------------

  private async completed(remarks: string): Promise<TeamReport> {
    const report = this.report("completed", remarks);
    try {
      return { ...report, ...(await this.team.describeResult(this.brief?.goal ?? report.tasks.map((t) => t.title).join("\n"), report)) };
    } catch {
      this.team.assertActive();
      return report; // The facts stand without the Master's words.
    }
  }

  private report(status: TeamReport["status"], remarks = "", approvalId?: string): TeamReport {
    const all = this.planner.listTasks();
    const open = new Set(all.filter((t) => t.status !== "verified").map((t) => t.id));
    const tasks = this.tasks().map((task) => {
      const done = !open.has(task.id);
      const waitsFor = task.dependsOn.filter((id) => open.has(id));
      return {
        id: task.id,
        title: task.title,
        owner: task.ownerInstanceId,
        reviewer: done
          ? this.store.listReviews(this.sessionId, task.id).findLast((r) => r.verdict === "approved")?.reviewerInstanceId ?? null
          : null,
        files: done ? this.team.changedPaths(task) : [],
        problem: done ? null : waitsFor.length > 0 ? `waits for ${waitsFor.join(", ")}` : this.problems.get(task.id) ?? "not started",
      };
    });
    const files = [...new Set(tasks.flatMap((t) => t.files))];
    const finished = this.tasks().filter((t) => !open.has(t.id));
    return {
      status,
      summary: "",
      howToRun: "",
      tasks,
      files,
      // Designs count as tested when there is nothing to test.
      tests: files.every((f) => DESIGN_FILE.test(f)) ? null : finished.at(-1)?.evidence?.testCommands.at(-1) ?? null,
      packages: [...(this.brief?.dependencies ?? []), ...(this.brief?.devDependencies ?? [])],
      assumptions: this.brief?.assumptions ?? [],
      remarks,
      ...(approvalId ? { approvalId } : {}),
    };
  }
}
