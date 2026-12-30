# Provider Capability & Licensing Matrix

Last updated: 2026-12-30 (based on Phase 0 macOS arm64 verification; Linux real-machine verification pending).

Legend:
- **Verified**: Confirmed via Phase 0 probe/relay on macOS arm64.
- **Configured**: Supported via CLI flags/protocol; requires explicit configuration or user approval.
- **Experimental**: Control handshake verified; distribution/billing terms or full matrix unconfirmed.
- **Untested**: Not yet verified on target OS/version; must NOT be marked as passing.

| Provider | Tested Version (macOS arm64) | Support Tier (Phase 1) | Official Login | Usage / Quota Read | Structured Control | Session Resume / Load | Interrupt / Stop | Terms & Boundary Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Codex** (`codex`) | `0.180.0` | Primary Candidate | Verified (`chatgpt` via `app-server`) | Verified (`account/rateLimits/read`) | Verified (`app-server --stdio` JSON-RPC) | Configured (`thread/resume`; cross-reboot untested) | Idle stop verified (17 ms); mid-turn interrupt configured (`turn/interrupt`) | Uses official ChatGPT login via `app-server`; no raw model proxy. Self-built inference would require separate Sign in with ChatGPT authorization. |
| **Antigravity** (`agy`) | `1.6.5` | Primary Candidate | Verified (`Google OAuth` via `agy login --status`) | Verified (`agy usage --json`) | Verified (`agy acp` JSON-RPC v1) | Verified (`session/load` on empty session; cross-reboot untested) | Idle stop verified (4 ms); mid-turn cancel configured (`session/cancel`) | Uses native ACP agent execution; no raw model proxying per Terms Section 6. Overage billing settings must be verified by user. |
| **Claude Code** (`claude`) | `2.1.358` | Experimental | Verified (`claude.ai` via `claude auth status`) | Verified during a turn (`rate_limit_event`); `Unknown` before the first turn | Verified (`stream-json` initialize + model list) | Configured (`--resume`; untested in Kynro) | Idle stop verified (1263 ms) | Third-party product distribution & subscription terms require separate legal/plan review before promoting out of experimental. Allowed by default; turn off with `/settings allow-experimental off`. |

## Team Capabilities

| | Codex | Antigravity | Claude Code |
| --- | --- | --- | --- |
| Joins a team | Yes | Yes | Yes (tested with scripted agents only) |
| Implements and reviews | Yes | Yes | Yes. It returns text; Kynro writes the files |
| Plans, or reviews the whole result | Yes, from a disposable copy of the project | Yes, from a disposable copy of the project | No. It runs without tools and cannot read the project |
| As Master | Full | Full | Answers, asks and delegates from a list of files and `package.json`. No direct edits or commands |

Versions of Codex and Antigravity outside the verified range count as experimental too, so `allow-experimental` also covers them.

## Open Phase 0 Verification Items (Carried Forward)

1. **Linux native verification**: Offline CI runs on `ubuntu-latest` and `macos-latest`; real native CLI logins must be verified on an authorized Linux environment (never copying local credentials).
2. **Production sandboxing**: Phase 0 proved Git worktree does not block reads and tested `sandbox-exec` only on `/bin/cat`. Full native CLI filesystem/MCP isolation is required before Phase 2 multi-agent cross-provider data boundaries.
3. **Billing & overage confirmation**: Quota checks cannot prove zero cost. Users must confirm plan/overage settings directly with each provider.
4. **Live mid-flight stress tests**: In-flight interrupt latency, reboot session persistence, and real quota exhaustion handling remain to be verified in Phases 1.3–4.
