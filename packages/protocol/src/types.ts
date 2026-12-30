export const PROTOCOL_VERSION = "1.0" as const;

export type ProviderId = "codex" | "agy" | "claude" | "fake" | (string & {});

export type SupportTier = "primary" | "experimental" | "unsupported";

export type SessionMode = "foreground" | "background";

export type SessionStatus = "active" | "paused" | "stopped" | "corrupted_readonly";

export type DataClassification = "public" | "workspace" | "restricted" | "secret";

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "denied"
  | "expired"
  | "invalidated"
  | "executing"
  | "executed"
  | "failed";

export type ActionKind =
  | "file_read"
  | "file_write"
  | "command_run"
  | "install_dependency"
  | "git_commit"
  | "git_push"
  | "destructive"
  | "data_share";

export type BuiltinRole =
  | "lead" | "planner" | "designer" | "implementer" | "frontend" | "backend" | "reviewer" | "qa" | "general";

/** A built-in role or the name of one the user created. */
export type AgentRole = BuiltinRole | (string & {});

/**
 * What a member does in a team. `plan` members read the project and write the plan, `implement` members
 * carry out its tasks, and `review` members check the results. `flexible` members do whatever is needed.
 */
export type RoleMode = "plan" | "implement" | "review" | "flexible";

export interface RoleInfo {
  role: AgentRole;
  mode: RoleMode;
  summary: string;
  instructions?: string;
  custom?: boolean;
}

/** The Master's reply to a request made to the team. */
export interface TeamQuestion {
  question: string;
  /** Two to four choices. The first one is recommended. */
  options: Array<{ label: string; description?: string }>;
}

export interface MasterReply {
  message: string;
  /** A brief for the planner, when the request changes files. */
  goal: string | null;
  /** Decisions only the user can make. The work waits for the answers. */
  questions?: TeamQuestion[];
  /** What the Master decided without asking. */
  assumptions?: string[];
}

/** What the team did about a request, or why it stopped. */
export interface TeamReport {
  status: "completed" | "blocked" | "waiting_approval";
  /** The Master's words. Empty when it could not write them; everything else comes from Kynro's own records. */
  summary: string;
  howToRun: string;
  tasks: Array<{
    id: string;
    title: string;
    owner: string | null;
    /** Who approved the changes. */
    reviewer: string | null;
    files: string[];
    /** Why the task is not finished. */
    problem: string | null;
  }>;
  files: string[];
  /** The command that passed, or null when nothing needed tests. */
  tests: string | null;
  packages: string[];
  assumptions: string[];
  /** What the final review still asks for. */
  remarks: string;
  /** The installation that must be approved before the work goes on. */
  approvalId?: string;
}

export type TaskStatus =
  | "pending"
  | "queued"
  | "running"
  | "reported"
  | "in_review"
  | "verified"
  | "failed"
  | "paused";

export type MessageKind =
  | "question"
  | "answer"
  | "handoff"
  | "review_request"
  | "review_verdict"
  | "broadcast"
  | "notice";

export type ReceiptStatus = "queued" | "delivered" | "read" | "unknown" | "failed";

export interface ProviderCapabilities {
  provider: ProviderId;
  version: string | null;
  tier: SupportTier;
  officialLoginVerified: boolean;
  canLead: boolean;
  canEditFiles: boolean;
  canRunCommands: boolean;
  canResumeSession: boolean;
  canInterrupt: boolean;
  canReadUsage: boolean;
  /** Whether the agent can open the files of a project it is given. Planning needs that. */
  canReadProject: boolean;
  highRiskDisabled: boolean;
  highRiskDisabledReason?: string;
  notes: string[];
}

export interface UsageWindow {
  kind: "five_hour" | "weekly";
  /** Model group sharing this limit, for providers with several (e.g. "Gemini Models"). */
  group?: string;
  remainingPercent: number;
  resetsAt: string | null;
}

export interface UsageReading {
  provider: ProviderId;
  source: "provider_api" | "provider_cli" | "estimated" | "unknown";
  reportedAt: string;
  remainingPercent: number | null;
  usedPercent: number | null;
  summary: string;
  overageRisk: "none_known" | "possible" | "unknown";
  /** Rolling limits reported by the provider. Live only; not stored in SQLite. */
  windows?: UsageWindow[];
  /** The `UsageWindow.group` used by the current model, when known. */
  activeGroup?: string;
}

