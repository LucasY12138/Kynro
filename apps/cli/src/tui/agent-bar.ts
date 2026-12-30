import type { UsageReading, UsageWindow } from "@kynro/protocol";
import { padVisibleEnd, providerColor, style, visibleWidth } from "./theme.js";

interface AgentEntry {
  provider: string;
  connected: boolean;
  reading: UsageReading | null;
  /** The last refresh failed; the figures shown are older. */
  stale: boolean;
}

function percent(value: number): string {
  const label = `${value}% left`;
  if (value <= 10) return style.error(label);
  if (value <= 30) return style.warn(label);
  return label;
}

function resetLabel(iso: string | null, now: Date): string {
  const at = iso ? new Date(iso) : null;
  if (!at || Number.isNaN(at.getTime())) return "";
  const two = (n: number) => String(n).padStart(2, "0");
  return at.toDateString() === now.toDateString()
    ? `${two(at.getHours())}:${two(at.getMinutes())}`
    : `${at.getMonth() + 1}/${at.getDate()}`;
}

/** The windows that apply to the current model; the Gemini group when agy's model is unknown. */
function currentWindows(reading: UsageReading | null): { group: string | undefined; windows: UsageWindow[] } {
  const all = reading?.windows ?? [];
  const groups = [...new Set(all.map((w) => w.group))];
  const group = reading?.activeGroup ?? groups.find((g) => g && /gemini/i.test(g)) ?? groups[0];
  return { group, windows: all.filter((w) => w.group === group) };
}

/** Connected agents with their 5-hour and weekly limits, shown under the prompt. */
export class AgentBar {
  private readonly agents = new Map<string, AgentEntry>();
  private checking = true;

  get connected(): string[] {
    return [...this.agents.values()].filter((a) => a.connected).map((a) => a.provider);
  }

  /** Call when a full provider check starts or ends. */
  setChecking(checking: boolean): void {
    this.checking = checking;
  }

  update(reading: UsageReading, connected?: boolean): void {
    const existing = this.agents.get(reading.provider);
    const failed = reading.source === "unknown" && Boolean(existing?.reading?.windows?.length);
    this.agents.set(reading.provider, {
      provider: reading.provider,
      connected: connected ?? existing?.connected ?? false,
      reading: failed ? existing!.reading : reading,
      stale: failed,
    });
  }

  render(width: number, maxRows: number, master: string | null, now = new Date()): string[] {
    const agents = [...this.agents.values()]
      .filter((a) => a.connected)
      .sort((a, b) => Number(b.provider === master) - Number(a.provider === master));
    if (maxRows <= 0) return [];
    if (agents.length === 0) {
      return [style.muted(this.checking ? "Checking connected agents…" : "No agent connected. Run /connect")];
    }
    const full = agents.map((a) => agentRow(a, a.provider === master, now, true));
    if (full.length <= maxRows && full.every((r) => visibleWidth(r) <= width)) return full;
    const short = agents.map((a) => agentRow(a, a.provider === master, now, false));
    if (short.length <= maxRows && short.every((r) => visibleWidth(r) <= width)) return short;
    // Too small for one row each: keep the Master, which sorts first, and as many others as fit.
    let row = "";
    for (const a of agents) {
      const { windows } = currentWindows(a.reading);
      const figures = windows.map((w) => `${w.kind === "weekly" ? "wk" : "5h"} ${w.remainingPercent}%`).join(" ");
      const part = `${providerColor(a.provider)(a.provider)} ${figures || "—"}`;
      const next = row ? `${row}  ${part}` : part;
      if (row && visibleWidth(next) > width) break;
      row = next;
    }
    return [row];
  }
}

function agentRow(agent: AgentEntry, isMaster: boolean, now: Date, detailed: boolean): string {
  const { group, windows } = currentWindows(agent.reading);
  const color = providerColor(agent.provider);
  const name = padVisibleEnd(`${color("●")} ${isMaster ? style.bold(color(`${agent.provider}*`)) : color(agent.provider)}`, 10);
  const cell = (kind: UsageWindow["kind"], label: string) => {
    const w = windows.find((x) => x.kind === kind);
    if (!w) return padVisibleEnd(`${style.muted(label)} ${style.muted("—")}`, detailed ? 22 : 13);
    const reset = detailed ? resetLabel(w.resetsAt, now) : "";
    return padVisibleEnd(
      `${style.muted(label)} ${percent(w.remainingPercent)}${reset ? style.muted(` ↻${reset}`) : ""}`,
      detailed ? 22 : 13,
    );
  };
  const notes = detailed
    ? [group ? group.replace(/ models?$/i, "") : "", agent.stale ? "outdated" : ""].filter(Boolean).join(" · ")
    : "";
  return `${name} ${cell("five_hour", "5h")} ${cell("weekly", "week")} ${style.muted(notes)}`.trimEnd();
}
