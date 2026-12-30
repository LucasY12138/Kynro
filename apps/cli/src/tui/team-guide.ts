import type { ModelInfo, SessionSnapshot, TaskNode, TeamMember } from "@kynro/protocol";
import type { ProbeResult } from "@kynro/adapters";
import type { PickerOption, PickerSpec } from "./picker.js";

/** What choosing an option does. The full-screen app carries these out. */
export type GuideAction =
  | { type: "commands"; commands: readonly string[]; keepGoing?: boolean }
  /** Ask for text in the prompt, then run the commands built from it. */
  | { type: "ask"; title: string; placeholder: string; initial?: string; commands: (text: string) => string[] }
  | { type: "pick"; picker: PickerSpec<GuideAction> }
  | { type: "details" }
  | { type: "diff"; taskIds: string[] }
  /** Send the latest review comments to the author and run the task again. */
  | { type: "rework"; taskId: string }
  | { type: "team" }
  /** Ask for the model of `members[index]`, then of the next one, then start the team. */
  | { type: "memberModels"; members: readonly MemberSpec[]; index: number }
  /** Change the model of a member already on the team. */
  | { type: "changeModel"; member: TeamMember }
  | { type: "provider"; provider: string }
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

/** Best reviewer for a task: never the author, another provider when possible, then whoever has the least to do. */
export function pickReviewer(
  task: TaskNode,
  team: readonly TeamMember[],
  load: ReadonlyMap<string, number> = new Map(),
): TeamMember | undefined {
  const author = task.evidence?.reportedBy ?? task.ownerInstanceId;
  const provider = team.find((m) => m.instanceId === author)?.provider;
  const cost = (m: TeamMember) => (m.provider === provider ? 1000 : 0) + (load.get(m.instanceId) ?? 0);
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
    title: goal ? "Edit the goal" : "What should the team build?",
    placeholder: "Name the files, functions and tests you expect; the lead splits it into tasks",
    ...(goal ? { initial: goal } : {}),
    commands: (text) => [`/plan --auto ${text}`],
  };
}

