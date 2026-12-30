import type { ModelInfo, ProviderCapabilities, ProviderId, UsageReading } from "@kynro/protocol";

export interface ProbeResult {
  provider: ProviderId;
  available: boolean;
  binaryFound: boolean;
  version: string | null;
  loginStatus: "verified" | "unauthenticated" | "unknown";
  loginDetails: string;
  capabilities: ProviderCapabilities;
  usage: UsageReading;
  issues: string[];
  connectHint: string;
}

export interface ProbeOptions {
  /** Model about to be used. `null` means the provider default; omitted means the current session's. */
  model?: string | null;
}

export interface AdapterStartOptions {
  cwd: string;
  model?: string | null;
  readOnly?: boolean;
}

export interface AdapterSessionHandle {
  provider: ProviderId;
  nativeSessionRef: string;
  nativeVersion: string | null;
  model: string | null;
  resumed: boolean;
}

export interface ToolActionProposal {
  id: string;
  kind: "file_read" | "file_write" | "command_run";
  path?: string;
  content?: string;
  command?: string;
  args?: string[];
  cwd?: string;
}

export interface ToolActionResult {
  ok: boolean;
  status: "allowed" | "denied" | "waiting_approval" | "error";
  output?: string;
  approvalId?: string;
  error?: string;
}

export interface AdapterSendInput {
  prompt: string;
  handoffContext?: string;
  /** How long the turn may take; adapters default to two minutes. */
  timeoutMs?: number;
  executeTool?: (proposal: ToolActionProposal) => Promise<ToolActionResult>;
}

export type AdapterEvent =
  | { type: "thinking"; text: string }
  | { type: "delta"; text: string }
  | {
      type: "tool_status";
      tool: string;
      status: "started" | "running" | "completed" | "failed" | string;
      detail?: string;
    }
  | { type: "notice"; message: string };

export interface AdapterTurnResult {
  status: "completed" | "cancelled" | "failed" | "waiting_approval";
  responseText: string;
  failureReason?: "quota_exhausted" | "timeout" | "disconnect";
  pendingApprovalIds?: string[];
  error?: string;
}

export interface AgentAdapter {
  readonly provider: ProviderId;
  createInstance?(): AgentAdapter;
  probe(opts?: ProbeOptions): Promise<ProbeResult>;
  capabilities(): ProviderCapabilities;
  start(opts: AdapterStartOptions): Promise<AdapterSessionHandle>;
  resume(nativeSessionRef: string, opts: AdapterStartOptions): Promise<AdapterSessionHandle>;
  send(input: AdapterSendInput, onEvent?: (event: AdapterEvent) => void): Promise<AdapterTurnResult>;
  cancel(): Promise<void>;
  readUsage(): Promise<UsageReading>;
  /** Models the signed-in account can select. Sends no prompt. */
  listModels?(): Promise<ModelInfo[]>;
  close(): Promise<void>;
}
