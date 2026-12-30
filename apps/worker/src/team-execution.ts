import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, realpathSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, AdapterRegistry } from "@kynro/adapters";
import { randomUUID } from "node:crypto";
import { answersText, implementers, MASTER, memberDuties, memberMode, NO_IMPLEMENTER, questionsText, type MasterReply, type SessionEventType, type TaskDetail, type TaskNode, type TeamQuestion, type TeamReport } from "@kynro/protocol";
import { PolicyEngine } from "@kynro/policy";
import type { SessionStore } from "@kynro/store";
import { containsCredential, redactCredentials } from "@kynro/store";
import type { CommsAndReviewEngine, PlanValidationResult, TeamPlanner, ProposedTask } from "@kynro/core";
import { parseAgentJson } from "./agent-json.js";
import { runTests, testCommand, testCommandFor } from "./test-runner.js";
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
/** How much of a failed test run its author is shown. The end says what failed. */
const MAX_FEEDBACK_CHARS = 8000;
/** File contents given to the final review. Longer files can still be read from the copy of the project. */
const MAX_FINAL_REVIEW_CHARS = 200_000;

const planInstructions = (tests: string) => [
  "You are in plan mode. Read the files in the current directory to understand the project before planning.",
  "Do not create, edit or delete files, and do not run commands that change anything.",
  "Other agents will implement the plan. They cannot see the project: each one receives only the plan, its own task and the current contents of the files in claimedPaths. Write everything they need to know into the plan.",
  "",
  'Return only JSON: {"plan": "...", "tasks": [{"id", "title", "description", "ownerInstanceId", "dependsOn", "claimedPaths"}], "dependencies": [], "devDependencies": []}.',
  "plan: Markdown with the sections Goal, Current state, Approach, Interfaces (exact signatures, data shapes and error behavior shared between tasks), Testing, and Risks.",
  "title: one short line. id: letters, digits, - and _ only, and none of finishedTasks.",
  "description: Markdown with the exact steps for each file, the relevant existing code and conventions, signatures, edge cases, the tests to write, and acceptance criteria.",
  "ownerInstanceId: the one of members whose duties fit the task best. dependsOn: task ids. claimedPaths: every file the task creates or changes, tests included, relative to the project root.",
  "A task also receives the finished files of the tasks it depends on. When there is a designer and the goal has a user interface, start with a design task that writes files such as docs/design.md, and make the tasks that build it depend on that task.",
  "Tasks that can run at the same time must not share files. Prefer independent tasks, and as few as the goal needs.",
  `After each task the whole suite runs with \`${tests}\`, without network access${tests === "npm test" ? "" : ", files to write, other processes or native addons"}. Packages in node_modules can be used. The suite must pass before later tasks exist, so give each task its own tests.`,
  'dependencies and devDependencies: npm packages to add that package.json does not list yet, such as "express" or "ws@8". The user approves them, and they are installed before the first task, so no task installs them. Use none when Node.js itself is enough. When packages are added and .gitignore does not list node_modules, have a task add it.',
  "When finalReview is present, goal has already been carried out and finalReview says what is wrong with the result. Plan only what corrects it.",
  "When previousPlan is present, revise it as the goal asks. When draft and comments are present, return the draft with the comments that are right worked in.",
].join("\n");

const COMMENT_INSTRUCTIONS = [
  "You are in plan mode. Another planner wrote draft for goal, and other agents will implement it. Read the files in the current directory and check the draft.",
  "Do not create, edit or delete files, and do not run commands that change anything.",
  'Return only JSON: {"comments": "..."}. Name what is wrong, missing or needlessly complicated, and what to do instead. Leave comments empty when the draft is good.',
].join("\n");

/** Files listed for an agent that cannot open them. */
const MAX_LISTED_FILES = 500;

const MAX_CONVERSATION = 10;
/** Times the Master may ask about one request before it has to decide by itself. */
const MAX_QUESTION_ROUNDS = 2;
/** Files that need no tests of their own, such as a designer's. */
export const DESIGN_FILE = /\.(md|css|svg|html)$/i;

