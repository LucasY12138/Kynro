import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, realpathSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentAdapter, AdapterRegistry } from "@kynro/adapters";
import { randomUUID } from "node:crypto";
import { implementers, memberDuties, memberMode, type MasterReply, type SessionEventType, type TaskDetail } from "@kynro/protocol";
import { PolicyEngine } from "@kynro/policy";
import type { SessionStore } from "@kynro/store";
import { redactText } from "@kynro/store";
import type { CommsAndReviewEngine, PlanValidationResult, TeamPlanner, ProposedTask } from "@kynro/core";
import { parseAgentJson } from "./agent-json.js";
import {
  runGit,
  sha256,
  type WorkspaceManager,
  type WorkspaceBaseline,
  type CollectedDiff,
} from "@kynro/workspace";

/** Reading a project or writing whole files can take minutes. The user can interrupt at any time. */
const MEMBER_TIMEOUT_MS = 10 * 60_000;
const MAX_SPEC_CHARS = 20_000;

const PLAN_INSTRUCTIONS = [
  "You are in plan mode. Read the files in the current directory to understand the project before planning.",
  "Do not create, edit or delete files, and do not run commands that change anything.",
  "Other agents will implement the plan. They cannot see the project: each one receives only the plan, its own task and the current contents of the files in claimedPaths. Write everything they need to know into the plan.",
  "",
  'Return only JSON: {"plan": "...", "tasks": [{"id", "title", "description", "ownerInstanceId", "dependsOn", "claimedPaths"}]}.',
  "plan: Markdown with the sections Goal, Current state, Approach, Interfaces (exact signatures, data shapes and error behavior shared between tasks), Testing, and Risks.",
  "title: one short line. id: letters, digits, - and _ only, and none of finishedTasks.",
  "description: Markdown with the exact steps for each file, the relevant existing code and conventions, signatures, edge cases, the tests to write, and acceptance criteria.",
  "ownerInstanceId: the one of members whose duties fit the task best. dependsOn: task ids. claimedPaths: every file the task creates or changes, tests included, relative to the project root.",
  "A task also receives the finished files of the tasks it depends on. When there is a designer and the goal has a user interface, start with a design task that writes files such as docs/design.md, and make the tasks that build it depend on that task.",
  "Tasks that can run at the same time must not share files. Prefer independent tasks, and as few as the goal needs.",
  "After each task the whole suite runs with `node --test`, without node_modules, network access or writing files. It must pass before later tasks exist, so give each task its own tests.",
  "When previousPlan is present, revise it as the goal asks.",
].join("\n");

/** The Master takes part in team work without being a member of the team. */
const MASTER = "master";
const MAX_CONVERSATION = 10;
/** Files that need no tests of their own, such as a designer's. */
const DESIGN_FILE = /\.(md|css|svg|html)$/i;

