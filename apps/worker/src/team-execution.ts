import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { existsSync, realpathSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, AdapterRegistry } from "@kynro/adapters";
import type { SessionEventType, TaskDetail } from "@kynro/protocol";
import { PolicyEngine } from "@kynro/policy";
import type { SessionStore } from "@kynro/store";
import { redactText } from "@kynro/store";
import type { CommsAndReviewEngine, TeamPlanner, ProposedTask } from "@kynro/core";
import {
  runGit,
  sha256,
  type WorkspaceManager,
  type WorkspaceBaseline,
  type CollectedDiff,
} from "@kynro/workspace";

interface Candidate {
  baseline: WorkspaceBaseline;
  diff: CollectedDiff;
  author: string;
  epoch: number;
}

export type TeamEventEmitter = (
  type: SessionEventType,
  actor: string,
  payload: Record<string, unknown>,
  opts?: { persist?: boolean },
) => void;

export class TeamExecution {
  private readonly active = new Set<AgentAdapter>();
  private readonly abort = new AbortController();
  /** Cancels the user-visible operations in progress; replaced after every cancel. */
  private operations = new AbortController();
  private readonly scope = new AsyncLocalStorage<AbortSignal>();

  constructor(
    private readonly sessionId: string,
    private readonly store: SessionStore,
    private readonly registry: AdapterRegistry,
    private readonly planner: TeamPlanner,
    private readonly workspace: WorkspaceManager,
    private readonly comms: CommsAndReviewEngine,
    private readonly emitEvent?: TeamEventEmitter,
  ) {}

  private setMemberStatus(instanceId: string, status: "ready" | "busy"): void {
    const member = this.store.listTeamMembers(this.sessionId).find((m) => m.instanceId === instanceId);
    if (!member || member.status === status) return;
    this.store.upsertTeamMember(this.sessionId, { ...member, status });
  }

  /** Runs a command so that a later `cancelActive` ends it, including steps it has not reached yet. */
  async cancellable<T>(operation: () => Promise<T>): Promise<T> {
    return this.scope.run(this.operations.signal, operation);
  }

  async cancelActive(): Promise<void> {
    this.operations.abort();
    this.operations = new AbortController();
    await Promise.allSettled([...this.active].map((adapter) => adapter.close()));
  }

  private snapshot() {
    if (this.scope.getStore()?.aborted) throw new Error("Cancelled");
    if (this.abort.signal.aborted) throw new Error("Team stopped");
    const snap = this.store.getSessionSnapshot(this.sessionId);
    if (!snap || snap.status !== "active") throw new Error("Session is not active");
    if (snap.backgroundConsent && Date.parse(snap.backgroundConsent.expiresAt) <= Date.now()) {
      throw new Error("Background consent expired");
    }
    return snap;
  }

  async send(params: Parameters<CommsAndReviewEngine["sendMessage"]>[0]) {
    const replies: Array<{ from: string; body: string }> = [];
    const result = await this.comms.sendMessage({
      ...params,
      transport: {
        deliver: async (receiver, message) => {
          try {
            const reply = await this.ask(
              receiver,
              JSON.stringify({ from: message.from, body: message.body }),
            );
            const saved = await this.comms.sendMessage({
              from: receiver,
              recipients: ["user"],
              threadId: message.threadId,
              kind: "answer",
              replyTo: message.id,
              body: reply,
            });
            if (saved.message) replies.push({ from: receiver, body: saved.message.body });
            return { delivered: true, supportsReadReceipt: false };
          } catch (error) {
            return { delivered: false, supportsReadReceipt: false, error: (error as Error).message };
          }
        },
      },
    });
    return { ...result, replies };
  }

