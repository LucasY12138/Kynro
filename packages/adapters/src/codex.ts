import type { ProviderCapabilities, UsageReading } from "@kynro/protocol";
import { evaluateCapabilities, getConnectGuidance } from "./capabilities.js";
import { runSafeCli, spawnJsonRpcChannel, type JsonRpcChannel } from "./env.js";
import type {
  AdapterEvent,
  AdapterSendInput,
  AdapterSessionHandle,
  AdapterStartOptions,
  AdapterTurnResult,
  AgentAdapter,
  ProbeResult,
} from "./types.js";

const CLIENT_INFO = { name: "kynro", version: "0.1.0-alpha.0" };
const CODEX_ARGS = ["app-server", "--forced-login-method", "chatgpt", "--stdio"];

export class CodexAdapter implements AgentAdapter {
  readonly provider = "codex" as const;
  private readonly binary: string;
  private readonly defaultCwd: string;
  private channel: JsonRpcChannel | null = null;
  private threadId: string | null = null;
  private activeTurnId: string | null = null;
  private cachedVersion: string | null = null;
  private cachedCaps: ProviderCapabilities;

  constructor(opts: { binary?: string; cwd?: string } = {}) {
    this.binary = opts.binary ?? "codex";
    this.defaultCwd = opts.cwd ?? process.cwd();
    this.cachedCaps = evaluateCapabilities({
      provider: "codex",
      version: null,
      officialLoginVerified: false,
      canReadUsage: false,
      canResumeSession: false,
    });
  }

  private detectVersion(cwd: string): { found: boolean; version: string | null; error?: string } {
    const res = runSafeCli(this.binary, ["--version"], cwd);
    if (!res.ok) {
      return { found: res.code !== "ENOENT", version: null, error: res.message };
    }
    const ver = res.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
    this.cachedVersion = ver;
    return { found: true, version: ver };
  }

  private async ensureChannel(cwd: string): Promise<JsonRpcChannel> {
    if (this.channel && !this.channel.isClosed) {
      return this.channel;
    }
    const ch = spawnJsonRpcChannel(this.binary, CODEX_ARGS, {
      cwd,
      protocol: "jsonrpc",
    });
    try {
      await ch.request("initialize", { clientInfo: CLIENT_INFO }, 20000);
      ch.send({ method: "initialized" });
      this.channel = ch;
      return ch;
    } catch (err) {
      await ch.close();
      throw err;
    }
  }

  async probe(): Promise<ProbeResult> {
    const issues: string[] = [];
    const verInfo = this.detectVersion(this.defaultCwd);
    if (!verInfo.found || !verInfo.version) {
      issues.push(verInfo.error ?? "codex CLI not found on PATH.");
      const caps = evaluateCapabilities({
        provider: "codex",
        version: null,
        officialLoginVerified: false,
        canReadUsage: false,
        canResumeSession: false,
      });
      this.cachedCaps = caps;
      return {
        provider: "codex",
        available: false,
        binaryFound: verInfo.found,
        version: null,
        loginStatus: "unknown",
        loginDetails: "CLI unavailable",
        capabilities: caps,
        usage: this.unknownUsage("CLI unavailable"),
        issues,
        connectHint: getConnectGuidance("codex"),
      };
    }

    let loginVerified = false;
    let loginDetails = "Not authenticated";
    let usage = this.unknownUsage("Quota unavailable");
    const ch = spawnJsonRpcChannel(this.binary, CODEX_ARGS, {
      cwd: this.defaultCwd,
      protocol: "jsonrpc",
    });
    try {
      await ch.request("initialize", { clientInfo: CLIENT_INFO }, 20000);
      ch.send({ method: "initialized" });
      const accountRes = (await ch.request("account/read", { refreshToken: false })) as {
        account?: { type?: string };
      };
      if (accountRes?.account?.type === "chatgpt") {
        loginVerified = true;
        loginDetails = "Verified ChatGPT official login";
      } else {
        issues.push("Codex is not signed in with a ChatGPT account.");
      }

      try {
        const rateRes = (await ch.request("account/rateLimits/read", {})) as {
          rateLimits?: { primary?: { usedPercent?: number }; secondary?: { usedPercent?: number } };
        };
        const used = rateRes?.rateLimits?.primary?.usedPercent;
        if (typeof used === "number") {
          const remaining = Math.max(0, Math.min(100, 100 - used));
          usage = {
            provider: "codex",
            source: "provider_api",
            reportedAt: new Date().toISOString(),
            remainingPercent: remaining,
            usedPercent: used,
            summary: `${remaining}% primary remaining (used ${used}%)`,
            overageRisk: "none_known",
          };
        }
      } catch {
        // leave usage as unknown
      }
    } catch (err) {
      issues.push(`Codex app-server probe failed: ${(err as Error).message}`);
    } finally {
      await ch.close();
    }

    const caps = evaluateCapabilities({
      provider: "codex",
      version: verInfo.version,
      officialLoginVerified: loginVerified,
      canReadUsage: usage.source !== "unknown",
      canResumeSession: loginVerified,
    });
    this.cachedCaps = caps;
    if (caps.highRiskDisabled && caps.highRiskDisabledReason) {
      issues.push(caps.highRiskDisabledReason);
    }

    return {
      provider: "codex",
      available: loginVerified,
      binaryFound: true,
      version: verInfo.version,
      loginStatus: loginVerified ? "verified" : "unauthenticated",
      loginDetails,
      capabilities: caps,
      usage,
      issues,
      connectHint: getConnectGuidance("codex"),
    };
  }

