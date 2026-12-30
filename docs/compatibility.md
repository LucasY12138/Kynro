# Platform Compatibility & Distribution

## Supported Platforms (Public Beta)

| Platform | Node.js Versions | Offline CI | Native CLI Matrix | Status |
| --- | --- | --- | --- | --- |
| **macOS (arm64 / x64)** | Node 24 LTS, Node 26 | Automated (`macos-latest`) | Verified on macOS arm64 (`codex` 0.180.0, `agy` 1.6.5; `claude` 2.1.358 experimental) | Supported |
| **Linux (x64 / arm64)** | Node 24 LTS, Node 26 | Automated (`ubuntu-latest`) | Pending authorized Linux real-machine verification (never migrate local credentials) | Supported (offline verified; native matrix pending) |
| **Windows (WSL2)** | Node 24 LTS, Node 26 | Not yet automated | Experimental | Experimental |
| **Native Windows** | — | — | Deferred post-beta (named pipes, process trees, path semantics) | Deferred |

## Distribution Channels

1. **npm Pre-Release (Primary)**:
   - Install: `npm install -g kynro@beta`
   - Upgrade: `npm install -g kynro@beta`
   - Rollback: `npm install -g kynro@<previous-version>`
   - Uninstall: `npm uninstall -g kynro`
2. **Homebrew (Post-Beta Evaluation)**:
   - Formula template provided in [packaging/homebrew/kynro.rb](../packaging/homebrew/kynro.rb) once the npm beta tarball SHA-256 is published.

## Zero Native Build Risk

Kynro has **zero third-party runtime npm dependencies** and uses Node's built-in `node:sqlite`. Installing with `npm ci --ignore-scripts` requires no C++ toolchain (`node-gyp`) on macOS or Linux.
