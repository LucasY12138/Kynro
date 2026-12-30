# Kynro

**English** | [繁體中文](README.zh-TW.md)

[![Node.js >= 24.12](https://img.shields.io/badge/node-%3E%3D24.12-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Runtime Dependencies: 0](https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg)](THIRD_PARTY_NOTICES.md)
[![Status: Public Beta](https://img.shields.io/badge/status-0.1.0--beta.0-orange.svg)](docs/release-checklist.md)

**Universal Multi-Agent CLI** — describe an engineering goal in one terminal and let a switchable native **Master Agent** coordinate multiple native coding CLIs (**OpenAI Codex**, **Antigravity**, and **Claude Code** *[experimental]*) with isolated Git worktrees, verifiable cross-review, policy-enforced safety boundaries, and crash-safe local state.

![Kynro on the left and a live monitor for each of the four members on the right: the planner is done, the designer and the implementer are working, the reviewer is ready](docs/images/team-monitors.png)

*One team, one monitor per member: `kynro --monitors` inside tmux. Without it, everything appears in a single window. The agents' replies are scripted for the picture.*

**New to Kynro?** Follow the step-by-step beginner's tutorial: [English](docs/TUTORIAL.md) | [繁體中文](docs/TUTORIAL.zh-TW.md)

---

## Why Kynro?

Most multi-agent wrappers either rely on fragile terminal scraping or require separate raw API keys that bypass your existing coding subscriptions. Kynro takes a different architecture:

- **Switchable Native Master & Auto-Failover** — Any supported native coding agent can lead, code, plan, and hand off work to another provider mid-session. Single-commander authority is enforced via a monotonic `master_epoch`, preventing split-brain dispatch if an old Master reconnects.
- **Official Native Logins Only** — Invokes official structured interfaces (`codex app-server`, `agy acp`, `claude stream-json`) inside a minimal sanitized environment. Provider API keys are never injected, extracted, or proxied.
- **Zero Third-Party Runtime Dependencies** — Built on strict TypeScript and Node.js `>=24.12` built-in `node:sqlite`. No `node-gyp` native builds, clean `npm ci --ignore-scripts` installs across macOS and Linux.
- **Standard Mode Safety by Default** — Workspace reads/edits and approved test commands run smoothly; dependency installs, `git commit`, `git push`, and destructive commands require explicit, single-use bound approvals; private credentials (`.env`, `~/.ssh`, `~/.codex`, `.git/`) and symlink escapes are denied.
- **From One Request to a Report** — Pick your team from a list, then just chat. The Master asks only when a decision would change the result, with options to choose from. The team then plans, designs, implements, tests and reviews by itself, retries what fails, and reports back.
- **Isolated Parallel Writes & Safe Apply** — Multi-agent teams (`/dev`) edit in detached Git worktrees with central file leases. Combined diffs are verified in a staging worktree and applied via a crash-safe file-by-file journal—leaving `HEAD`, your Git staging index, and any concurrent user edits untouched.
- **Optional Opt-In Background Mode** — Runs in foreground mode by default (disconnecting pauses work). Explicitly opt in with `/background <minutes> --confirm` to keep approved tasks running after closing your terminal, then reconnect with `/resume`.

---

## See It in Action

Four models from two providers build a countdown page together. These are screens of the real CLI; the agents' replies and the usage figures are scripted for the demo.

**1. Pick an agent and model for each member.** Type `/dev`. From the second member on, you can start as soon as the team is big enough.

![Choosing the agent and model for the third member, or starting with two](docs/images/choose-models.png)

**2. Give each one a role.** Choose from the list or type a name of your own. `Tab` switches a member to Plan mode, in which it only plans.

![Choosing a role for the second member](docs/images/choose-role.png)

**3. Say what you want.** The Master asks only when the answer would change the result, and recommends one.

![The Master asks where the page gets its date from, with a recommended answer](docs/images/questions.png)

**4. The team does the rest.** Members work in parallel, in separate copies. Your files change only after the tests have passed and somebody else has reviewed the result.

![A Kynro team at work: the designer and the implementer run in parallel after the planner has finished](docs/images/team-parallel.png)

![The reviewer checks a task that passed its tests](docs/images/review.png)

**Want to see what each member is doing?** On macOS, `kynro --monitors` gives every member a terminal window of its own, each with a different job.

![Below the main window, four terminal windows: the planner plans, the designer designs, the implementer codes, the reviewer reviews](docs/images/team-windows.png)

*The content of each window comes from the real monitor program. The window frames and their arrangement are drawn for this picture.*

**5. You get a report.** It says what was built, how to run it, and what the team decided without asking. Committing stays up to you.

![The report: a summary, the files, the tests and the reviewer](docs/images/done.png)

---

## Architecture Overview

```text
CLI / Interactive REPL (apps/cli)
  ↕  Private Unix Domain Socket (0700 dir / 0600 socket, token auth, single controller)
Local Session Worker (apps/worker)
  ├── SessionStore      (packages/store)     Single-writer SQLite, migrations + rollback, outbox, artifacts, idempotency ledger
  ├── PolicyEngine      (packages/policy)    Standard Mode, credential & symlink blocking, approval bindings, data-scope filter
  ├── WorkspaceManager  (packages/workspace) Detached Git worktrees, file leases, 3-way candidate staging, journaled safe apply
  ├── Core Orchestrator (packages/core)      Master epoch, /dev team planner, DAG scheduler, reliable messaging, failover
  └── Adapter Registry  (packages/adapters)  Codex App Server | Antigravity ACP | Claude Stream JSON (experimental) | Custom
```

---

## Prerequisites

| Requirement | Details |
| --- | --- |
| **OS** | macOS or Linux (WSL2 is experimental; native Windows is planned post-beta) |
| **Node.js** | `>=24.12` (tested on Node 24 LTS and Node 26) |
| **Git** | `>=2.25` (required for teams; `/dev` offers to set it up in a folder without Git) |
| **Native CLIs** | At least one (two recommended for cross-review & failover) of `codex`, `agy`, or `claude`, signed in via their official CLI login |

### Supported Native Providers

| Provider | CLI Interface | Phase 5 Beta Tier | Official Login | Usage / Quota Read |
| --- | --- | --- | --- | --- |
| **Codex** (`codex`) | `codex app-server --stdio` | **Primary** | `codex login` (ChatGPT) | Supported |
| **Antigravity** (`agy`) | `agy acp` | **Primary** | `agy login` (Google OAuth) | Supported |
| **Claude Code** (`claude`) | `claude -p --input-format stream-json` | **Experimental** | `claude auth login` (claude.ai) | After the first turn |

See the full [Provider Capability & Licensing Matrix](docs/providers/matrix.md) for version ranges and terms boundaries.

---

## Installation

### Option 1: Install from Source (Recommended Today)

```sh
git clone https://github.com/LucasY12138/Kynro.git
cd Kynro
npm ci --ignore-scripts
npm run build
```

To expose the `kynro` command globally in your terminal:

```sh
npm link
kynro help
```

### Option 2: Install via npm (Once Beta is Published)

```sh
npm install -g kynro@beta
```

---

## Quickstart

### 1. Verify Local Native CLIs & Logins

Run diagnostics before starting a session (no inference prompts are sent and no API keys are used):

```sh
kynro doctor
# or without global link: npm run doctor
```

If any CLI is missing or unauthenticated, display official sign-in steps:

```sh
kynro connect codex
kynro connect agy
```

### 2. Start an Interactive Session

Run `kynro` inside any project directory (or pass `--cwd <path>`):

```sh
cd /path/to/your-project
kynro
```

Kynro opens full screen, so you see only the new session. Your earlier terminal contents return when you exit. The connected agents and their remaining 5-hour and weekly limits appear below the prompt (`*` marks the Master, `↻` the reset time). Claude Code reports its limits during a turn, so its row shows `—` until its first turn.

| Key | Action |
| --- | --- |
| `Enter` / `Ctrl+J` | Send / insert a new line (`Shift+Enter` too, where the terminal supports it) |
| `/` | Search by name or purpose. Use `↑` `↓` to choose, `Enter` to select and `Tab` to complete |
| `↑` `↓` | Previous prompts (saved in `.kynro/history`, with recognized secrets redacted) |
| `Esc` or `Ctrl+C` | Interrupt the running turn or team task |
| `y` / `n` / `Esc` | Allow, deny or postpone a pending approval |
| Mouse wheel, `PgUp` / `PgDn` | Scroll the conversation |
| `Ctrl+C` twice, or `Ctrl+D` | Exit |

If the selected agent is unavailable, press `Enter` to choose an agent or see setup steps. Your draft stays in the prompt until you send it. Try searching for `/login` to find `/connect` or `/history` to find `/resume`. The full-screen session picker filters by request, agent and session ID. Use `/approvals` to revisit postponed decisions.

To keep output in the terminal's own scrollback instead, use `kynro --no-alt-screen` or set `KYNRO_ALT_SCREEN=never`. Kynro does this automatically in Zellij and in terminals smaller than 40×10. Set `KYNRO_MOUSE=off` to select text without holding a modifier key.

You can also target a specific starting Master or resume a prior session directly:

```sh
kynro --provider agy
kynro --session sess_xxxxxxxx
```

### 3. Single-Agent Coding & Bidirectional Master Switching

```text
kynro> Fix the off-by-one bug in src/auth.ts and run unit tests
kynro> /model
kynro> Review the auth fix and check boundary edge cases
kynro> /model codex
kynro> /usage
```

`/model` on its own opens a menu of your signed-in agents and the models each account offers; `/model <provider>/<model>` switches directly. Every switch runs a preflight check (login status, project `allowedProviders`, capability matrix, and budget/overage guard). If preflight fails, your current Master stays active and unchanged.

### 4. Multi-Agent Team (`/dev`), DAG Planning & Cross-Review

Watch progress in the main terminal by default. Start Kynro with `kynro --monitors` for separate agent monitors on macOS or tmux. Use `/dev --no-terminal` with explicit roles to skip them for a single team.

**Form the team.** `/dev` asks for the first member's model, then its role, then the next member. Choose **Start with N members** when nobody else is needed, or **Recommended team** at the top to skip the questions. Two members may use the same provider (`codex#1`, `codex#2`).

![A team of four members, each with its own role and model](docs/images/team-members.png)

**Then just type what you want.** Plain text goes to the Master, which answers, or has the team do the work:

1. **Questions, only if needed.** When your request leaves out something that would change the result and that the project does not answer, such as which database to use, the Master shows up to three questions with a recommended answer each. Smaller choices it makes itself and lists in the report.
2. **Plan.** A `planner` reads a disposable copy of your project and splits the work. Without a planner, the Master plans.
3. **Packages.** If the plan needs new npm packages, you approve the `npm install` command first.
4. **Work, test, review.** Members implement in separate copies, and the tests run. A `reviewer` checks each change against the plan before it reaches your files. Without a reviewer, a `lead` or `general` member who did not write it does, and otherwise the Master.
5. **Corrections.** Failed tests and rejected reviews go back to the author with the reasons. A task is tried up to three times. Work made of several tasks also gets a final review against your original request.
6. **Report.** Files, tests, reviewer and open points come from Kynro's own records; the Master adds a summary and how to run it. Nothing is committed.

`Esc` interrupts at any time. If the team stops early, a menu offers what to do next, and `/run --all` continues. `/solo <message>` reaches the Master without the team.

**Check each plan first?** Use `/settings confirm-plan on`. The team then waits after planning, and you can read, change or discard the plan.

![The plan waits for approval, with options to run, view, change or discard it](docs/images/master-plan.png)

**Roles and modes.** A role decides how a member works. A `planner` only plans, a `reviewer` only reviews, a `designer` writes design files that later tasks receive, and `implementer`, `frontend`, `backend` and `qa` write code. `lead` and `general` both implement and review. Type a new name in the role list to create your own, or use `/role add security review Look for injection and leaked secrets`. **Plan mode** turns any member into one that only plans; a second one comments on the plan before it is final. Change models, roles and modes later with `/team`.

The same steps as commands, for inline mode or when you want to go step by step:

```text
kynro> /dev codex:planner codex:implementer agy:backend:plan agy:reviewer
kynro> /plan --auto Implement login in frontend.ts and backend.ts
kynro> /plan --show
kynro> /run --all
```

`/run --all` runs, reviews and applies everything that is planned. For full control, use `/run --ready` for one wave, `/run <taskId>` for one task and `/review <taskId> <reviewerId>` to review and apply it. `/chat agy#1 …`, `/broadcast …` and `/discuss …` talk to the members.

**What teams can work on.** Text files in a Git project whose tests run on Node. Your uncommitted changes are included, so you can ask for one thing after another without committing in between.

| Your `package.json` | What Kynro runs | Restrictions |
| --- | --- | --- |
| No `test` script, or one that is only `node --test …` | `node --test` with your arguments | Node's permission model: reads only the project copy and `node_modules`, writes nothing, starts no programs. Node 24 does not block the network; later versions do |
| Any other `test` script (Vitest, Jest, a build step, …) | `npm test` in the project copy, up to 5 minutes | **None: it runs with your user's permissions**, as in solo mode |

New packages are installed with npm. In a project that uses pnpm, Yarn or Bun, Kynro says which packages to add, and you add them.

Watch progress in the main terminal, or start Kynro with `kynro --monitors` for separate agent monitors on macOS or tmux. Use `/dev --no-terminal` with explicit roles to skip them for a single team.

> **Verification Guarantee**: Self-review (`reviewer === author`), failing tests, fake completion claims, and stale diffs after edits are all rejected automatically.

### 5. Approvals, Background Mode & Resume

High-impact actions (e.g., `npm install`, `git commit`, `git push`, destructive commands) pause and display an approval card with exact command, scope, and denial consequence:

```text
kynro> /approve appr_xxxxxxxx
kynro> /deny appr_xxxxxxxx Not ready to commit yet
```

To keep approved work running after closing your terminal (opt-in only):

```text
kynro> /background 30 --confirm
```

Reconnect later from another terminal:

```sh
kynro sessions
kynro --session <sessionId>
```

---

## CLI Reference

### Non-Interactive Subcommands

| Command | Description |
| --- | --- |
| `kynro` | Start the interactive REPL in the current directory |
| `kynro doctor` | Probe local native CLIs, versions, logins, capabilities, and quotas |
| `kynro connect [provider]` | Show official login guidance and re-check status |
| `kynro status` | Print current session header, team members, and pending approvals |
| `kynro usage` | Query provider quota/usage (explicitly displays `Unknown` when unavailable) |
| `kynro sessions` | List saved local sessions for the project |
| `kynro run "<prompt>"` | Execute a single prompt non-interactively and print the summary |
| `kynro --cwd <dir> ...` | Target a specific workspace directory |
| `kynro --provider <name>` | Choose initial Master provider (`codex`, `agy`, `claude`) |
| `kynro --session <id>` | Attach to or resume an existing session ID |
| `kynro --no-alt-screen` | Run inline and keep output in the terminal scrollback |
| `kynro --monitors` | Open a live monitor for each team member (macOS or tmux) |

### Interactive Slash Commands

| Category | Commands |
| --- | --- |
| **Diagnostics & Auth** | `/help`, `/doctor`, `/connect [provider]`, `/status`, `/usage` |
| **Master & Settings** | `/model [provider[/model]]`, `/settings [forbid-extra-cost on\|off \| allow-experimental on\|off \| confirm-plan on\|off \| allow-provider <name>]` |
| **Team & Planning** | `/dev [provider[/model][:role[:plan]] ...\|--init-git]`, `/agents`, `/team [model\|role\|mode <instanceId> <value>]`, `/role [add <name> <mode> <text>\|remove <name>]`, `/solo <message>`, `/plan [--auto <goal>\|--show\|--discard\|login\|<task>]`, `/run [--all\|--ready\|<taskId> [files]]`, `/assign <taskId> <instanceId>`, `/tasks` |
| **Messaging & Review** | `/chat <instanceId> <msg>`, `/broadcast <msg>`, `/discuss <topic>`, `/review <taskId> <reviewerId>` |
| **Approvals & Lifecycle** | `/approvals`, `/approve <id>`, `/deny <id> [reason]`, `/background [minutes] --confirm`, `/resume [sessionId]`, `/stop`, `/quit` |

---

## Standard Mode Safety Policy

| Action Category | Default Behavior | Notes |
| --- | --- | --- |
| Workspace file read & edit | **Allowed** | Confined to project root; symlinks escaping root are blocked |
| Safe read-only Git & test runners | **Allowed** | e.g., `git status`, `git diff`, `npm test`, `node --test`, `tsc`, `pytest`, `go test`. A project's own `npm test` script runs unsandboxed |
| Dependency installation | **Approval Required** | `npm install`, `yarn add`, `pip install`, `cargo add`, `brew install` |
| `git commit` / `git push` | **Approval Required** | Kynro applies unstaged edits; committing and pushing remain your decision |
| Destructive commands | **Approval Required** | `rm -rf`, `git reset --hard`, `git clean -f`, `chmod 777` |
| Private credentials & `.git/` | **Denied** | `.env`, `~/.ssh`, `~/.aws`, `~/.codex`, `~/.claude`, `*.pem`, `*.key` |
| Shell triggered by untrusted text | **Denied** | Messages and artifacts are treated as untrusted data |

Approvals are **single-use** and bound to `actor`, `command`, `args`, `cwd`, `package.json` scripts hash, and expiration TTL. If any bound value changes, the approval is automatically invalidated.

---

## Power-User Tips & Best Practices

1. **Always start with `kynro doctor`** — Verifies which CLIs are signed in, checks whether your CLI version is in the verified range (unknown versions automatically disable high-risk edits), and shows live remaining quota.
2. **Use `/dev` with explicit roles for parallel speed** — e.g. `/dev codex:backend agy:frontend` creates separate detached Git worktrees so both agents work simultaneously without ever touching your working tree until verified.
3. **Run multiple instances of one provider when needed** — `/dev codex:backend codex:frontend` assigns distinct instance IDs (`codex#1`, `codex#2`) with separate worktrees and non-overlapping file leases.
4. **Keep `forbid-extra-cost on` (default)** — Protects against accidental overage billing during `/model` switching or automatic failover. If a provider cannot rule out overage charges, Kynro skips it or pauses safely.
5. **Know what `experimental` means** — Claude Code, and versions of Codex and Antigravity outside the verified range, are `experimental`: Kynro lets them join, but not edit files or run commands directly (`highRiskDisabled=true`). In a team that is enough, because Kynro itself applies the changes. Claude cannot read your project, so it cannot be a planner. Review the provider's terms, and turn these agents off with `/settings allow-experimental off`.
6. **Narrow terminals & screen readers** — Kynro automatically switches to line-by-line layouts below 72 columns and never relies solely on color (`[OK]`, `[WARN]`, `[ERR]`, `[PENDING]`).
7. **Automatic SQLite backups** — Before any schema migration, Kynro saves `.kynro/kynro.db.bak.<timestamp>`. If a database file is ever corrupted, Kynro opens in read-only recovery mode instead of overwriting data.

---

## Upgrade, Rollback & Safe Uninstall

- **Upgrade (from source)**: `git pull && npm ci --ignore-scripts && npm run build`
- **Upgrade (npm)**: `npm install -g kynro@beta`
- **Rollback**: Reinstall the prior version (`npm install -g kynro@<prev-version>`) or restore `.kynro/kynro.db.bak.<timestamp>`.
- **Uninstall**:
  ```sh
  npm unlink -g kynro   # if installed via npm link
  # or: npm uninstall -g kynro
  rm -rf .kynro         # optional: removes local SQLite session DB & redacted artifacts
  ```
  > Deleting local `.kynro/` files does not delete provider-side history stored by `codex`, `agy`, or `claude`.

---

## Development & Verification

```sh
npm ci --ignore-scripts   # Clean install (zero native scripts)
npm run build             # Strict TypeScript workspace build (tsc -b)
npm run typecheck         # Full workspace + Phase 0 typecheck
npm run test:all          # All automated tests (Phases 0–5, security regression, adapter contract)
npm run release:gate      # Full pre-release gate including npm pack --dry-run audit
```

---

## Documentation

- [Architecture Overview](docs/architecture.md) & [Architecture Decision Records (ADRs)](docs/adr/)
- [Provider Capability & Licensing Matrix](docs/providers/matrix.md)
- [Platform Compatibility & Distribution](docs/compatibility.md)
- [Troubleshooting Guide](docs/troubleshooting.md)
- [Release Checklist & Known Limitations](docs/release-checklist.md)
- [Custom Adapter Plugin Example](examples/custom-adapter/)
- [Phase 0 Feasibility Record](PHASE0.md)
- [Security Policy](SECURITY.md) | [Contributing Guide](CONTRIBUTING.md) | [Third-Party Notices](THIRD_PARTY_NOTICES.md)

## License

[MIT](LICENSE)
