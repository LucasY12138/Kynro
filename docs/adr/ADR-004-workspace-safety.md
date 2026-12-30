# ADR-004: Workspace Protection, Standard Mode & Crash-Safe Side Effects

- **Status**: Accepted
- **Date**: 2026-12-30

## Context

Git worktrees isolate writes between agents but do not isolate filesystem reads. Process crashes (`SIGKILL`) between action execution and state persistence risk repeating destructive or non-idempotent side effects on replay.

## Decision

1. Default to **Standard Mode**: workspace reads/edits and approved test commands are permitted within the authorized project root; package installs, `git commit`, `git push`, and destructive commands require explicit approval; private credential paths and symlink escapes are denied.
2. Every approval binds `actor`, `command`, `args`, `cwd`, `contentHash`/`policyVersion`, and `expiresAt`. Changing any bound field invalidates the approval.
3. Side-effecting actions are recorded in a durable execution ledger (`pending` -> `executing` -> `succeeded`/`failed`) with unique idempotency keys before execution, ensuring crash recovery / event replay never re-runs a committed or in-flight side effect automatically.
4. Full multi-agent Git worktree isolation and three-way safe apply follow in Phases 2.3 and 3.3.
