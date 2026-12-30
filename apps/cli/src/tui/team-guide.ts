import { AGENT_ROLES, implementers, memberMode, parseRole, ROLE_MODES } from "@kynro/protocol";
import type { ModelInfo, RoleInfo, SessionSnapshot, TaskNode, TeamMember } from "@kynro/protocol";
import type { ProbeResult } from "@kynro/adapters";
import { agentStatus } from "./navigation.js";
import type { PickerOption, PickerSpec } from "./picker.js";

/** What choosing an option does. The full-screen app carries these out. */
export type GuideAction =
  | { type: "commands"; commands: readonly string[]; keepGoing?: boolean }
  /** Ask for text in the prompt, then run the commands built from it. */
  | { type: "ask"; title: string; placeholder: string; initial?: string; commands: (text: string) => string[] }
  | { type: "pick"; picker: PickerSpec<GuideAction> }
  | { type: "diff"; taskIds: string[] }
  /** Send the latest review comments to the author and run the task again. */
  | { type: "rework"; taskId: string }
  | { type: "team" }
  /** Ask for the agent and model of `members[index]`, then of the next one, then start the team. */
  | { type: "memberModels"; members: readonly MemberSpec[]; index: number; providers: readonly string[] }
  /** Choose the roles of a new team one by one. */
  | { type: "buildTeam"; members: readonly MemberSpec[]; providers: readonly string[] }
  /** Change the model of a member already on the team. */
  | { type: "changeModel"; member: TeamMember }
  | { type: "provider"; provider: string }
  | { type: "setup"; probe: ProbeResult }
  | { type: "recheck" }
  | { type: "inspect"; id: string }
  | { type: "close" };

export interface MemberSpec {
  provider: string;
  role: string;
  model?: string;
}

export type GuidePicker = PickerSpec<GuideAction>;

export interface GuideStep {
  /** Short text for the hint row, such as "review 2 tasks". */
  hint: string;
  /** The command that does the same without the picker. */
  command: string;
  /** Null when the next step is typing a goal. */
  picker: GuidePicker | null;
}

/** Reviews allowed per task before it must be planned again; see `verifyCrossReview`. */
const MAX_REVIEW_ROUNDS = 2;

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

export const LATER: PickerOption<GuideAction> = {
  label: "Not now",
  description: "Come back any time with /tasks",
  value: { type: "close" },
};

/** Best reviewer: never the author; then a reviewer by role, another provider, and whoever has the least to do. */
export function pickReviewer(
  task: TaskNode,
  team: readonly TeamMember[],
  load: ReadonlyMap<string, number> = new Map(),
): TeamMember | undefined {
  const author = task.evidence?.reportedBy ?? task.ownerInstanceId;
  const provider = team.find((m) => m.instanceId === author)?.provider;
  const cost = (m: TeamMember) =>
    (memberMode(m) === "review" ? 0 : 10_000) + (m.provider === provider ? 1000 : 0) + (load.get(m.instanceId) ?? 0);
  return team
    .filter((m) => m.instanceId !== author && m.status !== "unavailable")
    .sort((a, b) => cost(a) - cost(b))[0];
}

/** One `/review` command per task, spread over the team. Tasks nobody else can review are left out. */
export function reviewCommands(tasks: readonly TaskNode[], team: readonly TeamMember[]): string[] {
  const load = new Map<string, number>();
  return tasks.flatMap((task) => {
    const reviewer = pickReviewer(task, team, load);
    if (!reviewer) return [];
    load.set(reviewer.instanceId, (load.get(reviewer.instanceId) ?? 0) + 1);
    return [`/review ${task.id} ${reviewer.instanceId}`];
  });
}

export function goalAsk(goal = ""): Extract<GuideAction, { type: "ask" }> {
  return {
    type: "ask",
    title: goal ? "Edit the goal" : "What should the Master have the team do?",
    placeholder: "Describe the goal and how to test it",
    ...(goal ? { initial: goal } : {}),
    commands: (text) => [text],
  };
}

function changePlanAsk(goal: string | null): Extract<GuideAction, { type: "ask" }> {
  if (!goal) return goalAsk();
  return {
    type: "ask",
    title: "What should change in the plan?",
    placeholder: "For example: merge the last two tasks, and handle empty input",
    commands: (text) => [`/plan --auto ${goal}\nChanges requested to the previous plan: ${text}`],
  };
}

