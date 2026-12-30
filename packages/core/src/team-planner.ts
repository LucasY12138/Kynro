import type {
  AgentRole,
  ProviderId,
  TaskNode,
  TeamMember,
} from "@kynro/protocol";
import type { SessionStore } from "@kynro/store";
import type { AdapterRegistry, ProbeResult } from "@kynro/adapters";
import type { WorkspaceManager } from "@kynro/workspace";

export interface TeamMemberSpec {
  provider: ProviderId;
  role?: AgentRole;
  model?: string | null;
  instanceId?: string;
  priority?: number;
}

export interface DevTeamResult {
  members: TeamMember[];
  skipped: Array<{ provider: ProviderId; reason: string }>;
  parallelWorktreesEnabled: boolean;
  worktreeNotice?: string;
}

export interface ProposedTask {
  id: string;
  title: string;
  description?: string;
  roleHint?: AgentRole;
  ownerInstanceId?: string | null;
  dependsOn: string[];
  claimedPaths?: string[];
}

export interface PlanValidationResult {
  ok: boolean;
  tasks: TaskNode[];
  waves: string[][];
  mode: "single" | "parallel" | "serial";
  reason?: string;
}

export class TeamPlanner {
  private readonly store: SessionStore;
  private readonly registry: AdapterRegistry;
  private readonly workspace: WorkspaceManager | null;
  private readonly sessionId: string;
  private planRevisionCount = 0;
  private readonly maxPlanRevisions: number;

  constructor(opts: {
    store: SessionStore;
    registry: AdapterRegistry;
    workspace?: WorkspaceManager | null;
    sessionId: string;
    maxPlanRevisions?: number;
  }) {
    this.store = opts.store;
    this.registry = opts.registry;
    this.workspace = opts.workspace ?? null;
    this.sessionId = opts.sessionId;
    this.maxPlanRevisions = opts.maxPlanRevisions ?? 3;
  }