  capabilities(): ProviderCapabilities {
    return this.cachedCaps;
  }

  async start(opts: AdapterStartOptions): Promise<AdapterSessionHandle> {
    if (!this.cachedVersion) this.detectVersion(opts.cwd);
    const ch = await this.ensureChannel(opts.cwd);
    const res = (await ch.request("thread/start", {
      cwd: opts.cwd,
      approvalPolicy: "never",
      sandbox: opts.readOnly ? "read-only" : "workspace-write",
      ephemeral: false,
      ...(opts.model ? { model: opts.model } : {}),
    })) as { thread?: { id?: string } };

    const id = res?.thread?.id;
    if (!id) throw new Error("Codex thread/start returned no thread ID");
    this.threadId = id;
    return {
      provider: "codex",
      nativeSessionRef: id,
      nativeVersion: this.cachedVersion,
      model: opts.model ?? null,
      resumed: false,
    };
  }

  async resume(nativeSessionRef: string, opts: AdapterStartOptions): Promise<AdapterSessionHandle> {
    if (!this.cachedVersion) this.detectVersion(opts.cwd);
    const ch = await this.ensureChannel(opts.cwd);
    try {
      await ch.request("thread/resume", {
        threadId: nativeSessionRef, cwd: opts.cwd, model: opts.model ?? null,
        sandbox: opts.readOnly ? "read-only" : "workspace-write", approvalPolicy: "never",
      }, 20000);
      this.threadId = nativeSessionRef;
      return {
        provider: "codex",
        nativeSessionRef,
        nativeVersion: this.cachedVersion,
        model: opts.model ?? null,
        resumed: true,
      };
    } catch {
      // Fallback per spec: start a new native session if resume is unavailable
      return this.start(opts);
    }
  }

