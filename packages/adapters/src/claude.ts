import { randomUUID } from "node:crypto";
import type { ModelInfo, ProviderCapabilities, UsageReading } from "@kynro/protocol";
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
import { parseClaudeRateLimit, unknownUsage, withoutExpiredWindows } from "./usage.js";

const CLAUDE_ARGS = [
  "-p",
  "--safe-mode",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--tools",
  "",
  "--permission-mode",
  "dontAsk",
  "--no-session-persistence",
];

// Limits belong to the signed-in account, so every instance in this process shares the last figures.
let lastAccountUsage: UsageReading | null = null;

export class ClaudeAdapter implements AgentAdapter {
  readonly provider = "claude" as const;
  private readonly binary: string;
  private readonly defaultCwd: string;
  private channel: JsonRpcChannel | null = null;
  private lastStart: AdapterStartOptions | null = null;
  private cachedVersion: string | null = null;
  private cachedCaps: ProviderCapabilities;

  constructor(opts: { binary?: string; cwd?: string } = {}) {
    this.binary = opts.binary ?? "claude";
    this.defaultCwd = opts.cwd ?? process.cwd();
    this.cachedCaps = evaluateCapabilities({
      provider: "claude",
      version: null,
      officialLoginVerified: false,
      canReadUsage: false,
      canResumeSession: false,
    });
  }

  private async detectVersion(
    cwd: string,
  ): Promise<{ found: boolean; version: string | null; error?: string }> {
    const res = await runSafeCli(this.binary, ["--version"], cwd);
    if (!res.ok) {
      return { found: res.code !== "ENOENT", version: null, error: res.message };
    }
    const ver = res.stdout.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
    this.cachedVersion = ver;
    return { found: true, version: ver };
  }

  async probe(): Promise<ProbeResult> {
    const issues: string[] = [];
    const verInfo = await this.detectVersion(this.defaultCwd);
    const usage = await this.readUsage();
    if (!verInfo.found || !verInfo.version) {
      issues.push(verInfo.error ?? "claude CLI not found on PATH.");
      const caps = evaluateCapabilities({
        provider: "claude",
        version: null,
        officialLoginVerified: false,
        canReadUsage: false,
        canResumeSession: false,
      });
      this.cachedCaps = caps;
      return {
        provider: "claude",
        available: false,
        binaryFound: verInfo.found,
        version: null,
        loginStatus: "unknown",
        loginDetails: "CLI unavailable",
        capabilities: caps,
        usage,
        issues,
        connectHint: getConnectGuidance("claude"),
      };
    }

    let loginVerified = false;
    let loginDetails = "Not authenticated";
    const authRes = await runSafeCli(this.binary, ["auth", "status"], this.defaultCwd);
    if (authRes.ok) {
      try {
        const parsed = JSON.parse(authRes.stdout) as { loggedIn?: boolean; authMethod?: string };
        loginVerified = Boolean(parsed.loggedIn && parsed.authMethod === "claude.ai");
        loginDetails = loginVerified
          ? "Verified claude.ai subscription login (experimental tier)"
          : `Auth method: ${parsed.authMethod ?? "none"}`;
      } catch {
        issues.push("Could not parse `claude auth status` output.");
      }
    } else {
      issues.push(`claude auth status failed: ${authRes.message}`);
    }

    let controlOk = false;
    const ch = spawnJsonRpcChannel(this.binary, CLAUDE_ARGS, {
      cwd: this.defaultCwd,
      protocol: "claude_control",
    });
    try {
      const init = await ch.request("initialize", {}, 20000);
      controlOk = Boolean(init);
    } catch (err) {
      issues.push(`Claude stream-json initialize failed: ${(err as Error).message}`);
    } finally {
      await ch.close();
    }

    const caps = evaluateCapabilities({
      provider: "claude",
      version: verInfo.version,
      officialLoginVerified: loginVerified && controlOk,
      canReadUsage: false,
      canResumeSession: false,
    });
    this.cachedCaps = caps;
    if (caps.highRiskDisabledReason) issues.push(caps.highRiskDisabledReason);

    return {
      provider: "claude",
      available: loginVerified && controlOk,
      binaryFound: true,
      version: verInfo.version,
      loginStatus: loginVerified ? "verified" : "unauthenticated",
      loginDetails,
      capabilities: caps,
      usage,
      issues,
      connectHint: getConnectGuidance("claude"),
    };
  }

  capabilities(): ProviderCapabilities {
    return this.cachedCaps;
  }

  async start(opts: AdapterStartOptions): Promise<AdapterSessionHandle> {
    if (!this.cachedVersion) await this.detectVersion(opts.cwd);
    const args = opts.model ? [...CLAUDE_ARGS, "--model", opts.model] : CLAUDE_ARGS;
    const ch = spawnJsonRpcChannel(this.binary, args, {
      cwd: opts.cwd,
      protocol: "claude_control",
    });
    await ch.request("initialize", {}, 20000);
    this.channel = ch;
    this.lastStart = opts;
    return {
      provider: "claude",
      nativeSessionRef: `claude_${randomUUID().slice(0, 8)}`,
      nativeVersion: this.cachedVersion,
      model: opts.model ?? null,
      resumed: false,
    };
  }

