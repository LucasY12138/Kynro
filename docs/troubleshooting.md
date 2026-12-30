# Troubleshooting

## `/doctor` reports `[MISSING]` or `[AUTH_REQUIRED]`

- Kynro does not bundle native coding agent CLIs or accept raw API keys.
- Run `kynro connect <provider>` for official sign-in instructions:
  - **Codex**: `codex login` (official ChatGPT login)
  - **Antigravity**: `agy login` (official Google OAuth; confirm via `agy login --status`)
  - **Claude Code (experimental)**: `claude auth login` (official claude.ai account)
- Re-run `kynro doctor` after signing in.

## `/model <provider>` was rejected

- Kynro preflights every switch before changing `master_epoch`. If rejected, the previous Master stays active.
- Common reasons:
  - Provider is not in `allowedProviders`: run `/settings allow-provider <provider>`
  - Provider is marked `experimental` (e.g., `claude`): run `/settings allow-experimental on` if you have verified terms and want experimental usage
  - Overage risk while `forbidExtraCost` is enabled: verify your provider billing settings or toggle `/settings forbid-extra-cost off` explicitly

## `Database entered read-only recovery mode`

- Kynro runs `PRAGMA quick_check` on startup. If `.kynro/kynro.db` is corrupted, Kynro refuses to overwrite it.
- Restore the latest automatic pre-migration backup `.kynro/kynro.db.bak.<timestamp>`, or move the corrupted file aside to start a fresh database.

## Apply paused due to workspace conflict

- Kynro pauses the entire apply batch if you modified a target file after verification tests ran, or if an untracked file occupies a new file path.
- Your edits, `HEAD`, and Git staging index are untouched. Review or stash your changes and re-run verification before applying.

## Non-Git directory

- Multi-agent parallel worktrees require a Git repository with at least one commit. In non-Git folders, Kynro automatically restricts execution to single-agent or read-only mode.
