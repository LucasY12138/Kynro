import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  PROTOCOL_VERSION,
  sessionEventSchema,
  validateSchema,
  type ActionKind,
  type AgentMessage,
  type AgentRole,
  type RoleInfo,
  type RoleMode,
  type ApprovalRecord,
  type ApprovalStatus,
  type BackgroundConsent,
  type DataClassification,
  type MessageKind,
  type MessageReceipt,
  type ProviderCapabilities,
  type ProviderId,
  type ReceiptStatus,
  type ReviewRecord,
  type SessionEvent,
  type SessionEventType,
  type SessionMode,
  type SessionSnapshot,
  type SessionStatus,
  type TaskEvidence,
  type TaskNode,
  type TaskStatus,
  type TeamMember,
  type TurnSummary,
  type UsageReading,
} from "@kynro/protocol";
import { MIGRATIONS, type Migration } from "./migrations.js";
import { containsCredential, redactCredentials, redactText, redactValue } from "./redaction.js";

export interface StoreOptions {
  dbPath: string;
  migrations?: readonly Migration[];
  backupBeforeMigrate?: boolean;
}

export interface ProjectRecord {
  id: string;
  rootPath: string;
  policyVersion: string;
  allowedProviders: ProviderId[];
  dataScopes: Record<string, string[]>;
  forbidExtraCost: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AgentSessionRecord {
  id: string;
  sessionId: string;
  provider: ProviderId;
  model: string | null;
  capabilities: ProviderCapabilities;
  nativeSessionRef: string | null;
  nativeVersion: string | null;
  status: string;
  updatedAt: string;
}

export interface ActionExecutionRecord {
  idempotencyKey: string;
  sessionId: string;
  approvalId: string | null;
  masterEpoch: number;
  actorId: string;
  actionKind: ActionKind;
  command: string;
  args: string[];
  cwd: string;
  status: "executing" | "succeeded" | "failed" | "aborted_unknown";
  exitCode: number | null;
  outputRedacted: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface TurnRecord {
  id: string;
  sessionId: string;
  masterProvider: ProviderId;
  masterModel: string | null;
  masterEpoch: number;
  promptSummary: string;
  status: string;
  responseSummary: string | null;
  summary: TurnSummary | null;
  startedAt: string;
  finishedAt: string | null;
}

export class StoreReadOnlyError extends Error {
  constructor(message = "Store is in read-only recovery mode due to database integrity failure") {
    super(message);
    this.name = "StoreReadOnlyError";
  }
}

const MAX_DIFF_CHARS = 1_000_000;

export class SessionStore {
  readonly dbPath: string;
  readonly readOnlyRecovery: boolean;
  readonly recoveryReason: string | null;
  readonly lastBackupPath: string | null;
  private readonly db: DatabaseSync;
  private readonly migrations: readonly Migration[];

  constructor(options: StoreOptions) {
    this.dbPath = options.dbPath;
    this.migrations = options.migrations ?? MIGRATIONS;
    this.lastBackupPath = null;

    if (this.dbPath !== ":memory:") {
      mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    }

    const integrity = this.probeIntegrity(this.dbPath);
    if (!integrity.ok) {
      this.readOnlyRecovery = true;
      this.recoveryReason = integrity.reason;
      this.db = new DatabaseSync(":memory:");
      return;
    }

    this.readOnlyRecovery = false;
    this.recoveryReason = null;
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    if (this.dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }

    this.ensureMigrationsTable();
    const pending = this.getPendingMigrations();
    if (pending.length > 0) {
      if (
        options.backupBeforeMigrate !== false &&
        this.dbPath !== ":memory:" &&
        existsSync(this.dbPath) &&
        statSync(this.dbPath).size > 0
      ) {
        const backup = `${this.dbPath}.bak.${Date.now()}`;
        this.db.prepare("VACUUM INTO ?").run(backup);
        this.lastBackupPath = backup;
      }
      this.migrateUp();
    }
  }

