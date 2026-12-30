# ADR-003: Per-Session Local Worker & Private Unix IPC

- **Status**: Accepted
- **Date**: 2026-12-30

## Context

Native agent subprocesses hold live session state and cannot be migrated across OS processes mid-flight. A global always-on daemon increases privilege surface and lifecycle complexity.

## Decision

1. Each session runs a dedicated local worker process (`apps/worker`) that owns the single-writer SQLite connection, policy engine, and native subprocesses.
2. The CLI (`apps/cli`) communicates with the worker over a user-private Unix domain socket (`0700` directory, `0600` socket) with a per-session secret token and single-controller lease.
3. Reconnecting clients receive a state snapshot followed by incremental events after their last seen `seq`.
4. By default (foreground mode), client disconnect halts new dispatch, cancels in-flight turns, persists state, and terminates subprocess groups cleanly. Explicit opt-in background mode is deferred to Phase 4.