  /**
   * Phase 2.1: Dynamic /dev team initialization.
   * - Supports multiple instances of the same provider with unique instanceIds (e.g. codex#1, codex#2).
   * - Continues cleanly if a 3rd provider is absent or unavailable.
   * - Provisions isolated Git worktrees when running in a Git repo.
   */
  async initDevTeam(
    specs?: readonly TeamMemberSpec[],
    opts: { allowExperimental?: boolean; provisionWorktrees?: boolean } = {},
  ): Promise<DevTeamResult> {
    // Checked alongside the probes, once per provider and model.
    const modelProblems = new Map<string, Promise<string | null>>();
    for (const { provider, model } of specs ?? []) {
      const key = `${provider}/${model}`;
      if (model && !modelProblems.has(key)) modelProblems.set(key, this.modelProblem(provider, model));
    }
    const probes = await this.registry.probeAll();
    const probeMap = new Map<ProviderId, ProbeResult>(probes.map((p) => [p.provider, p]));
    const snap = this.store.getSessionSnapshot(this.sessionId);
    if (!snap) throw new Error(`Session not found: ${this.sessionId}`);

    const requested: TeamMemberSpec[] =
      specs && specs.length > 0
        ? [...specs]
        : probes.map((p, idx) => ({
            provider: p.provider,
            role: idx === 0 ? "lead" : idx === 1 ? "reviewer" : "general",
            priority: idx + 1,
          }));

    const parallelCheck = this.workspace
      ? this.workspace.canRunParallelWorktrees()
      : { ok: false, reason: "Workspace manager not configured." };
    const shouldProvision = Boolean(opts.provisionWorktrees !== false && this.workspace && parallelCheck.ok);

    const providerCounts = new Map<string, number>();
    const members: TeamMember[] = [];
    const skipped: Array<{ provider: ProviderId; reason: string }> = [];

    for (let i = 0; i < requested.length; i++) {
      const spec = requested[i]!;
      const probe = probeMap.get(spec.provider);
      if (!probe || !probe.available) {
        skipped.push({
          provider: spec.provider,
          reason: probe?.issues[0] ?? `Provider '${spec.provider}' CLI is not available or not signed in.`,
        });
        continue;
      }
      if (!snap.allowedProviders.includes(spec.provider)) {
        skipped.push({
          provider: spec.provider,
          reason: `Provider '${spec.provider}' is not in project allowedProviders.`,
        });
        continue;
      }
      if (probe.capabilities.tier === "experimental" && !opts.allowExperimental) {
        skipped.push({
          provider: spec.provider,
          reason: `Provider '${spec.provider}' is experimental (skipped unless enabled in /settings).`,
        });
        continue;
      }

      const modelProblem = spec.model ? await modelProblems.get(`${spec.provider}/${spec.model}`) : null;
      if (modelProblem) {
        skipped.push({ provider: spec.provider, reason: modelProblem });
        continue;
      }

      const nextNum = (providerCounts.get(spec.provider) ?? 0) + 1;
      providerCounts.set(spec.provider, nextNum);
      const instanceId = spec.instanceId ?? `${spec.provider}#${nextNum}`;

      let worktreePath: string | null = null;
      if (shouldProvision && this.workspace) {
        worktreePath = this.workspace.createWorktree(instanceId).path;
      }

      const member: TeamMember = {
        instanceId,
        provider: spec.provider,
        model: spec.model ?? null,
        role: spec.role ?? (members.length === 0 ? "lead" : "general"),
        priority: spec.priority ?? i + 1,
        status: "ready",
        worktreePath,
        capabilities: probe.capabilities,
      };
      this.store.upsertTeamMember(this.sessionId, member);
      members.push(member);
    }

    // A new team replaces the old one, except members whose work is not finished.
    if (members.length > 0) {
      const working = new Set(
        this.listTasks().filter((t) => t.status !== "verified").map((t) => t.ownerInstanceId),
      );
      for (const old of this.listMembers()) {
        if (working.has(old.instanceId) || members.some((m) => m.instanceId === old.instanceId)) continue;
        this.workspace?.removeWorktree(old.instanceId);
        this.store.deleteTeamMember(this.sessionId, old.instanceId);
      }
    }

    this.store.appendEvent(this.sessionId, "team.updated", "core", {
      memberIds: members.map((m) => m.instanceId),
      skipped,
    });

    return {
      members,
      skipped,
      parallelWorktreesEnabled: shouldProvision,
      ...(parallelCheck.ok ? {} : { worktreeNotice: parallelCheck.reason }),
    };
  }

  listMembers(): TeamMember[] {
    return this.store.listTeamMembers(this.sessionId);
  }

  /** Why a provider would refuse a model, or null when it is offered or cannot be checked. */
  private async modelProblem(provider: ProviderId, model: string): Promise<string | null> {
    const models = (await this.registry.get(provider)?.listModels?.().catch(() => [])) ?? [];
    if (models.length === 0 || models.some((m) => m.id === model)) return null;
    return `'${model}' is not a model that ${provider} offers. Run /model to see the list.`;
  }

  /** `null` returns the member to the provider's default model. */
  async updateMemberModel(instanceId: string, model: string | null): Promise<TeamMember> {
    const find = () => this.listMembers().find((m) => m.instanceId === instanceId);
    const target = find();
    if (!target) throw new Error(`Team member '${instanceId}' not found.`);
    const problem = model ? await this.modelProblem(target.provider, model) : null;
    if (problem) throw new Error(problem);
    // Read again: the check above takes seconds, and other fields may have changed.
    const updated: TeamMember = { ...(find() ?? target), model };
    this.store.upsertTeamMember(this.sessionId, updated);
    this.store.appendEvent(this.sessionId, "team.updated", "cli", { instanceId, model });
    return updated;
  }

  updateMemberRole(instanceId: string, role: AgentRole): TeamMember {
    const members = this.store.listTeamMembers(this.sessionId);
    const target = members.find((m) => m.instanceId === instanceId);
    if (!target) throw new Error(`Team member '${instanceId}' not found.`);
    const updated: TeamMember = { ...target, role };
    this.store.upsertTeamMember(this.sessionId, updated);
    this.store.appendEvent(this.sessionId, "team.updated", "cli", {
      instanceId,
      role,
    });
    return updated;
  }

