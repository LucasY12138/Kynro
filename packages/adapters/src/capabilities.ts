import type { ProviderCapabilities, ProviderId } from "@kynro/protocol";

interface Semver {
  major: number;
  minor: number;
  patch: number;
}

export function parseSemver(version: string | null): Semver | null {
  if (!version) return null;
  const match = version.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

/**
 * Computes version-gated capabilities.
 * Per plan (04_模組訊息協議與CLI規格.md & 05_工程任務與發佈驗收.md):
 * Unknown or unverified CLI versions automatically disable high-risk capabilities.
 */
export function evaluateCapabilities(params: {
  provider: ProviderId;
  version: string | null;
  officialLoginVerified: boolean;
  canReadUsage: boolean;
  canResumeSession: boolean;
}): ProviderCapabilities {
  const semver = parseSemver(params.version);

  if (params.provider === "fake") {
    return {
      provider: "fake",
      version: params.version ?? "1.0.0",
      tier: "primary",
      officialLoginVerified: params.officialLoginVerified,
      canLead: params.officialLoginVerified,
      canEditFiles: params.officialLoginVerified,
      canRunCommands: params.officialLoginVerified,
      canResumeSession: params.canResumeSession,
      canInterrupt: true,
      canReadUsage: params.canReadUsage,
      canReadProject: true,
      highRiskDisabled: false,
      notes: ["Deterministic local test adapter (no network calls)."],
    };
  }

  if (!semver) {
    return {
      provider: params.provider,
      version: params.version,
      tier: "unsupported",
      officialLoginVerified: false,
      canLead: false,
      canEditFiles: false,
      canRunCommands: false,
      canResumeSession: false,
      canInterrupt: false,
      canReadUsage: false,
      canReadProject: false,
      highRiskDisabled: true,
      highRiskDisabledReason: "CLI binary missing or version could not be parsed.",
      notes: ["Install the official CLI and verify with /doctor."],
    };
  }

  if (params.provider === "codex") {
    const verifiedRange = semver.major === 0 && semver.minor >= 170 && semver.minor <= 220;
    return {
      provider: "codex",
      version: params.version,
      tier: verifiedRange ? "primary" : "experimental",
      officialLoginVerified: params.officialLoginVerified,
      canLead: params.officialLoginVerified,
      canEditFiles: verifiedRange && params.officialLoginVerified,
      canRunCommands: verifiedRange && params.officialLoginVerified,
      canResumeSession: params.canResumeSession,
      canInterrupt: true,
      canReadUsage: params.canReadUsage,
      canReadProject: true,
      highRiskDisabled: !verifiedRange,
      ...(verifiedRange
        ? {}
        : {
            highRiskDisabledReason: `Codex version ${params.version} is outside verified range (0.170.x–0.220.x); high-risk actions disabled.`,
          }),
      notes: [
        "Uses Codex App Server (--forced-login-method chatgpt --stdio).",
        "No API key passed in child process environment.",
      ],
    };
  }

  if (params.provider === "agy") {
    const verifiedRange = semver.major === 1 && semver.minor >= 6 && semver.minor <= 9;
    return {
      provider: "agy",
      version: params.version,
      tier: verifiedRange ? "primary" : "experimental",
      officialLoginVerified: params.officialLoginVerified,
      canLead: params.officialLoginVerified,
      canEditFiles: verifiedRange && params.officialLoginVerified,
      canRunCommands: verifiedRange && params.officialLoginVerified,
      canResumeSession: params.canResumeSession,
      canInterrupt: true,
      canReadUsage: params.canReadUsage,
      canReadProject: true,
      highRiskDisabled: !verifiedRange,
      ...(verifiedRange
        ? {}
        : {
            highRiskDisabledReason: `Antigravity CLI version ${params.version} is outside verified range (1.6.x–1.9.x); high-risk actions disabled.`,
          }),
      notes: [
        "Uses official Antigravity ACP (--sandbox --process-per-session).",
        "Native agent execution only; no raw model proxying.",
      ],
    };
  }

  if (params.provider === "claude") {
    const verifiedRange = semver.major === 2 && semver.minor >= 1;
    return {
      provider: "claude",
      version: params.version,
      tier: "experimental",
      officialLoginVerified: params.officialLoginVerified,
      canLead: params.officialLoginVerified,
      canEditFiles: false,
      canRunCommands: false,
      canResumeSession: params.canResumeSession,
      canInterrupt: true,
      canReadUsage: false,
      canReadProject: false, // It runs with every tool turned off.
      highRiskDisabled: true,
      highRiskDisabledReason: verifiedRange
        ? "Claude Code is experimental in Phase 1 pending third-party terms & billing matrix verification."
        : `Claude Code version ${params.version} is unverified; high-risk actions disabled.`,
      notes: [
        "Uses official Claude Code CLI stream-json control interface.",
        "Marked experimental until distribution & subscription terms are verified.",
      ],
    };
  }

  return {
    provider: params.provider,
    version: params.version,
    tier: "unsupported",
    officialLoginVerified: false,
    canLead: false,
    canEditFiles: false,
    canRunCommands: false,
    canResumeSession: false,
    canInterrupt: false,
    canReadUsage: false,
    canReadProject: false,
    highRiskDisabled: true,
    highRiskDisabledReason: `Unknown provider '${params.provider}'.`,
    notes: [],
  };
}

export function getConnectGuidance(provider: ProviderId): string {
  switch (provider) {
    case "codex":
      return "Run `codex login` in your terminal and sign in with your official ChatGPT account (no API key needed). Then run `/doctor`.";
    case "agy":
      return "Run `agy login` in your terminal and sign in with your official Google account. Verify with `agy login --status`, then run `/doctor`.";
    case "claude":
      return "Run `claude auth login` in your terminal using your official claude.ai account. Note: Claude Code is experimental in Phase 1. Then run `/doctor`.";
    default:
      return `Ensure the official CLI for '${provider}' is installed on PATH and authenticated, then run /doctor.`;
  }
}