function memberPicker(
  task: TaskNode,
  members: readonly TeamMember[],
  title: string,
  command: string,
): GuidePicker {
  return {
    title,
    note: task.title,
    escLabel: "back",
    options: members.map((m) => ({
      label: m.instanceId,
      description: m.role,
      value: { type: "commands", commands: [`${command} ${task.id} ${m.instanceId}`] },
    })),
  };
}

export function reviewerPicker(task: TaskNode, team: readonly TeamMember[]): GuidePicker {
  const author = task.evidence?.reportedBy ?? task.ownerInstanceId;
  const picker = memberPicker(task, team.filter((m) => m.instanceId !== author), `Who should review ${task.id}?`, "/review");
  return { ...picker, note: "Approved changes will be applied to your files." };
}

export function assigneePicker(task: TaskNode, team: readonly TeamMember[]): GuidePicker {
  return memberPicker(task, implementers(team), `Who should do ${task.id}?`, "/assign");
}

/** Goes straight to `next` for a single task; otherwise asks which one first. */
function forTask(
  tasks: readonly TaskNode[],
  title: string,
  next: (task: TaskNode) => GuideAction,
): GuideAction {
  if (tasks.length === 1) return next(tasks[0]!);
  return {
    type: "pick",
    picker: {
      title,
      escLabel: "back",
      options: tasks.map((t) => ({
        label: t.id,
        description: `${t.ownerInstanceId ?? "unassigned"} · ${t.title}`,
        value: next(t),
      })),
    },
  };
}

function feedbackAsk(task: TaskNode): GuideAction {
  return {
    type: "ask",
    title: `What should ${task.ownerInstanceId} do differently in ${task.id}?`,
    placeholder: "Your feedback is sent to the author, then the task runs again",
    commands: (text) => [
      `/chat ${task.ownerInstanceId} Feedback on task ${task.id}: ${text}`,
      `/run ${task.id}`,
    ],
  };
}

