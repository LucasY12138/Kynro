# Kynro Architecture

Kynro separates **UI presentation** (`apps/cli`), **session & subprocess supervision** (`apps/worker`), **orchestration & enforcement** (`packages/core`, `packages/policy`, `packages/workspace`, `packages/store`), and **provider integrations** (`packages/adapters`).

```text
CLI / REPL (apps/cli)
  ↕  Private Unix Domain Socket (0700 dir / 0600 socket, token auth, single controller)
Session Worker (apps/worker)
  ├── Autopilot → TeamExecution → test-runner — plan, install, run, test, review, correct, report
  ├── SessionStore (packages/store)     — single-writer SQLite (node:sqlite), migrations, outbox, artifacts, idempotency ledger
  ├── PolicyEngine (packages/policy)    — Standard Mode, symlink/credential blocking, approval bindings, data-scope filtering
  ├── WorkspaceManager (packages/workspace) — Git worktrees, file leases, 3-way candidate staging, journaled safe apply
  ├── SessionCore / TeamPlanner / CommsAndReviewEngine / FailoverManager (packages/core)
  └── AdapterRegistry (packages/adapters) — Codex App Server | Antigravity ACP | Claude Stream JSON (experimental) | Custom
```

## Key Invariants

1. **Single Commander (`master_epoch`)**: Every Master switch or failover atomically increments `master_epoch` in SQLite. Commands or tool calls referencing an older epoch are rejected immediately.
2. **Crash-Safe Side Effects**: Side-effecting actions claim a unique `idempotency_key` in `action_executions` BEFORE running. If the worker crashes (`SIGKILL`), recovery reconciles in-flight actions to `aborted_unknown` and refuses automatic replay. Denied actions never create execution records.
3. **Verifiable Evidence Only**: Tasks cannot reach `verified` via self-reported completion claims. They require a diff hash, passing test artifacts, and an approval verdict from a different agent instance (`reviewer !== author`) matching the latest diff hash.
4. **Three-Way Safe Apply**: Candidate diffs are combined and tested in a staging worktree, pre-checked against baseline hashes and untracked/external changes, and applied file-by-file with a durable journal—never modifying `HEAD` or the Git staging index (`git diff --cached`).
5. **Delivery Has No State of Its Own**: `team.deliver` reads the plan's brief and task states from SQLite each time. It can stop for an approval, an interrupt or a crash and continue later. The facts in its report come from the store, never from an agent's claims. See [ADR-005](adr/ADR-005-team-delivery.md).
