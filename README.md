# Kynro · Phase 0

Local feasibility lab for a multi-agent CLI. Nothing here is a production sandbox, stable adapter, or installable coding assistant. See [results and limitations](PHASE0.md).

## Reproduce

Use Node 24.12+ and Git on macOS or Linux. Use a clean test account, no private repository and no unrelated extensions. The terminal experiment also needs Python 3. All fixture Git operations are confined to a new temporary directory.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
npm run bench
```

Native tests use local CLI logins. Child environments omit provider API keys, but official clients may read their existing settings, use the network, log events or create sessions. Inspect billing and overage settings first. A quota check cannot prove zero cost. No real application data is required.

| Command | Scope |
| --- | --- |
| `npm run probe` | Codex app-server, Claude Code Stream JSON and Antigravity ACP discovery. No inference prompt. Missing capabilities are reported independently. |
| `node phase0/parallel.ts` | Concurrent initialization and idle shutdown of all three native CLIs. |
| `npm run terminal` | POSIX terminal hangup and process group checks with signed-in Codex and agy. |
| `node phase0/relay.ts --live` | Six synthetic subscription turns if successful, alternating two native reviewers. |
| `node phase0/relay.ts --live --tools` | Experimental MCP question and answer. A permitted agent can choose a single synthetic topic. |

Live runs write to evidence/ and may consume quota. Never use them as unattended CI jobs. No API-key fallback. Use only with the documented providers and authorized accounts. The MCP fixture accepts two topic IDs, and forwards only a validated synthetic rule. Its local socket is a test fixture, not production identity enforcement.

Code in phase0/ uses Node's built-in TypeScript stripping. Current tests exercise a single writer, simple file fixtures, and selected CLI versions. A passing result does not authorize distribution or blanket access to a user's files.