/** Works out what the user most likely wants next from the state of the team and its tasks. */
export function nextStep(
  team: readonly TeamMember[],
  tasks: readonly TaskNode[],
  goal: string | null = null,
): GuideStep | null {
  if (tasks.length === 0) {
    if (team.length === 0) return null;
    return { hint: "tell the Master what you need", command: "type what you need, and the Master assigns it to the team", picker: null };
  }
  const verified = new Set(tasks.filter((t) => t.status === "verified").map((t) => t.id));
  const reported = tasks.filter((t) => t.status === "reported");
  const returned = tasks.filter((t) => t.status === "in_review");
  const failed = tasks.filter((t) => t.status === "failed" || t.status === "paused");
  const ready = tasks.filter(
    (t) => (t.status === "pending" || t.status === "queued") && t.dependsOn.every((d) => verified.has(d)),
  );

  const view: PickerOption<GuideAction> = {
    label: "View the plan",
    description: "The full plan, with the specification of every task",
    value: { type: "commands", commands: ["/plan --show"] },
  };
  const change: PickerOption<GuideAction> = {
    label: "Change the plan",
    description: "Say what to change; the planner revises it",
    value: changePlanAsk(goal),
  };
  const able = implementers(team);
  const discard: PickerOption<GuideAction> = {
    label: "Discard the plan",
    description: "Drop every task that is not verified",
    value: { type: "commands", commands: ["/plan --discard"] },
  };
  const viewDiff = (of: readonly TaskNode[]): PickerOption<GuideAction> => ({
    label: "View changes",
    description: "Show the diff",
    value: { type: "diff", taskIds: of.map((t) => t.id) },
  });

  if (team.length === 0) {
    if (verified.size === tasks.length) return null;
    return {
      hint: "form a team for the plan",
      command: "/dev",
      picker: {
        title: "The plan needs a team",
        options: [
          { label: "Choose a team", description: "Then run the plan", value: { type: "team" } },
          view,
          discard,
          LATER,
        ],
      },
    };
  }

  if (reported.length > 0) {
    const reviews = reviewCommands(reported, team);
    const pairs = reviews.map((c) => c.split(" ").slice(1).join(" → ")).join(", ");
    const redo = {
      label: "Ask for changes",
      description: "Tell the author what to do differently",
      value: forTask(reported, "Which task needs changes?", feedbackAsk),
    };
    return {
      hint: `review ${plural(reported.length, "task")}`,
      command: reviews[0] ?? "/dev",
      picker: {
        title: `${plural(reported.length, "task")} passed tests. Review now?`,
        note: "Review applies approved changes to your files. Nothing is committed.",
        options: reviews.length > 0
          ? [
              {
                label: reported.length === 1 ? "Review and apply" : "Review and apply all",
                description: pairs,
                value: { type: "commands", commands: reviews, keepGoing: true },
              },
              viewDiff(reported),
              {
                label: "Choose the reviewer",
                value: forTask(reported, "Which task?", (t) => ({ type: "pick", picker: reviewerPicker(t, team) })),
              },
              redo,
              LATER,
            ]
          : [
              { label: "Add a reviewer", description: "Authors cannot review their own work", value: { type: "team" } },
              viewDiff(reported),
              redo,
              LATER,
            ],
      },
    };
  }

  if (returned.length > 0) {
    const task = returned[0]!;
    const canRework = task.reviewRound < MAX_REVIEW_ROUNDS;
    return {
      hint: `${task.id} needs changes`,
      command: canRework ? `/run ${task.id}` : "/plan --auto <goal>",
      picker: {
        title: `The reviewer asked for changes to ${task.id}`,
        note: canRework ? "This task was not applied." : "This task ran out of reviews. Plan it again.",
        options: [
          ...(canRework
            ? [
                {
                  label: "Let the author fix it",
                  description: `Send the comments to ${task.ownerInstanceId} and run again`,
                  value: { type: "rework", taskId: task.id } as const,
                },
                { label: "Add my own feedback", description: "Instead of the reviewer's", value: feedbackAsk(task) },
              ]
            : []),
          viewDiff([task]),
          change,
          discard,
          LATER,
        ],
      },
    };
  }

  if (failed.length > 0) {
    return {
      hint: `retry ${plural(failed.length, "task")}`,
      command: `/run ${failed[0]!.id}`,
      picker: {
        title: `${plural(failed.length, "task")} did not finish: ${failed.map((t) => t.id).join(", ")}`,
        note: "Check the error above. Failed tasks were not applied.",
        options: [
          {
            label: "Try again",
            value: { type: "commands", commands: failed.map((t) => `/run ${t.id}`), keepGoing: true },
          },
          {
            label: "Explain what to fix",
            description: "Then try again",
            value: forTask(failed, "Which task?", feedbackAsk),
          },
          ...(able.length > 1
            ? [
                {
                  label: "Give it to someone else",
                  value: forTask(failed, "Which task?", (t) => ({
                    type: "pick",
                    picker: assigneePicker(t, team.filter((m) => m.instanceId !== t.ownerInstanceId)),
                  })),
                },
              ]
            : []),
          ...(ready.length > 0
            ? [
                {
                  label: "Continue with other tasks",
                  description: ready.map((t) => t.id).join(", "),
                  value: { type: "commands", commands: ["/run --ready"] } as const,
                },
              ]
            : []),
          change,
          discard,
          LATER,
        ],
      },
    };
  }

  if (ready.length > 0) {
    // A task written by hand has no files yet, and `/run --ready` refuses to guess them.
    const bare = ready.find((t) => t.claimedPaths.length === 0);
    const unowned = ready.find((t) => !team.some((m) => m.instanceId === t.ownerInstanceId));
    const run: PickerOption<GuideAction> = unowned
      ? {
          label: `Assign ${unowned.id}`,
          description: "It has no owner on this team",
          value: { type: "pick", picker: assigneePicker(unowned, team) },
        }
      : bare
        ? {
            label: `Run ${bare.id}`,
            description: "Asks which files it may change",
            value: {
              type: "ask",
              title: `Which files may ${bare.id} change?`,
              placeholder: "Separate with spaces, such as src/cart.mjs src/cart.test.mjs",
              commands: (text) => [`/run ${bare.id} ${text}`],
            },
          }
        : {
            label: verified.size > 0 ? "Run the next tasks" : "Run the plan",
            description: ready.map((t) => `${t.id} (${t.ownerInstanceId})`).join(", "),
            value: { type: "commands", commands: ["/run --ready"] },
          };
    return {
      hint: `run ${plural(ready.length, "task")}`,
      command: bare ? `/run ${bare.id} <files>` : "/run --ready",
      picker: {
        title: verified.size > 0
          ? `${verified.size} of ${tasks.length} tasks done. Continue?`
          : `The plan has ${plural(tasks.length, "task")}. Run it?`,
        note: "Work runs in isolated copies. Review before applying to your files.",
        options: [
          run,
          view,
          change,
          ...(able.length > 1
            ? [
                {
                  label: "Reassign a task",
                  value: forTask(ready, "Which task?", (t) => ({ type: "pick", picker: assigneePicker(t, team) })),
                },
              ]
            : []),
          discard,
          LATER,
        ],
      },
    };
  }

  if (verified.size === tasks.length) {
    return {
      hint: "",
      command: "",
      picker: {
        title: tasks.length === 1 ? "The task is verified and applied" : `All ${tasks.length} tasks verified and applied`,
        note: "The changes are in your files, not committed. Check them, then commit.",
        options: [
          { label: "Done", value: { type: "close" } },
          viewDiff(tasks),
          {
            label: "Give the team another goal",
            description: "Commit first if it touches the same files",
            value: goalAsk(),
          },
        ],
        escLabel: "close",
      },
    };
  }
  return null;
}

