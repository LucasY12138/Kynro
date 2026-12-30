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
const AGY_ARGS = ["acp", "--sandbox", "--process-per-session", "--include-default-customizations=false"];

export class AgyAdapter implements AgentAdapter {
  readonly provider = "agy" as const;
  private readonly binary: string;
  private readonly defaultCwd: string;
  private channel: JsonRpcChannel | null = null;
  private sessionId: string | null = null;
  private cachedVersion: string | null = null;
  private cachedCaps: ProviderCapabilities;

  constructor(opts: { binary?: string; cwd?: string } = {}) {
    this.binary = opts.binary ?? "agy";
    this.defaultCwd = opts.cwd ?? process.cwd();
    this.cachedCaps = evaluateCapabilities({
      provider: "agy",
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

  private parseUsageFromCli(cwd: string): UsageReading {
    const res = runSafeCli(this.binary, ["usage", "--json"], cwd);
    if (!res.ok) {
      return this.unknownUsage("Unable to query agy usage");
    }
    try {
      const parsed = JSON.parse(res.stdout) as { status?: string; response?: string };
      if (parsed.status === "SUCCESS" && typeof parsed.response === "string") {
        const matches = [...parsed.response.matchAll(/Remaining\s+(\d+)%/g)].map((m) => Number(m[1]));
        const minRemaining = matches.length > 0 ? Math.min(...matches) : null;
        return {
          provider: "agy",
          source: minRemaining !== null ? "provider_cli" : "unknown",
          reportedAt: new Date().toISOString(),
          remainingPercent: minRemaining,
          usedPercent: minRemaining !== null ? 100 - minRemaining : null,
          summary: minRemaining !== null ? `Min ${minRemaining}% remaining across pools` : "Unknown",
          overageRisk: "none_known",
        };
      }
    } catch {
      // fall through
    }
    return this.unknownUsage("Unparseable agy usage output");
  }

  private async ensureChannel(cwd: string): Promise<{ channel: JsonRpcChannel; loadSupported: boolean }> {
    if (this.channel && !this.channel.isClosed) {
      return { channel: this.channel, loadSupported: this.cachedCaps.canResumeSession };
    }
    const ch = spawnJsonRpcChannel(this.binary, AGY_ARGS, {
      cwd,
      protocol: "jsonrpc",
    });
    try {
      const init = (await ch.request(
        "initialize",
        { protocolVersion: 1, clientInfo: CLIENT_INFO, clientCapabilities: {} },
        20000,
      )) as { protocolVersion?: number; agentCapabilities?: { loadSession?: boolean } };
      if (init?.protocolVersion !== 1) {
        throw new Error(`Unexpected ACP protocolVersion: ${String(init?.protocolVersion)}`);
      }
      this.channel = ch;
      return { channel: ch, loadSupported: Boolean(init?.agentCapabilities?.loadSession) };
    } catch (err) {
      await ch.close();
      throw err;
    }
  }

  async probe(): Promise<ProbeResult> {
    const issues: string[] = [];
    const verInfo = this.detectVersion(this.defaultCwd);
    if (!verInfo.found || !verInfo.version) {
      issues.push(verInfo.error ?? "agy CLI not found on PATH.");
      const caps = evaluateCapabilities({
        provider: "agy",
        version: null,
        officialLoginVerified: false,
        canReadUsage: false,
        canResumeSession: false,
      });
      this.cachedCaps = caps;
      return {
        provider: "agy",
        available: false,
        binaryFound: verInfo.found,
        version: null,
        loginStatus: "unknown",
        loginDetails: "CLI unavailable",
        capabilities: caps,
        usage: this.unknownUsage("CLI unavailable"),
        issues,
        connectHint: getConnectGuidance("agy"),
      };
    }

    const loginRes = runSafeCli(this.binary, ["login", "--status"], this.defaultCwd);
    const loginVerified = loginRes.ok && loginRes.stdout.includes("Google OAuth");
    const loginDetails = loginVerified
      ? "Verified Google OAuth official login"
      : "Not authenticated with Google OAuth";
    if (!loginVerified) issues.push("Antigravity CLI is not signed in via Google OAuth.");

    const usage = this.parseUsageFromCli(this.defaultCwd);

    let loadSupported = false;
    let acpOk = false;
    const ch = spawnJsonRpcChannel(this.binary, AGY_ARGS, {
      cwd: this.defaultCwd,
      protocol: "jsonrpc",
    });
    try {
      const init = (await ch.request(
        "initialize",
        { protocolVersion: 1, clientInfo: CLIENT_INFO, clientCapabilities: {} },
        20000,
      )) as { protocolVersion?: number; agentCapabilities?: { loadSession?: boolean } };
      acpOk = init?.protocolVersion === 1;
      loadSupported = Boolean(init?.agentCapabilities?.loadSession);
    } catch (err) {
      issues.push(`Antigravity ACP initialize failed: ${(err as Error).message}`);
    } finally {
      await ch.close();
    }

    const caps = evaluateCapabilities({
      provider: "agy",
      version: verInfo.version,
      officialLoginVerified: loginVerified && acpOk,
      canReadUsage: usage.source !== "unknown",
      canResumeSession: loadSupported,
    });
    this.cachedCaps = caps;
    if (caps.highRiskDisabled && caps.highRiskDisabledReason) {
      issues.push(caps.highRiskDisabledReason);
    }

    return {
      provider: "agy",
      available: loginVerified && acpOk,
      binaryFound: true,
      version: verInfo.version,
      loginStatus: loginVerified ? "verified" : "unauthenticated",
      loginDetails,
      capabilities: caps,
      usage,
      issues,
      connectHint: getConnectGuidance("agy"),
    };
  }

  capabilities(): ProviderCapabilities {
    return this.cachedCaps;
  }

  async start(opts: AdapterStartOptions): Promise<AdapterSessionHandle> {
    if (!this.cachedVersion) this.detectVersion(opts.cwd);
    const { channel } = await this.ensureChannel(opts.cwd);
    const res = (await channel.request(
      "session/new",
      { cwd: opts.cwd, mcpServers: [] },
      30000,
    )) as { sessionId?: string; models?: { currentModelId?: string } };
    if (!res?.sessionId) throw new Error("agy session/new returned no sessionId");
    if (opts.model && opts.model !== res.models?.currentModelId) {
      await channel.request("session/set_model", { sessionId: res.sessionId, modelId: opts.model });
    }
    this.sessionId = res.sessionId;
    return {
      provider: "agy",
      nativeSessionRef: res.sessionId,
      nativeVersion: this.cachedVersion,
      model: opts.model ?? res.models?.currentModelId ?? null,
      resumed: false,
    };
  }

  async resume(nativeSessionRef: string, opts: AdapterStartOptions): Promise<AdapterSessionHandle> {
    if (!this.cachedVersion) this.detectVersion(opts.cwd);
    const { channel, loadSupported } = await this.ensureChannel(opts.cwd);
    if (loadSupported) {
      try {
        await channel.request(
          "session/load",
          { cwd: opts.cwd, mcpServers: [], sessionId: nativeSessionRef },
          30000,
        );
        if (opts.model) await channel.request("session/set_model", { sessionId: nativeSessionRef, modelId: opts.model });
        this.sessionId = nativeSessionRef;
        return {
          provider: "agy",
          nativeSessionRef,
          nativeVersion: this.cachedVersion,
          model: opts.model ?? null,
          resumed: true,
        };
      } catch {
        // Fallback to new session
      }
    }
    return this.start(opts);
  }

  async send(
    input: AdapterSendInput,
    onEvent?: (event: AdapterEvent) => void,
  ): Promise<AdapterTurnResult> {
    if (!this.channel || !this.sessionId) {
      throw new Error("Antigravity session not started");
    }
    const sessionId = this.sessionId;
    const text = input.handoffContext
      ? `${input.handoffContext}\n\nUser request:\n${input.prompt}`
      : input.prompt;

    let responseText = "";
    const unsubscribe = this.channel.onEvent((msg) => {
      const params = msg.params as
        | {
            sessionId?: string;
            update?: {
              sessionUpdate?: string;
              content?: { text?: string };
              title?: string;
              status?: string;
              kind?: string;
            };
          }
        | undefined;
      if (params?.sessionId !== sessionId) return;
      const update = params.update;
      if (!update) return;
      if (update.sessionUpdate === "agent_thought_chunk") {
        const chunk = update.content?.text ?? "";
        if (chunk) {
          onEvent?.({ type: "thinking", text: chunk });
        }
      } else if (update.sessionUpdate === "agent_message_chunk") {
        const chunk = update.content?.text ?? "";
        if (chunk) {
          responseText += chunk;
          onEvent?.({ type: "delta", text: chunk });
        }
      } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        const tool = update.kind ?? update.title ?? "tool";
        const status =
          update.status === "completed" || update.status === "failed" || update.status === "running"
            ? update.status
            : "started";
        onEvent?.({
          type: "tool_status",
          tool,
          status,
          ...(update.title ? { detail: update.title } : {}),
        });
      } else if (update.sessionUpdate === "plan" && update.title) {
        onEvent?.({ type: "notice", message: update.title });
      }
    });

    try {
      const res = (await this.channel.request(
        "session/prompt",
        { sessionId, prompt: [{ type: "text", text }] },
        120000,
      )) as { stopReason?: string };
      const status =
        res?.stopReason === "end_turn"
          ? "completed"
          : res?.stopReason === "cancelled"
            ? "cancelled"
            : "failed";
      return {
        status, responseText: responseText.trim(),
        ...(status === "failed" ? { error: `ACP stopped: ${res?.stopReason ?? "unknown"}` } : {}),
      };
    } catch (err) {
      return {
        status: "failed",
        responseText: responseText.trim(),
        ...(this.channel?.isClosed ? { failureReason: "disconnect" as const } :
          (err as Error).message.includes("timed out") ? { failureReason: "timeout" as const } : {}),
        error: (err as Error).message,
      };
    } finally {
      unsubscribe();
    }
  }

  async cancel(): Promise<void> {
    if (!this.channel || !this.sessionId) return;
    try {
      this.channel.send({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: this.sessionId },
      });
    } catch {
      // ignore
    }
  }

  async readUsage(): Promise<UsageReading> {
    return this.parseUsageFromCli(this.defaultCwd);
  }

  async close(): Promise<void> {
    if (this.channel) {
      await this.channel.close();
      this.channel = null;
    }
    this.sessionId = null;
  }

  private unknownUsage(summary: string): UsageReading {
    return {
      provider: "agy",
      source: "unknown",
      reportedAt: new Date().toISOString(),
      remainingPercent: null,
      usedPercent: null,
      summary,
      overageRisk: "unknown",
    };
  }
}