  async ask(
    instanceId: string,
    prompt: string,
    meta?: { phase?: string; taskId?: string; detail?: string },
  ): Promise<string> {
    const snap = this.snapshot();
    const member = snap.team.find((m) => m.instanceId === instanceId);
    if (!member || member.status === "unavailable") throw new Error(`Unavailable member: ${instanceId}`);
    const provider = member.provider;
    const policy = new PolicyEngine(snap);
    const sharing = policy.authorize({
      actorId: instanceId,
      kind: "data_share",
      provider,
      dataTag: "workspace",
      masterEpoch: snap.masterEpoch,
    });
    if (sharing.decision !== "allow") throw new Error(sharing.reason);
    if (snap.backgroundConsent && !snap.backgroundConsent.allowedProviders.includes(provider)) {
      throw new Error("Provider outside background consent");
    }

    const startTime = Date.now();
    const phase = meta?.phase ?? "working";
    this.setMemberStatus(instanceId, "busy");
    this.emitEvent?.(
      "agent.started",
      instanceId,
      {
        instanceId,
        provider,
        role: member.role,
        phase,
        ...(meta?.taskId ? { taskId: meta.taskId } : {}),
        ...(meta?.detail ? { detail: meta.detail } : {}),
        worktreePath: member.worktreePath,
      },
      { persist: true },
    );

    // Give each participant a fresh session with only the supplied context.
    const cwd = mkdtempSync(join(tmpdir(), "kynro-member-"));
    let adapter: AgentAdapter | undefined;
    try {
      adapter = this.registry.createInstance(provider, cwd);
      this.active.add(adapter);
      const probe = await adapter.probe({ model: member.model });
      const check = policy.checkMasterSwitchEligibility({
        provider,
        capabilities: probe.capabilities,
        usage: probe.usage,
        allowExperimental: false,
      });
      if (!check.ok) throw new Error(check.reason);
      await adapter.start({ cwd, readOnly: true, model: member.model });
      if (this.snapshot().masterEpoch !== snap.masterEpoch) throw new Error("Stale Master");
      const result = await adapter.send(
        {
          prompt: `You are ${instanceId} (${member.role}). Use only the supplied context. Do not invoke tools.\n${prompt}`,
        },
        (ev) => {
          if (ev.type === "thinking") {
            this.emitEvent?.("agent.thinking", instanceId, {
              instanceId,
              provider,
              role: member.role,
              text: ev.text,
              ...(meta?.taskId ? { taskId: meta.taskId } : {}),
            });
          } else if (ev.type === "delta") {
            this.emitEvent?.("agent.delta", instanceId, {
              instanceId,
              provider,
              role: member.role,
              text: ev.text,
              ...(meta?.taskId ? { taskId: meta.taskId } : {}),
            });
          } else if (ev.type === "tool_status") {
            this.emitEvent?.("agent.tool", instanceId, {
              instanceId,
              provider,
              role: member.role,
              tool: ev.tool,
              status: ev.status,
              ...(ev.detail ? { detail: ev.detail } : {}),
              ...(meta?.taskId ? { taskId: meta.taskId } : {}),
            });
          } else if (ev.type === "notice") {
            this.emitEvent?.("agent.tool", instanceId, {
              instanceId,
              provider,
              role: member.role,
              tool: "notice",
              status: "running",
              detail: ev.message,
              ...(meta?.taskId ? { taskId: meta.taskId } : {}),
            });
          }
        },
      );
      if (this.snapshot().masterEpoch !== snap.masterEpoch) throw new Error("Stale Master");
      if (result.status !== "completed" || !result.responseText.trim()) {
        throw new Error(result.error ?? "Incomplete agent response");
      }
      const trimmed = result.responseText.trim();
      this.emitEvent?.(
        "agent.completed",
        instanceId,
        {
          instanceId,
          provider,
          role: member.role,
          phase,
          ...(meta?.taskId ? { taskId: meta.taskId } : {}),
          ...(meta?.detail ? { detail: meta.detail } : {}),
          durationMs: Date.now() - startTime,
          summary: trimmed.slice(0, 200),
        },
        { persist: true },
      );
      return trimmed;
    } catch (error) {
      this.emitEvent?.(
        "agent.failed",
        instanceId,
        {
          instanceId,
          provider,
          role: member.role,
          phase,
          ...(meta?.taskId ? { taskId: meta.taskId } : {}),
          ...(meta?.detail ? { detail: meta.detail } : {}),
          durationMs: Date.now() - startTime,
          error: this.scope.getStore()?.aborted ? "Cancelled" : (error as Error).message,
        },
        { persist: true },
      );
      throw error;
    } finally {
      this.setMemberStatus(instanceId, "ready");
      if (adapter) {
        this.active.delete(adapter);
        await adapter.close();
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  async stop(): Promise<void> {
    this.abort.abort();
    await Promise.allSettled([...this.active].map((adapter) => adapter.close()));
  }

  async plan(goal: string) {
    const snap = this.snapshot();
    const leader = snap.team.find((member) => member.provider === snap.masterProvider);
    if (!leader) throw new Error("Include the current Master in /dev before requesting a plan");
    const response = await this.ask(
      leader.instanceId,
      [
        "Plan the goal. Return only JSON with a tasks array. Each task needs a unique id, title, ownerInstanceId, dependsOn (task IDs), and claimedPaths (relative files). Use independent tasks where possible.",
        JSON.stringify({
          goal,
          members: snap.team.map(({ instanceId, role }) => ({ instanceId, role })),
        }),
      ].join("\n"),
      { phase: "planning", detail: goal },
    );
    const tasks: ProposedTask[] = JSON.parse(response)?.tasks;
    if (
      !Array.isArray(tasks) ||
      tasks.length > 50 ||
      tasks.some(
        (task) =>
          !task ||
          typeof task.id !== "string" ||
          !/^[a-zA-Z0-9_-]+$/.test(task.id) ||
          typeof task.title !== "string" ||
          !task.title.trim() ||
          !snap.team.some((member) => member.instanceId === task.ownerInstanceId) ||
          !Array.isArray(task.dependsOn) ||
          !task.dependsOn.every((dep) => typeof dep === "string") ||
          !Array.isArray(task.claimedPaths) ||
          !task.claimedPaths.length ||
          !task.claimedPaths.every((path) => typeof path === "string" && path.length > 0),
      )
    )
      throw new Error("Invalid Master task proposal");
    return this.planner.proposeAndValidatePlan(tasks, { replaceUnstarted: true });
  }

  async runReady() {
    const ready = this.planner.getReadyTasks();
    if (!ready.length) throw new Error("No ready tasks");
    const groups = new Map<string, string[]>();
    for (const task of ready) {
      if (!task.ownerInstanceId || !task.claimedPaths.length)
        throw new Error("Ready tasks need owners and target files");
      const group = groups.get(task.ownerInstanceId) ?? [];
      group.push(task.id);
      groups.set(task.ownerInstanceId, group);
    }
    const batches = await Promise.all(
      [...groups.values()].map(async (ids) => {
        const results = [];
        for (const id of ids) {
          try {
            results.push(await this.run(id, []));
          } catch (error) {
            results.push({ ok: false, output: `${id}: ${(error as Error).message}` });
          }
        }
        return results;
      }),
    );
    const results = batches.flat();
    return {
      ok: results.every((result) => result.ok),
      output: results.map((result) => result.output).join("\n"),
    };
  }

  show(taskId: string): TaskDetail {
    const task = this.planner.listTasks().find((t) => t.id === taskId);
    if (!task) throw new Error(`Task '${taskId}' not found.`);
    const reviews = this.store.listReviews(this.sessionId, taskId);
    if (!task.evidence?.diffArtifactId) return { diff: "", reviews };
    const { diff }: Candidate = JSON.parse(this.store.readArtifact(this.sessionId, task.evidence.diffArtifactId));
    // `git diff` leaves out untracked files, so new files are written out here.
    const created = diff.changes
      .filter((c) => c.content !== null && !diff.unifiedDiff.includes(`+++ b/${c.path}\n`))
      .map((c) => {
        const lines = c.content!.replace(/\n$/, "").split("\n").map((l) => `+${l}`);
        return `--- /dev/null\n+++ b/${c.path}\n${lines.join("\n")}\n`;
      });
    return { diff: diff.unifiedDiff + created.join(""), reviews };
  }

  private verifiedDiffs(): CollectedDiff[] {
    const diffs: CollectedDiff[] = [];
    for (const task of this.planner.listTasks()) {
      if (task.status !== "verified" || !task.evidence?.diffArtifactId) continue;
      const raw = this.store.readArtifact(this.sessionId, task.evidence.diffArtifactId);
      const previous: Candidate = JSON.parse(raw);
      if (previous.diff?.diffHash !== task.evidence.diffHash) throw new Error("Prior evidence mismatch");
      const current = this.workspace.captureBaseline(previous.diff.changes.map((change) => change.path));
      if (previous.diff.changes.some((change) => current.fileHashes[change.path] !== change.newHash)) {
        throw new Error(`Verified task ${task.id} changed. Revalidate its changes first.`);
      }
      if (current.headCommit === previous.diff.baseCommit) diffs.push(previous.diff);
    }
    return diffs;
  }

  async run(taskId: string, paths: string[]) {
    const snap = this.snapshot();
    const task = this.planner.listTasks().find((t) => t.id === taskId);
    if (!task?.ownerInstanceId) throw new Error("Assign the task to a team member first");
    if (task.status === "running" || task.status === "verified")
      throw new Error("Task already running or verified");
    const tasks = this.planner.listTasks();
    if (!task.dependsOn.every((id) => tasks.some((t) => t.id === id && t.status === "verified"))) {
      throw new Error("Task dependencies still require verification");
    }
    const author = task.ownerInstanceId;
    const targets = task.claimedPaths.length ? task.claimedPaths : paths;
    if (!targets.length) throw new Error("Provide target paths with /run <taskId> <paths...>");
    if (tasks.some((t) => t.status === "running" && t.ownerInstanceId === author)) {
      throw new Error("Member already running another task");
    }
    const wt = this.workspace.createWorktree(author);
    const lease = this.workspace.reserve(author, targets, snap.masterEpoch);
    if (!lease.ok) throw new Error("Invalid or conflicting file lease");
    this.store.updateTask(taskId, { status: "running", evidence: null }, this.sessionId);
    try {
      const baseline = this.workspace.captureBaseline(lease.reserved);
      const files = lease.reserved.map((path) => {
        const file = join(wt.path, path);
        const status = runGit(snap.projectRoot, ["status", "--porcelain", "--", path]);
        if (!status.ok || status.stdout) throw new Error(`Existing user change: ${path}`);
        if (existsSync(file) && realpathSync(file) !== file) throw new Error("Symlink target refused");
        const content = existsSync(file) ? readFileSync(file, "utf8") : null;
        if ((content === null ? null : sha256(content)) !== baseline.fileHashes[path]) {
          throw new Error(`Workspace differs from HEAD: ${path}`);
        }
        return { path, content };
      });
      const dependencies = tasks
        .filter((t) => task.dependsOn.includes(t.id))
        .map((t) => ({
          id: t.id,
          title: t.title,
          diffHash: t.evidence?.diffHash,
        }));
      const messages = this.store
        .listMessages(this.sessionId)
        .filter((message) =>
          this.store
            .listReceipts(message.id)
            .some((r) => r.receiver === author && ["delivered", "read", "unknown"].includes(r.status)),
        )
        .slice(-10)
        .map(({ from, body }) => ({ from, body }));
      const reply = await this.ask(
        author,
        [
          'Implement the task. Return only JSON with complete changed text files: {"files":[{"path":"...","content":"..."}]}',
          JSON.stringify({ task: task.title, files, dependencies, messages }),
        ].join("\n"),
        { phase: "implementing", taskId, detail: task.title },
      );
      const result = JSON.parse(reply);
      if (!Array.isArray(result?.files) || !result.files.length) throw new Error("No proposed files");
      for (const edit of result.files) {
        if (!lease.reserved.includes(edit?.path) || typeof edit.content !== "string")
          throw new Error("Invalid proposed edit");
        const written = this.workspace.writeInWorktree(author, edit.path, edit.content);
        if (!written.ok) throw new Error(written.reason);
      }
      const diff = this.workspace.collect(author);
      if (!diff.changes.length || diff.changes.some((c) => !lease.reserved.includes(c.path))) {
        throw new Error("Missing or out-of-scope changes");
      }
      const candidate = { baseline, diff, author, epoch: snap.masterEpoch };
      const artifact = JSON.stringify(candidate);
      if (artifact !== redactText(artifact, 64000)) {
        throw new Error("Candidate requires redaction or exceeds the artifact size limit");
      }
      const test = await this.verify(candidate);
      const latest = this.planner.listTasks().find((t) => t.id === taskId);
      if (
        this.snapshot().masterEpoch !== snap.masterEpoch ||
        latest?.status !== "running" ||
        latest.ownerInstanceId !== author
      ) {
        throw new Error("Task ownership or Master changed during execution");
      }
      const evidence = this.comms.submitTaskEvidence({
        taskId,
        authorInstanceId: author,
        diffText: artifact,
        diffHash: diff.diffHash,
        testOutput: test.verifyOutput ?? "",
        testsPassed: test.ok,
        testCommands: ["node --test"],
      });
      if (!evidence.ok) return { ok: false, output: evidence.reason + "\n" + (test.verifyOutput ?? "") };
      return { ok: true, output: `Tests passed for ${taskId}. Run /review ${taskId} <reviewerId>.` };
    } catch (error) {
      this.store.updateTask(taskId, { status: "failed" }, this.sessionId);
      throw error;
    } finally {
      this.workspace.releaseLeases(author);
      this.workspace.removeWorktree(author);
    }
  }

  private async verify(candidate: Candidate) {
    const { diff, epoch, baseline } = candidate;
    const snap = this.snapshot();
    if (snap.masterEpoch !== epoch || baseline.headCommit !== diff.baseCommit)
      throw new Error("Stale candidate");
    const current = this.workspace.captureBaseline(diff.changes.map((c) => c.path));
    if (
      current.headCommit !== baseline.headCommit ||
      current.stagedDiffHash !== baseline.stagedDiffHash ||
      diff.changes.some((c) => current.fileHashes[c.path] !== baseline.fileHashes[c.path])
    ) {
      throw new Error("Workspace changed since task started");
    }
    // Accepted edits are unstaged in the user checkout and absent from a fresh HEAD worktree.
    const previous = this.verifiedDiffs();
    return this.workspace.stageCandidate([...previous, diff], async (cwd) => {
      const args = [
        "--permission",
        "--allow-fs-read=" + cwd,
        "--test",
        "--test-isolation=none",
        "--test-reporter=tap",
      ];
      return new Promise<{ ok: boolean; output: string }>((resolve) => {
        execFile(
          process.execPath,
          args,
          {
            cwd,
            encoding: "utf8",
            env: { PATH: process.env.PATH },
            timeout: 60000,
            signal: AbortSignal.any([this.abort.signal, ...(this.scope.getStore() ? [this.scope.getStore()!] : [])]),
          },
          (error, stdout, stderr) => {
            const output = redactText(stdout + stderr + (error?.message ?? ""));
            const passed = /^# pass [1-9]/m.test(stdout);
            resolve({ ok: !error && passed, output });
          },
        );
      });
    });
  }

  async review(taskId: string, reviewer: string) {
    const original = this.planner.listTasks().find((task) => task.id === taskId);
    if (
      !original?.evidence?.testsPassed ||
      !original.evidence.diffArtifactId ||
      !["reported", "in_review"].includes(original.status)
    ) {
      throw new Error("Run the task to produce fresh evidence first");
    }
    const artifact = this.store.readArtifact(this.sessionId, original.evidence.diffArtifactId);
    const candidate: Candidate = JSON.parse(artifact);
    if (
      candidate.diff?.diffHash !== original.evidence.diffHash ||
      candidate.author !== original.ownerInstanceId
    ) {
      throw new Error("Candidate evidence mismatch");
    }
    if (candidate.author === reviewer) throw new Error("Self-review forbidden");
    const { diff, author, baseline } = candidate;
    if (this.snapshot().masterEpoch !== candidate.epoch)
      throw new Error("Stale candidate after Master switch");
    const response = await this.ask(
      reviewer,
      [
        "Independently review this candidate. Return only JSON with verdict (approved, changes_requested, rejected), diffHash and nonempty comments.",
        JSON.stringify({
          task: this.planner.listTasks().find((t) => t.id === taskId)?.title,
          diffHash: diff.diffHash,
          changes: diff.changes,
          patch: diff.unifiedDiff,
        }),
      ].join("\n"),
      { phase: "reviewing", taskId, detail: original.title },
    );
    const review = JSON.parse(response);
    if (
      !["approved", "changes_requested", "rejected"].includes(review?.verdict) ||
      typeof review.comments !== "string" ||
      !review.comments.trim() ||
      review.diffHash !== diff.diffHash
    ) {
      throw new Error("Invalid review or stale diff hash");
    }
    const checked = await this.verify(candidate);
    if (!checked.ok) throw new Error("Candidate tests failed during review");
    const task = this.planner.listTasks().find((t) => t.id === taskId);
    if (
      this.snapshot().masterEpoch !== candidate.epoch ||
      task?.ownerInstanceId !== author ||
      task.evidence?.diffHash !== diff.diffHash ||
      task.evidence.diffArtifactId !== original.evidence.diffArtifactId ||
      task.reviewRound !== original.reviewRound
    )
      throw new Error("Task changed during review");
    const result = this.comms.verifyCrossReview({
      taskId,
      reviewerInstanceId: reviewer,
      reviewedDiffHash: diff.diffHash,
      verdict: review.verdict,
      comments: review.comments,
      apply: () => {
        const journalPath = join(this.workspace.projectRoot, ".kynro", "apply", diff.diffHash + ".json");
        const applied = this.workspace.apply(diff.changes, baseline, { journalPath });
        if (!applied.ok) throw new Error(applied.reason);
      },
    });
    return { ...result, comments: review.comments };
  }
}
