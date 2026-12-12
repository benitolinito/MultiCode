# session-core-ipc-client progress
- [x] 1 session-core: package.json/tsconfig dep on protocol
- [x] 2 endpoint.ts (+test)
- [x] 3 discovery.ts (moved from cli live-session) (+test), delete cli live-session*
- [x] 4 host-control.ts HostControlClient (+test); requestLocalIpc early close reject
- [x] 5 cli callers: session-commands.ts, host.ts (listens on endpointAt(roomId, sessionDirectory): upper-case pipe name kept), index.ts
- [x] 6 workspace callers: git.ts re-export, direct-host.ts/legacy-*.ts use sessionEndpoint/sessionsRoot, package.json/tsconfig
- [x] 7a first build OK; session-core tests 19/19, cli index+host 19/19
- [x] 7b rule (c): compacted new files, dropped single-use fixture writeMarker; non-test net -4 lines
- [x] 7c rebuilt; session-core+cli index/host 38/38, workspace index 29/29, oxlint clean on owned files. DONE
needs-followup: package-lock.json "packages/session-core" needs dependencies {"@multicode/protocol":"0.1.0"} and "packages/workspace" needs "@multicode/session-core":"0.1.0" (npm ci consistency); not owned.

## Review (independent reviewer)
- Spec coverage checked against host-engine.md#session-core-ipc-client: endpoint.ts (sessionsRoot, sanitizeSessionId, sessionEndpoint, endpointAt), discovery.ts (moved verbatim: status probe, 500 ms), host-control.ts (forSession, typed request with hostCommandTimeoutMs, token re-read per call, setRole with unsupportedHostCommand-only fallback, id-before-name, ambiguity error, `// legacy:` comment), requestLocalIpc early-close reject, index.ts re-exports. All present.
- Old copies gone: no remaining pipe/socket path builders or `~/.multicode/sessions` literals in owned non-test files; cli live-session.ts(+test), sessionDirectoryFor, liveSessionRequest, LiveSessionStatus and workspace's sanitizeRoomId body deleted (re-exported alias only). No broken importers anywhere in packages/ or apps/.
- Compat: pipe names, socket path, token file and wire unchanged; old timeouts (end 15 s, workspace.action 30 s, pr 120 s, else 5 s) preserved via hostCommandTimeoutMs; current/old hosts reply "Unsupported session command" to `role`, which equals unsupportedHostCommand, so grant/revoke fall back correctly. ECONNREFUSED/ENOENT still surface as the original socket error (error fires before close).
- Reviewer fix: host.ts now derives both the token path and the socket path from one `endpointAt(roomId, sessionDirectory)` (it still built the token path by hand), with a comment that the upper-case code is kept for the pipe.
- Rule (a): endpoint.ts and discovery.ts are each imported by >= 2 modules; host-control.ts (45 lines) is a spec-mandated public module consumed by cli and (next) vscode. Rule (b): satisfied. Rule (c): non-test owned files +58 -168 tracked plus 107 new = net -3.
- Verified: build-locked.sh OK; vitest session-core + cli index/host 38/38; workspace index.test.ts 29/29 (--testTimeout=120000); oxlint --type-aware --deny-warnings clean on owned files.
- Notes (not blocking, outside owned files): package-lock.json still lacks the session-core -> protocol and workspace -> session-core edges (confirmed). cli/src/room/compat-fixtures.ts still spells `path.join(home, ".multicode", "sessions")` and could use sessionsRoot(home). The index.ts <-> discovery/host-control ESM cycle is benign (only function bindings used at call time).
