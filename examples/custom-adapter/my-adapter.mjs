import { randomUUID } from "node:crypto";
import { buildSanitizedEnv } from "@kynro/adapters";

/**
 * Example custom adapter implementing the @kynro/adapters AgentAdapter contract.
 * Demonstrates:
 * - Zero API key leakage (uses buildSanitizedEnv)
 * - Explicit capability declaration & Unknown usage when quota is unavailable
 * - Clean start, resume, send, cancel, and close lifecycle
 */
export class ExampleCustomAdapter {
  constructor(opts = {}) {
    this.provider = opts.provider ?? "custom-echo";
    this.version = opts.version ?? "1.0.0";
    this.sessionRef = null;
    this.aborted = false;
  }

  capabilities() {
    return {
      provider: this.provider,
      version: this.version,
      tier: "primary",
      officialLoginVerified: true,
      canLead: true,
      canEditFiles: true,
      canRunCommands: true,
      canResumeSession: true,
      canInterrupt: true,
      canReadUsage: false,
      canReadProject: true, // Whether it can open files in the `cwd` it is started with.
      highRiskDisabled: false,
      notes: ["Reference custom adapter plugin"],
    };
  }

  async probe() {
    // Demonstrate sanitized env inspection (no API keys present)
    const env = buildSanitizedEnv();
    return {
      provider: this.provider,
      available: true,
      binaryFound: true,
      version: this.version,
      loginStatus: "verified",
      loginDetails: `Custom local adapter (sanitized env keys: ${Object.keys(env).length})`,
      capabilities: this.capabilities(),
      usage: await this.readUsage(),
      issues: [],
      connectHint: "No external sign-in required for ExampleCustomAdapter.",
    };
  }

  async start(opts) {
    this.sessionRef = `custom_${randomUUID().slice(0, 8)}`;
    return {
      provider: this.provider,
      nativeSessionRef: this.sessionRef,
      nativeVersion: this.version,
      model: opts.model ?? "custom-v1",
      resumed: false,
    };
  }

  async resume(nativeSessionRef, opts) {
    this.sessionRef = nativeSessionRef;
    return {
      provider: this.provider,
      nativeSessionRef,
      nativeVersion: this.version,
      model: opts.model ?? "custom-v1",
      resumed: true,
    };
  }

  async send(input, onEvent) {
    this.aborted = false;
    if (!this.sessionRef) await this.start({ cwd: process.cwd() });
    if (this.aborted) return { status: "cancelled", responseText: "" };
    const text = `[${this.provider}] ${input.prompt}`;
    onEvent?.({ type: "delta", text });
    return { status: "completed", responseText: text };
  }

  async cancel() {
    this.aborted = true;
  }

  async readUsage() {
    return {
      provider: this.provider,
      source: "unknown",
      reportedAt: new Date().toISOString(),
      remainingPercent: null,
      usedPercent: null,
      summary: "Unknown",
      overageRisk: "none_known",
    };
  }

  async close() {
    this.sessionRef = null;
  }
}
