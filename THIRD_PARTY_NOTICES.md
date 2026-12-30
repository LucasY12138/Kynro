# Third-Party Notices & Dependency Audit

Kynro is built as an independent open-source project with **zero third-party runtime npm dependencies**.
All runtime functionality uses Node.js built-in modules (`node:sqlite`, `node:net`, `node:child_process`, `node:crypto`, `node:fs`, `node:test`).

## Development Dependencies (Build & Formatting Only)

| Package | License | Purpose |
| --- | --- | --- |
| `typescript` | Apache-2.0 | Strict TypeScript compiler (`tsc -b`) |
| `@types/node` | MIT | Node.js TypeScript type definitions |
| `esbuild` | MIT | Bundle the standalone CLI and worker for npm |
| `prettier` | MIT | Code formatting |

## External Native CLIs (User-Installed, Not Bundled)

Kynro does **not** bundle, fork, modify, or redistribute any provider CLI or SDK code:
- **OpenAI Codex CLI** (`codex`) — invoked via documented `app-server` interface under the user's own official ChatGPT login.
- **Antigravity CLI** (`agy`) — invoked via documented ACP (`agy acp`) interface under the user's own official Google login.
- **Claude Code CLI** (`claude`, experimental) — invoked via documented `stream-json` interface under the user's own official claude.ai login.

Users are responsible for complying with each provider's Terms of Service and verifying their own plan/billing settings.
