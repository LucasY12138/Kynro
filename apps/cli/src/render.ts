import {
  MASTER,
  type ApprovalRecord,
  type MessageReceipt,
  type SessionSnapshot,
  type TaskNode,
  type TeamMember,
  type TeamReport,
  type TurnSummary,
  type UsageReading,
} from "@kynro/protocol";
import type { ProbeResult } from "@kynro/adapters";
import {
  divider,
  drawBox,
  formatDuration,
  columnWidth, padVisibleEnd,
  providerColor,
  wrapVisible,
  style,
} from "./tui/theme.js";
import { COMMANDS } from "./tui/command-menu.js";
import { renderMarkdown } from "./tui/markdown.js";
import type { AgentLiveState } from "./tui/live-view.js";

export interface RenderOptions {
  styled?: boolean;
  /** Width available for styled output; defaults to the terminal's. */
  columns?: number;
}

function widthOf(opts?: RenderOptions): number {
  return opts?.columns ?? (process.stdout.columns || 88);
}

export function renderPrompt(snap: SessionSnapshot | null, styled = false): string {
  const provider = snap?.masterProvider ?? "kynro";
  const teamBadge = snap && snap.team.length > 0 ? ` [${snap.team.length}]` : "";
  if (!styled) return "kynro> ";
  const pCol = providerColor(provider);
  return `${pCol(style.bold(provider))}${style.subtle(teamBadge)} ${style.brand("›")} `;
}

export function renderWelcomeBanner(snap: SessionSnapshot, columns = 88, opts?: RenderOptions): string {
  if (!opts?.styled) {
    return [renderHeader(snap, columns, opts), "Type /help for commands, or enter a coding request."].join("\n");
  }
  const master = snap.masterProvider
    ? `${snap.masterProvider}${snap.masterModel ? `/${snap.masterModel}` : ""}`
    : "none";
  const pCol = providerColor(snap.masterProvider ?? "kynro");
  const modePill =
    snap.mode === "background" ? style.pill("BACKGROUND", "warn") : style.pill("INTERACTIVE", "brand");

  const lines = [
    `${style.muted("Session")}   ${style.text(snap.sessionId)}   ${modePill}   ${style.muted(`epoch ${snap.masterEpoch}`)}`,
    `${style.muted("Master")}    ${pCol(style.bold(master))}   ${style.subtle("│")}   ${style.muted("Budget")} ${style.text(snap.budgetSummary)}`,
    `${style.muted("Workspace")} ${style.subtle(snap.projectRoot)}`,
    "",
    `${style.subtle("Tip:")} ${style.muted("Type a request,")} ${style.accent("/dev codex: planner agy: reviewer")} ${style.muted("to summon a team, or")} ${style.accent("/help")}`,
  ];

  return drawBox(style.brand(style.bold("◆ KYNRO")), lines, {
    columns,
    rightTitle: style.subtle("Multi-Agent CLI"),
  });
}

export function renderHeader(snap: SessionSnapshot, columns = 80, opts?: RenderOptions): string {
  const master = snap.masterProvider
    ? `${snap.masterProvider}${snap.masterModel ? `/${snap.masterModel}` : ""}`
    : "none";
  const pendingCount = snap.pendingApprovals.length;

  if (opts?.styled) {
    const pCol = providerColor(snap.masterProvider ?? "kynro");
    const statusPill =
      snap.status === "active"
        ? style.pill("ACTIVE", "success")
        : snap.status === "paused"
          ? style.pill("PAUSED", "warn")
          : style.pill(snap.status.toUpperCase(), "error");
    const lines = [
      `${style.muted("Session:")} ${style.text(snap.sessionId)}   ${style.muted("Master:")} ${pCol(style.bold(master))} ${style.subtle(`(epoch ${snap.masterEpoch})`)}`,
      `${style.muted("Mode:")} ${style.text(snap.mode)}   ${style.muted("Budget:")} ${style.text(snap.budgetSummary)}   ${style.muted("Approvals:")} ${pendingCount > 0 ? style.warn(String(pendingCount)) : style.subtle("0")}`,
    ];
    return drawBox(style.brand(style.bold("Kynro Status")), lines, {
      columns,
      rightTitle: statusPill,
    });
  }

  if (columns < 72) {
    return [
      `=== Kynro Session ${snap.sessionId} ===`,
      `Master: ${master} (epoch ${snap.masterEpoch})`,
      `Mode: ${snap.mode} | Status: ${snap.status}`,
      `Budget: ${snap.budgetSummary}`,
      `Pending approvals: ${pendingCount}`,
    ].join("\n");
  }

  return [
    `[Kynro] Session: ${snap.sessionId} | Master: ${master} (epoch ${snap.masterEpoch}) | Mode: ${snap.mode}`,
    `        Budget: ${snap.budgetSummary} | Pending approvals: ${pendingCount} | Status: ${snap.status}`,
  ].join("\n");
}

