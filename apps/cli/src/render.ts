import type {
  ApprovalRecord,
  MessageReceipt,
  SessionSnapshot,
  TaskNode,
  TeamMember,
  TurnSummary,
  UsageReading,
} from "@kynro/protocol";
import type { ProbeResult } from "@kynro/adapters";

export function renderHeader(snap: SessionSnapshot, columns = 80): string {
  const master = snap.masterProvider
    ? `${snap.masterProvider}${snap.masterModel ? `/${snap.masterModel}` : ""}`
    : "none";
  const pendingCount = snap.pendingApprovals.length;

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

export function renderHelp(): string {
  return [
    "Kynro Commands (Single-Agent, Multi-Agent Team, Cross-Review & Background Mode)",
    "",
    "  /help                             Show this help",
    "  /doctor                           Diagnose native CLIs, versions, logins, and capabilities",
    "  /connect [provider]               Show official login instructions and re-check status",
    "  /model [provider[/model]]         Show capabilities or switch active Master (preflight checked)",
    "  /dev [provider[:role] ...]        Probe and launch isolated multi-agent team",
    "  /agents                           List active team members, instance IDs, roles, and worktrees",
    "  /team role <instanceId> <role>    Update team member role (lead/frontend/backend/reviewer/qa)",
    "  /plan [login|custom...]           Create and validate an acyclic task DAG",
    "  /plan --auto <goal>               Ask the Master to propose a task DAG",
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
    "  /approve <id>                     Approve and execute a pending action (single-use)",
    "  /deny <id> [reason]               Deny a pending action",
    "  /stop                             Cancel active turn and stop session cleanly",
    "  /settings [args...]               View or update policy settings (forbid-extra-cost, allow-experimental)",
    "  /quit                             Detach and exit CLI",
    "",
    "Or type any natural-language coding request to send to the current Master.",
  ].join("\n");
}

export function renderTeam(members: readonly TeamMember[]): string {
  if (members.length === 0) return "Team: no active members. Run /dev to start a team.";
  const lines = ["Active Team Members:"];
  for (const m of members) {
    lines.push(
      `- ${m.instanceId} | provider=${m.provider} | role=${m.role} | status=${m.status} | worktree=${m.worktreePath ?? "none"}`,
    );
  }
  return lines.join("\n");
}

export function renderTasks(tasks: readonly TaskNode[]): string {
  if (tasks.length === 0) return "Tasks: none planned. Run /plan to create a task DAG.";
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

export function renderReceipts(receipts: readonly MessageReceipt[]): string {
  return receipts.map((r) => `${r.receiver}:${r.status}`).join(", ");
}

export function renderDoctor(probes: readonly ProbeResult[], columns = 80): string {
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

export function renderUsage(readings: readonly UsageReading[]): string {
  if (readings.length === 0) return "Usage: no provider readings recorded yet.";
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

export function renderApprovalCard(a: ApprovalRecord): string {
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

export function renderTurnSummary(summary: TurnSummary): string {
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

export function renderSessionsList(sessions: readonly SessionSnapshot[]): string {
  if (sessions.length === 0) return "No saved sessions found.";
  const lines = ["Saved Sessions:"];
  for (const s of sessions) {
    lines.push(
      `- ${s.sessionId} | master=${s.masterProvider ?? "none"} (epoch ${s.masterEpoch}) | status=${s.status} | updated=${s.updatedAt}`,
    );
  }
  return lines.join("\n");
}
