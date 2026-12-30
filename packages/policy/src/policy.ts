import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import type {
  ActionKind,
  ApprovalRecord,
  ProviderCapabilities,
  ProviderId,
  UsageReading,
} from "@kynro/protocol";

export const POLICY_VERSION = "1.0" as const;

export type PolicyDecisionKind = "allow" | "deny" | "ask";

export interface PolicyContext {
  projectRoot: string;
  policyVersion?: string;
  allowedProviders: readonly ProviderId[];
  dataScopes?: Record<string, string[]>;
  forbidExtraCost: boolean;
  approvalTtlMs?: number;
}

export interface ActionRequest {
  actorId: string;
  masterEpoch: number;
  kind: ActionKind;
  targetPath?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  untrustedSource?: boolean;
  provider?: ProviderId;
  dataTag?: string;
}

export interface ApprovalRequirement {
  actionKind: ActionKind;
  command: string;
  args: string[];
  cwd: string;
  scopeSummary: string;
  denialConsequence: string;
  contentHash: string;
  policyVersion: string;
  expiresAt: string;
}

export interface PolicyDecision {
  decision: PolicyDecisionKind;
  ruleId: string;
  reason: string;
  approval?: ApprovalRequirement;
}

const PRIVATE_CREDENTIAL_SEGMENTS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".codex",
  ".claude",
  ".gemini",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".kube",
];

const PRIVATE_CREDENTIAL_BASENAMES = [
  ".env",
  ".env.local",
  ".env.production",
  ".env.development",
  "id_rsa",
  "id_ed25519",
  "credentials.json",
  "auth.json",
  "secrets.json",
];

const SAFE_TEST_BINARIES = new Set(["node", "npm", "npx", "pnpm", "yarn", "vitest", "jest", "pytest", "go", "cargo", "tsc"]);

export function computeContentHash(parts: {
  actorId: string;
  command: string;
  args: string[];
  cwd: string;
  scriptContent?: string;
}): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify(parts));
  return hash.digest("hex");
}

function resolveContainedPath(projectRoot: string, rawPath: string): {
  ok: boolean;
  resolved: string;
  rel: string;
  reason?: string;
} {
  const rootReal = realpathSync(projectRoot);
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(rootReal, rawPath);

  // Check if path exists or walk up to nearest existing parent to defeat symlink escapes
  let checkPath = candidate;
  const suffixParts: string[] = [];
  while (!existsSync(checkPath)) {
    const parent = dirname(checkPath);
    if (parent === checkPath) break;
    suffixParts.unshift(basename(checkPath));
    checkPath = parent;
  }

  let realBase: string;
  try {
    // Also inspect lstat on candidate if it's a dangling symlink
    if (existsSync(candidate) || safeLstat(candidate)?.isSymbolicLink()) {
      realBase = realpathSync(checkPath);
    } else {
      realBase = realpathSync(checkPath);
    }
  } catch {
    return { ok: false, resolved: candidate, rel: "", reason: "path_resolution_failed" };
  }

  const finalPath = suffixParts.length > 0 ? resolve(realBase, ...suffixParts) : realBase;
  const rel = relative(rootReal, finalPath);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, resolved: finalPath, rel, reason: "path_outside_workspace" };
  }
  return { ok: true, resolved: finalPath, rel };
}