export function renderHelp(opts?: RenderOptions): string {
  if (opts?.styled) {
    const narrow = widthOf(opts) < 84;
    const sections = [...new Set(COMMANDS.map((c) => c.section))].flatMap((section, i) => [
      ...(i > 0 ? [""] : []),
      style.bold(section),
      ...COMMANDS.filter((c) => c.section === section).map(
        (c) => {
          const usage = style.accent(c.name + (c.args ? " " + c.args : ""));
          return narrow ? `${usage}\n  ${c.description}` : `  ${padVisibleEnd(usage, 34)} ${style.muted(c.description)}`;
        },
      ),
    ]);
    sections.push("", style.bold("Startup options"), "  kynro --monitors       Separate team monitors", "  kynro --no-alt-screen  Inline mode");
    return drawBox(style.brand(style.bold("Kynro Commands")), sections, {
      columns: widthOf(opts),
      rightTitle: style.subtle("Tab to autocomplete"),
      wrap: true,
    });
  }

  return [
    "Kynro Commands (Single-Agent, Multi-Agent Team, Cross-Review & Background Mode)",
    "",
    "  kynro [--monitors] [--no-alt-screen]  Start chat, optionally open separate team monitors",
    "  /help                             Show this help",
    "  /doctor                           Diagnose native CLIs, versions, logins, and capabilities",
    "  /connect [provider]               Show official login instructions and re-check status",
    "  /model [provider[/model]]         Show capabilities or switch active Master (preflight checked)",
    "  /dev [provider[/model][:role[:plan]] ...] Start a team; :plan puts a member in Plan mode",
    "  /dev --init-git                   Set up Git with an empty first commit, which teams need",
    "  /agents                           List active team members, instance IDs, roles, and worktrees",
    "  /team model <instanceId> <model>  Update a member's model (or 'default')",
    "  /team role <instanceId> <role>    Update a member's role (planner/implementer/reviewer/...)",
    "  /team mode <instanceId> <mode>    Set a member to plan (only plans, never edits) or default",
    "  /role                             List roles",
    "  /role add <name> <mode> <text>    Create a role; modes are implement, review, plan and flexible",
    "  /role remove <name>               Remove a role you created",
    "  /solo <message>                   Ask the Master directly while a team exists",
    "  /plan [login|custom...]           Create and validate an acyclic task DAG",
    "  /plan --auto <goal>               Write a plan directly, without the Master",
    "  /plan --show                      Show the full plan with every task's specification",
    "  /plan --discard                   Drop every task that is not verified",
    "  /run --all                        Run, review and apply everything that is planned, then report",
    "  /run --ready                      Run ready tasks in parallel across team members",
    "  /assign <taskId> <instanceId>     Assign task and reserve file leases",
    "  /tasks                            Show task DAG, dependencies, owners, status, and evidence",
    "  /chat <instanceId> <message>      Send policy-checked message via durable outbox",
    "  /broadcast <message>              Send per-recipient tracked broadcast to the team",
    "  /discuss <topic>                  Run bounded multi-agent discussion with loop detection",
    "  /run <taskId> [paths...]          Implement a ready task in isolation and run Node tests",
    "  /review <taskId> <reviewerId>     Run independent cross-review verification",
    "  /background [minutes] --confirm   Opt into background mode with persisted TTL & budget consent",
    "  /status                           Show current session state, epoch, team, and pending approvals",
    "  /usage                            Show latest provider quota/usage (explicitly marks Unknown)",
    "  /resume [sessionId]               List saved sessions or resume a specific session",
    "  /approvals                        List pending actions for review",
    "  /approve <id>                     Approve and execute a pending action (single-use)",
    "  /deny <id> [reason]               Deny a pending action",
    "  /stop                             Cancel active turn and stop session cleanly",
    "  /settings [args...]               View or update policy settings (forbid-extra-cost, allow-experimental, confirm-plan)",
    "  /quit                             Detach and exit CLI",
    "",
    "Or just type what you need. With a team, the Master asks what it must know, and the team plans, builds,",
    "tests and reviews it. /settings confirm-plan on lets you check each plan first.",
  ].join("\n");
}