const MASTER_INSTRUCTIONS = [
  "You are the Master of a team of agents. The user talks only to you, and you hand the work to the team. You never write code or change files yourself.",
  "The current directory is a copy of the project. Read what you need to understand the request, but do not change anything.",
  "",
  "Return only JSON, one of:",
  '{"action": "answer", "message": "..."}',
  '{"action": "ask", "message": "...", "questions": [{"question": "...", "options": [{"label": "...", "description": "..."}]}]}',
  '{"action": "delegate", "message": "...", "goal": "...", "assumptions": ["..."]}',
  "answer: for questions and conversation that change no files.",
  "delegate: for everything that creates or changes files. A plan is made from goal, and the team carries it out, tests it, reviews it and reports to the user.",
  "ask: before delegating, and only when a decision is missing that the project and conversation do not settle, that leads to a materially different result, and that is hard to change later. Which database a new chat app should use is such a decision; names, colors and libraries that are easy to swap are not. Ask everything at once: 1 to 3 questions with 2 to 4 distinct options each. Put the option you recommend first, and say why in at most 15 words of description.",
  "assumptions: short notes on what you decided yourself and the user may want to know. Leave it out when there is nothing worth saying.",
  "goal: a complete brief for the planner, who sees neither this conversation nor the user's words: what the user wants, constraints, earlier decisions, and which roles should do which part. Do not invent requirements.",
  "A new plan replaces every task that is not verified. When the user wants to change unfinished tasks, describe the whole goal again with the change.",
  "message: a short reply to the user. When delegating, say who will do what.",
  "Write message, questions, options and assumptions in the user's language.",
  "Tasks run and are reviewed without you. When a task did not finish, the user can continue it with /tasks, or tell you what to change.",
].join("\n");

const FINAL_REVIEW_INSTRUCTIONS = [
  "Every task for request is finished and applied. Check the result as a whole: what the request asks for and is missing, parts that do not fit together, and errors that were not visible in the single changes, which are in files.",
  "The current directory is a copy of the finished project. Read what you need, but do not change anything.",
  'Return only JSON: {"verdict": "approved" or "changes_requested", "comments": "..."}. Ask for changes only when something the request needs is wrong or missing, not for matters of taste, and say exactly what to correct.',
].join("\n");

const REPORT_INSTRUCTIONS = [
  "Your team has finished request. Tell the user what they have now. The current directory is a copy of the finished project. Read what you need, but do not change anything.",
  'Return only JSON: {"summary": "...", "howToRun": "..."}, written in the language of the user\'s messages.',
  "summary: at most 5 short sentences or list items in Markdown about what works now and what the user should know. Leave out tasks, agents, tests and file lists, which are shown below it.",
  "howToRun: Markdown with the exact commands to start or try the result, or an empty string when there is nothing to run.",
].join("\n");

/** What the user asked for and what the plan needs, kept with the plan. */
export interface Brief {
  goal: string;
  assumptions: string[];
  /** Ids of the plan's tasks. */
  tasks: string[];
  dependencies: string[];
  devDependencies: string[];
  /** Set once the final review has led to corrections. */
  corrected?: boolean;
}

export interface TaskResult {
  id: string;
  ok: boolean;
  output: string;
  testsFailed?: boolean;
}