const MASTER_INSTRUCTIONS = [
  "You are the Master of a team of agents. The user talks only to you, and you hand the work to the team. You never write code or change files yourself.",
  "The current directory is a copy of the project. Read what you need to understand the request, but do not change anything.",
  "",
  'Return only JSON, either {"action": "answer", "message": "..."} or {"action": "delegate", "message": "...", "goal": "..."}.',
  "answer: for questions, and for requests so unclear that the result would depend on a guess; then ask one short question.",
  "delegate: for everything that creates or changes files. A plan is made from goal, and the user approves it before any task runs.",
  "goal: a complete brief for the planner, who sees neither this conversation nor the user's words: what the user wants, constraints, earlier decisions, and which roles should do which part. Do not invent requirements.",
  "A new plan replaces every task that is not verified. When the user wants to change unfinished tasks, describe the whole goal again with the change.",
  "message: a short reply to the user in the user's language. When delegating, say who will do what.",
  "You cannot start or review tasks. The user does that from the menu, or with /tasks.",
].join("\n");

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

  private readonly conversation: Array<{ user: string; master: string }> = [];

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
    /** A disposable copy of the project the member may read. Without it, members see only the prompt. */
    projectCopy?: string,
  ): Promise<string> {
    const snap = this.snapshot();
    const isMaster = instanceId === MASTER;
    const member = isMaster
      ? { provider: snap.masterProvider!, model: snap.masterModel, role: MASTER, status: "ready", worktreePath: null }
      : snap.team.find((m) => m.instanceId === instanceId);
    if (!member?.provider || member.status === "unavailable") throw new Error(`Unavailable member: ${instanceId}`);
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

    const duties = memberDuties(member).instructions;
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
    const scratch = mkdtempSync(join(tmpdir(), "kynro-member-"));
    const cwd = projectCopy ?? scratch;
    let adapter: AgentAdapter | undefined;
    try {
      adapter = this.registry.createInstance(provider, cwd);
      this.active.add(adapter);
      const probe = await adapter.probe({ model: member.model });
      const check = policy.checkMasterSwitchEligibility({
        provider,
        capabilities: probe.capabilities,
        usage: probe.usage,
        // The user already chose this agent as the Master.
        allowExperimental: isMaster,
      });
      if (!check.ok) throw new Error(check.reason);
      await adapter.start({ cwd, readOnly: true, model: member.model });
      if (this.snapshot().masterEpoch !== snap.masterEpoch) throw new Error("Stale Master");
      const result = await adapter.send(
        {
          prompt: `You are ${instanceId} (${member.role}). ${duties ? `${duties}\n` : ""}${projectCopy ? "" : "Use only the supplied context. Do not invoke tools."}\n${prompt}`,
          timeoutMs: MEMBER_TIMEOUT_MS,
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
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  async stop(): Promise<void> {
    this.abort.abort();
    await Promise.allSettled([...this.active].map((adapter) => adapter.close()));
  }

  async plan(goal: string): Promise<PlanValidationResult> {
    const snap = this.snapshot();
    const planner =
      snap.team.find((m) => memberMode(m) === "plan" && m.status !== "unavailable") ??
      snap.team.find((m) => m.provider === snap.masterProvider);
    if (snap.team.length === 0) throw new Error("Form a team with /dev first");

    const tasks = this.planner.listTasks();
    // The tasks this plan is about to replace, in case the goal is a change to them.
    const unstarted = tasks.filter((t) => ["pending", "queued", "failed", "paused"].includes(t.status));
    const able = implementers(snap.team);
    const input = {
      goal,
      members: able.map((m) => ({ instanceId: m.instanceId, role: m.role, duties: memberDuties(m).summary })),
      finishedTasks: tasks.filter((t) => t.status === "verified").map((t) => t.id),
      ...(unstarted.length > 0
        ? {
            previousPlan: {
              plan: this.currentPlan(),
              tasks: unstarted.map(({ id, title, description, ownerInstanceId, dependsOn, claimedPaths }) => ({
                id, title, description, ownerInstanceId, dependsOn, claimedPaths,
              })),
            },
          }
        : {}),
    };

    const response = await this.withProjectCopy((copy) =>
      this.ask(
        planner?.instanceId ?? MASTER,
        `${PLAN_INSTRUCTIONS}\n${JSON.stringify(input)}`,
        { phase: "planning", detail: goal },
        copy,
      ),
    );

    const reply = parseAgentJson(response);
    const proposal = readTasks(reply.tasks, able.map((m) => m.instanceId));
    const result = this.planner.proposeAndValidatePlan(proposal, { replaceUnstarted: true });
    if (result.ok) {
      // Saved even when empty, so that an earlier plan is never taken for this one.
      this.store.saveArtifact({
        sessionId: this.sessionId,
        kind: "plan",
        content: typeof reply.plan === "string" ? reply.plan.trim() : "",
        artifactsDir: join(this.workspace.projectRoot, ".kynro", "artifacts"),
      });
    }
    return result;
  }

  /** Gives the Master a request from the user. It answers, or returns a goal for the planner. */
  async instruct(message: string): Promise<MasterReply> {
    const snap = this.snapshot();
    if (snap.team.length === 0) throw new Error("Form a team with /dev first");
    const input = {
      message,
      conversation: this.conversation,
      team: snap.team.map((m) => ({ instanceId: m.instanceId, role: m.role, duties: memberDuties(m).summary })),
      plan: this.currentPlan(),
      tasks: this.planner.listTasks().map(({ id, title, status, ownerInstanceId }) => ({ id, title, status, ownerInstanceId })),
    };
    const response = await this.withProjectCopy((copy) =>
      this.ask(MASTER, `${MASTER_INSTRUCTIONS}\n${JSON.stringify(input)}`, { phase: "coordinating", detail: message }, copy),
    );
    const reply = readMasterReply(response);
    this.conversation.push({ user: message, master: reply.message });
    this.conversation.splice(0, this.conversation.length - MAX_CONVERSATION);
    return reply;
  }

  /**
   * Runs `work` with a disposable copy of the project, or none outside Git. The copy holds the last commit
   * and verified changes; it leaves out other files, such as .env. Stray edits are lost with it.
   */
  private async withProjectCopy<T>(work: (copy?: string) => Promise<T>): Promise<T> {
    if (!this.workspace.canRunParallelWorktrees().ok) return work();
    const id = `copy-${randomUUID().slice(0, 6)}`;
    const { path: copy } = this.workspace.createWorktree(id);
    try {
      for (const task of this.planner.listTasks()) {
        if (task.status !== "verified") continue;
        for (const { path } of this.changesOf(task.evidence?.diffArtifactId)) {
          const source = join(this.workspace.projectRoot, path);
          const target = join(copy, path);
          rmSync(target, { force: true });
          if (!existsSync(source) || !lstatSync(source).isFile()) continue;
          mkdirSync(dirname(target), { recursive: true });
          cpSync(source, target);
        }
      }
      return await work(copy);
    } finally {
      this.workspace.removeWorktree(id);
    }
  }

  private changesOf(artifactId?: string): CollectedDiff["changes"] {
    if (!artifactId) return [];
    return (JSON.parse(this.store.readArtifact(this.sessionId, artifactId)) as Candidate).diff.changes;
  }

  /** What the planner wrote about a task. Tasks the user typed have no specification. */
  private specOf(task: { description?: string }): { specification?: string; plan?: string } {
    return task.description ? { specification: task.description, plan: this.currentPlan() } : {};
  }

  /** Overview the planner wrote for the current tasks, as Markdown. */
  currentPlan(): string {
    return this.store.latestArtifact(this.sessionId, "plan") ?? "";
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
          ...(t.description ? { specification: t.description } : {}),
          files: this.changesOf(t.evidence?.diffArtifactId).map(({ path, content }) => ({ path, content })),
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
          'Implement the task. When a specification and plan are given, follow them exactly and do not add anything they leave out. Return only JSON with complete changed text files: {"files":[{"path":"...","content":"..."}]}',
          JSON.stringify({ task: task.title, ...this.specOf(task), files, dependencies, messages }),
        ].join("\n"),
        { phase: "implementing", taskId, detail: task.title },
      );
      const result = parseAgentJson(reply) as { files?: Array<{ path: string; content: unknown }> };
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
            const untested = /^# tests 0$/m.test(stdout) && diff.changes.every((c) => DESIGN_FILE.test(c.path));
            const passed = untested || /^# pass [1-9]/m.test(stdout);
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
        "Independently review this candidate. When a specification and plan are given, check that the change fulfils them. Return only JSON with verdict (approved, changes_requested, rejected), diffHash and nonempty comments.",
        JSON.stringify({
          task: original.title,
          ...this.specOf(original),
          diffHash: diff.diffHash,
          changes: diff.changes,
          patch: diff.unifiedDiff,
        }),
      ].join("\n"),
      { phase: "reviewing", taskId, detail: original.title },
    );
    const review = parseAgentJson(response) as {
      verdict: "approved" | "changes_requested" | "rejected";
      comments: string;
      diffHash?: string;
    };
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
    return {
      ...result, comments: review.comments,
      ...(result.verified ? { appliedPaths: diff.changes.map((change) => change.path) } : {}),
    };
  }
}

