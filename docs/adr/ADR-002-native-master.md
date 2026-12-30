# ADR-002: Native Agent Leadership with Local Core Enforcement

- **Status**: Accepted
- **Date**: 2026-12-30

## Context

A custom model loop requires separate inference licensing and cannot reuse users' official native CLI logins. Pure terminal multiplexers lack structured task graphs, policy enforcement, and verifiable handoffs.

## Decision

1. The currently selected native coding agent acts as Master (reasoning, planning, coding, reviewing) via official structured interfaces:
   - **Codex**: `codex app-server --forced-login-method chatgpt --stdio` (JSON-RPC)
   - **Antigravity**: `agy acp --sandbox --process-per-session --include-default-customizations=false` (ACP JSON-RPC)
   - **Claude Code** (experimental): `claude -p --input-format stream-json --output-format stream-json`
2. The local Kynro core enforces single-commander authority (monotonic `master_epoch`), policy checks, approval bindings, data-sharing boundaries, and verifiable completion evidence.
3. Child processes inherit only minimal allowlisted environment variables (`HOME`, `PATH`, `USER`, `LOGNAME`, `LANG`, `TMPDIR`, `SHELL`); provider API keys are never injected.
4. Unknown or unverified CLI versions have high-risk capabilities disabled via the versioned capability matrix.