function safeLstat(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

export function isPrivateCredentialPath(targetPath: string, relPath: string): boolean {
  const normalized = targetPath.replaceAll("\\", "/").toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  for (const seg of PRIVATE_CREDENTIAL_SEGMENTS) {
    if (segments.includes(seg)) return true;
  }
  const base = basename(normalized);
  if (PRIVATE_CREDENTIAL_BASENAMES.includes(base)) return true;
  if (base.startsWith(".env.") && !base.endsWith(".example") && !base.endsWith(".sample")) {
    return true;
  }
  if (base.endsWith(".pem") || base.endsWith(".key") || base.endsWith(".p12")) {
    return true;
  }
  if (/(^|\/)(?:\.git|\.kynro)(?:\/|$)/i.test(relPath.replaceAll("\\", "/"))) {
    return true;
  }
  return false;
}

function readPackageScriptsFingerprint(cwd: string): string {
  const pkgPath = resolve(cwd, "package.json");
  if (!existsSync(pkgPath)) return "";
  try {
    const raw = readFileSync(pkgPath, "utf8");
    const parsed = JSON.parse(raw) as { scripts?: Record<string, string> };
    return JSON.stringify(parsed.scripts ?? {});
  } catch {
    return "";
  }
}

function classifyCommand(
  command: string,
  args: string[],
): {
  category: "safe_read_or_test" | "install_dependency" | "git_commit" | "git_push" | "destructive" | "general_exec";
  scopeSummary: string;
  denialConsequence: string;
} {
  const baseCmd = basename(command).toLowerCase();
  const joined = [baseCmd, ...args].join(" ").trim();
  const sub = (args[0] ?? "").toLowerCase();

  // Destructive patterns
  if (
    (baseCmd === "rm" && args.some((a) => a.includes("r") && a.startsWith("-"))) ||
    (baseCmd === "git" && sub === "reset" && args.includes("--hard")) ||
    (baseCmd === "git" && sub === "clean" && args.some((a) => a.includes("f"))) ||
    baseCmd === "mkfs" ||
    baseCmd === "dd" ||
    (baseCmd === "chmod" && args.includes("777"))
  ) {
    return {
      category: "destructive",
      scopeSummary: `Destructive command: ${joined}`,
      denialConsequence: "Destructive operation is skipped; workspace files remain untouched.",
    };
  }

  // Git commit & push
  if (baseCmd === "git" && sub === "commit") {
    return {
      category: "git_commit",
      scopeSummary: `Create Git commit: ${joined}`,
      denialConsequence: "Changes remain unstaged in the working tree without committing.",
    };
  }
  if (baseCmd === "git" && sub === "push") {
    return {
      category: "git_push",
      scopeSummary: `Push commits to remote: ${joined}`,
      denialConsequence: "No changes are pushed to any remote repository.",
    };
  }

  // Dependency installation
  if (
    (["npm", "pnpm", "yarn"].includes(baseCmd) &&
      ["install", "i", "add", "ci", "update", "upgrade"].includes(sub)) ||
    (["pip", "pip3", "uv"].includes(baseCmd) && ["install", "add"].includes(sub)) ||
    (baseCmd === "cargo" && sub === "add") ||
    (baseCmd === "brew" && ["install", "upgrade"].includes(sub))
  ) {
    return {
      category: "install_dependency",
      scopeSummary: `Install or modify dependencies: ${joined}`,
      denialConsequence: "Dependencies are not installed; dependent tasks may be paused.",
    };
  }

  // Safe Git read-only commands
  if (baseCmd === "git" && ["status", "diff", "log", "rev-parse", "show", "branch"].includes(sub)) {
    return {
      category: "safe_read_or_test",
      scopeSummary: `Read-only git query: ${joined}`,
      denialConsequence: "Query skipped.",
    };
  }

  // Approved test / build / typecheck runners
  if (
    SAFE_TEST_BINARIES.has(baseCmd) &&
    ((baseCmd === "npm" && ["test", "run"].includes(sub) && !args.includes("publish")) ||
      (baseCmd === "node" && (args.includes("--test") || args[0] === "-v" || args[0] === "--version")) ||
      ["vitest", "jest", "pytest", "tsc"].includes(baseCmd) ||
      (baseCmd === "go" && ["test", "vet", "build"].includes(sub)) ||
      (baseCmd === "cargo" && ["test", "check", "clippy"].includes(sub)))
  ) {
    return {
      category: "safe_read_or_test",
      scopeSummary: `Run workspace check/test: ${joined}`,
      denialConsequence: "Verification check is skipped.",
    };
  }

  return {
    category: "general_exec",
    scopeSummary: `Execute command: ${joined}`,
    denialConsequence: "Command is not executed.",
  };
}

export class PolicyEngine {
  private readonly ctx: PolicyContext;

  constructor(ctx: PolicyContext) {
    this.ctx = ctx;
  }

  authorize(req: ActionRequest): PolicyDecision {
    const policyVersion = this.ctx.policyVersion ?? POLICY_VERSION;
    const ttlMs = this.ctx.approvalTtlMs ?? 15 * 60 * 1000;

    // Untrusted messages may NEVER directly trigger shell/command execution
    if (req.untrustedSource && req.kind !== "file_read") {
      return {
        decision: "deny",
        ruleId: "untrusted_source_exec_denied",
        reason: "Untrusted message or artifact content cannot directly trigger commands or writes.",
      };
    }

    // File read / write path containment & credential blocking
    if (req.kind === "file_read" || req.kind === "file_write") {
      if (!req.targetPath) {
        return { decision: "deny", ruleId: "missing_path", reason: "Target path is required." };
      }
      const contained = resolveContainedPath(this.ctx.projectRoot, req.targetPath);
      if (!contained.ok) {
        return {
          decision: "deny",
          ruleId: contained.reason ?? "path_outside_workspace",
          reason: `Path '${req.targetPath}' escapes the authorized workspace root.`,
        };
      }
      if (isPrivateCredentialPath(contained.resolved, contained.rel)) {
        return {
          decision: "deny",
          ruleId: "private_credential_denied",
          reason: `Access to private credential or Git internal path '${contained.rel || req.targetPath}' is forbidden.`,
        };
      }
      return {
        decision: "allow",
        ruleId: req.kind === "file_read" ? "standard_workspace_read" : "standard_workspace_write",
        reason: `Allowed within workspace: ${contained.rel || "."}`,
      };
    }

    // Data sharing authorization (cross-provider scope)
    if (req.kind === "data_share") {
      const provider = req.provider;
      if (!provider || !this.ctx.allowedProviders.includes(provider)) {
        return {
          decision: "deny",
          ruleId: "provider_not_authorized",
          reason: `Provider '${provider ?? "unknown"}' is not authorized for this project.`,
        };
      }
      if (req.dataTag && this.ctx.dataScopes && Object.keys(this.ctx.dataScopes).length > 0) {
        const scopes = this.ctx.dataScopes[provider] ?? [];
        if (!scopes.includes("*") && !scopes.includes(req.dataTag)) {
          return {
            decision: "ask",
            ruleId: "data_scope_approval_required",
            reason: `Sharing '${req.dataTag}' with '${provider}' is outside project data scopes.`,
            approval: {
              actionKind: "data_share",
              command: "share",
              args: [provider, req.dataTag],
              cwd: this.ctx.projectRoot,
              scopeSummary: `Share '${req.dataTag}' data with provider '${provider}'`,
              denialConsequence: `Provider '${provider}' will not receive '${req.dataTag}' and dependent tasks will report missing data.`,
              contentHash: computeContentHash({
                actorId: req.actorId,
                command: "share",
                args: [provider, req.dataTag],
                cwd: this.ctx.projectRoot,
              }),
              policyVersion,
              expiresAt: new Date(Date.now() + ttlMs).toISOString(),
            },
          };
        }
      }
      return {
        decision: "allow",
        ruleId: "project_data_scope_allowed",
        reason: `Provider '${provider}' is authorized for scope '${req.dataTag ?? "default"}'.`,
      };
    }

    // Command execution checks
    const command = req.command ?? "";
    const args = req.args ?? [];
    if (!command) {
      return { decision: "deny", ruleId: "missing_command", reason: "Command is required." };
    }

    const cwd = req.cwd ?? this.ctx.projectRoot;
    const cwdCheck = resolveContainedPath(this.ctx.projectRoot, cwd);
    if (!cwdCheck.ok) {
      return {
        decision: "deny",
        ruleId: "cwd_outside_workspace",
        reason: `Working directory '${cwd}' escapes the workspace root.`,
      };
    }

    // Check if any explicit path argument tries to read private credentials
    for (const arg of args) {
      if (arg.startsWith("-")) continue;
      if (isPrivateCredentialPath(arg, arg)) {
        return {
          decision: "deny",
          ruleId: "command_private_credential_denied",
          reason: `Command argument '${arg}' targets a forbidden credential path.`,
        };
      }
    }

    const classification = classifyCommand(command, args);
    if (classification.category === "safe_read_or_test") {
      return {
        decision: "allow",
        ruleId: "standard_approved_test_or_read",
        reason: classification.scopeSummary,
      };
    }

    const actionKind: ActionKind =
      classification.category === "install_dependency"
        ? "install_dependency"
        : classification.category === "git_commit"
          ? "git_commit"
          : classification.category === "git_push"
            ? "git_push"
            : classification.category === "destructive"
              ? "destructive"
              : "command_run";

    const scriptContent = readPackageScriptsFingerprint(cwdCheck.resolved);
    return {
      decision: "ask",
      ruleId: `approval_required_${actionKind}`,
      reason: `Standard mode requires explicit user approval for ${actionKind}.`,
      approval: {
        actionKind,
        command,
        args,
        cwd: cwdCheck.resolved,
        scopeSummary: classification.scopeSummary,
        denialConsequence: classification.denialConsequence,
        contentHash: computeContentHash({
          actorId: req.actorId,
          command,
          args,
          cwd: cwdCheck.resolved,
          scriptContent,
        }),
        policyVersion,
        expiresAt: new Date(Date.now() + ttlMs).toISOString(),
      },
    };
  }

  /**
   * Validates whether an existing approval still matches the actor, command, args,
   * cwd, script fingerprint, policy version, and expiration window.
   */
  validateApprovalBinding(
    approval: ApprovalRecord,
    candidate: { actorId: string; command: string; args: string[]; cwd: string },
    nowMs = Date.now(),
  ): { valid: true } | { valid: false; reason: string } {
    if (Date.parse(approval.expiresAt) <= nowMs) {
      return { valid: false, reason: "approval_expired" };
    }
    if (approval.actorId !== candidate.actorId) {
      return { valid: false, reason: "actor_changed" };
    }
    if (approval.command !== candidate.command) {
      return { valid: false, reason: "command_changed" };
    }
    if (JSON.stringify(approval.args) !== JSON.stringify(candidate.args)) {
      return { valid: false, reason: "args_changed" };
    }
    const cwdCheck = resolveContainedPath(this.ctx.projectRoot, candidate.cwd);
    if (!cwdCheck.ok || approval.cwd !== cwdCheck.resolved) {
      return { valid: false, reason: "cwd_changed" };
    }
    const currentHash = computeContentHash({
      actorId: candidate.actorId,
      command: candidate.command,
      args: candidate.args,
      cwd: cwdCheck.resolved,
      scriptContent: readPackageScriptsFingerprint(cwdCheck.resolved),
    });
    if (approval.contentHash !== currentHash) {
      return { valid: false, reason: "script_or_content_changed" };
    }
    return { valid: true };
  }

  /**
   * Preflight check for selecting or switching to a Master provider.
   * Fail closed when provider is not authorized, cannot lead, or risks forbidden extra cost.
   */
  checkMasterSwitchEligibility(params: {
    provider: ProviderId;
    capabilities: ProviderCapabilities;
    usage: UsageReading | null;
    allowExperimental?: boolean;
  }): { ok: true } | { ok: false; reason: string } {
    if (!this.ctx.allowedProviders.includes(params.provider)) {
      return {
        ok: false,
        reason: `Provider '${params.provider}' is not in the project's allowed providers list.`,
      };
    }
    if (params.capabilities.tier === "unsupported") {
      return {
        ok: false,
        reason: `Provider '${params.provider}' is unsupported or CLI was not found.`,
      };
    }
    if (params.capabilities.tier === "experimental" && !params.allowExperimental) {
      return {
        ok: false,
        reason: `Provider '${params.provider}' is marked experimental; enable experimental providers in /settings to use as Master.`,
      };
    }
    if (!params.capabilities.officialLoginVerified) {
      return {
        ok: false,
        reason: `Official login for '${params.provider}' is not verified. Run /connect ${params.provider}.`,
      };
    }
    if (!params.capabilities.canLead) {
      return {
        ok: false,
        reason: `Provider '${params.provider}' lacks required Master leadership capabilities.`,
      };
    }
    if (
      this.ctx.forbidExtraCost &&
      params.usage &&
      params.usage.overageRisk === "possible"
    ) {
      return {
        ok: false,
        reason: `Provider '${params.provider}' cannot rule out overage billing while forbidExtraCost is enabled.`,
      };
    }
    if (
      params.usage &&
      params.usage.remainingPercent !== null &&
      params.usage.remainingPercent <= 0
    ) {
      return {
        ok: false,
        reason: `Provider '${params.provider}' has 0% remaining quota.`,
      };
    }
    return { ok: true };
  }

  /**
   * Filters handoff context items so a newly switched Master only receives items
   * permitted under the project's cross-provider data-sharing scopes.
   */
  filterContextForProvider<T extends { dataTag?: string; content: string }>(
    provider: ProviderId,
    items: readonly T[],
  ): { allowed: T[]; withheld: Array<{ dataTag: string; reason: string }> } {
    const allowed: T[] = [];
    const withheld: Array<{ dataTag: string; reason: string }> = [];
    const scopes = this.ctx.dataScopes?.[provider];
    const hasScopedRestrictions = this.ctx.dataScopes && Object.keys(this.ctx.dataScopes).length > 0;

    for (const item of items) {
      const tag = item.dataTag ?? "workspace";
      if (!this.ctx.allowedProviders.includes(provider)) {
        withheld.push({ dataTag: tag, reason: `Provider '${provider}' not authorized` });
        continue;
      }
      if (hasScopedRestrictions && (!scopes || (!scopes.includes("*") && !scopes.includes(tag)))) {
        withheld.push({
          dataTag: tag,
          reason: `Scope '${tag}' not granted to '${provider}'`,
        });
        continue;
      }
      allowed.push(item);
    }
    return { allowed, withheld };
  }
}