/** The project has moved on since a change was made, so the change must be made again. */
export class OutdatedCandidate extends Error {}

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
  private questionRounds = 0;
  /** Why the last attempt at a task ended before it had a result to test. */
  private readonly errors = new Map<string, string>();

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

  /** Tells the user how the work is going. */
  progress(text: string): void {
    this.emitEvent?.("team.progress", MASTER, { text }, { persist: true });
  }

  /** Throws when the user cancelled, or when the session may not go on for another reason. */
  assertActive(): void {
    this.snapshot();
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
        allowExperimental: isMaster || snap.allowExperimental,
      });
      if (!check.ok) throw new Error(check.reason);
      await adapter.start({ cwd, readOnly: true, model: member.model });
      if (this.snapshot().masterEpoch !== snap.masterEpoch) throw new Error("Stale Master");
      const reads = projectCopy !== undefined && probe.capabilities.canReadProject !== false;
      const context = [
        ...(reads ? [] : ["Use only the supplied context. Do not invoke tools."]),
        ...(projectCopy && !reads ? [describeProject(projectCopy)] : []),
      ].join("\n");
      const result = await adapter.send(
        {
          prompt: `You are ${instanceId} (${member.role}). ${duties ? `${duties}\n` : ""}${context}\n${prompt}`,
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

  async plan(
    goal: string,
    opts: { assumptions?: readonly string[]; corrects?: { brief: Brief; finalReview: string } } = {},
  ): Promise<PlanValidationResult> {
    const { corrects } = opts;
    const snap = this.snapshot();
    if (snap.team.length === 0) throw new Error("Form a team with /dev first");
    if (!this.workspace.canRunParallelWorktrees().ok) {
      return {
        ok: false, tasks: [], waves: [], mode: "single", needsGit: true,
        reason: "The team needs Git to work on files. Set it up with /dev --init-git.",
      };
    }
    const planners = snap.team.filter(
      (m) => memberMode(m) === "plan" && m.capabilities.canReadProject !== false && m.status !== "unavailable",
    );
    const able = implementers(snap.team);
    if (able.length === 0) throw new Error(NO_IMPLEMENTER);

    const tasks = this.planner.listTasks();
    // The tasks this plan is about to replace, in case the goal is a change to them.
    const unstarted = tasks.filter((t) => ["pending", "queued", "failed", "paused"].includes(t.status));
    const input = {
      goal,
      ...(corrects ? { finalReview: corrects.finalReview } : {}),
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

    const write = async (context: object) => {
      const response = await this.withProjectCopy((copy) =>
        this.ask(
          planners[0]?.instanceId ?? MASTER,
          `${planInstructions(testCommand(this.workspace.projectRoot).label)}\n${JSON.stringify({ ...input, ...context })}`,
          { phase: "planning", detail: goal },
          copy,
        ),
      );
      const reply = parseAgentJson(response);
      return {
        overview: typeof reply.plan === "string" ? reply.plan.trim() : "",
        tasks: readTasks(reply.tasks, able.map((m) => m.instanceId)),
        dependencies: readPackages(reply.dependencies),
        devDependencies: readPackages(reply.devDependencies),
      };
    };

    let plan = await write({});
    const comments = await this.commentsOn(planners.slice(1).map((m) => m.instanceId), goal, plan);
    if (comments.length > 0) {
      try {
        plan = await write({ draft: plan, comments });
      } catch {
        this.snapshot(); // Ends here when the user cancelled. Otherwise the first plan still stands.
      }
    }
    const result = this.planner.proposeAndValidatePlan(plan.tasks, { replaceUnstarted: true });
    if (result.ok) {
      // Saved even when empty, so that an earlier plan is never taken for this one.
      this.store.saveArtifact({
        sessionId: this.sessionId,
        kind: "plan",
        content: plan.overview,
        artifactsDir: this.artifactsDir,
      });
      const { brief } = corrects ?? {};
      this.saveBrief({
        goal,
        assumptions: [...(brief?.assumptions ?? opts.assumptions ?? [])],
        tasks: [...new Set([...(brief?.tasks ?? []), ...plan.tasks.map((t) => t.id)])],
        dependencies: [...new Set([...(brief?.dependencies ?? []), ...plan.dependencies])],
        devDependencies: [...new Set([...(brief?.devDependencies ?? []), ...plan.devDependencies])],
        ...(corrects ? { corrected: true } : {}),
      });
    }
    return result;
  }

  private get artifactsDir(): string {
    return join(this.workspace.projectRoot, ".kynro", "artifacts");
  }

  private saveBrief(brief: Brief): void {
    const content = JSON.stringify(brief, (_key, value) =>
      typeof value === "string" ? redactCredentials(value, MAX_SPEC_CHARS) : value,
    );
    this.store.saveArtifact({ sessionId: this.sessionId, kind: "brief", content, artifactsDir: this.artifactsDir });
  }

  /** The request behind the current plan. Tasks the user typed have none. */
  brief(): Brief | null {
    const saved = this.store.latestArtifact(this.sessionId, "brief");
    return saved ? (JSON.parse(saved) as Brief) : null;
  }

  /** Plans what the final review found, on top of the finished tasks. */
  async planCorrections(brief: Brief, finalReview: string): Promise<Brief> {
    const result = await this.plan(brief.goal, { corrects: { brief, finalReview } });
    if (!result.ok) throw new Error(result.reason);
    return this.brief()!;
  }

  /** Checks the finished work against the request. Returns what is wrong, or an empty string. */
  async reviewResult(reviewer: string, brief: Brief): Promise<string> {
    const paths = new Set(
      this.planner.listTasks().filter((t) => brief.tasks.includes(t.id)).flatMap((t) => this.changedPaths(t)),
    );
    let room = MAX_FINAL_REVIEW_CHARS;
    const files = [...paths].map((path) => {
      const file = join(this.workspace.projectRoot, path);
      const content = existsSync(file) ? readFileSync(file, "utf8") : null;
      if (content && content.length > room) return { path, omitted: "too long to include" };
      room -= content?.length ?? 0;
      return { path, content };
    });
    const response = await this.withProjectCopy((copy) =>
      this.ask(
        reviewer,
        `${FINAL_REVIEW_INSTRUCTIONS}\n${JSON.stringify({ request: brief.goal, assumptions: brief.assumptions, files })}`,
        { phase: "reviewing", detail: "Checking the whole result" },
        copy,
      ),
    );
    const { verdict, comments } = parseAgentJson(response);
    if (verdict === "approved") return "";
    if (typeof comments !== "string" || !comments.trim()) throw new Error("The review has no comments");
    return comments.trim();
  }

  /** Has the Master describe the finished work to the user. */
  async describeResult(request: string, report: TeamReport): Promise<Pick<TeamReport, "summary" | "howToRun">> {
    const { files, packages, assumptions, remarks } = report;
    const input = { request, messages: this.conversation.map((c) => c.user), finished: { files, packages, assumptions, remarks } };
    const response = await this.withProjectCopy((copy) =>
      this.ask(MASTER, `${REPORT_INSTRUCTIONS}\n${JSON.stringify(input)}`, { phase: "reporting", detail: "Writing the report" }, copy),
    );
    const { summary, howToRun } = parseAgentJson(response);
    return {
      summary: typeof summary === "string" ? summary.trim() : "",
      howToRun: typeof howToRun === "string" ? howToRun.trim() : "",
    };
  }

  /** Asks the other planners about a plan. One that cannot answer does not hold up the rest. */
  private async commentsOn(planners: readonly string[], goal: string, draft: object) {
    const all = await Promise.all(
      planners.map(async (from) => {
        try {
          const response = await this.withProjectCopy((copy) =>
            this.ask(
              from,
              `${COMMENT_INSTRUCTIONS}\n${JSON.stringify({ goal, draft })}`,
              { phase: "commenting", detail: "Checking the plan" },
              copy,
            ),
          );
          const { comments } = parseAgentJson(response);
          return typeof comments === "string" && comments.trim() ? [{ from, comments: comments.trim() }] : [];
        } catch {
          this.snapshot();
          return [];
        }
      }),
    );
    return all.flat();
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
    const decide = this.questionRounds >= MAX_QUESTION_ROUNDS
      ? "\nThe user has answered enough questions. Do not ask again: choose the best option yourself, delegate, and name the choice in assumptions."
      : "";
    const response = await this.withProjectCopy((copy) =>
      this.ask(MASTER, `${MASTER_INSTRUCTIONS}${decide}\n${JSON.stringify(input)}`, { phase: "coordinating", detail: message }, copy),
    );
    const reply = readMasterReply(response);
    const { questions } = reply;
    this.conversation.push({ user: message, master: [reply.message, questions && questionsText(questions)].filter(Boolean).join("\n") });
    this.conversation.splice(0, this.conversation.length - MAX_CONVERSATION);
    this.questionRounds = questions ? this.questionRounds + 1 : 0;
    // It was told to decide and asked all the same, so its own recommendations decide.
    if (questions && this.questionRounds === MAX_QUESTION_ROUNDS + 1) return this.instruct(answersText(questions));
    return reply;
  }

  /**
   * Runs `work` with a disposable copy of the project, or none outside Git. The copy holds the current files;
   * it leaves out ignored files and credentials, such as .env. Stray edits are lost with it.
   */
  private async withProjectCopy<T>(work: (copy?: string) => Promise<T>): Promise<T> {
    if (!this.workspace.canRunParallelWorktrees().ok) return work();
    const id = `copy-${randomUUID().slice(0, 6)}`;
    const { path: copy } = this.workspace.createWorktree(id);
    try {
      return await work(copy);
    } finally {
      this.workspace.removeWorktree(id);
    }
  }

  private changesOf(artifactId?: string): CollectedDiff["changes"] {
    if (!artifactId) return [];
    return (JSON.parse(this.store.readArtifact(this.sessionId, artifactId)) as Candidate).diff.changes;
  }

  changedPaths(task: TaskNode): string[] {
    return this.changesOf(task.evidence?.diffArtifactId).map((change) => change.path);
  }

  /** Has the author make a change again, because the project moved on. */
  sendBack(taskId: string, reason: string): void {
    this.errors.set(taskId, reason);
    this.store.updateTask(taskId, { status: "failed" }, this.sessionId);
  }

  /** What the planner wrote about a task. Tasks the user typed have no specification. */
  private specOf(task: { description?: string }): { specification?: string; plan?: string } {
    return task.description ? { specification: task.description, plan: this.currentPlan() } : {};
  }

  /** What came of the last attempt at a task, so that its author can correct it instead of starting again. */
  private previousAttempt(task: TaskNode): Record<string, unknown> | undefined {
    const error = this.errors.get(task.id);
    const { evidence } = task;
    if (!evidence) return error ? { error } : undefined;
    const review = this.store.listReviews(this.sessionId, task.id).findLast((r) => r.diffHash === evidence.diffHash);
    return {
      files: this.changesOf(evidence.diffArtifactId).map(({ path, content }) => ({ path, content })),
      ...(!evidence.testsPassed && evidence.testOutputArtifactId
        ? { failedTests: this.store.readArtifact(this.sessionId, evidence.testOutputArtifactId).slice(-MAX_FEEDBACK_CHARS) }
        : {}),
      ...(review && review.verdict !== "approved" ? { review: review.comments } : {}),
      ...(error ? { error } : {}),
    };
  }

  /** Overview the planner wrote for the current tasks, as Markdown. */
  currentPlan(): string {
    return this.store.latestArtifact(this.sessionId, "plan") ?? "";
  }

  async runReady() {
    const ready = this.planner.getReadyTasks();
    if (!ready.length) throw new Error("No ready tasks");
    if (ready.some((task) => !task.ownerInstanceId || !task.claimedPaths.length)) {
      throw new Error("Ready tasks need owners and target files");
    }
    const results = await this.runAll(ready);
    return {
      ok: results.every((result) => result.ok),
      output: results.map((result) => result.output).join("\n"),
    };
  }

  /** Runs tasks at the same time, except those of the same member, which run one after the other. */
  async runAll(tasks: readonly TaskNode[]): Promise<TaskResult[]> {
    const owners = [...new Set(tasks.map((task) => task.ownerInstanceId))];
    const batches = await Promise.all(
      owners.map(async (owner) => {
        const results: TaskResult[] = [];
        for (const { id } of tasks.filter((task) => task.ownerInstanceId === owner)) {
          try {
            const { ok, output } = await this.run(id, []);
            results.push({ id, ok, output, ...(ok ? {} : { testsFailed: true }) });
          } catch (error) {
            results.push({ id, ok: false, output: `${id}: ${(error as Error).message}` });
          }
        }
        return results;
      }),
    );
    return batches.flat();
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
    const owner = snap.team.find((m) => m.instanceId === author);
    if (owner && implementers([owner]).length === 0) {
      throw new Error(`${author} no longer writes code. Give ${taskId} to someone else with /assign.`);
    }
    const targets = task.claimedPaths.length ? task.claimedPaths : paths;
    if (!targets.length) throw new Error("Provide target paths with /run <taskId> <paths...>");
    if (tasks.some((t) => t.status === "running" && t.ownerInstanceId === author)) {
      throw new Error("Member already running another task");
    }
    // The member's copy may date from when the team was formed.
    this.workspace.removeWorktree(author);
    const wt = this.workspace.createWorktree(author);
    const lease = this.workspace.reserve(author, targets, snap.masterEpoch);
    if (!lease.ok) {
      throw new Error(`Cannot reserve the files: ${lease.conflicts.map((c) => `${c.path} (${c.holder})`).join(", ")}`);
    }
    const previousAttempt = this.previousAttempt(task);
    this.store.updateTask(taskId, { status: "running", evidence: null }, this.sessionId);
    try {
      const baseline = this.workspace.captureBaseline(lease.reserved);
      const files = lease.reserved.map((path) => {
        const file = join(wt.path, path);
        if (existsSync(file) && realpathSync(file) !== file) throw new Error("Symlink target refused");
        const content = existsSync(file) ? readFileSync(file, "utf8") : null;
        if ((content === null ? null : sha256(content)) !== baseline.fileHashes[path]) {
          throw new Error(`Kynro cannot work on ${path}: it is ignored by Git, too large, or was changed just now`);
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
          'Implement the task. When a specification and plan are given, follow them exactly and do not add anything they leave out. When previousAttempt is given, correct it: fix the tests, review comments or error it shows, and keep the rest. Return only JSON with complete changed text files: {"files":[{"path":"...","content":"..."}]}',
          JSON.stringify({ task: task.title, ...this.specOf(task), files, dependencies, messages, ...(previousAttempt ? { previousAttempt } : {}) }),
        ].join("\n"),
        { phase: "implementing", taskId, detail: task.title },
      );
      const result = parseAgentJson(reply) as { files?: Array<{ path: string; content: unknown }> };
      if (!Array.isArray(result?.files) || !result.files.length) throw new Error("No proposed files");
      for (const edit of result.files) {
        if (!lease.reserved.includes(edit?.path) || typeof edit.content !== "string")
          throw new Error("Invalid proposed edit");
        if (containsCredential(edit.content)) throw new Error(`${edit.path} contains a credential`);
        const written = this.workspace.writeInWorktree(author, edit.path, edit.content);
        if (!written.ok) throw new Error(written.reason);
      }
      const diff = this.workspace.collect(author);
      if (!diff.changes.length || diff.changes.some((c) => !lease.reserved.includes(c.path))) {
        throw new Error("Missing or out-of-scope changes");
      }
      const candidate = { baseline, diff, author, epoch: snap.masterEpoch };
      const artifact = JSON.stringify(candidate);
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
        testCommands: [test.command],
      });
      this.errors.delete(taskId);
      if (!evidence.ok) return { ok: false, output: evidence.reason + "\n" + (test.verifyOutput ?? "") };
      return { ok: true, output: `Tests passed for ${taskId}. Run /review ${taskId} <reviewerId>.` };
    } catch (error) {
      this.store.updateTask(taskId, { status: "failed" }, this.sessionId);
      this.errors.set(taskId, (error as Error).message);
      throw error;
    } finally {
      this.workspace.releaseLeases(author);
      this.workspace.removeWorktree(author);
    }
  }

  private async verify(candidate: Candidate) {
    const { diff, epoch, baseline } = candidate;
    const snap = this.snapshot();
    if (snap.masterEpoch !== epoch) throw new Error("Stale candidate");
    const current = this.workspace.captureBaseline(diff.changes.map((c) => c.path));
    if (
      current.headCommit !== baseline.headCommit ||
      current.stagedDiffHash !== baseline.stagedDiffHash ||
      diff.changes.some((c) => current.fileHashes[c.path] !== baseline.fileHashes[c.path])
    ) {
      throw new Error("Workspace changed since task started");
    }
    const { projectRoot } = this.workspace;
    let command = testCommand(projectRoot).label;
    // The copy starts from the current files, so it already holds accepted work.
    const result = await this.workspace.stageCandidate([diff], async (cwd) => {
      const tests = testCommandFor(projectRoot, cwd);
      command = tests.label;
      if (!tests.nodeArgs) {
        const allowed = new PolicyEngine(snap).authorize({
          actorId: candidate.author, masterEpoch: epoch, kind: "command_run", command: "npm", args: ["test"], cwd,
        });
        if (allowed.decision !== "allow") return { ok: false, output: allowed.reason };
      }
      const operation = this.scope.getStore();
      const { ok, output, ranTests } = await runTests(tests, {
        cwd, projectRoot, signal: AbortSignal.any([this.abort.signal, ...(operation ? [operation] : [])]),
      });
      return { ok: ok && (ranTests || diff.changes.every((c) => DESIGN_FILE.test(c.path))), output };
    });
    return { ...result, command };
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
      throw new OutdatedCandidate("Stale candidate after Master switch");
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
    let checked: Awaited<ReturnType<TeamExecution["verify"]>>;
    try {
      checked = await this.verify(candidate);
    } catch (error) {
      throw new OutdatedCandidate((error as Error).message);
    }
    if (!checked.ok) throw new OutdatedCandidate("The tests fail together with the changes made in the meantime");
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
        if (!applied.ok) throw new OutdatedCandidate(applied.reason);
      },
    });
    return {
      ...result, comments: review.comments,
      ...(result.verified ? { appliedPaths: diff.changes.map((change) => change.path) } : {}),
    };
  }
}