export interface ModelInfo {
  /** Value accepted by `/model <provider>/<id>`. */
  id: string;
  name: string;
  description?: string;
  isDefault?: boolean;
}

export type MemberMode = "default" | "plan";

export interface TeamMember {
  instanceId: string;
  provider: ProviderId;
  model: string | null;
  role: AgentRole;
  /** `plan` keeps the member to planning, whatever its role does. */
  mode?: MemberMode;
  /** Set for roles the user created. */
  roleMode?: RoleMode;
  roleInstructions?: string;
  priority: number;
  status: "ready" | "busy" | "unavailable" | "paused";
  worktreePath: string | null;
  capabilities: ProviderCapabilities;
}

export interface TaskEvidence {
  diffHash: string;
  diffArtifactId?: string;
  testOutputArtifactId?: string;
  testsPassed: boolean;
  testCommands: string[];
  reportedBy: string;
  reportedAt: string;
}

export interface TaskNode {
  id: string;
  sessionId: string;
  title: string;
  description?: string;
  roleHint?: AgentRole;
  status: TaskStatus;
  ownerInstanceId: string | null;
  dependsOn: string[];
  claimedPaths: string[];
  createdEpoch: number;
  evidence?: TaskEvidence | null;
  reviewRound: number;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewRecord {
  id: string;
  sessionId: string;
  taskId: string;
  authorInstanceId: string;
  reviewerInstanceId: string;
  round: number;
  diffHash: string;
  verdict: "pending" | "approved" | "changes_requested" | "rejected";
  comments: string;
  createdAt: string;
  completedAt?: string;
}

/** What a task changed and what reviewers said about it. */
export interface TaskDetail {
  /** Unified diff including new files; empty until the task has produced a candidate. */
  diff: string;
  reviews: ReviewRecord[];
}

export interface AgentMessage {
  id: string;
  protocolVersion: typeof PROTOCOL_VERSION;
  sessionId: string;
  taskId: string | null;
  threadId: string;
  seq: number;
  from: string;
  to: string;
  kind: MessageKind;
  replyTo: string | null;
  ttlSeconds: number;
  classification: DataClassification;
  dedupeKey: string;
  body: string;
  artifactIds: string[];
  createdAt: string;
}

export interface MessageReceipt {
  messageId: string;
  receiver: string;
  status: ReceiptStatus;
  updatedAt: string;
}

export interface BackgroundConsent {
  consentedBy: string;
  consentedAt: string;
  expiresAt: string;
  ttlMinutes: number;
  budgetCapSummary: string;
  allowedProviders: ProviderId[];
}

export interface ApprovalRecord {
  id: string;
  sessionId: string;
  actorId: string;
  masterEpoch: number;
  actionKind: ActionKind;
  command: string;
  args: string[];
  cwd: string;
  scopeSummary: string;
  denialConsequence: string;
  contentHash: string;
  policyVersion: string;
  idempotencyKey: string;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
  decisionNote?: string;
}

export interface SessionSnapshot {
  protocolVersion: typeof PROTOCOL_VERSION;
  sessionId: string;
  projectRoot: string;
  status: SessionStatus;
  mode: SessionMode;
  backgroundConsent: BackgroundConsent | null;
  masterProvider: ProviderId | null;
  masterModel: string | null;
  masterEpoch: number;
  lastSeq: number;
  budgetSummary: string;
  forbidExtraCost: boolean;
  pendingApprovals: ApprovalRecord[];
  activeTurnId: string | null;
  allowedProviders: ProviderId[];
  /** Whether agents that are not fully verified, such as Claude Code, may be used. */
  allowExperimental: boolean;
  /** Whether the user confirms a plan before the team starts on it. */
  confirmPlan: boolean;
  dataScopes: Record<string, string[]>;
  team: TeamMember[];
  updatedAt: string;
}

export type SessionEventType =
  | "session.created"
  | "session.resumed"
  | "session.paused"
  | "session.stopped"
  | "master.switched"
  | "master.switch_rejected"
  | "turn.started"
  | "turn.thinking"
  | "turn.progress"
  | "turn.delta"
  | "turn.completed"
  | "turn.cancelled"
  | "turn.failed"
  | "agent.started"
  | "agent.thinking"
  | "agent.delta"
  | "agent.tool"
  | "agent.completed"
  | "agent.failed"
  | "tool.authorized"
  | "tool.denied"
  | "tool.executed"
  | "approval.requested"
  | "approval.approved"
  | "approval.denied"
  | "approval.invalidated"
  | "usage.updated"
  | "team.updated"
  | "team.progress"
  | "plan.created"
  | "plan.rejected"
  | "task.assigned"
  | "task.completed"
  | "task.verified"
  | "message.sent"
  | "message.delivered"
  | "message.read"
  | "review.requested"
  | "review.completed"
  | "apply.completed"
  | "apply.paused"
  | "failover.triggered"
  | "failover.paused"
  | "background.enabled"
  | "background.expired"
  | "error.raised";

export interface SessionEvent<T extends Record<string, unknown> = Record<string, unknown>> {
  protocolVersion: typeof PROTOCOL_VERSION;
  eventId: string;
  sessionId: string;
  seq: number;
  masterEpoch: number;
  type: SessionEventType;
  actor: string;
  timestamp: string;
  payload: T;
}

export interface TurnSummary {
  turnId: string;
  masterProvider: ProviderId;
  masterModel: string | null;
  masterEpoch: number;
  status: "completed" | "cancelled" | "failed" | "waiting_approval";
  responseText: string;
  failureReason?: "quota_exhausted" | "timeout" | "disconnect";
  appliedChanges: string[];
  unappliedChanges: string[];
  failedActions: string[];
  pendingApprovals: string[];
  testsRun: Array<{ command: string; passed: boolean; exitCode: number }>;
  durationMs: number;
  failoverNotice?: string;
}

export type WorkerMethod =
  | "ping"
  | "attach"
  | "observe"
  | "detach"
  | "snapshot"
  | "events.since"
  | "turn.submit"
  | "turn.cancel"
  | "master.switch"
  | "approval.decide"
  | "doctor"
  | "usage.read"
  | "models.list"
  | "settings.get"
  | "settings.update"
  | "team.dev"
  | "team.list"
  | "team.update"
  | "plan.create"
  | "plan.discard"
  | "plan.show"
  | "team.instruct"
  | "team.deliver"
  | "workspace.init"
  | "roles.list"
  | "role.save"
  | "role.remove"
  | "tasks.list"
  | "task.assign"
  | "task.run"
  | "task.show"
  | "message.send"
  | "message.broadcast"
  | "message.discuss"
  | "review.run"
  | "background.enable"
  | "failover.trigger"
  | "session.stop";

export interface WorkerRequest {
  protocolVersion: typeof PROTOCOL_VERSION;
  id: string;
  token: string;
  controllerId: string;
  method: WorkerMethod;
  params?: Record<string, unknown>;
}

export interface WorkerResponse {
  protocolVersion: typeof PROTOCOL_VERSION;
  id: string;
  ok: boolean;
  result?: unknown;
  error?: {
    code: string;
    message: string;
    retryable?: boolean;
  };
}

export interface WorkerPushFrame {
  protocolVersion: typeof PROTOCOL_VERSION;
  kind: "event";
  event: SessionEvent;
}

export type WorkerFrame = WorkerResponse | WorkerPushFrame;

export type ParsedCliCommand =
  | { kind: "prompt"; text: string }
  | { kind: "help" }
  | { kind: "doctor" }
  | { kind: "connect"; provider?: string }
  | { kind: "model"; target?: string }
  | { kind: "dev"; args: string[] }
  | { kind: "agents" }
  | { kind: "team"; args: string[] }
  | { kind: "role"; args: string[] }
  | { kind: "solo"; text: string }
  | { kind: "plan"; args: string[] }
  | { kind: "assign"; taskId?: string; instanceId?: string }
  | { kind: "tasks" }
  | { kind: "chat"; to?: string; message?: string }
  | { kind: "broadcast"; message?: string }
  | { kind: "discuss"; topic?: string }
  | { kind: "run"; args: string[] }
  | { kind: "review"; taskId?: string; reviewerId?: string }
  | { kind: "background"; args: string[] }
  | { kind: "status" }
  | { kind: "usage" }
  | { kind: "resume"; sessionId?: string }
  | { kind: "stop"; target?: string }
  | { kind: "settings"; args: string[] }
  | { kind: "approvals" }
  | { kind: "approve"; approvalId?: string }
  | { kind: "deny"; approvalId?: string; reason?: string }
  | { kind: "quit" }
  | { kind: "unknown"; command: string; raw: string };
