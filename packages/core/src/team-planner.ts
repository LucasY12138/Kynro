import { AGENT_ROLES, implementers, memberMode, NO_IMPLEMENTER, parseRole, ROLE_MODES, roleNameProblem } from "@kynro/protocol";
import type {
  AgentRole,
  MemberMode,
  ProviderId,
  RoleInfo,
  RoleMode,
  TaskNode,
  TeamMember,
} from "@kynro/protocol";
import type { SessionStore } from "@kynro/store";
import type { AdapterRegistry, ProbeResult } from "@kynro/adapters";
import type { WorkspaceManager } from "@kynro/workspace";

export interface TeamMemberSpec {
  provider: ProviderId;
  role?: AgentRole;
  mode?: MemberMode;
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
  /** The project has no Git repository, or none with a commit. */
  needsGit?: boolean;
}

const MAX_ROLE_INSTRUCTIONS = 4000;

function unknownRole(role: string, custom: readonly RoleInfo[]): string {
  const names = [...AGENT_ROLES, ...custom].map((r) => r.role).join(", ");
  return `Unknown role '${role}'. Use ${names}, or create it with /role.`;
}

/** Why a member cannot have its role and mode, or null when it can. */
function planningProblem(member: TeamMember): string | null {
  return memberMode(member) === "plan" && member.capabilities.canReadProject === false
    ? `${member.provider} cannot read the project, so it cannot plan. Choose another role or mode.`
    : null;
}

function checkMode(mode: string): MemberMode {
  if (mode !== "plan" && mode !== "default") throw new Error(`Unknown mode '${mode}'. Use plan or default.`);
  return mode;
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
    opts: { provisionWorktrees?: boolean } = {},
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

    const customRoles = this.store.listCustomRoles();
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
      if (probe.capabilities.tier === "experimental" && !snap.allowExperimental) {
        skipped.push({
          provider: spec.provider,
          reason: `Provider '${spec.provider}' is experimental. Allow it with /settings allow-experimental on.`,
        });
        continue;
      }

      const role = spec.role ? parseRole(spec.role, customRoles) : members.length === 0 ? "lead" : "general";
      if (!role) {
        skipped.push({ provider: spec.provider, reason: unknownRole(spec.role!, customRoles) });
        continue;
      }
      const modelProblem = spec.model ? await modelProblems.get(`${spec.provider}/${spec.model}`) : null;
      if (modelProblem) {
        skipped.push({ provider: spec.provider, reason: modelProblem });
        continue;
      }

      const nextNum = (providerCounts.get(spec.provider) ?? 0) + 1;
      const instanceId = spec.instanceId ?? `${spec.provider}#${nextNum}`;
      const custom = customRoles.find((r) => r.role === role);
      const member: TeamMember = {
        instanceId,
        provider: spec.provider,
        model: spec.model ?? null,
        role,
        mode: "default",
        ...(custom ? { roleMode: custom.mode, roleInstructions: custom.instructions ?? "" } : {}),
        priority: spec.priority ?? i + 1,
        status: "ready",
        worktreePath: null,
        capabilities: probe.capabilities,
      };
      try {
        member.mode = checkMode(spec.mode ?? "default");
        const problem = planningProblem(member);
        if (problem) throw new Error(problem);
      } catch (error) {
        skipped.push({ provider: spec.provider, reason: (error as Error).message });
        continue;
      }
      providerCounts.set(spec.provider, nextNum);
      if (shouldProvision && this.workspace) member.worktreePath = this.workspace.createWorktree(instanceId).path;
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

  listRoles(): RoleInfo[] {
    return [...AGENT_ROLES, ...this.store.listCustomRoles()];
  }

  /** Creates a role or replaces one the user created. Members that have it follow the change at once. */
  saveRole(rawName: string, mode: string, instructions: string): RoleInfo {
    const name = rawName.trim().toLowerCase();
    const problem = roleNameProblem(name);
    if (problem) throw new Error(problem);
    const known = ROLE_MODES.find((m) => m.mode === mode);
    if (!known) throw new Error(`Unknown mode '${mode}'. Use ${ROLE_MODES.map((m) => m.mode).join(", ")}.`);
    const text = instructions.trim();
    if (!text) throw new Error("Describe what the role does.");
    if (text.length > MAX_ROLE_INSTRUCTIONS) throw new Error(`Keep the instructions under ${MAX_ROLE_INSTRUCTIONS} characters.`);
    this.store.saveCustomRole(name, known.mode as RoleMode, text);
    return this.store.listCustomRoles().find((r) => r.role === name)!;
  }

  removeRole(rawName: string): string {
    const name = rawName.trim().toLowerCase();
    if (!this.store.listCustomRoles().some((r) => r.role === name)) throw new Error(`You have not created a role '${name}'.`);
    const users = this.listMembers().filter((m) => m.role === name).map((m) => m.instanceId);
    if (users.length > 0) throw new Error(`${users.join(", ")} still has this role. Change it with /team first.`);
    this.store.deleteCustomRole(name);
    return name;
  }

  updateMemberRole(instanceId: string, rawRole: string): TeamMember {
    const customRoles = this.store.listCustomRoles();
    const role = parseRole(rawRole, customRoles);
    if (!role) throw new Error(unknownRole(rawRole, customRoles));
    const custom = customRoles.find((r) => r.role === role);
    return this.updateMember(instanceId, {
      role, ...(custom ? { roleMode: custom.mode, roleInstructions: custom.instructions ?? "" } : {}),
    });
  }

  updateMemberMode(instanceId: string, mode: string): TeamMember {
    return this.updateMember(instanceId, { mode: checkMode(mode) });
  }

  private updateMember(instanceId: string, change: Partial<TeamMember>): TeamMember {
    const target = this.listMembers().find((m) => m.instanceId === instanceId);
    if (!target) throw new Error(`Team member '${instanceId}' not found.`);
    if (change.role) {
      delete target.roleMode;
      delete target.roleInstructions;
    }
    const updated: TeamMember = { ...target, ...change };
    const problem = planningProblem(updated);
    if (problem) throw new Error(problem);
    this.store.upsertTeamMember(this.sessionId, updated);
    this.store.appendEvent(this.sessionId, "team.updated", "cli", {
      instanceId, role: updated.role, mode: updated.mode,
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
    const able = implementers(members);
    if (members.length > 0 && able.length === 0) throw new Error(NO_IMPLEMENTER);
    const assignedProposals = proposals.map((p, idx) => {
      if (p.ownerInstanceId) {
        const found = members.find((m) => m.instanceId === p.ownerInstanceId);
        if (!found) {
          throw new Error(`Explicitly assigned member '${p.ownerInstanceId}' is not on the active team.`);
        }
        return p;
      }
      if (members.length === 0) return p;
      const byRole = p.roleHint ? able.find((m) => m.role === p.roleHint) : undefined;
      const owner = byRole ?? able[idx % able.length]!;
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
    if (!implementers(members).some((m) => m.instanceId === instanceId)) {
      const member = members.find((m) => m.instanceId === instanceId)!;
      throw new Error(`${instanceId} is ${member.mode === "plan" ? "in Plan mode" : `a ${member.role}`} and does not implement tasks. Choose an implementer, or change its role or mode with /team.`);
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
