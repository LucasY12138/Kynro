export interface Migration {
  version: number;
  name: string;
  upSql: string;
  downSql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "0001_initial_schema",
    upSql: `
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        root_path TEXT NOT NULL UNIQUE,
        policy_version TEXT NOT NULL DEFAULT '1.0',
        allowed_providers_json TEXT NOT NULL DEFAULT '["codex","agy"]',
        data_scopes_json TEXT NOT NULL DEFAULT '{}',
        forbid_extra_cost INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'active',
        mode TEXT NOT NULL DEFAULT 'foreground',
        background_consent_json TEXT,
        master_provider TEXT,
        master_model TEXT,
        master_epoch INTEGER NOT NULL DEFAULT 1,
        last_seq INTEGER NOT NULL DEFAULT 0,
        active_turn_id TEXT,
        budget_summary TEXT NOT NULL DEFAULT 'Standard subscription (no extra cost)',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        model TEXT,
        capabilities_json TEXT NOT NULL,
        native_session_ref TEXT,
        native_version TEXT,
        status TEXT NOT NULL DEFAULT 'idle',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        owner_agent_id TEXT,
        created_epoch INTEGER NOT NULL,
        deadline_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dependencies (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        PRIMARY KEY (task_id, depends_on_task_id)
      );

      CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        attempt_no INTEGER NOT NULL,
        status TEXT NOT NULL,
        summary TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        task_id TEXT,
        thread_id TEXT,
        seq INTEGER NOT NULL,
        from_actor TEXT NOT NULL,
        to_actor TEXT NOT NULL,
        kind TEXT NOT NULL,
        reply_to TEXT,
        classification TEXT NOT NULL DEFAULT 'workspace',
        dedupe_key TEXT NOT NULL,
        body_redacted TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (session_id, dedupe_key)
      );

      CREATE TABLE IF NOT EXISTS receipts (
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        receiver TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (message_id, receiver)
      );

      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        receiver TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        retries INTEGER NOT NULL DEFAULT 0,
        next_retry_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS leases (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        path TEXT NOT NULL,
        holder_agent_id TEXT NOT NULL,
        master_epoch INTEGER NOT NULL,
        expires_at TEXT NOT NULL,
        UNIQUE (session_id, path)
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL,
        master_epoch INTEGER NOT NULL,
        action_kind TEXT NOT NULL,
        command TEXT NOT NULL,
        args_json TEXT NOT NULL,
        cwd TEXT NOT NULL,
        scope_summary TEXT NOT NULL,
        denial_consequence TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        decided_at TEXT,
        decision_note TEXT
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        task_id TEXT,
        kind TEXT NOT NULL,
        file_path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        master_epoch INTEGER NOT NULL,
        type TEXT NOT NULL,
        actor TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        UNIQUE (session_id, seq)
      );

      CREATE TABLE IF NOT EXISTS usage (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        source TEXT NOT NULL,
        remaining_percent REAL,
        used_percent REAL,
        summary TEXT NOT NULL,
        overage_risk TEXT NOT NULL DEFAULT 'unknown',
        reported_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events(session_id, seq);
      CREATE INDEX IF NOT EXISTS idx_approvals_session_status ON approvals(session_id, status);
      CREATE INDEX IF NOT EXISTS idx_agents_session_provider ON agents(session_id, provider);
    `,
    downSql: `
      DROP INDEX IF EXISTS idx_agents_session_provider;
      DROP INDEX IF EXISTS idx_approvals_session_status;
      DROP INDEX IF EXISTS idx_events_session_seq;
      DROP TABLE IF EXISTS usage;
      DROP TABLE IF EXISTS events;
      DROP TABLE IF EXISTS artifacts;
      DROP TABLE IF EXISTS approvals;
      DROP TABLE IF EXISTS leases;
      DROP TABLE IF EXISTS outbox;
      DROP TABLE IF EXISTS receipts;
      DROP TABLE IF EXISTS messages;
      DROP TABLE IF EXISTS attempts;
      DROP TABLE IF EXISTS dependencies;
      DROP TABLE IF EXISTS tasks;
      DROP TABLE IF EXISTS agents;
      DROP TABLE IF EXISTS sessions;
      DROP TABLE IF EXISTS projects;
    `,
  },
  {
    version: 2,
    name: "0002_action_executions_and_turns",
    upSql: `
      CREATE TABLE IF NOT EXISTS action_executions (
        idempotency_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        approval_id TEXT,
        master_epoch INTEGER NOT NULL,
        actor_id TEXT NOT NULL,
        action_kind TEXT NOT NULL,
        command TEXT NOT NULL,
        args_json TEXT NOT NULL,
        cwd TEXT NOT NULL,
        status TEXT NOT NULL,
        exit_code INTEGER,
        output_redacted TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        master_provider TEXT NOT NULL,
        master_model TEXT,
        master_epoch INTEGER NOT NULL,
        prompt_summary TEXT NOT NULL,
        status TEXT NOT NULL,
        response_summary TEXT,
        summary_json TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_action_exec_session ON action_executions(session_id, status);
      CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id, started_at);
    `,
    downSql: `
      DROP INDEX IF EXISTS idx_turns_session;
      DROP INDEX IF EXISTS idx_action_exec_session;
      DROP TABLE IF EXISTS turns;
      DROP TABLE IF EXISTS action_executions;
    `,
  },
  {
    version: 3,
    name: "0003_team_reviews_and_task_meta",
    upSql: `
      CREATE TABLE IF NOT EXISTS team_members (
        instance_id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        model TEXT,
        role TEXT NOT NULL DEFAULT 'general',
        priority INTEGER NOT NULL DEFAULT 10,
        status TEXT NOT NULL DEFAULT 'ready',
        worktree_path TEXT,
        capabilities_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (session_id, instance_id)
      );

      CREATE TABLE IF NOT EXISTS task_meta (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        description TEXT,
        role_hint TEXT,
        claimed_paths_json TEXT NOT NULL DEFAULT '[]',
        evidence_json TEXT,
        review_round INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS reviews (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        author_instance_id TEXT NOT NULL,
        reviewer_instance_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        diff_hash TEXT NOT NULL,
        verdict TEXT NOT NULL DEFAULT 'pending',
        comments TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        completed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_team_session ON team_members(session_id, priority);
      CREATE INDEX IF NOT EXISTS idx_reviews_task ON reviews(session_id, task_id, round);
      CREATE INDEX IF NOT EXISTS idx_outbox_session_status ON outbox(session_id, status);
    `,
    downSql: `
      DROP INDEX IF EXISTS idx_outbox_session_status;
      DROP INDEX IF EXISTS idx_reviews_task;
      DROP INDEX IF EXISTS idx_team_session;
      DROP TABLE IF EXISTS reviews;
      DROP TABLE IF EXISTS task_meta;
      DROP TABLE IF EXISTS team_members;
    `,
  },
  {
    version: 4,
    name: "0004_session_task_names",
    upSql: `
      ALTER TABLE tasks ADD COLUMN local_id TEXT;
      UPDATE tasks SET local_id = id;
      CREATE UNIQUE INDEX idx_task_name ON tasks(session_id, local_id);
    `,
    downSql: `
      DROP INDEX idx_task_name;
      ALTER TABLE tasks DROP COLUMN local_id;
    `,
  },
  {
    version: 5,
    name: "0005_custom_roles",
    upSql: `
      CREATE TABLE roles (
        name TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        instructions TEXT NOT NULL
      );
    `,
    downSql: `
      DROP TABLE roles;
    `,
  },
  {
    version: 6,
    name: "0006_team_flow",
    // Projects that still have the original default also get the new one.
    upSql: `
      ALTER TABLE team_members ADD COLUMN mode TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE projects ADD COLUMN allow_experimental INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE projects ADD COLUMN confirm_plan INTEGER NOT NULL DEFAULT 0;
      UPDATE projects SET allowed_providers_json = '["codex","agy","claude"]'
        WHERE allowed_providers_json = '["codex","agy"]';
    `,
    downSql: `
      ALTER TABLE projects DROP COLUMN confirm_plan;
      ALTER TABLE projects DROP COLUMN allow_experimental;
      ALTER TABLE team_members DROP COLUMN mode;
    `,
  },
];