export function renderTeam(
  members: readonly TeamMember[],
  opts?: RenderOptions & { liveStates?: readonly AgentLiveState[] },
): string {
  if (members.length === 0) {
    return opts?.styled
      ? style.muted("No active team members. Run ") + style.accent("/dev codex: planner agy: reviewer") + style.muted(" to start a team.")
      : "Team: no active members. Run /dev to start a team.";
  }

  if (opts?.styled) {
    const liveMap = new Map((opts.liveStates ?? []).map((s) => [s.instanceId, s]));
    const roleOf = (m: TeamMember) => (m.mode === "plan" ? `${m.role} · plan mode` : m.role);
    const roleWidth = columnWidth(members.map(roleOf)) + 2;
    const modelWidth = columnWidth(members.map((m) => m.model ?? "default model"));
    const rows = members.map((m) => {
      const live = liveMap.get(m.instanceId);
      const effStatus = live?.status ?? (m.status === "busy" ? "working" : m.status === "ready" ? "ready" : "failed");
      const icon =
        effStatus === "working"
          ? style.warn("●")
          : effStatus === "done"
            ? style.success("✓")
            : effStatus === "failed"
              ? style.error("✗")
              : style.accent("○");
      const id = padVisibleEnd(providerColor(m.provider)(style.bold(m.instanceId)), 11);
      const role = padVisibleEnd(style.brand(`[${roleOf(m)}]`), roleWidth);
      const statusLabel =
        effStatus === "working"
          ? style.warn(`working${live?.detail ? ` · ${live.detail}` : ""}`)
          : effStatus === "done"
            ? style.success(`done${live?.durationMs ? ` (${formatDuration(live.durationMs)})` : ""}`)
            : effStatus === "failed"
              ? style.error(`failed${live?.error ? ` · ${live.error}` : ""}`)
              : style.muted("ready");
      const wt = m.worktreePath ? style.subtle(`  wt:${m.worktreePath.split("/").slice(-1)[0]}`) : "";
      if (widthOf(opts) < 76) return `${icon} ${id} ${role} ${statusLabel}\n  ${m.model ?? "default model"}`;
      return `${icon} ${id} ${role} ${padVisibleEnd(style.muted(m.model ?? "default model"), modelWidth)}  ${statusLabel}${wt}`;
    });
    return drawBox(style.brand(style.bold("Active Dev Team")), rows, {
      columns: widthOf(opts),
      rightTitle: style.muted(`${members.length} agent${members.length === 1 ? "" : "s"}`),
      wrap: true,
    });
  }

  const lines = ["Active Team Members:"];
  for (const m of members) {
    lines.push(
      `- ${m.instanceId} | provider=${m.provider} | role=${m.role} | model=${m.model ?? "default"} | status=${m.status} | worktree=${m.worktreePath ?? "none"}`,
    );
  }
  return lines.join("\n");
}

/** The team's report as Markdown: the Master's words first, then the facts Kynro recorded. */
export function reportMarkdown(report: TeamReport): string {
  const open = report.tasks.filter((t) => t.problem);
  const list = (items: readonly string[]) => items.map((item) => `- ${item}`).join("\n");
  const code = (items: readonly string[]) => items.map((item) => `\`${item}\``).join(", ");
  const reviewed = [...new Set(report.tasks.flatMap((t) => t.reviewer ?? []))]
    .map((id) => (id === MASTER ? "the Master (Kynro)" : id));
  const facts = [
    ...(report.files.length > 0 ? [`**Files:** ${code(report.files)}`] : []),
    ...(report.packages.length > 0 ? [`**Packages:** ${code(report.packages)}`] : []),
    ...(report.tests && report.files.length > 0 ? [`**Tests:** \`${report.tests}\` passed`] : []),
    ...(reviewed.length > 0 ? [`**Reviewed by:** ${reviewed.join(", ")}`] : []),
  ];
  return [
    report.summary,
    report.howToRun && `### How to run it\n\n${report.howToRun}`,
    facts.length > 0 && list(facts),
    report.assumptions.length > 0 && `### Decided without asking\n\n${list(report.assumptions)}`,
    open.length > 0 && `### Not finished\n\n${list(open.map((t) => `**${t.id}** (${t.title}): ${t.problem}`))}`,
    report.remarks && `### Still open after the final review\n\n${report.remarks}`,
    report.files.length > 0 && "The changes are in your files, not committed.",
  ].filter(Boolean).join("\n\n");
}

