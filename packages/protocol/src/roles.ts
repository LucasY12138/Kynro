import type { AgentRole, BuiltinRole, RoleInfo, RoleMode, TeamMember } from "./types.js";

export const AGENT_ROLES: ReadonlyArray<RoleInfo & { role: BuiltinRole }> = [
  {
    role: "planner",
    mode: "plan",
    summary: "Plan mode: reads the project and writes the plan, never edits",
  },
  {
    role: "designer",
    mode: "implement",
    summary: "Designs the look, layout and wording that implementers then build",
    instructions:
      "You are a product designer. Decide the layout, components with all their states, colors, typography, spacing, wording, responsive behavior and accessibility, with exact values. Write them as design documents, stylesheets, SVG or static HTML in the files you are given. Leave application logic to the implementers.",
  },
  { role: "implementer", mode: "implement", summary: "Follows the plan and writes the code" },
  { role: "reviewer", mode: "review", summary: "Checks changes against the plan, never edits" },
  { role: "frontend", mode: "implement", summary: "Implementer for user interface tasks" },
  { role: "backend", mode: "implement", summary: "Implementer for server and logic tasks" },
  { role: "qa", mode: "implement", summary: "Implementer for test tasks" },
  { role: "lead", mode: "flexible", summary: "Implements and reviews, and plans when there is no planner" },
  { role: "general", mode: "flexible", summary: "Implements and reviews" },
];

export const ROLE_MODES: ReadonlyArray<{ mode: RoleMode; summary: string }> = [
  { mode: "implement", summary: "Receives tasks and writes files" },
  { mode: "review", summary: "Checks finished tasks, never edits" },
  { mode: "plan", summary: "Reads the project and writes the plan, never edits" },
  { mode: "flexible", summary: "Implements and reviews" },
];

const ALIASES: Record<string, BuiltinRole> = {
  plan: "planner",
  design: "designer",
  implement: "implementer",
  implementor: "implementer",
  review: "reviewer",
};

/** Accepts a role name or a common variant of it. Returns null for anything else. */
export function parseRole(raw: string, custom: readonly RoleInfo[] = []): AgentRole | null {
  const name = raw.trim().toLowerCase();
  return ALIASES[name] ?? [...AGENT_ROLES, ...custom].find((r) => r.role === name)?.role ?? null;
}

/** Why a name cannot be used for a new role, or null when it can. */
export function roleNameProblem(name: string): string | null {
  if (!/^\p{L}[\p{L}\p{N}_-]{0,23}$/u.test(name)) {
    return "A role name starts with a letter and has up to 24 letters, digits, - or _.";
  }
  return parseRole(name) || name === "master" || name === "user" ? `'${name}' is a built-in name. Choose another one.` : null;
}

type RoleHolder = Pick<TeamMember, "role" | "mode" | "roleMode" | "roleInstructions">;

const builtin = (member: RoleHolder) => AGENT_ROLES.find((r) => r.role === member.role);

export function memberMode(member: RoleHolder): RoleMode {
  if (member.mode === "plan") return "plan";
  return member.roleMode ?? builtin(member)?.mode ?? "flexible";
}

/** What a member is told about its own role, and what others are told about it. */
export function memberDuties(member: RoleHolder): { instructions: string; summary: string } {
  const own = member.roleInstructions ?? builtin(member)?.instructions ?? "";
  return { instructions: own, summary: member.roleInstructions ?? builtin(member)?.summary ?? "" };
}

export const NO_IMPLEMENTER =
  "Nobody on this team writes code. Add an implementer with /dev, or change a role or mode with /team.";

/** Members that may be given tasks. */
export function implementers<T extends RoleHolder>(team: readonly T[]): T[] {
  return team.filter((m) => !["plan", "review"].includes(memberMode(m)));
}

/** The Master takes part in team work without being a member of the team. */
export const MASTER = "master";
/** Reviews a task may have before the user has to decide. */
export const MAX_REVIEW_ROUNDS = 3;

/**
 * Who can check the work of `author`, best first: reviewers, then members that do whatever is needed. Another
 * provider is less likely to share the author's blind spots. The Master is always there as the last one.
 */
export function reviewers(
  team: ReadonlyArray<RoleHolder & { instanceId: string; provider: string; status?: string }>,
  author: string | null,
  load: ReadonlyMap<string, number> = new Map(),
): string[] {
  const provider = team.find((m) => m.instanceId === author)?.provider;
  const cost = (m: (typeof team)[number]) =>
    (memberMode(m) === "review" ? 0 : 10_000) + (m.provider === provider ? 1000 : 0) + (load.get(m.instanceId) ?? 0);
  const able = team.filter(
    (m) => m.instanceId !== author && m.status !== "unavailable" && ["review", "flexible"].includes(memberMode(m)),
  );
  return [...able.sort((a, b) => cost(a) - cost(b)).map((m) => m.instanceId), MASTER];
}