  async resume(_nativeSessionRef: string, opts: AdapterStartOptions): Promise<AdapterSessionHandle> {
    return this.start(opts);
  }

  async send(
    input: AdapterSendInput,
    onEvent?: (event: AdapterEvent) => void,
  ): Promise<AdapterTurnResult> {
    // Cancelling a turn ends the Claude process; start a new one for the next turn.
    if ((!this.channel || this.channel.isClosed) && this.lastStart) await this.start(this.lastStart);
    if (!this.channel) throw new Error("Claude session not started");
    const text = input.handoffContext
      ? `${input.handoffContext}\n\nUser request:\n${input.prompt}`
      : input.prompt;

    let responseText = "";
    return new Promise<AdapterTurnResult>((resolve) => {
      let settled = false;
      const removeCloseListener = this.channel!.onClose(() => {
        finish({ status: "failed", responseText, failureReason: "disconnect", error: "Agent process exited" });
      });
      const finish = (res: AdapterTurnResult) => {
        if (settled) return;
        settled = true;
        removeCloseListener();
        clearTimeout(timer);
        unsub();
        resolve(res);
      };
      const unsub = this.channel!.onEvent((msg) => {
        if (msg.type === "rate_limit_event") {
          lastAccountUsage = parseClaudeRateLimit(msg) ?? lastAccountUsage;
        }
        if (msg.type === "stream_event") {
          const event = msg.event as
            | { type?: string; delta?: { type?: string; thinking?: string; text?: string } }
            | undefined;
          if (event?.type === "content_block_delta") {
            if (event.delta?.type === "thinking_delta" && event.delta.thinking) {
              onEvent?.({ type: "thinking", text: event.delta.thinking });
            } else if (event.delta?.type === "text_delta" && event.delta.text) {
              responseText += event.delta.text;
              onEvent?.({ type: "delta", text: event.delta.text });
            }
          }
        }
        if (msg.type === "assistant") {
          const message = msg.message as
            | {
                content?: Array<{
                  type?: string;
                  text?: string;
                  thinking?: string;
                  name?: string;
                  input?: Record<string, unknown>;
                }>;
              }
            | undefined;
          for (const block of message?.content ?? []) {
            if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
              onEvent?.({ type: "thinking", text: block.thinking });
            } else if (block.type === "tool_use" && block.name) {
              const detail =
                typeof block.input?.command === "string"
                  ? block.input.command
                  : typeof block.input?.path === "string"
                    ? block.input.path
                    : undefined;
              onEvent?.({
                type: "tool_status",
                tool: block.name,
                status: "started",
                ...(detail ? { detail } : {}),
              });
            } else if (block.type === "text" && typeof block.text === "string" && block.text) {
              responseText += block.text;
              onEvent?.({ type: "delta", text: block.text });
            }
          }
        }
        if (msg.type === "result") {
          const isError = Boolean(msg.is_error);
          finish({
            status: isError ? "failed" : "completed",
            responseText: responseText.trim() || String(msg.result ?? ""),
            ...(isError ? { error: String(msg.result ?? "Claude turn failed") } : {}),
          });
        }
      });

      const timer = setTimeout(() => {
        finish({ status: "failed", responseText: responseText.trim(), failureReason: "timeout", error: "Claude turn timed out" });
      }, input.timeoutMs ?? 120000);

      this.channel!.send({
        type: "user",
        message: { role: "user", content: text },
      });
    });
  }

  async cancel(): Promise<void> {
    await this.close();
  }

  async readUsage(): Promise<UsageReading> {
    return (
      (lastAccountUsage && withoutExpiredWindows(lastAccountUsage)) ??
      unknownUsage("claude", "Unknown until the first Claude turn in this session")
    );
  }

  async listModels(): Promise<ModelInfo[]> {
    const ch = spawnJsonRpcChannel(this.binary, CLAUDE_ARGS, { cwd: this.defaultCwd, protocol: "claude_control" });
    try {
      const init = (await ch.request("initialize", {}, 20000)) as {
        models?: Array<{ value: string; displayName?: string; description?: string }>;
      };
      // "default" is the same as naming no model, which the picker already offers.
      return (init.models ?? [])
        .filter((m) => m.value !== "default")
        .map((m) => ({
          id: m.value,
          name: m.displayName || m.value,
          ...(m.description ? { description: m.description } : {}),
        }));
    } finally {
      await ch.close();
    }
  }

  async close(): Promise<void> {
    if (this.channel) {
      await this.channel.close();
      this.channel = null;
    }
  }
}
