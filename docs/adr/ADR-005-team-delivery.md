# ADR-005: Team Delivery Without a Command per Step

- **Status**: Accepted
- **Date**: 2026-12-30

## Context

A team needed a command or a menu choice for every wave and every review. Members started from the last commit, so a second request that touched the same file failed until the user committed. Tests could not use installed packages. Most requests need no decision from the user between the plan and the result.

## Decision

1. **One loop in the worker.** `Autopilot` (`team.deliver`) installs packages, runs ready tasks in parallel, reviews and applies them one at a time, sends failures back with the reasons, and reports. It lives in the worker, so full-screen, inline and background sessions behave the same. It keeps no state between calls.
2. **Bounded effort.** Three attempts per task, counting failed tests and rejected reviews together. One round of corrections after the final review. At most two rounds of questions per request.
3. **A different reviewer, always.** The order is a member with a review role, a flexible member who is not the author, then the Master. Invariant 3 in [the architecture](../architecture.md) is unchanged.
4. **Ask only what matters.** The Master asks when the project does not hold the answer, the answer changes the result, and a wrong guess is hard to undo. Everything else becomes an assumption in the report.
5. **Work from a snapshot.** `WorkspaceManager.snapshotCommit()` records tracked and untracked changes as an unreferenced commit through a temporary index. `HEAD`, branches and the user's index stay as they are. Credentials, ignored files, symlinks and large untracked files are left out. The apply journal keeps the previous content.
6. **The project's own tests.** `node --test` keeps Node's permission model, extended with read access to `node_modules`. Any other `test` script runs as `npm test` with a sanitized environment and no sandbox. The test script comes from the project and not from the change, so a change cannot lift its own restrictions.
7. **Approvals stay.** Installing packages needs the user's approval in every mode. Nothing is committed or pushed.
8. **Confirming plans is a setting.** `confirm-plan` is off by default and stored per project.

## Consequences

- The user's files can change without a decision for each task. Review, passing tests and the journal are the safeguards, and `confirm-plan on` restores the earlier behavior.
- Code written by an agent runs with the user's permissions when the project tests with Vitest, Jest or a build step. Solo mode already worked this way.
- `allow-experimental` is on by default, so that Claude Code can join. This also covers unverified versions of other providers. Their direct edits and commands remain off.
