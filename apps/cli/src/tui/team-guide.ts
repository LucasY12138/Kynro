import { implementers, memberMode, parseRole, ROLE_MODES, roleNameProblem } from "@kynro/protocol";
import type { MemberMode, ModelInfo, RoleInfo, RoleMode, SessionSnapshot, TaskNode, TeamMember, TeamQuestion } from "@kynro/protocol";
import type { ProbeResult } from "@kynro/adapters";
import { agentStatus } from "./navigation.js";
import type { PickerOption, PickerSpec } from "./picker.js";

/** What choosing an option does. The full-screen app carries these out. */
export type GuideAction =
  | { type: "commands"; commands: readonly string[]; keepGoing?: boolean; then?: GuideAction }
  /** Ask for text in the prompt, then carry out the action built from it. */
  | { type: "ask"; title: string; placeholder: string; initial?: string; then: (text: string) => GuideAction }
  /** Ask the next of the Master's questions, or send the answers when there is one for each. */
  | { type: "answer"; questions: readonly TeamQuestion[]; answers: readonly string[] }
  | { type: "pick"; picker: PickerSpec<GuideAction> }
  | { type: "diff"; taskIds: string[] }
  | { type: "team" }
  /** Ask for the agent and model of the next member of a team that is being put together. */
  | { type: "addMember"; team: readonly MemberSpec[] }
  /** Ask for the role of that member. */
  | { type: "memberRole"; team: readonly MemberSpec[]; member: AgentChoice }
  /** Change the model of a member already on the team. */
  | { type: "changeModel"; member: TeamMember }
  | { type: "provider"; provider: string }
  | { type: "setup"; probe: ProbeResult }
  | { type: "recheck" }
  | { type: "inspect"; id: string }
  | { type: "close" };

export interface AgentChoice {
  provider: string;
  model?: string;
}

export interface MemberSpec extends AgentChoice {
  role: string;
  /** Set for roles the user created. */
  roleMode?: RoleMode;
  mode?: MemberMode;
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

const run = (...commands: string[]): GuideAction => ({ type: "commands", commands });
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
    then: (text) => run(text),
  };
}

/** One of the Master's questions, with its recommendation first. */
export function questionPicker(questions: readonly TeamQuestion[], answers: readonly string[] = []): GuidePicker {
  const { question, options } = questions[answers.length]!;
  const left = questions.length - answers.length;
  const answer = (text: string): GuideAction => ({ type: "answer", questions, answers: [...answers, text] });
  const own = (initial?: string): GuideAction => ({
    type: "ask", title: question, placeholder: "Type your answer", ...(initial ? { initial } : {}), then: answer,
  });
  return {
    title: question,
    note: questions.length > 1 ? `Question ${answers.length + 1} of ${questions.length}` : "The Master needs this to start",
    escLabel: answers.length > 0 ? "back" : "later",
    onType: own,
    options: [
      ...options.map(({ label, description }, i) => ({
        label,
        description: [i === 0 ? "Recommended" : "", description].filter(Boolean).join(" · "),
        value: answer(label),
      })),
      { label: "Type my own answer", value: own() },
      ...(left > 1
        ? [{
            label: "Use the recommended answers",
            description: `For all ${left} questions that are left`,
            value: {
              type: "answer" as const, questions, answers: questions.map((q, i) => answers[i] ?? q.options[0]!.label),
            },
          }]
        : []),
    ],
  };
}