export function renderTasks(tasks: readonly TaskNode[], opts?: RenderOptions): string {
  if (tasks.length === 0) {
    return opts?.styled
      ? style.muted("No tasks planned yet. Run ") + style.accent("/plan --auto <goal>") + style.muted(" or ") + style.accent("/plan login")
      : "Tasks: none planned. Run /plan to create a task DAG.";
  }

  if (opts?.styled) {
    const rows = tasks.map((t) => {
      const badge =
        t.status === "verified"
          ? style.success("✓ VERIFIED")
          : t.status === "running"
            ? style.warn("● RUNNING ")
            : t.status === "reported" || t.status === "in_review"
              ? style.accent("◔ REVIEW  ")
              : t.status === "failed"
                ? style.error("✗ FAILED  ")
                : style.subtle("○ PENDING ");
      const owner = t.ownerInstanceId
        ? providerColor(t.ownerInstanceId.split("#")[0] ?? "")(t.ownerInstanceId)
        : style.subtle("unassigned");
      const deps = t.dependsOn.length > 0 ? style.subtle(` deps:[${t.dependsOn.join(",")}]`) : "";
      const ev = t.evidence
        ? t.evidence.testsPassed
          ? style.success(" tests:PASS")
          : style.error(" tests:FAIL")
        : "";
      if (widthOf(opts) < 76) return `${badge}  ${style.bold(t.id)} · ${owner}\n  ${t.title}${ev}`;
      return `${badge}  ${padVisibleEnd(style.bold(t.id), 14)} ${owner}  ${style.text(t.title)}${deps}${ev}`;
    });
    const done = tasks.filter((t) => t.status === "verified").length;
    return drawBox(style.brand(style.bold("Task Graph")), rows, {
      columns: widthOf(opts),
      rightTitle: style.muted(`${done}/${tasks.length} verified`),
      wrap: true,
    });
  }

  const lines = ["Task Graph:"];
  for (const t of tasks) {
    const deps = t.dependsOn.length > 0 ? t.dependsOn.join(",") : "none";
    const ev = t.evidence
      ? `tests=${t.evidence.testsPassed ? "PASS" : "FAIL"} diff=${t.evidence.diffHash.slice(0, 8)}`
      : "no-evidence";
    lines.push(
      `- [${t.status.toUpperCase()}] ${t.id}: ${t.title} | owner=${t.ownerInstanceId ?? "unassigned"} | deps=[${deps}] | paths=[${t.claimedPaths.join(",")}] | ${ev}`,
    );
  }
  return lines.join("\n");
}

/** The planner's overview followed by every task in full, as Markdown. */
export function planMarkdown(overview: string, tasks: readonly TaskNode[]): string {
  return [
    ...(overview ? [overview, ""] : []),
    "# Tasks",
    ...tasks.flatMap((t) => [
      "",
      `## ${t.id}: ${t.title}`,
      `- Status: ${t.status}`,
      `- Owner: ${t.ownerInstanceId ?? "unassigned"}`,
      `- Files: ${t.claimedPaths.join(", ") || "none named"}`,
      ...(t.dependsOn.length > 0 ? [`- After: ${t.dependsOn.join(", ")}`] : []),
      ...(t.description ? ["", t.description] : []),
    ]),
  ].join("\n");
}

export function renderDiff(diff: string): string {
  return diff
    .trimEnd()
    .split("\n")
    .map((l) =>
      /^(diff |index |--- |\+\+\+ )/.test(l)
        ? style.bold(l)
        : l.startsWith("@@")
          ? style.accent(l)
          : l.startsWith("+")
            ? style.success(l)
            : l.startsWith("-")
              ? style.error(l)
              : l,
    )
    .join("\n");
}

