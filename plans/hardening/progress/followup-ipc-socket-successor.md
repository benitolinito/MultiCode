# followup-ipc-socket-successor progress
- [x] 1. Read session-core LocalIpcServer + callers (hosted-room.ts:231, tests in cli/vscode/session-core).
- [x] 2. Findings (macOS, node): listen() on an existing socket path (live or stale) fails EADDRINUSE; nothing removes it first.
      So today a same-checkout successor fails to start its control socket while the old host still holds it (or after a crash left
      a stale file), and if the old one closes first-then-new binds, fine; libuv unlinks the bound path on close.
      Verified: bind tmp, chmod 0600, rename onto final -> connections at the final path reach it; closing the old server unlinked the
      final path (the bug); closing a server whose bound name was renamed away does not throw.
- [x] 3. Implement: Unix bind private temp name in same dir (no longer than final basename), chmod, lstat (dev,ino), rename onto final;
      close() unlinks final only if (dev,ino) match. win32 unchanged.
- [x] 4. Tests in session-core index.test.ts; build; vitest; oxlint.
- Results: session-core index.test.ts 6/6 (3 new; all 3 fail against the old implementation: EADDRINUSE x2, successor's file deleted x1);
  5 repeat runs stable. vitest session-core/src + cli host-commands + vscode host-control + hosted-room + room-host.superseded: 8 files, 104 passed.
  tsc -p packages/session-core --noEmit clean; oxlint clean. build-locked.sh failed only on another agent's in-progress
  packages/agent-adapters/src/codex.binary.test.ts (TS2339), not on this task's files; session-core dist was rebuilt.
DONE.

## Independent review
- Diff reviewed: Unix bind-temp/chmod/lstat/rename in listen(), inode-checked unlink in close(); win32 binds in place (the old chmod on a
  pipe path is dropped, harmless). Temp name `.`+10 hex = len("daemon.sock"), so socket-address length limits hold. No caller changes,
  no new files. Behaviour change (successor takes over instead of EADDRINUSE) matches the relay's 4000 takeover; previously a
  same-checkout successor's host start would have failed outright at ipc.listen.
- Corrected: close() now checks (dev, ino) and unlinks BEFORE closing the server, while the bound socket still pins its inode, so the
  inode number cannot be reused by a newer file (ext4 reuses freed inodes readily); before, the check ran after server.close()'s
  callback, which waits for open client connections, leaving a long window. The server is now closed in `finally`, so an unexpected
  lstat/unlink error can no longer skip closing it; ENOENT from a racing unlink is still ignored.
- Verified the new tests fail against HEAD's index.ts (EADDRINUSE x2, replacement deleted x1), then restored the fix.
- Results after the correction: vitest session-core/src + cli host-commands + vscode host-control + hosted-room + room-host.superseded:
  8 files, 104 passed; index.test.ts 3 repeat runs stable; tsc --noEmit clean; oxlint clean; build-locked.sh exit 0.
- Still open (as reported): POSIX has no atomic unlink-if-inode, so a microsecond TOCTOU remains; pre-fix hosts still unlink on close.