export function planFailedPicker(goal: string): GuidePicker {
  return {
    title: "The goal could not be planned",
    note: "The reason is above. A simpler goal with exact file names often helps.",
    options: [
      { label: "Try again", value: { type: "commands", commands: [`/plan --auto ${goal}`] } },
      { label: "Edit the goal", value: goalAsk(goal) },
      LATER,
    ],
  };
}

/** Why a provider cannot join a team, or null when it can. */
function teamBlocker(p: ProbeResult, snap: SessionSnapshot): string | null {
  const status = agentStatus(p, snap);
  if (status !== "ready") return status;
  return p.capabilities.tier === "experimental" ? "experimental; cannot join teams yet" : null;
}

export function teamPicker(probes: readonly ProbeResult[], snap: SessionSnapshot): GuidePicker {
  const usable = probes.filter((p) => !teamBlocker(p, snap)).map((p) => p.provider);
  const blocked = probes.filter((p) => teamBlocker(p, snap)).map((p) => `${p.provider}: ${teamBlocker(p, snap)}`);
  const first = usable.find((p) => p === snap.masterProvider) ?? usable[0];
  const options: Array<PickerOption<GuideAction>> = [];
  if (first) {
    // A second provider reviews when there is one: it is less likely to share the author's blind spots.
    const other = usable.find((p) => p !== first) ?? first;
    const team = (label: string, description: string, members: MemberSpec[]): PickerOption<GuideAction> => ({
      label,
      description,
      value: { type: "pick", picker: teamModelsPicker(members, usable) },
    });
    const planner = { provider: first, role: "planner" };
    const reviewer = { provider: other, role: "reviewer" };
    options.push(
      team("General development", "Recommended · 3 agents", [planner, { provider: first, role: "implementer" }, reviewer]),
      team("UI & frontend", "4 agents including a designer", [
        planner,
        { provider: other, role: "designer" },
        { provider: first, role: "implementer" },
        reviewer,
      ]),
      team("Parallel development", "4 agents · higher usage", [
        planner,
        { provider: first, role: "implementer" },
        { provider: other, role: "implementer" },
        reviewer,
      ]),
    );
    options.push(
      team("Small changes", "2 agents review each other", [
        { provider: first, role: "lead" },
        { provider: other, role: "general" },
      ]),
      {
        label: "Custom team",
        description: "Choose each role yourself",
        value: { type: "buildTeam", members: [], providers: [first, ...usable.filter((p) => p !== first)] },
      },
    );
  } else {
    options.push({
      label: "Connect an agent",
      description: "No agent can join a team yet",
      value: { type: "recheck" },
    });
  }
  return {
    title: "What are you working on?",
    ...(blocked.length > 0 ? { note: `Unavailable: ${blocked.join(" · ")}` } : {}),
    options,
    escLabel: "cancel",
  };
}

/** Adds one member at a time. The agent behind each role is chosen afterwards, together with its model. */
export function buildTeamPicker(
  members: readonly MemberSpec[],
  providers: readonly string[],
  roles: readonly RoleInfo[],
): GuidePicker {
  const add = ({ role, mode, summary }: RoleInfo): PickerOption<GuideAction> => ({
    label: role,
    description: summary,
    value: {
      type: "buildTeam",
      members: [...members, { provider: (mode === "review" && providers[1]) || providers[0]!, role }],
      providers,
    },
  });
  return {
    title: members.length === 0 ? "Which role should the first member have?" : "Add another member?",
    note: members.length === 0 ? "Create your own roles with /role" : `So far: ${members.map((m) => m.role).join(" + ")}`,
    escLabel: "back",
    options: [
      ...(members.length > 0
        ? [{ label: `Done, ${plural(members.length, "member")}`, value: { type: "pick" as const, picker: teamModelsPicker(members, providers) } }]
        : []),
      ...roles.map(add),
    ],
  };
}