export function renderReceipts(receipts: readonly MessageReceipt[]): string {
  return receipts.map((r) => `${r.receiver}:${r.status}`).join(", ");
}

export function renderDoctor(probes: readonly ProbeResult[], columns = 80, opts?: RenderOptions): string {
  if (opts?.styled) {
    const rows: string[] = [];
    for (const p of probes) {
      const pill = p.available && p.loginStatus !== "unauthenticated"
        ? p.capabilities.tier === "experimental"
          ? style.pill("EXPERIMENTAL", "warn")
          : style.pill("READY", "success")
        : !p.binaryFound ? style.pill("MISSING", "error")
          : p.loginStatus === "unauthenticated" ? style.pill("SIGN IN", "warn") : style.pill("CHECK FAILED", "error");
      const version = p.version ?? "not found";
      const usageStr = p.usage.source === "unknown" ? style.subtle("Unknown") : style.text(p.usage.summary);
      rows.push(
        `${padVisibleEnd(providerColor(p.provider)(style.bold(p.provider)), 9)} ${pill}  ${style.muted(`v${version}`)}  ${style.subtle("│")}  ${style.muted("quota:")} ${usageStr}`,
      );
      rows.push(
        `  ${style.subtle(`login=${p.loginStatus}  lead=${p.capabilities.canLead}  edit=${p.capabilities.canEditFiles}  resume=${p.capabilities.canResumeSession}`)}`,
      );
      for (const issue of p.issues) {
        rows.push(`  ${style.warn("!")} ${style.muted(issue)}`);
      }
      if (!p.available || p.loginStatus === "unauthenticated") {
        rows.push(`  ${style.accent("→")} ${style.text(p.connectHint)}`);
      }
    }
    return drawBox(style.brand(style.bold("Provider Diagnostics")), rows, {
      columns,
      rightTitle: style.subtle("/doctor"),
      wrap: true,
    });
  }

  const lines: string[] = ["Provider Diagnostics (/doctor):"];
  for (const p of probes) {
    const badge = p.available
      ? p.capabilities.tier === "experimental"
        ? "[EXPERIMENTAL]"
        : "[OK]"
      : p.binaryFound
        ? "[AUTH_REQUIRED]"
        : "[MISSING]";
    const version = p.version ?? "not found";
    const usageStr = p.usage.source === "unknown" ? "Unknown" : p.usage.summary;

    if (columns < 72) {
      lines.push(`- ${p.provider} ${badge}`);
      lines.push(`  Version: ${version} | Tier: ${p.capabilities.tier}`);
      lines.push(`  Login: ${p.loginStatus} (${p.loginDetails})`);
      lines.push(`  Usage: ${usageStr}`);
      lines.push(
        `  Capabilities: lead=${p.capabilities.canLead}, edit=${p.capabilities.canEditFiles}, resume=${p.capabilities.canResumeSession}, highRiskDisabled=${p.capabilities.highRiskDisabled}`,
      );
    } else {
      lines.push(
        `- ${p.provider.padEnd(8)} ${badge.padEnd(15)} ver=${version.padEnd(9)} tier=${p.capabilities.tier.padEnd(12)} login=${p.loginStatus} | usage=${usageStr}`,
      );
      lines.push(
        `           lead=${p.capabilities.canLead} edit=${p.capabilities.canEditFiles} run=${p.capabilities.canRunCommands} resume=${p.capabilities.canResumeSession} highRiskDisabled=${p.capabilities.highRiskDisabled}`,
      );
    }
    for (const issue of p.issues) {
      lines.push(`  [NOTE] ${issue}`);
    }
    if (!p.available) {
      lines.push(`  [FIX]  ${p.connectHint}`);
    }
  }
  return lines.join("\n");
}

