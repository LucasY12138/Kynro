import type { ProviderId, UsageReading, UsageWindow } from "@kynro/protocol";

export function unknownUsage(provider: ProviderId, summary: string): UsageReading {
  return {
    provider,
    source: "unknown",
    reportedAt: new Date().toISOString(),
    remainingPercent: null,
    usedPercent: null,
    summary,
    overageRisk: "unknown",
  };
}

function clampPercent(value: number): number {
  // 0 means exhausted and triggers failover, so never round a small remainder down to it.
  if (value > 0 && value < 1) return 1;
  return Math.round(Math.max(0, Math.min(100, value)));
}

function epochToIso(seconds: unknown): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function describe(windows: readonly UsageWindow[]): string {
  return windows
    .map((w) => `${w.group ? `${w.group} ` : ""}${w.kind === "weekly" ? "weekly" : "5h"} ${w.remainingPercent}%`)
    .join(", ");
}

interface CodexWindow {
  usedPercent?: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

/** Parses Codex `account/rateLimits/read`. The tightest window decides what remains. */
export function parseCodexUsage(raw: unknown): UsageReading {
  const limits = (raw as { rateLimits?: { primary?: CodexWindow | null; secondary?: CodexWindow | null } } | null)
    ?.rateLimits;
  const windows: UsageWindow[] = [];
  const remaining: number[] = [];
  for (const [slot, w] of [["primary", limits?.primary], ["secondary", limits?.secondary]] as const) {
    if (typeof w?.usedPercent !== "number") continue;
    const left = clampPercent(100 - w.usedPercent);
    remaining.push(left);
    const mins = w.windowDurationMins ?? (slot === "primary" ? 300 : 10080);
    const kind = mins <= 360 ? "five_hour" : mins >= 8640 && mins <= 11520 ? "weekly" : null;
    if (kind) windows.push({ kind, remainingPercent: left, resetsAt: epochToIso(w.resetsAt) });
  }
  if (remaining.length === 0) return unknownUsage("codex", "Unable to read Codex rate limits");
  const left = Math.min(...remaining);
  return {
    provider: "codex",
    source: "provider_api",
    reportedAt: new Date().toISOString(),
    remainingPercent: left,
    usedPercent: 100 - left,
    summary: windows.length > 0 ? `Remaining: ${describe(windows)}` : `${left}% remaining`,
    overageRisk: "none_known",
    windows,
  };
}

function isGeminiGroup(name: string): boolean {
  return /gemini/i.test(name);
}

/**
 * Parses `agy usage --json`. Model groups have independent limits, so only the group of the
 * current model counts. With an unknown model, agy is exhausted only when every group is.
 */
export function parseAgyUsage(stdout: string, model?: string | null): UsageReading {
  let parsed: {
    status?: string;
    response?: string;
    command?: {
      data?: {
        groups?: Array<{
          name?: string;
          buckets?: Array<{ window?: string; remaining_fraction?: number; reset_time?: string }>;
        }>;
      };
    };
  };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return unknownUsage("agy", "Unparseable agy usage output");
  }
  if (!parsed || parsed.status !== "SUCCESS") return unknownUsage("agy", "Unable to query agy usage");

  const windows: UsageWindow[] = [];
  for (const group of parsed.command?.data?.groups ?? []) {
    for (const bucket of group.buckets ?? []) {
      const kind = bucket.window === "5h" ? "five_hour" : bucket.window === "weekly" ? "weekly" : null;
      if (!kind || typeof bucket.remaining_fraction !== "number") continue;
      windows.push({
        kind,
        ...(group.name ? { group: group.name } : {}),
        remainingPercent: clampPercent(bucket.remaining_fraction * 100),
        resetsAt: bucket.reset_time || null,
      });
    }
  }
  if (windows.length === 0) {
    // Text rows from CLI versions without structured data: "<group>\t<limit> Remaining\t84%\t<reset>"
    for (const line of (parsed.response ?? "").split("\n")) {
      const [group, label, percent, reset] = line.split("\t");
      const value = /^(\d+)%$/.exec(percent?.trim() ?? "")?.[1];
      if (!group || !label || !value) continue;
      windows.push({
        kind: /week/i.test(label) ? "weekly" : "five_hour",
        group,
        remainingPercent: Number(value),
        resetsAt: reset?.trim() || null,
      });
    }
  }
  if (windows.length === 0) return unknownUsage("agy", "Unparseable agy usage output");

  const byGroup = new Map<string, number>();
  for (const w of windows) {
    const key = w.group ?? "";
    byGroup.set(key, Math.min(byGroup.get(key) ?? 100, w.remainingPercent));
  }
  const names = [...byGroup.keys()];
  const activeGroup = !model
    ? undefined
    : /gemini/i.test(model)
      ? names.find(isGeminiGroup)
      : /claude|gpt|opus|sonnet|haiku/i.test(model)
        ? names.find((name) => !isGeminiGroup(name))
        : undefined;
  const left = activeGroup !== undefined ? byGroup.get(activeGroup)! : Math.max(...byGroup.values());
  return {
    provider: "agy",
    source: "provider_cli",
    reportedAt: new Date().toISOString(),
    remainingPercent: left,
    usedPercent: 100 - left,
    summary: `Remaining: ${describe(windows)}`,
    overageRisk: "none_known",
    windows,
    ...(activeGroup ? { activeGroup } : {}),
  };
}

/** Drops windows that have reset since they were reported, so old figures cannot block a provider. */
export function withoutExpiredWindows(reading: UsageReading, now = Date.now()): UsageReading | null {
  const windows = (reading.windows ?? []).filter((w) => !w.resetsAt || Date.parse(w.resetsAt) > now);
  if (windows.length === reading.windows?.length) return reading;
  if (windows.length === 0) return null;
  const left = Math.min(...windows.map((w) => w.remainingPercent));
  return { ...reading, windows, remainingPercent: left, usedPercent: 100 - left };
}

/** Parses the `rate_limit_event` that Claude Code emits during a turn. Null when it has no figures. */
export function parseClaudeRateLimit(msg: unknown): UsageReading | null {
  type Limit = { utilization?: number; resetsAt?: number };
  const limits = (msg as { rate_limit_info?: { unifiedWindows?: Record<string, Limit | undefined> } } | null)
    ?.rate_limit_info?.unifiedWindows;
  const windows: UsageWindow[] = [];
  for (const [key, kind] of [["five_hour", "five_hour"], ["seven_day", "weekly"]] as const) {
    const w = limits?.[key];
    if (typeof w?.utilization !== "number") continue;
    windows.push({
      kind,
      remainingPercent: clampPercent(100 - w.utilization * 100),
      resetsAt: epochToIso(w.resetsAt),
    });
  }
  if (windows.length === 0) return null;
  const left = Math.min(...windows.map((w) => w.remainingPercent));
  return {
    provider: "claude",
    source: "provider_cli",
    reportedAt: new Date().toISOString(),
    remainingPercent: left,
    usedPercent: 100 - left,
    summary: `Remaining as of the last Claude turn: ${describe(windows)}`,
    overageRisk: "unknown",
    windows,
  };
}