/** Roles the user created, and the way to create one. */
export function rolesPicker(roles: readonly RoleInfo[]): GuidePicker {
  const describe = (mode: string, role?: RoleInfo): GuideAction => ({
    type: "ask",
    title: role ? `What should the ${role.role} do?` : "Name the role, then say what it does",
    placeholder: role ? "" : "security: Look for injection, leaked secrets and unsafe input",
    ...(role?.instructions ? { initial: role.instructions } : {}),
    commands: (text) => {
      if (role) return [`/role add ${role.role} ${mode} ${text}`];
      const [, name = "", instructions = ""] = /^\s*([^\s:：]+)[\s:：]*([\s\S]*)$/.exec(text) ?? [];
      return [`/role add ${name} ${mode} ${instructions}`];
    },
  });
  const modes = (role?: RoleInfo): GuidePicker => ({
    title: role ? `How should the ${role.role} work?` : "How should the new role work?",
    escLabel: "back",
    initial: Math.max(0, ROLE_MODES.findIndex((m) => m.mode === role?.mode)),
    options: ROLE_MODES.map(({ mode, summary }) => ({ label: mode, description: summary, value: describe(mode, role) })),
  });
  return {
    title: "Your roles",
    note: `Built in: ${roles.filter((r) => !r.custom).map((r) => r.role).join(", ")}`,
    escLabel: "close",
    options: [
      { label: "Create a role", description: "Give it a name, a mode and instructions", value: { type: "pick", picker: modes() } },
      ...roles
        .filter((r) => r.custom)
        .map((r) => ({
          label: r.role,
          description: `${r.mode} · ${r.summary}`,
          value: {
            type: "pick" as const,
            picker: {
              title: `Change the ${r.role} role`,
              escLabel: "back",
              options: [
                { label: "Edit", description: "Mode and instructions", value: { type: "pick" as const, picker: modes(r) } },
                { label: "Remove", value: { type: "commands" as const, commands: [`/role remove ${r.role}`] } },
              ],
            },
          },
        })),
    ],
  };
}

const devCommand = (members: readonly MemberSpec[]) =>
  `/dev ${members.map((m) => `${m.provider}${m.model ? `/${m.model}` : ""}:${m.role}`).join(" ")}`;

function teamModelsPicker(members: readonly MemberSpec[], providers: readonly string[]): GuidePicker {
  return {
    title: "Which models should the team use?",
    note: members.map((m) => `${m.role} · ${m.provider}`).join("   /   "),
    escLabel: "back",
    options: [
      {
        label: "Start team",
        description: "Use default models",
        value: { type: "commands", commands: [devCommand(members)] },
      },
      {
        label: "Choose for each member",
        description: "Customize agents and models",
        value: { type: "memberModels", members, index: 0, providers },
      },
    ],
  };
}

function modelOptions(
  provider: string,
  models: readonly ModelInfo[],
  current: string | null | undefined,
  choose: (model: string | null) => GuideAction,
): Pick<GuidePicker, "options" | "initial" | "filter" | "escLabel"> {
  const standard = models.find((m) => m.isDefault);
  const mark = (on: boolean) => (on ? "current" : "");
  return {
    options: [
      {
        label: "Default",
        description: [mark(current === null), standard?.name ?? `Whatever ${provider} is set to use`]
          .filter(Boolean)
          .join(" · "),
        value: choose(null),
      },
      ...models.map((m) => ({
        label: m.name,
        description: [mark(current === m.id), m.id, m.description].filter(Boolean).join(" · "),
        value: choose(m.id),
      })),
    ],
    initial: current ? models.findIndex((m) => m.id === current) + 1 : 0,
    filter: true,
    escLabel: "back",
  };
}