export function renderUsage(readings: readonly UsageReading[], opts?: RenderOptions): string {
  if (readings.length === 0) return "Usage: no provider readings recorded yet.";
  if (opts?.styled) {
    const tone = (left: number) => (left > 30 ? style.success : left > 10 ? style.warn : style.error);
    const rows = readings.flatMap((r) => {
      const name = padVisibleEnd(providerColor(r.provider)(style.bold(r.provider)), 10);
      const pct =
        r.remainingPercent === null
          ? style.subtle("Unknown")
          : tone(r.remainingPercent)(`${r.remainingPercent}% remaining`);
      return [
        `${name} ${pct}  ${style.subtle(`(${r.source})`)}`,
        ...(r.windows ?? []).map((w) => {
          const limit = padVisibleEnd(w.kind === "weekly" ? "weekly" : "5-hour", 7);
          const left = padVisibleEnd(tone(w.remainingPercent)(`${w.remainingPercent}% left`), 9);
          const reset = w.resetsAt ? `resets ${new Date(w.resetsAt).toLocaleString()}` : "";
          return `  ${style.muted(limit)} ${left}  ${style.subtle([w.group, reset].filter(Boolean).join(" · "))}`;
        }),
      ];
    });
    return drawBox(style.brand(style.bold("Provider Usage & Quota")), rows, {
      columns: widthOf(opts),
    });
  }
  const lines = ["Provider Usage & Quota:"];
  for (const r of readings) {
    const pct = r.remainingPercent === null ? "Unknown" : `${r.remainingPercent}% remaining`;
    lines.push(
      `- ${r.provider}: ${pct} | source=${r.source} | overageRisk=${r.overageRisk} | reportedAt=${r.reportedAt}`,
    );
    if (r.summary && r.summary !== "Unknown") {
      lines.push(`  Detail: ${r.summary}`);
    }
  }
  return lines.join("\n");
}

export function renderApprovalCard(a: ApprovalRecord, opts?: RenderOptions & { interactive?: boolean }): string {
  if (opts?.styled) {
    const command = [a.command, ...a.args].join(" ").replace(/\n/g, "⏎");
    const lines = [
      `${style.muted("Requester")}  ${style.bold(a.actorId)} · ${a.actionKind.replaceAll("_", " ")}`,
      `${style.muted("Action")}     ${style.bold(command)}`,
      `${style.muted("Directory")}  ${a.cwd}`,
      `${style.muted("Scope")}      ${a.scopeSummary}`,
      `${style.muted("If denied")}  ${a.denialConsequence}`,
      `${style.muted("Expires")}    ${a.expiresAt}`,
      ...(opts.interactive ? [] : [
        `${style.success(`/approve ${a.id}`)}   or   ${style.error(`/deny ${a.id} <reason>`)}`,
      ]),
    ];
    return drawBox(style.warn(style.bold("⚠ Approval Required")), lines, {
      columns: widthOf(opts),
      borderTone: style.warn,
      // The user decides on this text, so nothing may be cut off.
      wrap: true,
    });
  }

  return [
    `[APPROVAL REQUIRED] ID: ${a.id}`,
    `  Requester:   ${a.actorId} (epoch ${a.masterEpoch})`,
    `  Action:      ${a.actionKind} -> ${[a.command, ...a.args].join(" ")}`,
    `  Directory:   ${a.cwd}`,
    `  Scope:       ${a.scopeSummary}`,
    `  If denied:   ${a.denialConsequence}`,
    `  Expires at:  ${a.expiresAt}`,
    `  Decide with: /approve ${a.id}  OR  /deny ${a.id} <reason>`,
  ].join("\n");
}

export function renderTurnSummary(summary: TurnSummary, opts?: RenderOptions): string {
  if (opts?.styled) {
    const lines: string[] = [];
    if (summary.responseText) lines.push(...renderMarkdown(summary.responseText, widthOf(opts)), "");
    return [...lines, renderTurnFooter(summary, opts)].join("\n");
  }
  return renderPlainTurnSummary(summary);
}