  /**
   * Phase 2.2: Validates an acyclic task DAG (Kahn's algorithm), enforces revision limits,
   * selects execution mode (single/parallel/serial), and auto-assigns owners by role preference.
   */
  proposeAndValidatePlan(
    proposals: readonly ProposedTask[],
    opts: { replaceUnstarted?: boolean } = {},
  ): PlanValidationResult {
    const snap = this.store.getSessionSnapshot(this.sessionId);
    if (!snap) throw new Error(`Session not found: ${this.sessionId}`);

    if (proposals.length === 0) {
      return { ok: false, tasks: [], waves: [], mode: "single", reason: "Plan contains no tasks." };
    }

    // Check duplicate task IDs and unknown dependencies
    const taskMap = new Map<string, ProposedTask>();
    for (const p of proposals) {
      if (taskMap.has(p.id)) {
        return this.rejectPlan(`Duplicate task ID '${p.id}' in plan.`);
      }
      taskMap.set(p.id, p);
    }
    for (const p of proposals) {
      for (const dep of p.dependsOn) {
        if (!taskMap.has(dep)) {
          return this.rejectPlan(`Task '${p.id}' depends on unknown task '${dep}'.`);
        }
        if (dep === p.id) {
          return this.rejectPlan(`Self-cycle detected on task '${p.id}'.`);
        }
      }
    }

    // Kahn's topological sort into parallel execution waves
    const inDegree = new Map<string, number>();
    const dependents = new Map<string, string[]>();
    for (const p of proposals) {
      inDegree.set(p.id, p.dependsOn.length);
      for (const dep of p.dependsOn) {
        const list = dependents.get(dep) ?? [];
        list.push(p.id);
        dependents.set(dep, list);
      }
    }

    const waves: string[][] = [];
    let visited = 0;
    let currentWave = proposals.filter((p) => (inDegree.get(p.id) ?? 0) === 0).map((p) => p.id);

    while (currentWave.length > 0) {
      waves.push(currentWave);
      visited += currentWave.length;
      const nextWave: string[] = [];
      for (const id of currentWave) {
        for (const depId of dependents.get(id) ?? []) {
          const deg = (inDegree.get(depId) ?? 1) - 1;
          inDegree.set(depId, deg);
          if (deg === 0) nextWave.push(depId);
        }
      }
      currentWave = nextWave;
    }

    if (visited !== proposals.length) {
      const cyclic = proposals
        .filter((p) => (inDegree.get(p.id) ?? 0) > 0)
        .map((p) => p.id);
      return this.rejectPlan(`Cyclic dependency detected involving tasks: ${cyclic.join(", ")}`);
    }

    // Auto-assign owners respecting explicit ownerInstanceId > roleHint > round-robin available member
    const members = this.store.listTeamMembers(this.sessionId).filter((m) => m.status !== "unavailable");
    const assignedProposals = proposals.map((p, idx) => {
      if (p.ownerInstanceId) {
        const found = members.find((m) => m.instanceId === p.ownerInstanceId);
        if (!found) {
          throw new Error(`Explicitly assigned member '${p.ownerInstanceId}' is not on the active team.`);
        }
        return p;
      }
      if (members.length === 0) return p;
      const byRole = p.roleHint ? members.find((m) => m.role === p.roleHint) : undefined;
      const owner = byRole ?? members[idx % members.length]!;
      return { ...p, ownerInstanceId: owner.instanceId };
    });

    // Reserve non-overlapping file leases within the same wave if WorkspaceManager is present
    if (this.workspace) {
      for (const wave of waves) {
        const waveClaimed = new Map<string, string>();
        for (const taskId of wave) {
          const t = assignedProposals.find((x) => x.id === taskId)!;
          for (const path of t.claimedPaths ?? []) {
            const prevOwner = waveClaimed.get(path);
            if (prevOwner && prevOwner !== t.ownerInstanceId) {
              return this.rejectPlan(
                `Parallel wave conflict: path '${path}' claimed by both '${prevOwner}' and '${t.ownerInstanceId ?? taskId}'.`,
              );
            }
            waveClaimed.set(path, t.ownerInstanceId ?? taskId);
          }
        }
      }
    }

    if (opts.replaceUnstarted) {
      // Otherwise `/run --ready` would also run what is left of the plan this one replaces.
      this.dropTasks((t) => ["pending", "queued", "failed", "paused"].includes(t.status) && !taskMap.has(t.id));
    }
    const tasks = this.store.saveTaskPlan(this.sessionId, snap.masterEpoch, assignedProposals);
    const hasParallelWave = waves.some((w) => w.length > 1);
    const mode: PlanValidationResult["mode"] =
      tasks.length <= 1 ? "single" : hasParallelWave ? "parallel" : "serial";

    this.planRevisionCount = 0;
    this.store.appendEvent(this.sessionId, "plan.created", "core", {
      taskCount: tasks.length,
      waves,
      mode,
    });

    return { ok: true, tasks, waves, mode };
  }

