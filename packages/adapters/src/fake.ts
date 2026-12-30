import { randomUUID } from "node:crypto";
import type { ModelInfo, ProviderCapabilities, ProviderId, UsageReading } from "@kynro/protocol";
import { evaluateCapabilities, getConnectGuidance } from "./capabilities.js";
import type {
  AdapterEvent,
  AdapterSendInput,
  AdapterSessionHandle,
  AdapterStartOptions,
  AdapterTurnResult,
  AgentAdapter,
  ProbeResult,
} from "./types.js";

export type FakeTurnHandler = (
  input: AdapterSendInput,
  ctx: {
    provider: ProviderId;
    sessionRef: string;
    turnCount: number;
    signal: AbortSignal;
    emit: (event: AdapterEvent) => void;
  },
) => Promise<AdapterTurnResult>;

export interface FakeAdapterOptions {
  provider?: ProviderId;
  version?: string | null;
  available?: boolean;
  loginVerified?: boolean;
  remainingPercent?: number | null;
  overageRisk?: UsageReading["overageRisk"];
  windows?: UsageReading["windows"];
  canResumeSession?: boolean;
  tierOverride?: ProviderCapabilities["tier"];
  onTurn?: FakeTurnHandler;
  models?: ModelInfo[];
}

export class FakeAdapter implements AgentAdapter {
  readonly provider: ProviderId;
  private opts: FakeAdapterOptions;
  private activeSessionRef: string | null = null;
  private turnCount = 0;
  private currentAbort: AbortController | null = null;
  readonly history: Array<{ sessionRef: string; prompt: string; handoffContext?: string }> = [];
  readonly resumedRefs: string[] = [];

  constructor(opts: FakeAdapterOptions = {}) {
    this.provider = opts.provider ?? "fake";
    this.opts = opts;
  }

  createInstance(): FakeAdapter {
    return new FakeAdapter(this.opts);
  }

  private buildCaps(): ProviderCapabilities {
    const base = evaluateCapabilities({
      provider: this.provider === "codex" || this.provider === "agy" || this.provider === "claude"
        ? this.provider
        : "fake",
      version: this.opts.available === false ? null : (this.opts.version ?? "1.0.0"),
      officialLoginVerified: this.opts.available !== false && this.opts.loginVerified !== false,
      canReadUsage: this.opts.remainingPercent !== null,
      canResumeSession: this.opts.canResumeSession !== false,
    });
    return {
      ...base,
      provider: this.provider,
      ...(this.opts.tierOverride ? { tier: this.opts.tierOverride } : {}),
    };
  }

  async probe(): Promise<ProbeResult> {
    const available = this.opts.available !== false;
    const loginVerified = available && this.opts.loginVerified !== false;
    const caps = this.buildCaps();
    const usage = await this.readUsage();
    const issues: string[] = [];
    if (!available) issues.push(`CLI binary for '${this.provider}' not found.`);
    else if (!loginVerified) issues.push(`Official login for '${this.provider}' is not active.`);
    if (caps.highRiskDisabled && caps.highRiskDisabledReason) {
      issues.push(caps.highRiskDisabledReason);
    }
    return {
      provider: this.provider,
      available,
      binaryFound: available,
      version: caps.version,
      loginStatus: !available ? "unknown" : loginVerified ? "verified" : "unauthenticated",
      loginDetails: loginVerified ? "Fake verified official login" : "Not signed in",
      capabilities: caps,
      usage,
      issues,
      connectHint: getConnectGuidance(this.provider),
    };
  }

  capabilities(): ProviderCapabilities {
    return this.buildCaps();
  }

  async start(opts: AdapterStartOptions): Promise<AdapterSessionHandle> {
    this.activeSessionRef = `fake_${this.provider}_${randomUUID().slice(0, 8)}`;
    return {
      provider: this.provider,
      nativeSessionRef: this.activeSessionRef,
      nativeVersion: this.buildCaps().version,
      model: opts.model ?? `${this.provider}-default`,
      resumed: false,
    };
  }

  async resume(nativeSessionRef: string, opts: AdapterStartOptions): Promise<AdapterSessionHandle> {
    this.activeSessionRef = nativeSessionRef;
    this.resumedRefs.push(nativeSessionRef);
    return {
      provider: this.provider,
      nativeSessionRef,
      nativeVersion: this.buildCaps().version,
      model: opts.model ?? `${this.provider}-default`,
      resumed: true,
    };
  }

  async send(
    input: AdapterSendInput,
    onEvent?: (event: AdapterEvent) => void,
  ): Promise<AdapterTurnResult> {
    if (!this.activeSessionRef) {
      await this.start({ cwd: process.cwd() });
    }
    this.turnCount += 1;
    const sessionRef = this.activeSessionRef!;
    this.history.push({
      sessionRef,
      prompt: input.prompt,
      ...(input.handoffContext ? { handoffContext: input.handoffContext } : {}),
    });

    const abort = new AbortController();
    this.currentAbort = abort;
    const emit = (ev: AdapterEvent) => onEvent?.(ev);

    try {
      if (this.opts.onTurn) {
        return await this.opts.onTurn(input, {
          provider: this.provider,
          sessionRef,
          turnCount: this.turnCount,
          signal: abort.signal,
          emit,
        });
      }

      if (abort.signal.aborted) {
        return { status: "cancelled", responseText: "" };
      }

      const reply = `[${this.provider}] Handled: ${input.prompt}`;
      emit({ type: "delta", text: reply });
      return { status: "completed", responseText: reply };
    } finally {
      if (this.currentAbort === abort) {
        this.currentAbort = null;
      }
    }
  }

  async cancel(): Promise<void> {
    this.currentAbort?.abort();
  }

  async readUsage(): Promise<UsageReading> {
    const remaining = this.opts.remainingPercent === undefined ? 80 : this.opts.remainingPercent;
    return {
      provider: this.provider,
      source: remaining === null ? "unknown" : "provider_api",
      reportedAt: new Date().toISOString(),
      remainingPercent: remaining,
      usedPercent: remaining === null ? null : 100 - remaining,
      summary: remaining === null ? "Unknown" : `${remaining}% remaining`,
      overageRisk: this.opts.overageRisk ?? "none_known",
      ...(this.opts.windows ? { windows: this.opts.windows } : {}),
    };
  }

  async listModels(): Promise<ModelInfo[]> {
    return this.opts.models ?? [];
  }

  async close(): Promise<void> {
    await this.cancel();
    this.activeSessionRef = null;
  }
}