/** Outcome of a turn without the response text: status, changes, tests and approvals. */
export function renderTurnFooter(summary: TurnSummary, opts?: RenderOptions): string {
    const pCol = providerColor(summary.masterProvider);
    const pill =
      summary.status === "completed"
        ? style.pill("DONE", "success")
        : summary.status === "waiting_approval"
          ? style.pill("WAITING APPROVAL", "warn")
          : summary.status === "cancelled"
            ? style.pill("CANCELLED", "muted")
            : style.pill("FAILED", "error");

    const lines: string[] = [];
    if (summary.failoverNotice) {
      lines.push(`${style.warn("⚡ Failover:")} ${style.text(summary.failoverNotice)}`);
      lines.push("");
    }

    const meta = [
      pill,
      pCol(style.bold(summary.masterProvider)),
      ...(summary.appliedChanges.length ? [style.success(`${summary.appliedChanges.length} applied`)] : []),
      ...(summary.testsRun.length ? [`${summary.testsRun.filter((t) => t.passed).length}/${summary.testsRun.length} checks passed`] : []),
      style.subtle(formatDuration(summary.durationMs)),
    ].join("  ");
    lines.push(divider("", widthOf(opts)));
    lines.push(meta);

    if (summary.appliedChanges.length > 0) {
      lines.push(`  ${style.success("✎ Applied:")}   ${style.text(summary.appliedChanges.join(", "))}`);
    }
    if (summary.unappliedChanges.length > 0) {
      lines.push(`  ${style.warn("○ Unapplied:")} ${style.muted(summary.unappliedChanges.join(", "))}`);
    }
    if (summary.failedActions.length > 0) {
      lines.push(`  ${style.error("✗ Failed:")}    ${style.error(summary.failedActions.join("; "))}`);
    }
    if (summary.pendingApprovals.length > 0) {
      lines.push(style.warn(`  ⚠ ${summary.pendingApprovals.length} pending · /approvals to review`));
    }
    if (summary.testsRun.length > 0) {
      for (const t of summary.testsRun) {
        const icon = t.passed ? style.success("✓ PASS") : style.error(`✗ FAIL (exit=${t.exitCode})`);
        lines.push(`  ${icon}  ${style.muted(t.command)}`);
      }
    }
    return lines.flatMap((line) => wrapVisible(line, widthOf(opts))).join("\n");
}

function renderPlainTurnSummary(summary: TurnSummary): string {
  const statusTag =
    summary.status === "completed"
      ? "[DONE]"
      : summary.status === "waiting_approval"
        ? "[WAITING_APPROVAL]"
        : summary.status === "cancelled"
          ? "[CANCELLED]"
          : "[FAILED]";

  const lines: string[] = [];
  if (summary.failoverNotice) lines.push(summary.failoverNotice);
  if (summary.responseText) {
    lines.push(summary.responseText);
    lines.push("");
  }
  lines.push(
    `${statusTag} Turn ${summary.turnId} (${summary.masterProvider}, epoch ${summary.masterEpoch}, ${summary.durationMs}ms)`,
  );
  lines.push(
    `  Applied:   ${summary.appliedChanges.length > 0 ? summary.appliedChanges.join(", ") : "none"}`,
  );
  lines.push(
    `  Unapplied: ${summary.unappliedChanges.length > 0 ? summary.unappliedChanges.join(", ") : "none"}`,
  );
  lines.push(
    `  Failed:    ${summary.failedActions.length > 0 ? summary.failedActions.join("; ") : "none"}`,
  );
  lines.push(
    `  Pending:   ${summary.pendingApprovals.length > 0 ? summary.pendingApprovals.join(", ") : "none"}`,
  );
  if (summary.testsRun.length > 0) {
    lines.push("  Tests:");
    for (const t of summary.testsRun) {
      lines.push(`    - [${t.passed ? "PASS" : "FAIL"} exit=${t.exitCode}] ${t.command}`);
    }
  }
  return lines.join("\n");
}

export function renderSessionsList(sessions: readonly SessionSnapshot[], opts?: RenderOptions): string {
  if (sessions.length === 0) return "No saved sessions found.";
  if (opts?.styled) {
    const rows = sessions.map((s) => {
      const pCol = providerColor(s.masterProvider ?? "kynro");
      return `${style.accent("•")} ${padVisibleEnd(style.bold(s.sessionId), 15)} ${padVisibleEnd(pCol(s.masterProvider ?? "none"), 9)} ${style.subtle(`epoch ${s.masterEpoch}`)}  ${style.muted(s.status)}  ${style.subtle(s.updatedAt)}`;
    });
    return drawBox(style.brand(style.bold("Saved Sessions")), rows, {
      columns: widthOf(opts),
    });
  }
  const lines = ["Saved Sessions:"];
  for (const s of sessions) {
    lines.push(
      `- ${s.sessionId} | master=${s.masterProvider ?? "none"} (epoch ${s.masterEpoch}) | status=${s.status} | updated=${s.updatedAt}`,
    );
  }
  return lines.join("\n");
}