/** Checks the tasks a planner proposed. Tasks given to someone who does not implement are shared out instead. */
function readTasks(raw: unknown, owners: readonly string[]): ProposedTask[] {
  const invalid = (reason: string) => new Error(`The planner's answer cannot be used: ${reason}`);
  if (!Array.isArray(raw) || raw.length === 0) throw invalid("it has no tasks");
  if (raw.length > 50) throw invalid("it has more than 50 tasks");
  const load = new Map(owners.map((id) => [id, 0]));
  const isList = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((v) => typeof v === "string" && v.length > 0);
  return raw.map((task: Partial<Record<keyof ProposedTask, unknown>> | null, i) => {
    if (!task || typeof task.id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(task.id)) {
      throw invalid(`task ${i + 1} has no valid id`);
    }
    const { id, title, description } = task;
    const dependsOn = task.dependsOn ?? [];
    if (typeof title !== "string" || !title.trim()) throw invalid(`${id} has no title`);
    if (!isList(dependsOn)) throw invalid(`${id} has invalid dependencies`);
    if (!isList(task.claimedPaths) || task.claimedPaths.length === 0) throw invalid(`${id} names no files`);
    const named = owners.find((o) => o === task.ownerInstanceId);
    const owner = named ?? [...load].sort((a, b) => a[1] - b[1])[0]![0];
    load.set(owner, load.get(owner)! + 1);
    return {
      id,
      title: title.trim(),
      ...(typeof description === "string" && description.trim()
        ? { description: redactText(description.trim(), MAX_SPEC_CHARS) }
        : {}),
      ownerInstanceId: owner,
      dependsOn,
      claimedPaths: task.claimedPaths,
    };
  });
}

function readMasterReply(text: string): MasterReply {
  let reply: Record<string, unknown>;
  try {
    reply = parseAgentJson(text);
  } catch {
    // A Master that answers in plain words has answered.
    return { message: text, goal: null };
  }
  const read = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const [message, goal] = [read(reply.message), read(reply.goal)];
  if (reply.action === "delegate" && goal) return { message, goal };
  return { message: message || text, goal: null };
}
