# Public Beta Release Checklist & Gate (Phase 5.3)

## 1. Automated Offline Gate (`npm run release:gate`)

- [x] Zero third-party runtime npm dependencies (`package.json` & all workspaces)
- [x] Clean install with `npm ci --ignore-scripts`
- [x] Strict TypeScript build (`npm run build`) and typecheck (`npm run typecheck`)
- [x] Phase 0 offline tests (SQLite handoff, worktree isolation, macOS sandbox-exec marker denial)
- [x] Phase 1–4 unit & integration tests (migrations + rollback, corruption read-only recovery, policy & approvals, `SIGKILL` crash recovery, Unix IPC, `/dev` multi-instance team, DAG validation, transactional outbox & receipts, cross-review evidence, 3-way safe apply, bidirectional failover, optional background lifecycle)
- [x] Phase 4.3 security & fault regression suite (`tests/security-regression.test.mjs`)
- [x] Phase 5.2 custom adapter contract test (`examples/custom-adapter/adapter-contract.test.mjs`)
- [x] `npm pack --dry-run` tarball cleanliness audit

## 2. Human-Authorized Live Matrix Gate (Never Run Unattended in CI)

- [x] **macOS arm64**: `codex` (0.180.0) & `agy` (1.6.5) official logins verified without API keys; bidirectional relay & MCP tool calls verified in Phase 0; `kynro doctor` verified in Phase 1.
- [ ] **Linux x64/arm64**: Execute native login probe (`kynro doctor`) and bidirectional verification on an authorized Linux test account before removing `-beta` pre-release tag.
- [ ] **Claude Code default**: Claude Code is allowed by default since the team workflow (`allow-experimental on`). Confirm its third-party terms before publishing, or turn the default off again.
- [ ] **Team workflow with real models**: Automated tests use scripted agents. In an empty folder, form a team and ask for "a chat app that connects to a database". Check that the Master asks which database, the installation waits for approval, the work gets reviewed, and the report is correct.
- [ ] **Provider Terms & Billing Re-check**: Confirm Codex App Server, Antigravity ACP Section 6, and Claude Code third-party distribution terms immediately prior to publishing to npm.

## 3. Rollback & Known Limitations

- **Rollback**: `npm install -g kynro@<previous-tag>` and restore `.kynro/kynro.db.bak.<timestamp>` if schema changed.
- **Known Limitations**:
  - Claude Code remains `experimental` (direct edits/commands disabled) pending third-party subscription terms verification.
  - Git worktrees isolate writes only; OS-level read sandboxing around arbitrary third-party native CLIs is tracked as a security hardening prerequisite for repositories containing mixed-sensitivity secrets.
  - Teams test with Node only. Test scripts other than `node --test` run without a sandbox, with the user's permissions.
  - Teams install new packages with npm only; projects on pnpm, Yarn or Bun add them by hand.
  - Native Windows support, split-pane TUI, web/mobile remote control, and plugin marketplace are explicitly deferred post-beta.