/** For an agent that cannot open files. */
function describeProject(copy: string): string {
  const listed = runGit(copy, ["ls-files"]);
  const files = listed.ok ? listed.stdout.split("\n").filter(Boolean) : [];
  const more = files.length > MAX_LISTED_FILES ? `\n…and ${files.length - MAX_LISTED_FILES} more` : "";
  const manifest = join(copy, "package.json");
  return [
    `You cannot open files, whatever is said below. The project has these files:\n${files.slice(0, MAX_LISTED_FILES).join("\n") || "(none)"}${more}`,
    ...(existsSync(manifest) ? [`package.json:\n${readFileSync(manifest, "utf8").slice(0, 4000)}`] : []),
  ].join("\n");
}

/** Names of packages in the npm registry, with an optional version. Nothing that npm could take for an option, a path or a URL. */
function readPackages(raw: unknown): string[] {
  const valid = /^(@[a-z0-9~][\w.~-]*\/)?[a-z0-9~][\w.~-]*(@[\w.^~+-]+)?$/i;
  return (Array.isArray(raw) ? raw : []).filter((name): name is string => typeof name === "string" && valid.test(name)).slice(0, 30);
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
        ? { description: redactCredentials(description.trim(), MAX_SPEC_CHARS) }
        : {}),
      ownerInstanceId: owner,
      dependsOn,
      claimedPaths: task.claimedPaths,
    };
  });
}

/** Keeps the questions that offer a real choice, in the size a menu can show. */
function readQuestions(raw: unknown): TeamQuestion[] {
  const line = (value: unknown, max: number) =>
    typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
  return (Array.isArray(raw) ? raw : []).slice(0, 3).flatMap((item) => {
    const question = line(item?.question, 300);
    const options = (Array.isArray(item?.options) ? item.options : []).slice(0, 4).flatMap((option: unknown) => {
      const { label, description } = (typeof option === "string" ? { label: option } : option ?? {}) as Record<string, unknown>;
      const text = line(label, 80);
      const why = line(description, 200);
      return text ? [{ label: text, ...(why ? { description: why } : {}) }] : [];
    });
    return question && options.length > 1 ? [{ question, options }] : [];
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
  if (reply.action === "delegate" && goal) {
    const assumptions = (Array.isArray(reply.assumptions) ? reply.assumptions : []).map(read).filter(Boolean);
    return { message, goal, ...(assumptions.length > 0 ? { assumptions } : {}) };
  }
  if (reply.action === "ask") {
    const questions = readQuestions(reply.questions);
    if (questions.length > 0) return { message, goal: null, questions };
  }
  return { message: message || text, goal: null };
}