/** Lists every usable agent's models, so a role can also move to another provider. */
export function memberModelPicker(
  members: readonly MemberSpec[],
  index: number,
  catalog: ReadonlyArray<{ provider: string; models: readonly ModelInfo[] }>,
): GuidePicker {
  const { provider: current, role } = members[index]!;
  const known = parseRole(role);
  const summary = AGENT_ROLES.find((r) => r.role === known)?.summary;
  const providers = catalog.map((c) => c.provider);
  const choose = (provider: string, model?: string): GuideAction => {
    const chosen = members.map((m, i) => (i === index ? { provider, role, ...(model ? { model } : {}) } : m));
    return index + 1 < members.length
      ? { type: "memberModels", members: chosen, index: index + 1, providers }
      : {
          type: "pick",
          picker: {
            title: "Review your team",
            note: chosen.map((m) => `${m.role} · ${m.provider}/${m.model ?? "default"}`).join("  |  "),
            escLabel: "back",
            options: [
              { label: "Start team", value: { type: "commands", commands: [devCommand(chosen)] } },
              { label: "Cancel", value: { type: "close" } },
            ],
          },
        };
  };
  return {
    title: `Agent and model for the ${role} (${index + 1} of ${members.length})`,
    ...(summary ? { note: summary } : {}),
    options: [...catalog]
      .sort((a, b) => Number(b.provider === current) - Number(a.provider === current))
      .flatMap(({ provider, models }) => [
        {
          label: `${provider} · Default`,
          description: models.find((m) => m.isDefault)?.name ?? `Whatever ${provider} is set to use`,
          value: choose(provider),
        },
        ...models.map((m) => ({
          label: `${provider} · ${m.name}`,
          description: [m.id, m.description].filter(Boolean).join(" · "),
          value: choose(provider, m.id),
        })),
      ]),
    filter: true,
    escLabel: "back",
  };
}

export function changeModelPicker(member: TeamMember, models: readonly ModelInfo[]): GuidePicker {
  return {
    title: `Which model should ${member.instanceId} use?`,
    ...modelOptions(member.provider, models, member.model, (model) => ({
      type: "commands",
      commands: [`/team model ${member.instanceId} ${model ?? "default"}`],
    })),
  };
}

/** Members of the current team, each leading to its model and role. */
export function membersPicker(team: readonly TeamMember[], roles: readonly RoleInfo[]): GuidePicker {
  return {
    title: "Which member do you want to change?",
    escLabel: "close",
    options: [
      ...team.map((m) => ({
        label: m.instanceId,
        description: `${m.role} · ${m.model ?? "default model"}`,
        value: {
          type: "pick" as const,
          picker: {
            title: `Change ${m.instanceId}`,
            escLabel: "back",
            options: [
              { label: "Model", description: m.model ?? "default", value: { type: "changeModel" as const, member: m } },
              {
                label: "Role",
                description: m.role,
                value: {
                  type: "pick" as const,
                  picker: {
                    title: `Which role should ${m.instanceId} have?`,
                    escLabel: "back",
                    initial: roles.findIndex((r) => r.role === m.role),
                    options: roles.map(({ role, summary }) => ({
                      label: role,
                      description: summary,
                      value: { type: "commands" as const, commands: [`/team role ${m.instanceId} ${role}`] },
                    })),
                  },
                },
              },
            ],
          },
        },
      })),
      { label: "Choose a different team", value: { type: "team" } },
    ],
  };
}

export function providerPicker(probes: readonly ProbeResult[], snap: SessionSnapshot): GuidePicker {
  return {
    title: "Which agent should be the Master?",
    options: probes.map((p) => {
      const status = agentStatus(p, snap);
      const disabled = status === "blocked by project"
        ? `not allowed here · /settings allow-provider ${p.provider}`
        : status !== "ready" ? `${status} · run /connect ${p.provider}` : null;
      const current = p.provider === snap.masterProvider ? "current" : "";
      const usage = p.usage.source === "unknown" ? "" : p.usage.summary;
      const tier = p.capabilities.tier === "experimental" ? "experimental" : "";
      return {
        label: p.provider,
        description: [current, tier, usage].filter(Boolean).join(" · "),
        value: { type: "provider", provider: p.provider },
        ...(disabled ? { disabled } : {}),
      };
    }),
    initial: probes.findIndex((p) => p.provider === snap.masterProvider),
    escLabel: "cancel",
  };
}

export function modelPicker(
  provider: string,
  models: readonly ModelInfo[],
  snap: SessionSnapshot,
  unreviewed = 0,
): GuidePicker {
  const current = provider === snap.masterProvider ? snap.masterModel : undefined;
  return {
    title: `Which ${provider} model?`,
    ...(unreviewed > 0
      ? { note: `Switching now means ${plural(unreviewed, "task")} awaiting review must run again` }
      : {}),
    ...modelOptions(provider, models, current, (model) => ({
      type: "commands",
      commands: [`/model ${provider}${model ? `/${model}` : ""}`],
    })),
  };
}
