# Security Policy

## Supported Versions

During the public beta (`0.1.0-beta.*`), security fixes are applied to the latest pre-release on `main`.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.
Report security issues privately via GitHub Security Advisories or email the maintainers directly with:
- Affected Kynro version, OS, and Node.js version
- Affected provider CLI and version (if applicable)
- Minimal reproduction steps (using synthetic markers only—never send real secrets or credentials)

We aim to acknowledge reports within 72 hours.

## Security Model & Boundaries

Kynro is designed around **local-first, fail-closed** defaults:

1. **No API Key Extraction or Proxying**: Kynro invokes official native CLIs (`codex`, `agy`, `claude`) in a sanitized child environment containing only minimal OS variables (`HOME`, `PATH`, `USER`, `LOGNAME`, `LANG`, `TMPDIR`, `SHELL`). Provider API keys are never injected or extracted.
2. **Standard Mode Authorization**:
   - Allowed: reading/editing files inside the authorized project root and running approved read/test commands.
   - Approval required: dependency installation, `git commit`, `git push`, and destructive commands. Approvals bind actor, command, args, working directory, script hash, and TTL; they are single-use and invalidated if bound inputs change.
   - Denied: path traversal, symlink escapes outside workspace root, `.git/` internals, private credential paths (`.env`, `~/.ssh`, `~/.aws`, `~/.codex`, `~/.claude`, `.pem`/`.key`), and shell execution triggered from untrusted message content.
3. **Cross-Provider Data Scoping**: Sharing context between providers during `/model` handoff or `/chat` respects project-level `allowedProviders` and `dataScopes`. Unauthorized scopes are withheld.
4. **Private Local IPC & Artifacts**: Worker Unix domain sockets live in user-private `0700` directories with `0600` socket permissions, constant-time session token verification, and single active controller locking. Saved diff/test artifacts use `0600` permissions and automated secret redaction.
5. **Known Limitation**: Git worktrees isolate writes between agents but do not constitute an OS-level read sandbox. Production OS-level read confinement for arbitrary third-party native CLIs remains an active hardening requirement before sharing repositories containing unredacted secrets across multiple providers.
