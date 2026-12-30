# Contributing to Kynro

Thank you for contributing to Kynro!

## Development Setup

Requirements: **Node.js `>=24.12`** and **Git** on macOS or Linux.

```sh
npm ci --ignore-scripts
npm run build
npm run typecheck
npm run test:all
```

Never add third-party runtime dependencies without license review and ADR approval. Prefer Node.js built-ins.

## Workspace Layout

- `packages/protocol`: Versioned event schemas (`v1.0`), IPC frames, JSON Schema validator, CLI command parser
- `packages/store`: Single-writer SQLite (`node:sqlite`), versioned migrations + rollback, outbox, receipts, artifacts, redaction
- `packages/policy`: Standard-mode authorization, symlink/credential blocking, approval binding, data-scope filtering
- `packages/workspace`: Git worktree write isolation, central file leases, diff collection, 3-way crash-safe apply
- `packages/adapters`: `AgentAdapter` interface, version-gated capability matrix, `FakeAdapter`, native provider adapters
- `packages/core`: Single-commander `master_epoch` orchestration, `/dev` team planner, DAG scheduler, outbox/cross-review, automatic failover
- `apps/worker`: Per-session local worker process, private Unix domain socket IPC, foreground & opt-in background lifecycle
- `apps/cli`: Accessible terminal CLI & REPL

## Adding a Custom Provider Adapter

1. Implement the `AgentAdapter` interface from `@kynro/adapters` (`probe`, `capabilities`, `start`, `resume`, `send`, `cancel`, `readUsage`, `close`).
2. Use `buildSanitizedEnv()` when spawning any subprocess so provider API keys are never inherited unintentionally.
3. Gate high-risk capabilities (`canEditFiles`, `canRunCommands`) on verified CLI versions; disable high-risk actions for unrecognized versions.
4. Return `source: "unknown"` and `remainingPercent: null` whenever usage/quota cannot be read—never fabricate zero usage.
5. See the working reference implementation and contract test in [examples/custom-adapter/](examples/custom-adapter/).
6. Run the full verification gate before opening a PR:

```sh
npm run release:gate
```
