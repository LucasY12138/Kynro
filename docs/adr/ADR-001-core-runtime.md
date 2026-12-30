# ADR-001: Standalone TypeScript Core & Zero-Native-Dependency Runtime

- **Status**: Accepted (verified in Phase 0.5 on macOS arm64; Linux CI pending)
- **Date**: 2026-12-30

## Context

Kynro orchestrates multiple native coding agent CLIs (Codex, Antigravity, Claude Code) with switchable Master leadership, strict authorization boundaries, and durable local session storage. Native npm modules (e.g., `better-sqlite3`, `node-pty`) introduce cross-platform build failures across Node versions and OSes.

## Decision

1. Build a standalone TypeScript core using npm workspaces (`apps/*`, `packages/*`) targeting Node.js `>=24.12` (strict TypeScript + project references).
2. Use Node's built-in `node:sqlite` (`DatabaseSync`) and `node:test`, keeping zero third-party runtime dependencies in Phase 1.
3. Keep the core completely decoupled from any TUI framework so CLI rendering can evolve independently and stay accessible in narrow or non-interactive terminals.
4. Do not copy or fork competitor codebases; reference protocol patterns cleanly via original implementations.

## Benchmark Evidence (Phase 0.5, macOS arm64, Apple M1 Pro)

- Node v24.24.0: p50 61 ms, p95 64 ms, max RSS ~70.6 MB (30 runs)
- Node v26.13.0: p50 145 ms, p95 163 ms, max RSS ~36.4 MB (30 runs)
- Well below the 1000 ms p95 target. Re-evaluate only if full CLI first-screen exceeds 1 s p95 or process teardown proves unreliable on Linux.
