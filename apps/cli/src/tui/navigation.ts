import type { ProbeResult } from "@kynro/adapters";
import type { ApprovalRecord, SessionSnapshot } from "@kynro/protocol";
import type { KynroCli } from "../app.js";
import type { GuidePicker } from "./team-guide.js";
import { oneLine, style, truncateVisible } from "./theme.js";

export function agentStatus(p: ProbeResult, snap: SessionSnapshot): string {
  if (!p.binaryFound && !p.available) return "not installed";
  if (p.loginStatus === "unauthenticated") return "not signed in";
  if (!p.available) return "check failed";
  if (!snap.allowedProviders.includes(p.provider)) return "blocked by project";
  return "ready";
}

export function connectionPicker(probes: readonly ProbeResult[], snap: SessionSnapshot): GuidePicker {
  const ready = (p: ProbeResult) => agentStatus(p, snap) === "ready";
  const sorted = [...probes].sort((a, b) => Number(ready(b)) - Number(ready(a)));
  return {
    title: "Connect an AI agent",
    note: "Choose an agent for setup or model selection.",
    options: [
      ...sorted.map((p) => {
        const status = agentStatus(p, snap);
        return {
          label: p.provider,
          description: status + (p.capabilities.tier === "experimental" ? " · experimental" : ""),
          ...(status === "blocked by project" ? { disabled: "Check /settings for allowed agents" } : {}),
          value: ready(p)
            ? { type: "provider" as const, provider: p.provider }
            : { type: "setup" as const, probe: p },
        };
      }),
      { label: "Check again", value: { type: "recheck" } },
    ],
    escLabel: "cancel",
  };
}

/** Only shown while the conversation is empty. Never consumes transcript scrollback. */
export function welcomeLines(
  snap: SessionSnapshot, probes: readonly ProbeResult[] | null, failed: boolean, width: number, height: number,
): string[] {
  const current = probes?.find((p) => p.provider === snap.masterProvider);
  const needsSetup = probes && (!current || agentStatus(current, snap) !== "ready");
  const lines = [style.bold("Welcome to Kynro")];
  if (failed) {
    lines.push(style.warn("Could not check agents. Try /doctor."), "Press Enter to retry setup.");
  } else if (needsSetup) {
    lines.push(style.accent("Press Enter to connect or choose an agent."), "");
    for (const p of probes) {
      const status = agentStatus(p, snap);
      const marker = status === "ready" ? style.success("✓") : style.warn("○");
      lines.push(`${marker} ${p.provider.padEnd(12)} ${status}`);
    }
  } else {
    lines.push(
      current ? style.success(`✓ ${current.provider} ready`) : style.muted("Checking your agents…"),
      "",
      "Try asking",
      style.accent("› Explain how this project works"),
      style.accent("› Find bugs without editing files"),
      "",
      `${style.bold("/dev")}  Plan and build with a team`,
      `${style.bold("/resume")}  Continue previous work`,
      "",
      style.muted("Solo requests can change project files."),
    );
  }
  const visible = height < lines.length ? lines.filter(Boolean) : lines;
  const offset = height === 1 ? 1 : 0;
  const inset = height >= lines.length + 2 ? [""] : [];
  return [...inset, ...visible.slice(offset, offset + height)].map((line) => truncateVisible(line, width));
}

export function sessionPicker(sessions: ReturnType<KynroCli["savedSessions"]>): GuidePicker {
  return {
    title: "Continue previous work",
    filter: true,
    stacked: true,
    escLabel: "cancel",
    options: sessions.map((s) => {
      const status = s.pending ? `${s.pending} pending approval${s.pending === 1 ? "" : "s"}` : s.review ? "review pending" : s.status;
      const date = new Date(s.updatedAt);
      const time = date.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
      return {
        label: oneLine(s.title),
        description: `${s.agent} · ${status} · ${time} · ${s.id}`,
        value: { type: "commands", commands: [`/resume ${s.id}`] },
      };
    }),
  };
}

export function approvalPicker(records: readonly ApprovalRecord[]): GuidePicker {
  return {
    title: "Pending approvals",
    note: "Open a request to inspect it before deciding.",
    escLabel: "later",
    options: records.map((a) => ({
      label: oneLine([a.command, ...a.args].join(" ")) || a.actionKind,
      description: oneLine(`${a.actorId} · ${a.scopeSummary}`),
      value: { type: "inspect", id: a.id },
    })),
  };
}