function changePlanAsk(goal: string | null): Extract<GuideAction, { type: "ask" }> {
  if (!goal) return goalAsk();
  return {
    type: "ask",
    title: "What should change in the plan?",
    placeholder: "For example: merge the last two tasks, and give the tests to agy#1",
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
  return memberPicker(task, team.filter((m) => m.instanceId !== author), `Who should review ${task.id}?`, "/review");
}

export function assigneePicker(task: TaskNode, team: readonly TeamMember[]): GuidePicker {
  return memberPicker(task, team, `Who should do ${task.id}?`, "/assign");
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
    return { hint: "describe a goal for the team", command: "/plan --auto <goal>", picker: null };
  }
  const verified = new Set(tasks.filter((t) => t.status === "verified").map((t) => t.id));
  const reported = tasks.filter((t) => t.status === "reported");
  const returned = tasks.filter((t) => t.status === "in_review");
  const failed = tasks.filter((t) => t.status === "failed" || t.status === "paused");
  const ready = tasks.filter(
    (t) => (t.status === "pending" || t.status === "queued") && t.dependsOn.every((d) => verified.has(d)),
  );

  const details: PickerOption<GuideAction> = {
    label: "View full details",
    description: "Every task with its owner, files and dependencies",
    value: { type: "details" },
  };
  const change: PickerOption<GuideAction> = {
    label: "Change the plan",
    description: "Say what to change; the lead plans again",
    value: changePlanAsk(goal),
  };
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
          details,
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
        note: "Your project is unchanged so far. Approved changes are written to your files.",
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
        note: canRework ? "Nothing was applied." : "Nothing was applied, and its reviews are used up. Plan it again.",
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
        note: "The reason is in the output above. Nothing was applied.",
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
          ...(team.length > 1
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
        note: "Agents work in separate copies. Your files change only after a review.",
        options: [
          run,
          details,
          change,
          ...(team.length > 1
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
  if (!p.available) return p.binaryFound ? "not signed in" : "not installed";
  if (!snap.allowedProviders.includes(p.provider)) return "not allowed in this project";
  return p.capabilities.tier === "experimental" ? "experimental; cannot join teams yet" : null;
}

export function teamPicker(probes: readonly ProbeResult[], snap: SessionSnapshot): GuidePicker {
  const master = snap.masterProvider ?? "";
  const usable = probes.filter((p) => !teamBlocker(p, snap)).map((p) => p.provider);
  const others = usable.filter((p) => p !== master);
  const blocked = probes.filter((p) => teamBlocker(p, snap)).map((p) => `${p.provider}: ${teamBlocker(p, snap)}`);
  const team = (label: string, description: string, ...members: MemberSpec[]): PickerOption<GuideAction> => ({
    label,
    description,
    value: { type: "pick", picker: teamModelsPicker(members) },
  });
  const lead = { provider: master, role: "lead" };
  const options: Array<PickerOption<GuideAction>> = [];
  // Planning needs the Master on the team, so it always leads.
  if (usable.includes(master)) {
    for (const other of others) {
      options.push(
        team(`${master} + ${other}`, "Both write, and review each other", lead, { provider: other, role: "general" }),
        team(
          `${master} ×2 + ${other}`,
          "More in parallel; uses more quota",
          lead,
          { provider: master, role: "general" },
          { provider: other, role: "general" },
        ),
      );
    }
    options.push(team(`${master} ×2`, "One provider; both share its limits", lead, { provider: master, role: "general" }));
  } else {
    for (const other of others) {
      options.push({
        label: `Switch to ${other} first`,
        description: `The Master (${master || "none"}) cannot join a team`,
        value: { type: "commands", commands: [`/model ${other}`] },
      });
    }
  }
  options.push({
    label: "Custom team",
    description: "Choose the agents and roles yourself",
    value: {
      type: "ask",
      title: "Team members as provider:role or provider/model:role",
      placeholder: "Roles: lead planner frontend backend reviewer qa general",
      initial: `${master || "codex"}:lead ${others[0] ?? "agy"}:reviewer`,
      commands: (text) => [`/dev ${text}`],
    },
  });
  return {
    title: "Who should be on the team?",
    ...(blocked.length > 0 ? { note: `Unavailable: ${blocked.join(" · ")}` } : {}),
    options,
    escLabel: "cancel",
  };
}

const devCommand = (members: readonly MemberSpec[]) =>
  `/dev ${members.map((m) => `${m.provider}${m.model ? `/${m.model}` : ""}:${m.role}`).join(" ")}`;

function teamModelsPicker(members: readonly MemberSpec[]): GuidePicker {
  return {
    title: "Which models should the team use?",
    note: "You can change them later with /team",
    escLabel: "back",
    options: [
      {
        label: "Default models",
        description: "Whatever each agent is set to use",
        value: { type: "commands", commands: [devCommand(members)] },
      },
      {
        label: "Choose for each member",
        description: members.map((m) => `${m.provider} (${m.role})`).join(", "),
        value: { type: "memberModels", members, index: 0 },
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

export function memberModelPicker(
  members: readonly MemberSpec[],
  index: number,
  models: readonly ModelInfo[],
): GuidePicker {
  const { provider, role } = members[index]!;
  return {
    title: `Model for ${provider} (${role}), member ${index + 1} of ${members.length}`,
    ...modelOptions(provider, models, undefined, (model) => {
      const chosen = members.map((m, i) => (i === index && model ? { ...m, model } : m));
      return index + 1 < members.length
        ? { type: "memberModels", members: chosen, index: index + 1 }
        : { type: "commands", commands: [devCommand(chosen)] };
    }),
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

const ROLES = ["lead", "planner", "frontend", "backend", "reviewer", "qa", "general"];

/** Members of the current team, each leading to its model and role. */
export function membersPicker(team: readonly TeamMember[]): GuidePicker {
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
                    initial: ROLES.indexOf(m.role),
                    options: ROLES.map((role) => ({
                      label: role,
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
      const disabled = !p.available
        ? `${p.binaryFound ? "not signed in" : "not installed"} · run /connect ${p.provider}`
        : !snap.allowedProviders.includes(p.provider)
          ? `not allowed here · /settings allow-provider ${p.provider}`
          : null;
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