  /** Drops every task that is not finished or running. Verified changes stay in the workspace. */
  discardPlan(): string[] {
    return this.dropTasks((t) => t.status !== "verified" && t.status !== "running");
  }

  private dropTasks(match: (task: TaskNode) => boolean): string[] {
    const dropped = this.listTasks().filter(match);
    for (const task of dropped) if (task.ownerInstanceId) this.workspace?.releaseLeases(task.ownerInstanceId);
    this.store.deleteTasks(this.sessionId, dropped.map((t) => t.id));
    return dropped.map((t) => t.id);
  }

  private rejectPlan(reason: string): PlanValidationResult {
    this.planRevisionCount += 1;
    const limitNote =
      this.planRevisionCount >= this.maxPlanRevisions
        ? ` (reached max plan revision limit ${this.maxPlanRevisions})`
        : "";
    this.store.appendEvent(this.sessionId, "plan.rejected", "core", {
      reason: `${reason}${limitNote}`,
      revisionAttempt: this.planRevisionCount,
    });
    return {
      ok: false,
      tasks: [],
      waves: [],
      mode: "single",
      reason: `${reason}${limitNote}`,
    };
  }

  assignTask(taskId: string, instanceId: string): TaskNode {
    const snap = this.store.getSessionSnapshot(this.sessionId);
    if (!snap) throw new Error(`Session not found: ${this.sessionId}`);
    const members = this.store.listTeamMembers(this.sessionId);
    if (!members.some((m) => m.instanceId === instanceId)) {
      throw new Error(`Team member '${instanceId}' not found.`);
    }
    const tasks = this.store.listTasks(this.sessionId);
    const task = tasks.find((t) => t.id === taskId);
    if (!task) throw new Error(`Task '${taskId}' not found.`);

    // Revoke previous owner's leases before handing off to new owner
    if (this.workspace && task.ownerInstanceId && task.ownerInstanceId !== instanceId) {
      this.workspace.releaseLeases(task.ownerInstanceId);
    }
    if (this.workspace && task.claimedPaths.length > 0) {
      const leaseRes = this.workspace.reserve(instanceId, task.claimedPaths, snap.masterEpoch);
      if (!leaseRes.ok) {
        throw new Error(
          `Cannot assign '${taskId}' to '${instanceId}': lease conflict on ${leaseRes.conflicts.map((c) => `${c.path} (held by ${c.holder})`).join(", ")}`,
        );
      }
    }

    this.store.updateTask(taskId, { ownerInstanceId: instanceId }, this.sessionId);
    this.store.appendEvent(this.sessionId, "task.assigned", "core", {
      taskId,
      ownerInstanceId: instanceId,
    });
    return this.store.listTasks(this.sessionId).find((t) => t.id === taskId)!;
  }

  getReadyTasks(): TaskNode[] {
    const tasks = this.store.listTasks(this.sessionId);
    const statusById = new Map(tasks.map((t) => [t.id, t.status]));
    return tasks.filter((t) => {
      if (t.status !== "pending" && t.status !== "queued") return false;
      return t.dependsOn.every((dep) => statusById.get(dep) === "verified");
    });
  }

  listTasks(): TaskNode[] {
    return this.store.listTasks(this.sessionId);
  }
}