function changePlanAsk(goal: string | null): Extract<GuideAction, { type: "ask" }> {
  if (!goal) return goalAsk();
  return {
    type: "ask",
    title: "What should change in the plan?",
    placeholder: "For example: merge the last two tasks, and handle empty input",
    then: (text) => run(`/plan --auto ${goal}\nChanges requested to the previous plan: ${text}`),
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
    then: (text) => run(
      `/chat ${task.ownerInstanceId} Feedback on task ${task.id}: ${text}`,
      `/run ${task.id}`,
    ),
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
                  value: { type: "commands", commands: [`/run ${task.id}`] } as const,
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
    const start: PickerOption<GuideAction> = unowned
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
              then: (text) => run(`/run ${bare.id} ${text}`),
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
          start,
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
  return p.capabilities.tier === "experimental" && !snap.allowExperimental
    ? "experimental · /settings allow-experimental on"
    : null;
}

const canPlan = (p: Pick<ProbeResult, "capabilities">) => p.capabilities.canReadProject !== false;
const cannotPlan = (provider: string) => `${provider} cannot read the project, so it cannot plan`;
const agentName = ({ provider, model }: AgentChoice) => `${provider}/${model ?? "default"}`;

interface TeamTemplate {
  label: string;
  description: string;
  members: readonly MemberSpec[];
}

/** Ready-made teams. The first one is the recommended team. */
function teamTemplates(probes: readonly ProbeResult[], snap: SessionSnapshot): TeamTemplate[] {
  const usable = usableAgents(probes, snap);
  const first = usable[0]?.provider;
  if (!first) return [];
  // A second provider reviews when there is one: it is less likely to share the author's blind spots.
  const other = usable[1]?.provider ?? first;
  const reader = usable.find(canPlan)?.provider;
  // Without a planner, the Master plans.
  const planner = reader ? [{ provider: reader, role: "planner" }] : [];
  const implementer = { provider: first, role: "implementer" };
  const reviewer = { provider: other, role: "reviewer" };
  const template = (label: string, note: string, members: MemberSpec[]): TeamTemplate => ({
    label, members, description: `${members.map((m) => m.role).join(" + ")}${note && ` · ${note}`}`,
  });
  return [
    template("General development", "", [...planner, implementer, reviewer]),
    template("UI & frontend", "", [...planner, { provider: other, role: "designer" }, implementer, reviewer]),
    template("Parallel development", "higher usage", [
      ...planner, implementer, { provider: other, role: "implementer" }, reviewer,
    ]),
    template("Small changes", "they review each other", [
      { provider: first, role: "lead" }, { provider: other, role: "general" },
    ]),
  ];
}

/** Agents that can join a team, the Master's first. */
function usableAgents(probes: readonly ProbeResult[], snap: SessionSnapshot): ProbeResult[] {
  const isMaster = (p: ProbeResult) => Number(p.provider === snap.masterProvider);
  return probes.filter((p) => !teamBlocker(p, snap)).sort((a, b) => isMaster(b) - isMaster(a));
}

/** Asks for the agent and model of the next member. From the second member on, the team can start instead. */
export function addMemberPicker(
  team: readonly MemberSpec[],
  probes: readonly ProbeResult[],
  snap: SessionSnapshot,
  models: ReadonlyMap<string, readonly ModelInfo[]> = new Map(),
): GuidePicker {
  const usable = usableAgents(probes, snap);
  const [recommended, ...templates] = teamTemplates(probes, snap);
  const start = ({ members }: TeamTemplate): GuideAction => ({ type: "commands", commands: [devCommand(members)] });
  const choose = (label: string, description: string, member: AgentChoice): PickerOption<GuideAction> => ({
    label, description, value: { type: "memberRole", team, member },
  });
  const first: Array<PickerOption<GuideAction>> = [];
  const ready = implementers(team).length > 0;
  if (!recommended) {
    first.push({ label: "Connect an agent", description: "No agent can join a team yet", value: { type: "recheck" } });
  } else if (team.length === 0) {
    first.push(
      { label: "Recommended team", description: recommended.description, value: start(recommended) },
      {
        label: "Other templates",
        description: templates.map((t) => t.label).join(", "),
        value: {
          type: "pick",
          picker: {
            title: "Which team fits the work?",
            note: "The team starts with default models. Change them any time with /team.",
            escLabel: "back",
            options: templates.map((t) => ({ label: t.label, description: t.description, value: start(t) })),
          },
        },
      },
    );
  } else {
    first.push({
      label: `Start with ${plural(team.length, "member")}`,
      description: "Add nobody else",
      value: { type: "commands", commands: [devCommand(team)] },
      ...(ready ? {} : { disabled: "nobody writes code yet, so add an implementer" }),
    });
  }
  return {
    title: `Member ${team.length + 1}: which agent and model?`,
    ...(team.length > 0 ? { note: `So far: ${team.map((m) => `${roleName(m)} (${agentName(m)})`).join(" + ")}` } : {}),
    filter: true,
    escLabel: team.length > 0 ? "back" : "cancel",
    initial: team.length > 0 && !ready ? 1 : 0,
    options: [
      ...first,
      ...usable.flatMap(({ provider }) => {
        const offered = models.get(provider) ?? [];
        return [
          choose(
            `${provider} · Default`,
            offered.find((m) => m.isDefault)?.name ?? `Whatever ${provider} is set to use`,
            { provider },
          ),
          ...offered.map((m) =>
            choose(`${provider} · ${m.name}`, [m.id, m.description].filter(Boolean).join(" · "), { provider, model: m.id }),
          ),
        ];
      }),
      ...probes.filter((p) => teamBlocker(p, snap)).map((p) => ({
        label: p.provider, value: { type: "close" as const }, disabled: teamBlocker(p, snap)!,
      })),
    ],
  };
}

const roleName = (m: Pick<MemberSpec, "role" | "mode">) => (m.mode === "plan" ? `${m.role}, Plan mode` : m.role);

/** What a role created in passing is told to do. The user can refine it later with /role. */
function defaultInstructions(role: string, mode: RoleMode): string {
  const duty = {
    implement: `Do the part of the work that belongs to a ${role}, and leave the rest to the others.`,
    review: `Check every change from the point of view of a ${role}, and ask for changes when something is wrong.`,
    plan: `Plan the work from the point of view of a ${role}.`,
    flexible: `Do the part of the work that belongs to a ${role}, and check the work of others from that point of view.`,
  }[mode];
  return `You are the ${role} of this team. ${duty}`;
}

/** Asks for the role of the next member. Tab switches between the normal mode and Plan mode. */
export function memberRolePicker(
  team: readonly MemberSpec[],
  member: AgentChoice,
  roles: readonly RoleInfo[],
  plans = true,
  mode: MemberMode = "default",
): GuidePicker {
  const planOnly = mode === "plan";
  const next = (role: string, roleMode?: RoleMode): GuideAction => ({
    type: "addMember",
    team: [...team, { ...member, role, ...(roleMode ? { roleMode } : {}), ...(planOnly ? { mode } : {}) }],
  });
  const refuse = (roleMode: RoleMode) =>
    roleMode === "plan" && !plans ? { disabled: cannotPlan(member.provider) } : {};
  const create = (role: string, roleMode: RoleMode): GuideAction => ({
    type: "commands",
    commands: [`/role add ${role} ${roleMode} ${defaultInstructions(role, roleMode)}`],
    then: next(role, roleMode),
  });
  return {
    title: `Member ${team.length + 1}: which role?`,
    note: `${agentName(member)} · ${planOnly ? "Plan mode: only plans, writes no code" : plans ? "Mode: Default" : cannotPlan(member.provider)}`,
    filter: "Type to filter, or to name a role of your own",
    escLabel: "back",
    options: roles.map((r) => ({
      label: r.role,
      description: r.summary,
      value: next(r.role, r.custom ? r.mode : undefined),
      ...refuse(r.mode),
    })),
    create: (text) => {
      const role = text.trim().toLowerCase().replace(/\s+/g, "-");
      if (parseRole(role, roles)) return null;
      const problem = roleNameProblem(role);
      return {
        label: `Create role "${role}"`,
        description: "Saved for later teams too",
        ...(problem ? { disabled: problem } : {}),
        value: planOnly
          ? create(role, "plan")
          : {
              type: "pick",
              picker: {
                title: `How should the ${role} work?`,
                note: "You can change this and add instructions later with /role.",
                escLabel: "back",
                options: ROLE_MODES.map((m) => ({
                  label: m.mode, description: m.summary, value: create(role, m.mode), ...refuse(m.mode),
                })),
              },
            },
      };
    },
    ...(plans
      ? {
          tab: {
            label: planOnly ? "default mode" : "plan mode",
            spec: () => memberRolePicker(team, member, roles, plans, planOnly ? "default" : "plan"),
          },
        }
      : {}),
  };
}

/** Roles the user created, and the way to create one. */
export function rolesPicker(roles: readonly RoleInfo[]): GuidePicker {
  const describe = (mode: string, role?: RoleInfo): GuideAction => ({
    type: "ask",
    title: role ? `What should the ${role.role} do?` : "Name the role, then say what it does",
    placeholder: role ? "" : "security: Look for injection, leaked secrets and unsafe input",
    ...(role?.instructions ? { initial: role.instructions } : {}),
    then: (text) => {
      if (role) return run(`/role add ${role.role} ${mode} ${text}`);
      const [, name = "", instructions = ""] = /^\s*([^\s:：]+)[\s:：]*([\s\S]*)$/.exec(text) ?? [];
      return run(`/role add ${name} ${mode} ${instructions}`);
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
  `/dev ${members
    .map((m) => `${m.provider}${m.model ? `/${m.model}` : ""}:${m.role}${m.mode === "plan" ? ":plan" : ""}`)
    .join(" ")}`;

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

export function changeModelPicker(member: TeamMember, models: readonly ModelInfo[]): GuidePicker {
  return {
    title: `Which model should ${member.instanceId} use?`,
    ...modelOptions(member.provider, models, member.model, (model) => ({
      type: "commands",
      commands: [`/team model ${member.instanceId} ${model ?? "default"}`],
    })),
  };
}

/** Members of the current team, each leading to its model, role and mode. */
export function membersPicker(team: readonly TeamMember[], roles: readonly RoleInfo[]): GuidePicker {
  return {
    title: "Which member do you want to change?",
    escLabel: "close",
    options: [
      ...team.map((m) => ({
        label: m.instanceId,
        description: `${roleName(m)} · ${m.model ?? "default model"}`,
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
                    options: roles.map(({ role, summary, mode }) => ({
                      label: role,
                      description: summary,
                      value: { type: "commands" as const, commands: [`/team role ${m.instanceId} ${role}`] },
                      ...(mode === "plan" && !canPlan(m) ? { disabled: cannotPlan(m.provider) } : {}),
                    })),
                  },
                },
              },
              m.mode === "plan"
                ? {
                    label: "Mode",
                    description: `Plan · switch back to normal work as ${m.role}`,
                    value: { type: "commands" as const, commands: [`/team mode ${m.instanceId} default`] },
                  }
                : {
                    label: "Mode",
                    description: "Default · switch to Plan mode: only plans, writes no code",
                    value: { type: "commands" as const, commands: [`/team mode ${m.instanceId} plan`] },
                    ...(canPlan(m) ? {} : { disabled: cannotPlan(m.provider) }),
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