  async send(
    input: AdapterSendInput,
    onEvent?: (event: AdapterEvent) => void,
  ): Promise<AdapterTurnResult> {
    if (!this.channel || !this.threadId) {
      throw new Error("Codex session not started");
    }
    const threadId = this.threadId;
    const text = input.handoffContext
      ? `${input.handoffContext}\n\nUser request:\n${input.prompt}`
      : input.prompt;

    let responseText = "";
    let status: AdapterTurnResult["status"] = "failed";

    return new Promise<AdapterTurnResult>((resolve, reject) => {
      let settled = false;
      const removeCloseListener = this.channel!.onClose(() => {
        finish({ status: "failed", responseText, failureReason: "disconnect", error: "Agent process exited" });
      });
      const finish = (res: AdapterTurnResult) => {
        if (settled) return;
        settled = true;
        removeCloseListener();
        clearTimeout(timeout);
        unsubscribe();
        this.activeTurnId = null;
        resolve(res);
      };

      const unsubscribe = this.channel!.onEvent((msg) => {
        const params = msg.params as Record<string, unknown> | undefined;
        if (params?.threadId !== threadId) return;

        if (msg.method === "turn/started") {
          const turn = params.turn as { id?: string } | undefined;
          if (turn?.id) this.activeTurnId = turn.id;
        }
        if (
          msg.method === "item/reasoning/summaryTextDelta" ||
          msg.method === "item/reasoning/textDelta"
        ) {
          const delta = String(params.delta ?? "");
          if (delta) {
            onEvent?.({ type: "thinking", text: delta });
          }
        }
        if (msg.method === "item/started") {
          const item = params.item as
            | {
                type?: string;
                command?: string | string[];
                tool?: string;
                name?: string;
                changes?: Array<{ path?: string }>;
              }
            | undefined;
          if (item?.type === "commandExecution") {
            const cmd = Array.isArray(item.command) ? item.command.join(" ") : String(item.command ?? "");
            onEvent?.({ type: "tool_status", tool: "command", status: "started", ...(cmd ? { detail: cmd } : {}) });
          } else if (item?.type === "fileChange") {
            const paths = (item.changes ?? []).map((c) => c.path).filter(Boolean).join(", ");
            onEvent?.({ type: "tool_status", tool: "file_edit", status: "started", ...(paths ? { detail: paths } : {}) });
          } else if (item?.type === "mcpToolCall" || item?.type === "webSearch") {
            onEvent?.({
              type: "tool_status",
              tool: item.tool ?? item.name ?? item.type,
              status: "started",
            });
          }
        }
        if (msg.method === "item/agentMessage/delta") {
          const delta = String(params.delta ?? "");
          if (delta) {
            responseText += delta;
            onEvent?.({ type: "delta", text: delta });
          }
        }
        if (msg.method === "item/completed") {
          const item = params.item as
            | {
                type?: string;
                text?: string;
                status?: string;
                command?: string | string[];
                tool?: string;
                name?: string;
                changes?: Array<{ path?: string }>;
              }
            | undefined;
          if (item?.type === "agentMessage" && typeof item.text === "string") {
            responseText = item.text;
          } else if (item?.type === "commandExecution") {
            const cmd = Array.isArray(item.command) ? item.command.join(" ") : String(item.command ?? "");
            onEvent?.({
              type: "tool_status",
              tool: "command",
              status: item.status === "failed" ? "failed" : "completed",
              ...(cmd ? { detail: cmd } : {}),
            });
          } else if (item?.type === "fileChange") {
            const paths = (item.changes ?? []).map((c) => c.path).filter(Boolean).join(", ");
            onEvent?.({
              type: "tool_status",
              tool: "file_edit",
              status: item.status === "failed" ? "failed" : "completed",
              ...(paths ? { detail: paths } : {}),
            });
          } else if (item?.type === "mcpToolCall" || item?.type === "webSearch") {
            onEvent?.({
              type: "tool_status",
              tool: item.tool ?? item.name ?? item.type,
              status: item.status === "failed" ? "failed" : "completed",
            });
          }
        }
        if (msg.method === "turn/completed") {
          const turn = params.turn as {
            status?: string;
            error?: { message?: string; codexErrorInfo?: string };
          } | undefined;
          if (turn?.status === "completed") status = "completed";
          else if (turn?.status === "interrupted" || turn?.status === "cancelled") status = "cancelled";
          else status = "failed";
          finish({
            status, responseText: responseText.trim(), error: turn?.error?.message,
            ...(turn?.error?.codexErrorInfo === "usageLimitExceeded" ? { failureReason: "quota_exhausted" } : {}),
          });
        }
      });

      const timeout = setTimeout(() => {
        finish({
          status: "failed",
          responseText: responseText.trim(),
          error: "Codex turn timed out",
          failureReason: "timeout",
        });
      }, 120000);

      this.channel!.request("turn/start", {
        threadId,
        input: [{ type: "text", text }],
      }).catch((err: Error) => {
        if (settled) return;
        settled = true;
        removeCloseListener();
        clearTimeout(timeout);
        unsubscribe();
        reject(err);
      });
    });
  }

  async cancel(): Promise<void> {
    if (!this.channel || !this.threadId) return;
    try {
      await this.channel.request(
        "turn/interrupt",
        {
          threadId: this.threadId,
          ...(this.activeTurnId ? { turnId: this.activeTurnId } : {}),
        },
        5000,
      );
    } catch {
      // best effort
    }
  }

  async readUsage(): Promise<UsageReading> {
    if (!this.channel || this.channel.isClosed) {
      const p = await this.probe();
      return p.usage;
    }
    try {
      const rateRes = (await this.channel.request("account/rateLimits/read", {})) as {
        rateLimits?: { primary?: { usedPercent?: number } };
      };
      const used = rateRes?.rateLimits?.primary?.usedPercent;
      if (typeof used === "number") {
        const remaining = Math.max(0, Math.min(100, 100 - used));
        return {
          provider: "codex",
          source: "provider_api",
          reportedAt: new Date().toISOString(),
          remainingPercent: remaining,
          usedPercent: used,
          summary: `${remaining}% primary remaining (used ${used}%)`,
          overageRisk: "none_known",
        };
      }
    } catch {
      // fall through
    }
    return this.unknownUsage("Unable to read Codex rate limits");
  }

  async close(): Promise<void> {
    if (this.channel) {
      await this.channel.close();
      this.channel = null;
    }
    this.threadId = null;
    this.activeTurnId = null;
  }

  private unknownUsage(summary: string): UsageReading {
    return {
      provider: "codex",
      source: "unknown",
      reportedAt: new Date().toISOString(),
      remainingPercent: null,
      usedPercent: null,
      summary,
      overageRisk: "unknown",
    };
  }
}