  private probeIntegrity(dbPath: string): { ok: true } | { ok: false; reason: string } {
    if (dbPath === ":memory:" || !existsSync(dbPath) || statSync(dbPath).size === 0) {
      return { ok: true };
    }
    let probeDb: DatabaseSync | null = null;
    try {
      probeDb = new DatabaseSync(dbPath, { readOnly: true });
      const row = probeDb.prepare("PRAGMA quick_check").get() as
        | { quick_check?: string }
        | undefined;
      if (row?.quick_check !== "ok") {
        return { ok: false, reason: `PRAGMA quick_check failed: ${String(row?.quick_check)}` };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    } finally {
      try {
        probeDb?.close();
      } catch {
        // ignore
      }
    }
  }

  private assertWritable(): void {
    if (this.readOnlyRecovery) {
      throw new StoreReadOnlyError(this.recoveryReason ?? undefined);
    }
  }

  private ensureMigrationsTable(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
  }

  getSchemaVersion(): number {
    if (this.readOnlyRecovery) return 0;
    const row = this.db.prepare("SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations").get() as {
      v: number;
    };
    return Number(row.v);
  }

  getPendingMigrations(): Migration[] {
    const current = this.getSchemaVersion();
    return this.migrations.filter((m) => m.version > current).sort((a, b) => a.version - b.version);
  }

  migrateUp(targetVersion?: number): number[] {
    this.assertWritable();
    const applied: number[] = [];
    const pending = this.getPendingMigrations().filter(
      (m) => targetVersion === undefined || m.version <= targetVersion,
    );
    for (const migration of pending) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(migration.upSql);
        this.db
          .prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
          .run(migration.version, migration.name, new Date().toISOString());
        this.db.exec("COMMIT");
        applied.push(migration.version);
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
    return applied;
  }

  migrateDown(targetVersion = 0): number[] {
    this.assertWritable();
    const rolledBack: number[] = [];
    const current = this.getSchemaVersion();
    const toRevert = this.migrations
      .filter((m) => m.version <= current && m.version > targetVersion)
      .sort((a, b) => b.version - a.version);

    for (const migration of toRevert) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(migration.downSql);
        this.db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(migration.version);
        this.db.exec("COMMIT");
        rolledBack.push(migration.version);
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
    return rolledBack;
  }

  listTables(): string[] {
    if (this.readOnlyRecovery) return [];
    const rows = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  upsertProject(params: {
    rootPath: string;
    allowedProviders?: ProviderId[];
    dataScopes?: Record<string, string[]>;
    forbidExtraCost?: boolean;
    policyVersion?: string;
  }): ProjectRecord {
    this.assertWritable();
    const now = new Date().toISOString();
    const existing = this.db
      .prepare("SELECT * FROM projects WHERE root_path = ?")
      .get(params.rootPath) as Record<string, unknown> | undefined;

    if (existing) {
      const allowedProviders =
        params.allowedProviders ?? (JSON.parse(String(existing.allowed_providers_json)) as ProviderId[]);
      const dataScopes =
        params.dataScopes ?? (JSON.parse(String(existing.data_scopes_json)) as Record<string, string[]>);
      const forbidExtraCost =
        params.forbidExtraCost ?? Boolean(existing.forbid_extra_cost);
      const policyVersion = params.policyVersion ?? String(existing.policy_version);

      this.db
        .prepare(
          `UPDATE projects
           SET policy_version = ?, allowed_providers_json = ?, data_scopes_json = ?, forbid_extra_cost = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          policyVersion,
          JSON.stringify(allowedProviders),
          JSON.stringify(dataScopes),
          forbidExtraCost ? 1 : 0,
          now,
          String(existing.id),
        );
      return {
        id: String(existing.id),
        rootPath: String(existing.root_path),
        policyVersion,
        allowedProviders,
        dataScopes,
        forbidExtraCost,
        createdAt: String(existing.created_at),
        updatedAt: now,
      };
    }

    const id = `proj_${randomUUID().slice(0, 8)}`;
    const allowedProviders: ProviderId[] = params.allowedProviders ?? ["codex", "agy"];
    const dataScopes = params.dataScopes ?? {};
    const forbidExtraCost = params.forbidExtraCost ?? true;
    const policyVersion = params.policyVersion ?? "1.0";

    this.db
      .prepare(
        `INSERT INTO projects (id, root_path, policy_version, allowed_providers_json, data_scopes_json, forbid_extra_cost, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.rootPath,
        policyVersion,
        JSON.stringify(allowedProviders),
        JSON.stringify(dataScopes),
        forbidExtraCost ? 1 : 0,
        now,
        now,
      );

    return {
      id,
      rootPath: params.rootPath,
      policyVersion,
      allowedProviders,
      dataScopes,
      forbidExtraCost,
      createdAt: now,
      updatedAt: now,
    };
  }

  getProjectById(projectId: string): ProjectRecord | null {
    if (this.readOnlyRecovery) return null;
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      rootPath: String(row.root_path),
      policyVersion: String(row.policy_version),
      allowedProviders: JSON.parse(String(row.allowed_providers_json)) as ProviderId[],
      dataScopes: JSON.parse(String(row.data_scopes_json)) as Record<string, string[]>,
      forbidExtraCost: Boolean(row.forbid_extra_cost),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  createSession(params: {
    sessionId?: string;
    projectRoot: string;
    masterProvider: ProviderId | null;
    masterModel?: string | null;
    mode?: SessionMode;
    allowedProviders?: ProviderId[];
    dataScopes?: Record<string, string[]>;
    forbidExtraCost?: boolean;
  }): SessionSnapshot {
    this.assertWritable();
    const project = this.upsertProject({
      rootPath: params.projectRoot,
      ...(params.allowedProviders ? { allowedProviders: params.allowedProviders } : {}),
      ...(params.dataScopes ? { dataScopes: params.dataScopes } : {}),
      ...(params.forbidExtraCost !== undefined ? { forbidExtraCost: params.forbidExtraCost } : {}),
    });
    const sessionId = params.sessionId ?? `sess_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO sessions (id, project_id, status, mode, master_provider, master_model, master_epoch, last_seq, created_at, updated_at)
         VALUES (?, ?, 'active', ?, ?, ?, 1, 0, ?, ?)`,
      )
      .run(
        sessionId,
        project.id,
        params.mode ?? "foreground",
        params.masterProvider,
        params.masterModel ?? null,
        now,
        now,
      );

    this.appendEvent(sessionId, "session.created", "worker", {
      projectRoot: params.projectRoot,
      masterProvider: params.masterProvider,
      masterModel: params.masterModel ?? null,
      mode: params.mode ?? "foreground",
    });

    return this.getSessionSnapshot(sessionId)!;
  }

  listSessions(limit = 20): SessionSnapshot[] {
    if (this.readOnlyRecovery) return [];
    const rows = this.db
      .prepare("SELECT id FROM sessions ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as Array<{ id: string }>;
    return rows
      .map((r) => this.getSessionSnapshot(r.id))
      .filter((s): s is SessionSnapshot => s !== null);
  }

  getSessionSnapshot(sessionId: string): SessionSnapshot | null {
    if (this.readOnlyRecovery) return null;
    const row = this.db
      .prepare(
        `SELECT s.*, p.root_path, p.allowed_providers_json, p.data_scopes_json, p.forbid_extra_cost
         FROM sessions s
         JOIN projects p ON p.id = s.project_id
         WHERE s.id = ?`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;

    if (!row) return null;
    const pendingApprovals = this.listApprovals(sessionId, "pending");
    const team = this.listTeamMembers(sessionId);
    const backgroundConsent = row.background_consent_json
      ? (JSON.parse(String(row.background_consent_json)) as BackgroundConsent)
      : null;
    return {
      protocolVersion: PROTOCOL_VERSION,
      sessionId: String(row.id),
      projectRoot: String(row.root_path),
      status: String(row.status) as SessionStatus,
      mode: String(row.mode) as SessionMode,
      backgroundConsent,
      masterProvider: row.master_provider ? (String(row.master_provider) as ProviderId) : null,
      masterModel: row.master_model ? String(row.master_model) : null,
      masterEpoch: Number(row.master_epoch),
      lastSeq: Number(row.last_seq),
      budgetSummary: String(row.budget_summary),
      forbidExtraCost: Boolean(row.forbid_extra_cost),
      pendingApprovals,
      activeTurnId: row.active_turn_id ? String(row.active_turn_id) : null,
      allowedProviders: JSON.parse(String(row.allowed_providers_json)) as ProviderId[],
      dataScopes: JSON.parse(String(row.data_scopes_json)) as Record<string, string[]>,
      team,
      updatedAt: String(row.updated_at),
    };
  }

  updateSessionStatus(sessionId: string, status: SessionStatus, activeTurnId?: string | null): void {
    this.assertWritable();
    const now = new Date().toISOString();
    if (activeTurnId !== undefined) {
      this.db
        .prepare("UPDATE sessions SET status = ?, active_turn_id = ?, updated_at = ? WHERE id = ?")
        .run(status, activeTurnId, now, sessionId);
    } else {
      this.db
        .prepare("UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?")
        .run(status, now, sessionId);
    }
  }

  setActiveTurn(sessionId: string, turnId: string | null): void {
    this.assertWritable();
    this.db
      .prepare("UPDATE sessions SET active_turn_id = ?, updated_at = ? WHERE id = ?")
      .run(turnId, new Date().toISOString(), sessionId);
  }

  updateProjectSettings(
    sessionId: string,
    updates: {
      allowedProviders?: ProviderId[];
      dataScopes?: Record<string, string[]>;
      forbidExtraCost?: boolean;
    },
  ): SessionSnapshot {
    this.assertWritable();
    const snap = this.getSessionSnapshot(sessionId);
    if (!snap) throw new Error(`Session not found: ${sessionId}`);
    this.upsertProject({
      rootPath: snap.projectRoot,
      ...updates,
    });
    return this.getSessionSnapshot(sessionId)!;
  }

  switchMasterAtomic(params: {
    sessionId: string;
    expectedEpoch: number;
    nextProvider: ProviderId;
    nextModel: string | null;
    reason: string;
    actor: string;
  }): { ok: true; newEpoch: number; event: SessionEvent } | { ok: false; reason: string } {
    this.assertWritable();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const now = new Date().toISOString();
      const res = this.db
        .prepare(
          `UPDATE sessions
           SET master_provider = ?, master_model = ?, master_epoch = master_epoch + 1, updated_at = ?
           WHERE id = ? AND master_epoch = ?`,
        )
        .run(params.nextProvider, params.nextModel, now, params.sessionId, params.expectedEpoch);

      if (res.changes !== 1) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "stale_master_epoch" };
      }

      const updated = this.db
        .prepare("SELECT master_epoch FROM sessions WHERE id = ?")
        .get(params.sessionId) as { master_epoch: number };
      const newEpoch = Number(updated.master_epoch);

      const event = this.appendEventInTx(params.sessionId, newEpoch, "master.switched", params.actor, {
        nextProvider: params.nextProvider,
        nextModel: params.nextModel,
        previousEpoch: params.expectedEpoch,
        newEpoch,
        reason: params.reason,
      });

      this.db.exec("COMMIT");
      return { ok: true, newEpoch, event };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  verifyMasterEpoch(sessionId: string, expectedProvider: ProviderId, expectedEpoch: number): boolean {
    if (this.readOnlyRecovery) return false;
    const row = this.db
      .prepare("SELECT master_provider, master_epoch FROM sessions WHERE id = ?")
      .get(sessionId) as { master_provider: string | null; master_epoch: number } | undefined;
    if (!row) return false;
    return row.master_provider === expectedProvider && Number(row.master_epoch) === expectedEpoch;
  }

  upsertAgentSession(params: {
    id?: string;
    sessionId: string;
    provider: ProviderId;
    model: string | null;
    capabilities: ProviderCapabilities;
    nativeSessionRef: string | null;
    nativeVersion: string | null;
    status: string;
  }): AgentSessionRecord {
    this.assertWritable();
    const now = new Date().toISOString();
    const existing = this.db
      .prepare("SELECT id FROM agents WHERE session_id = ? AND provider = ?")
      .get(params.sessionId, params.provider) as { id: string } | undefined;

    const id = existing?.id ?? params.id ?? `agent_${params.provider}_${randomUUID().slice(0, 6)}`;
    if (existing) {
      this.db
        .prepare(
          `UPDATE agents
           SET model = ?, capabilities_json = ?, native_session_ref = ?, native_version = ?, status = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          params.model,
          JSON.stringify(params.capabilities),
          params.nativeSessionRef,
          params.nativeVersion,
          params.status,
          now,
          id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO agents (id, session_id, provider, model, capabilities_json, native_session_ref, native_version, status, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          params.sessionId,
          params.provider,
          params.model,
          JSON.stringify(params.capabilities),
          params.nativeSessionRef,
          params.nativeVersion,
          params.status,
          now,
        );
    }

    return {
      id,
      sessionId: params.sessionId,
      provider: params.provider,
      model: params.model,
      capabilities: params.capabilities,
      nativeSessionRef: params.nativeSessionRef,
      nativeVersion: params.nativeVersion,
      status: params.status,
      updatedAt: now,
    };
  }

  getAgentSession(sessionId: string, provider: ProviderId): AgentSessionRecord | null {
    if (this.readOnlyRecovery) return null;
    const row = this.db
      .prepare("SELECT * FROM agents WHERE session_id = ? AND provider = ?")
      .get(sessionId, provider) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      provider: String(row.provider) as ProviderId,
      model: row.model ? String(row.model) : null,
      capabilities: JSON.parse(String(row.capabilities_json)) as ProviderCapabilities,
      nativeSessionRef: row.native_session_ref ? String(row.native_session_ref) : null,
      nativeVersion: row.native_version ? String(row.native_version) : null,
      status: String(row.status),
      updatedAt: String(row.updated_at),
    };
  }

  appendEvent<T extends Record<string, unknown>>(
    sessionId: string,
    type: SessionEventType,
    actor: string,
    payload: T,
  ): SessionEvent<T> {
    this.assertWritable();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT master_epoch FROM sessions WHERE id = ?")
        .get(sessionId) as { master_epoch: number } | undefined;
      if (!row) throw new Error(`Session not found: ${sessionId}`);
      const event = this.appendEventInTx(sessionId, Number(row.master_epoch), type, actor, payload);
      this.db.exec("COMMIT");
      return event;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private appendEventInTx<T extends Record<string, unknown>>(
    sessionId: string,
    masterEpoch: number,
    type: SessionEventType,
    actor: string,
    payload: T,
  ): SessionEvent<T> {
    const now = new Date().toISOString();
    const seqRow = this.db
      .prepare("UPDATE sessions SET last_seq = last_seq + 1, updated_at = ? WHERE id = ? RETURNING last_seq")
      .get(now, sessionId) as { last_seq: number } | undefined;
    if (!seqRow) throw new Error(`Session not found: ${sessionId}`);

    const seq = Number(seqRow.last_seq);
    const sanitizedPayload = redactValue(payload) as T;
    const event: SessionEvent<T> = {
      protocolVersion: PROTOCOL_VERSION,
      eventId: `evt_${randomUUID().slice(0, 12)}`,
      sessionId,
      seq,
      masterEpoch,
      type,
      actor,
      timestamp: now,
      payload: sanitizedPayload,
    };

    const validation = validateSchema(event, sessionEventSchema);
    if (!validation.valid) {
      throw new Error(`Invalid session event: ${validation.errors.join("; ")}`);
    }

    this.db
      .prepare(
        `INSERT INTO events (event_id, session_id, seq, master_epoch, type, actor, timestamp, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.eventId,
        event.sessionId,
        event.seq,
        event.masterEpoch,
        event.type,
        event.actor,
        event.timestamp,
        JSON.stringify(event.payload),
      );
    return event;
  }

  getEventsSince(sessionId: string, fromSeq = 0, limit = 500): SessionEvent[] {
    if (this.readOnlyRecovery) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM events
         WHERE session_id = ? AND seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(sessionId, fromSeq, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      protocolVersion: PROTOCOL_VERSION,
      eventId: String(r.event_id),
      sessionId: String(r.session_id),
      seq: Number(r.seq),
      masterEpoch: Number(r.master_epoch),
      type: String(r.type) as SessionEventType,
      actor: String(r.actor),
      timestamp: String(r.timestamp),
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
    }));
  }

  createApproval(record: Omit<ApprovalRecord, "id" | "status" | "createdAt"> & { id?: string }): ApprovalRecord {
    this.assertWritable();
    const existing = this.db
      .prepare("SELECT * FROM approvals WHERE idempotency_key = ?")
      .get(record.idempotencyKey) as Record<string, unknown> | undefined;
    if (existing) {
      return this.mapApprovalRow(existing);
    }

    const id = record.id ?? `appr_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO approvals (
          id, session_id, actor_id, master_epoch, action_kind, command, args_json, cwd,
          scope_summary, denial_consequence, content_hash, policy_version, idempotency_key,
          status, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        id,
        record.sessionId,
        record.actorId,
        record.masterEpoch,
        record.actionKind,
        record.command,
        JSON.stringify(record.args),
        record.cwd,
        record.scopeSummary,
        record.denialConsequence,
        record.contentHash,
        record.policyVersion,
        record.idempotencyKey,
        now,
        record.expiresAt,
      );

    return this.getApproval(id)!;
  }

  getApproval(approvalId: string): ApprovalRecord | null {
    if (this.readOnlyRecovery) return null;
    const row = this.db.prepare("SELECT * FROM approvals WHERE id = ?").get(approvalId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapApprovalRow(row) : null;
  }

  listApprovals(sessionId: string, status?: ApprovalStatus): ApprovalRecord[] {
    if (this.readOnlyRecovery) return [];
    const rows = status
      ? (this.db
          .prepare("SELECT * FROM approvals WHERE session_id = ? AND status = ? ORDER BY created_at ASC")
          .all(sessionId, status) as Array<Record<string, unknown>>)
      : (this.db
          .prepare("SELECT * FROM approvals WHERE session_id = ? ORDER BY created_at ASC")
          .all(sessionId) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapApprovalRow(r));
  }

  transitionApproval(
    approvalId: string,
    fromStatuses: readonly ApprovalStatus[],
    toStatus: ApprovalStatus,
    note?: string,
  ): boolean {
    this.assertWritable();
    const placeholders = fromStatuses.map(() => "?").join(", ");
    const res = this.db
      .prepare(
        `UPDATE approvals
         SET status = ?, decided_at = ?, decision_note = COALESCE(?, decision_note)
         WHERE id = ? AND status IN (${placeholders})`,
      )
      .run(toStatus, new Date().toISOString(), note ?? null, approvalId, ...fromStatuses);
    return res.changes === 1;
  }

  /**
   * Claims a side-effecting execution atomically BEFORE running it.
   * Returns `{ claimed: true }` only if this idempotencyKey has never been claimed before.
   * If the process was SIGKILLed mid-execution, a replay will see the existing record
   * (`executing` / `succeeded` / `failed` / `aborted_unknown`) and refuse to re-run it.
   */
  claimActionExecution(params: {
    idempotencyKey: string;
    sessionId: string;
    approvalId?: string | null;
    masterEpoch: number;
    actorId: string;
    actionKind: ActionKind;
    command: string;
    args: string[];
    cwd: string;
  }): { claimed: true } | { claimed: false; existing: ActionExecutionRecord } {
    this.assertWritable();
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO action_executions (
          idempotency_key, session_id, approval_id, master_epoch, actor_id,
          action_kind, command, args_json, cwd, status, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'executing', ?)`,
      )
      .run(
        params.idempotencyKey,
        params.sessionId,
        params.approvalId ?? null,
        params.masterEpoch,
        params.actorId,
        params.actionKind,
        params.command,
        JSON.stringify(params.args),
        params.cwd,
        now,
      );

    if (res.changes === 1) {
      return { claimed: true };
    }
    const existing = this.getActionExecution(params.idempotencyKey)!;
    return { claimed: false, existing };
  }

  completeActionExecution(
    idempotencyKey: string,
    status: "succeeded" | "failed" | "aborted_unknown",
    exitCode: number | null,
    output?: string,
  ): void {
    this.assertWritable();
    this.db
      .prepare(
        `UPDATE action_executions
         SET status = ?, exit_code = ?, output_redacted = ?, finished_at = ?
         WHERE idempotency_key = ?`,
      )
      .run(
        status,
        exitCode,
        output !== undefined ? redactText(output) : null,
        new Date().toISOString(),
        idempotencyKey,
      );
  }

  getActionExecution(idempotencyKey: string): ActionExecutionRecord | null {
    if (this.readOnlyRecovery) return null;
    const row = this.db
      .prepare("SELECT * FROM action_executions WHERE idempotency_key = ?")
      .get(idempotencyKey) as Record<string, unknown> | undefined;
    return row ? this.mapExecutionRow(row) : null;
  }

  listActionExecutions(sessionId: string): ActionExecutionRecord[] {
    if (this.readOnlyRecovery) return [];
    const rows = this.db
      .prepare("SELECT * FROM action_executions WHERE session_id = ? ORDER BY started_at ASC")
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapExecutionRow(r));
  }

  /**
   * Called on worker startup/recovery: any action still marked `executing` when a prior
   * process died is marked `aborted_unknown` so it requires operator verification instead
   * of silent re-execution.
   */
  reconcileInterruptedExecutions(sessionId: string): ActionExecutionRecord[] {
    this.assertWritable();
    const interrupted = this.db
      .prepare("SELECT * FROM action_executions WHERE session_id = ? AND status = 'executing'")
      .all(sessionId) as Array<Record<string, unknown>>;

    if (interrupted.length === 0) return [];
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE action_executions SET status = 'aborted_unknown', finished_at = ? WHERE session_id = ? AND status = 'executing'",
      )
      .run(now, sessionId);

    return interrupted.map((r) => ({
      ...this.mapExecutionRow(r),
      status: "aborted_unknown",
      finishedAt: now,
    }));
  }

  createTurn(params: {
    id?: string;
    sessionId: string;
    masterProvider: ProviderId;
    masterModel: string | null;
    masterEpoch: number;
    promptSummary: string;
  }): TurnRecord {
    this.assertWritable();
    const id = params.id ?? `turn_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO turns (id, session_id, master_provider, master_model, master_epoch, prompt_summary, status, started_at)
         VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`,
      )
      .run(
        id,
        params.sessionId,
        params.masterProvider,
        params.masterModel,
        params.masterEpoch,
        redactText(params.promptSummary, 500),
        now,
      );
    this.setActiveTurn(params.sessionId, id);
    return this.getTurn(id)!;
  }

  finishTurn(turnId: string, status: string, summary: TurnSummary): void {
    this.assertWritable();
    const now = new Date().toISOString();
    const turn = this.getTurn(turnId);
    this.db
      .prepare(
        `UPDATE turns
         SET status = ?, response_summary = ?, summary_json = ?, finished_at = ?
         WHERE id = ?`,
      )
      .run(
        status,
        redactText(summary.responseText, 1000),
        JSON.stringify(redactValue(summary)),
        now,
        turnId,
      );
    if (turn) {
      this.setActiveTurn(turn.sessionId, null);
    }
  }

  getTurn(turnId: string): TurnRecord | null {
    if (this.readOnlyRecovery) return null;
    const row = this.db.prepare("SELECT * FROM turns WHERE id = ?").get(turnId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return this.mapTurnRow(row);
  }

  /** First saved request, even when the session exceeds the transcript window. */
  firstPrompt(sessionId: string): string | null {
    if (this.readOnlyRecovery) return null;
    // Team requests are persisted as agent events rather than solo turns.
    const row = this.db.prepare(`
      SELECT prompt_summary AS title, started_at AS at FROM turns
        WHERE session_id = ? AND trim(prompt_summary) <> ''
      UNION ALL
      SELECT json_extract(payload_json, '$.detail'), timestamp FROM events
        WHERE session_id = ? AND type = 'agent.started'
          AND json_extract(payload_json, '$.phase') IN ('coordinating', 'planning')
          AND trim(json_extract(payload_json, '$.detail')) <> ''
      ORDER BY at LIMIT 1
    `).get(sessionId, sessionId);
    return row ? redactText(String(row.title), 200) : null;
  }

  listTurns(sessionId: string, limit = 20): TurnRecord[] {
    if (this.readOnlyRecovery) return [];
    const rows = this.db
      .prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY started_at DESC LIMIT ?")
      .all(sessionId, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((r) => this.mapTurnRow(r));
  }

  recordUsage(sessionId: string, reading: UsageReading): void {
    this.assertWritable();
    this.db
      .prepare(
        `INSERT INTO usage (id, session_id, provider, source, remaining_percent, used_percent, summary, overage_risk, reported_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `usg_${randomUUID().slice(0, 8)}`,
        sessionId,
        reading.provider,
        reading.source,
        reading.remainingPercent,
        reading.usedPercent,
        redactText(reading.summary, 400),
        reading.overageRisk,
        reading.reportedAt,
      );
  }

  getLatestUsage(sessionId: string): UsageReading[] {
    if (this.readOnlyRecovery) return [];
    const rows = this.db
      .prepare(
        `SELECT u.* FROM usage u
         INNER JOIN (
           SELECT provider, MAX(reported_at) AS max_at
           FROM usage WHERE session_id = ? GROUP BY provider
         ) latest ON latest.provider = u.provider AND latest.max_at = u.reported_at
         WHERE u.session_id = ?`,
      )
      .all(sessionId, sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      provider: String(r.provider) as ProviderId,
      source: String(r.source) as UsageReading["source"],
      reportedAt: String(r.reported_at),
      remainingPercent: r.remaining_percent === null ? null : Number(r.remaining_percent),
      usedPercent: r.used_percent === null ? null : Number(r.used_percent),
      summary: String(r.summary),
      overageRisk: String(r.overage_risk) as UsageReading["overageRisk"],
    }));
  }

  purgeSession(sessionId: string): boolean {
    this.assertWritable();
    const res = this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
    return res.changes === 1;
  }

  exportRedactedSession(sessionId: string): Record<string, unknown> | null {
    const snapshot = this.getSessionSnapshot(sessionId);
    if (!snapshot) return null;
    return redactValue({
      snapshot,
      events: this.getEventsSince(sessionId, 0, 10000),
      turns: this.listTurns(sessionId, 100),
      approvals: this.listApprovals(sessionId),
      executions: this.listActionExecutions(sessionId),
      tasks: this.listTasks(sessionId),
      reviews: this.listReviews(sessionId),
      messages: this.listMessages(sessionId),
      usage: this.getLatestUsage(sessionId),
    }) as Record<string, unknown>;
  }

  // ---- Phase 2: Team Members & Task DAG ----

  upsertTeamMember(sessionId: string, member: TeamMember): TeamMember {
    this.assertWritable();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO team_members (
          instance_id, session_id, provider, model, role, priority, status, worktree_path, capabilities_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, instance_id) DO UPDATE SET
          provider = excluded.provider,
          model = excluded.model,
          role = excluded.role,
          priority = excluded.priority,
          status = excluded.status,
          worktree_path = excluded.worktree_path,
          capabilities_json = excluded.capabilities_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        member.instanceId,
        sessionId,
        member.provider,
        member.model,
        member.role,
        member.priority,
        member.status,
        member.worktreePath,
        JSON.stringify(member.capabilities),
        now,
      );
    return member;
  }

  listTeamMembers(sessionId: string): TeamMember[] {
    if (this.readOnlyRecovery) return [];
    const tables = this.listTables();
    if (!tables.includes("team_members") || !tables.includes("roles")) return [];
    const rows = this.db
      .prepare(
        `SELECT m.*, r.mode AS role_mode, r.instructions AS role_instructions
         FROM team_members m LEFT JOIN roles r ON r.name = m.role
         WHERE m.session_id = ? ORDER BY m.priority ASC, m.instance_id ASC`,
      )
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      instanceId: String(r.instance_id),
      provider: String(r.provider) as ProviderId,
      model: r.model ? String(r.model) : null,
      role: String(r.role) as AgentRole,
      ...(r.role_mode
        ? { roleMode: String(r.role_mode) as RoleMode, roleInstructions: String(r.role_instructions) }
        : {}),
      priority: Number(r.priority),
      status: String(r.status) as TeamMember["status"],
      worktreePath: r.worktree_path ? String(r.worktree_path) : null,
      capabilities: JSON.parse(String(r.capabilities_json)) as ProviderCapabilities,
    }));
  }

  // Existing v3 rows keep their primary keys and foreign keys.
  private taskKey(taskId: string, sessionId?: string): string {
    const rows = this.db.prepare(
      "SELECT id FROM tasks WHERE local_id = ? AND (? IS NULL OR session_id = ?)",
    ).all(taskId, sessionId ?? null, sessionId ?? null);
    if (rows.length !== 1) throw new Error(`Unknown or ambiguous task: ${taskId}`);
    return String(rows[0]!.id);
  }

  saveTaskPlan(
    sessionId: string,
    masterEpoch: number,
    tasks: ReadonlyArray<{
      id: string;
      title: string;
      description?: string;
      roleHint?: AgentRole;
      ownerInstanceId?: string | null;
      dependsOn: string[];
      claimedPaths?: string[];
    }>,
  ): TaskNode[] {
    this.assertWritable();
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const task of tasks) {
        this.db
          .prepare(
            `INSERT INTO tasks (id, session_id, local_id, title, status, owner_agent_id, created_epoch, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)
             ON CONFLICT(session_id, local_id) DO UPDATE SET
               status = 'pending',
               created_epoch = excluded.created_epoch,
               title = excluded.title,
               owner_agent_id = COALESCE(excluded.owner_agent_id, tasks.owner_agent_id),
               updated_at = excluded.updated_at`,
          )
          .run(randomUUID(), sessionId, task.id, task.title, task.ownerInstanceId ?? null, masterEpoch, now, now);

        this.db
          .prepare(
            `INSERT INTO task_meta (task_id, description, role_hint, claimed_paths_json, review_round)
             VALUES (?, ?, ?, ?, 0)
             ON CONFLICT(task_id) DO UPDATE SET
               description = excluded.description,
               role_hint = excluded.role_hint,
               claimed_paths_json = excluded.claimed_paths_json, evidence_json = NULL, review_round = 0`,
          )
          .run(
            this.taskKey(task.id, sessionId),
            task.description ?? null,
            task.roleHint ?? null,
            JSON.stringify(task.claimedPaths ?? []),
          );
      }

      for (const task of tasks) {
        const key = this.taskKey(task.id, sessionId);
        this.db.prepare("DELETE FROM dependencies WHERE task_id = ?").run(key);
        for (const dep of task.dependsOn) {
          this.db
            .prepare("INSERT OR IGNORE INTO dependencies (task_id, depends_on_task_id) VALUES (?, ?)")
            .run(key, this.taskKey(dep, sessionId));
        }
      }

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.listTasks(sessionId);
  }

  /** Removes tasks with their dependencies and reviews. Message and event history is kept. */
  deleteTasks(sessionId: string, taskIds: readonly string[]): void {
    this.assertWritable();
    const remove = this.db.prepare("DELETE FROM tasks WHERE session_id = ? AND local_id = ?");
    for (const id of taskIds) remove.run(sessionId, id);
  }

  /** Roles the user created, shared by every session of the project. */
  listCustomRoles(): RoleInfo[] {
    if (this.readOnlyRecovery || !this.listTables().includes("roles")) return [];
    const rows = this.db.prepare("SELECT * FROM roles ORDER BY rowid").all();
    return rows.map((r) => ({
      role: String(r.name),
      mode: String(r.mode) as RoleMode,
      summary: String(r.instructions),
      instructions: String(r.instructions),
      custom: true,
    }));
  }

  saveCustomRole(name: string, mode: RoleMode, instructions: string): void {
    this.assertWritable();
    this.db
      .prepare(
        `INSERT INTO roles (name, mode, instructions) VALUES (?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET mode = excluded.mode, instructions = excluded.instructions`,
      )
      .run(name, mode, instructions);
  }

  deleteCustomRole(name: string): void {
    this.assertWritable();
    this.db.prepare("DELETE FROM roles WHERE name = ?").run(name);
  }

  deleteTeamMember(sessionId: string, instanceId: string): void {
    this.assertWritable();
    this.db.prepare("DELETE FROM team_members WHERE session_id = ? AND instance_id = ?").run(sessionId, instanceId);
  }

  listTasks(sessionId: string): TaskNode[] {
    if (this.readOnlyRecovery) return [];
    const rows = this.db
      .prepare(
        `SELECT t.*, m.description, m.role_hint, m.claimed_paths_json, m.evidence_json, m.review_round
         FROM tasks t
         LEFT JOIN task_meta m ON m.task_id = t.id
         WHERE t.session_id = ?
         ORDER BY t.created_at ASC, t.id ASC`,
      )
      .all(sessionId) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const deps = this.db
        .prepare("SELECT t.local_id AS depends_on_task_id FROM dependencies d JOIN tasks t ON t.id = d.depends_on_task_id WHERE d.task_id = ?")
        .all(String(r.id)) as Array<{ depends_on_task_id: string }>;
      return {
        id: String(r.local_id),
        sessionId: String(r.session_id),
        title: String(r.title),
        ...(r.description ? { description: String(r.description) } : {}),
        ...(r.role_hint ? { roleHint: String(r.role_hint) as AgentRole } : {}),
        status: String(r.status) as TaskStatus,
        ownerInstanceId: r.owner_agent_id ? String(r.owner_agent_id) : null,
        dependsOn: deps.map((d) => d.depends_on_task_id),
        claimedPaths: r.claimed_paths_json
          ? (JSON.parse(String(r.claimed_paths_json)) as string[])
          : [],
        createdEpoch: Number(r.created_epoch),
        evidence: r.evidence_json
          ? (JSON.parse(String(r.evidence_json)) as TaskEvidence)
          : null,
        reviewRound: Number(r.review_round ?? 0),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
      };
    });
  }

  updateTask(
    taskId: string,
    updates: {
      status?: TaskStatus;
      ownerInstanceId?: string | null;
      evidence?: TaskEvidence | null;
      reviewRound?: number;
    },
    sessionId?: string,
  ): void {
    this.assertWritable();
    const key = this.taskKey(taskId, sessionId);
    const now = new Date().toISOString();
    if (updates.status !== undefined) {
      this.db
        .prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?")
        .run(updates.status, now, key);
    }
    if (updates.ownerInstanceId !== undefined) {
      this.db
        .prepare("UPDATE tasks SET owner_agent_id = ?, updated_at = ? WHERE id = ?")
        .run(updates.ownerInstanceId, now, key);
    }
    if (updates.evidence !== undefined) {
      this.db
        .prepare("UPDATE task_meta SET evidence_json = ? WHERE task_id = ?")
        .run(updates.evidence ? JSON.stringify(updates.evidence) : null, key);
    }
    if (updates.reviewRound !== undefined) {
      this.db
        .prepare("UPDATE task_meta SET review_round = ? WHERE task_id = ?")
        .run(updates.reviewRound, key);
    }
  }

  // ---- Phase 3: Transactional Outbox, Receipts, Artifacts & Reviews ----

  enqueueMessageTransactional(params: {
    sessionId: string;
    taskId?: string | null;
    threadId: string;
    from: string;
    recipients: readonly string[];
    kind: MessageKind;
    replyTo?: string | null;
    ttlSeconds?: number;
    classification?: DataClassification;
    dedupeKey: string;
    body: string;
    artifactIds?: string[];
  }): { inserted: boolean; message: AgentMessage; receipts: MessageReceipt[] } {
    this.assertWritable();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT * FROM messages WHERE session_id = ? AND dedupe_key = ?")
        .get(params.sessionId, params.dedupeKey) as Record<string, unknown> | undefined;

      if (existing) {
        const msgId = String(existing.id);
        const existingReceipts = this.listReceipts(msgId);
        this.db.exec("COMMIT");
        return {
          inserted: false,
          message: this.mapMessageRow(existing),
          receipts: existingReceipts,
        };
      }

      const seqRow = this.db
        .prepare(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM messages WHERE session_id = ? AND thread_id = ?",
        )
        .get(params.sessionId, params.threadId) as { next_seq: number };

      const id = `msg_${randomUUID().slice(0, 8)}`;
      const now = new Date().toISOString();
      const bodyRedacted = redactText(params.body, 4000);
      const toSummary = params.recipients.join(",");

      this.db
        .prepare(
          `INSERT INTO messages (
            id, session_id, task_id, thread_id, seq, from_actor, to_actor, kind, reply_to, classification, dedupe_key, body_redacted, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          params.sessionId,
          params.taskId ?? null,
          params.threadId,
          Number(seqRow.next_seq),
          params.from,
          toSummary,
          params.kind,
          params.replyTo ?? null,
          params.classification ?? "workspace",
          params.dedupeKey,
          bodyRedacted,
          now,
        );

      const receipts: MessageReceipt[] = [];
      for (const receiver of params.recipients) {
        this.db
          .prepare(
            `INSERT INTO outbox (id, session_id, message_id, receiver, status, retries, updated_at)
             VALUES (?, ?, ?, ?, 'queued', 0, ?)`,
          )
          .run(`out_${randomUUID().slice(0, 8)}`, params.sessionId, id, receiver, now);

        this.db
          .prepare(
            `INSERT INTO receipts (message_id, receiver, status, updated_at)
             VALUES (?, ?, 'queued', ?)`,
          )
          .run(id, receiver, now);

        receipts.push({ messageId: id, receiver, status: "queued", updatedAt: now });
      }

      this.db.exec("COMMIT");
      return {
        inserted: true,
        message: {
          id,
          protocolVersion: PROTOCOL_VERSION,
          sessionId: params.sessionId,
          taskId: params.taskId ?? null,
          threadId: params.threadId,
          seq: Number(seqRow.next_seq),
          from: params.from,
          to: toSummary,
          kind: params.kind,
          replyTo: params.replyTo ?? null,
          ttlSeconds: params.ttlSeconds ?? 60,
          classification: params.classification ?? "workspace",
          dedupeKey: params.dedupeKey,
          body: bodyRedacted,
          artifactIds: params.artifactIds ?? [],
          createdAt: now,
        },
        receipts,
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Enforces strict receipt state progression per recipient:
   * queued -> delivered -> read (or queued -> failed / delivered -> unknown).
   * Rejects skipping `delivered` to claim `read`, duplicate transitions, or wrong recipients.
   */
  updateReceiptStrict(
    messageId: string,
    receiver: string,
    nextStatus: ReceiptStatus,
  ): { ok: boolean; reason?: string } {
    this.assertWritable();
    const row = this.db
      .prepare("SELECT status FROM receipts WHERE message_id = ? AND receiver = ?")
      .get(messageId, receiver) as { status: ReceiptStatus } | undefined;
    if (!row) {
      return { ok: false, reason: "recipient_or_message_not_found" };
    }

    const allowedTransitions: Record<ReceiptStatus, readonly ReceiptStatus[]> = {
      queued: ["delivered", "failed", "unknown"],
      delivered: ["read", "unknown"],
      read: [],
      unknown: ["read"],
      failed: ["delivered"],
    };

    if (!allowedTransitions[row.status].includes(nextStatus)) {
      return {
        ok: false,
        reason: `invalid_receipt_transition:${row.status}->${nextStatus}`,
      };
    }

    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("UPDATE receipts SET status = ?, updated_at = ? WHERE message_id = ? AND receiver = ?")
        .run(nextStatus, now, messageId, receiver);
      this.db
        .prepare("UPDATE outbox SET status = ?, updated_at = ? WHERE message_id = ? AND receiver = ?")
        .run(nextStatus, now, messageId, receiver);
      this.db.exec("COMMIT");
      return { ok: true };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  incrementOutboxRetry(messageId: string, receiver: string): number {
    this.assertWritable();
    const row = this.db
      .prepare(
        `UPDATE outbox SET retries = retries + 1, updated_at = ?
         WHERE message_id = ? AND receiver = ? RETURNING retries`,
      )
      .get(new Date().toISOString(), messageId, receiver) as { retries: number } | undefined;
    return Number(row?.retries ?? 0);
  }

  listReceipts(messageId: string): MessageReceipt[] {
    if (this.readOnlyRecovery) return [];
    const rows = this.db
      .prepare("SELECT * FROM receipts WHERE message_id = ? ORDER BY receiver ASC")
      .all(messageId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      messageId: String(r.message_id),
      receiver: String(r.receiver),
      status: String(r.status) as ReceiptStatus,
      updatedAt: String(r.updated_at),
    }));
  }

  listMessages(sessionId: string, threadId?: string): AgentMessage[] {
    if (this.readOnlyRecovery) return [];
    const rows = threadId
      ? (this.db
          .prepare("SELECT * FROM messages WHERE session_id = ? AND thread_id = ? ORDER BY seq ASC")
          .all(sessionId, threadId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, seq ASC")
          .all(sessionId) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapMessageRow(r));
  }

  saveArtifact(params: {
    sessionId: string;
    taskId?: string | null;
    kind: "diff" | "test_output" | "review" | "plan";
    content: string;
    artifactsDir: string;
  }): { id: string; filePath: string; sha256: string } {
    this.assertWritable();
    const id = `art_${randomUUID().slice(0, 8)}`;
    // A diff is applied later, so it is stored exactly or not at all.
    if (params.kind === "diff") {
      if (params.content.length > MAX_DIFF_CHARS) {
        throw new Error(`The change is too large to store (${params.content.length} of ${MAX_DIFF_CHARS} characters)`);
      }
      if (containsCredential(params.content)) throw new Error("The change contains a credential");
    }
    const safeContent =
      params.kind === "diff" ? params.content
      : params.kind === "plan" ? redactCredentials(params.content, 64000)
      : redactText(params.content, 64000);
    const digest = createHash("sha256").update(safeContent).digest("hex");
    mkdirSync(params.artifactsDir, { recursive: true, mode: 0o700 });
    const filePath = join(params.artifactsDir, `${id}.${params.kind}.txt`);
    writeFileSync(filePath, safeContent, { mode: 0o600 });

    this.db
      .prepare(
        `INSERT INTO artifacts (id, session_id, task_id, kind, file_path, sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, params.sessionId, params.taskId ?? null, params.kind, filePath, digest, new Date().toISOString());

    return { id, filePath, sha256: digest };
  }

  readArtifact(sessionId: string, id: string): string {
    const row = this.db.prepare("SELECT file_path, sha256 FROM artifacts WHERE session_id = ? AND id = ?")
      .get(sessionId, id);
    if (!row) throw new Error("Missing task artifact");
    const content = readFileSync(String(row.file_path), "utf8");
    if (createHash("sha256").update(content).digest("hex") !== row.sha256) {
      throw new Error("Task artifact changed");
    }
    return content;
  }

  /** Contents of the newest artifact of a kind, or null when there is none. */
  latestArtifact(sessionId: string, kind: string): string | null {
    const row = this.db
      .prepare("SELECT id FROM artifacts WHERE session_id = ? AND kind = ? ORDER BY rowid DESC LIMIT 1")
      .get(sessionId, kind);
    return row ? this.readArtifact(sessionId, String(row.id)) : null;
  }

  createReview(params: {
    sessionId: string;
    taskId: string;
    authorInstanceId: string;
    reviewerInstanceId: string;
    round: number;
    diffHash: string;
  }): ReviewRecord {
    this.assertWritable();
    const id = `rev_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO reviews (id, session_id, task_id, author_instance_id, reviewer_instance_id, round, diff_hash, verdict, comments, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '', ?)`,
      )
      .run(
        id,
        params.sessionId,
        this.taskKey(params.taskId, params.sessionId),
        params.authorInstanceId,
        params.reviewerInstanceId,
        params.round,
        params.diffHash,
        now,
      );
    return {
      id,
      sessionId: params.sessionId,
      taskId: params.taskId,
      authorInstanceId: params.authorInstanceId,
      reviewerInstanceId: params.reviewerInstanceId,
      round: params.round,
      diffHash: params.diffHash,
      verdict: "pending",
      comments: "",
      createdAt: now,
    };
  }

  completeReview(
    reviewId: string,
    verdict: "approved" | "changes_requested" | "rejected",
    comments: string,
  ): void {
    this.assertWritable();
    this.db
      .prepare("UPDATE reviews SET verdict = ?, comments = ?, completed_at = ? WHERE id = ?")
      .run(verdict, redactCredentials(comments, 4000), new Date().toISOString(), reviewId);
  }

  listReviews(sessionId: string, taskId?: string): ReviewRecord[] {
    if (this.readOnlyRecovery) return [];
    if (!this.listTables().includes("reviews")) return [];
    const rows = this.db.prepare(
      `SELECT r.*, t.local_id FROM reviews r JOIN tasks t ON t.id = r.task_id
       WHERE r.session_id = ? AND (? IS NULL OR t.local_id = ?) ORDER BY r.created_at, r.round`,
    ).all(sessionId, taskId ?? null, taskId ?? null);
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      taskId: String(r.local_id),
      authorInstanceId: String(r.author_instance_id),
      reviewerInstanceId: String(r.reviewer_instance_id),
      round: Number(r.round),
      diffHash: String(r.diff_hash),
      verdict: String(r.verdict) as ReviewRecord["verdict"],
      comments: String(r.comments),
      createdAt: String(r.created_at),
      ...(r.completed_at ? { completedAt: String(r.completed_at) } : {}),
    }));
  }

  // ---- Phase 4: Background Mode Consent ----

  setBackgroundConsent(sessionId: string, consent: BackgroundConsent | null): void {
    this.assertWritable();
    const mode: SessionMode = consent ? "background" : "foreground";
    this.db
      .prepare("UPDATE sessions SET mode = ?, background_consent_json = ?, updated_at = ? WHERE id = ?")
      .run(mode, consent ? JSON.stringify(consent) : null, new Date().toISOString(), sessionId);
  }

  private mapMessageRow(row: Record<string, unknown>): AgentMessage {
    return {
      id: String(row.id),
      protocolVersion: PROTOCOL_VERSION,
      sessionId: String(row.session_id),
      taskId: row.task_id ? String(row.task_id) : null,
      threadId: String(row.thread_id ?? "main"),
      seq: Number(row.seq),
      from: String(row.from_actor),
      to: String(row.to_actor),
      kind: String(row.kind) as MessageKind,
      replyTo: row.reply_to ? String(row.reply_to) : null,
      ttlSeconds: 60,
      classification: String(row.classification) as DataClassification,
      dedupeKey: String(row.dedupe_key),
      body: String(row.body_redacted),
      artifactIds: [],
      createdAt: String(row.created_at),
    };
  }

  close(): void {
    this.db.close();
  }

  private mapApprovalRow(row: Record<string, unknown>): ApprovalRecord {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      actorId: String(row.actor_id),
      masterEpoch: Number(row.master_epoch),
      actionKind: String(row.action_kind) as ActionKind,
      command: String(row.command),
      args: JSON.parse(String(row.args_json)) as string[],
      cwd: String(row.cwd),
      scopeSummary: String(row.scope_summary),
      denialConsequence: String(row.denial_consequence),
      contentHash: String(row.content_hash),
      policyVersion: String(row.policy_version),
      idempotencyKey: String(row.idempotency_key),
      status: String(row.status) as ApprovalStatus,
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
      ...(row.decided_at ? { decidedAt: String(row.decided_at) } : {}),
      ...(row.decision_note ? { decisionNote: String(row.decision_note) } : {}),
    };
  }

  private mapExecutionRow(row: Record<string, unknown>): ActionExecutionRecord {
    return {
      idempotencyKey: String(row.idempotency_key),
      sessionId: String(row.session_id),
      approvalId: row.approval_id ? String(row.approval_id) : null,
      masterEpoch: Number(row.master_epoch),
      actorId: String(row.actor_id),
      actionKind: String(row.action_kind) as ActionKind,
      command: String(row.command),
      args: JSON.parse(String(row.args_json)) as string[],
      cwd: String(row.cwd),
      status: String(row.status) as ActionExecutionRecord["status"],
      exitCode: row.exit_code === null ? null : Number(row.exit_code),
      outputRedacted: row.output_redacted ? String(row.output_redacted) : null,
      startedAt: String(row.started_at),
      finishedAt: row.finished_at ? String(row.finished_at) : null,
    };
  }

  private mapTurnRow(row: Record<string, unknown>): TurnRecord {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      masterProvider: String(row.master_provider) as ProviderId,
      masterModel: row.master_model ? String(row.master_model) : null,
      masterEpoch: Number(row.master_epoch),
      promptSummary: String(row.prompt_summary),
      status: String(row.status),
      responseSummary: row.response_summary ? String(row.response_summary) : null,
      summary: row.summary_json ? (JSON.parse(String(row.summary_json)) as TurnSummary) : null,
      startedAt: String(row.started_at),
      finishedAt: row.finished_at ? String(row.finished_at) : null,
    };
  }
}
