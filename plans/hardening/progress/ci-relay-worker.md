# CI: relay-worker (wrangler dev on Windows)

Area: apps/relay-worker/**, packages/e2e/src/harness/worker.ts.

## Failures
- windows-latest: all 17 apps/relay-worker/test/worker.test.ts tests "wrangler dev did not start" (empty output), plus 3 unhandled `spawn D:\...\node_modules\.bin\wrangler ENOENT`.

## Log
- Cause: harness spawned node_modules/.bin/wrangler directly. On Windows that file is npm's POSIX sh shim (the runnable ones are wrangler.cmd/.ps1), so spawn() without a shell gets ENOENT; existsSync() still saw the sh shim, so wranglerAvailable() said true. The spawn 'error' had no listener, hence the unhandled errors. Classification: test-harness assumption (POSIX executable shim), not product. The deployed Worker is unaffected.
- Side finding: the workflow's `npx vitest run --exclude "apps/relay-worker/**"` does not exclude the file (vitest 4 projects ignore CLI --exclude; reproduced on macOS with `vitest list`), so the suite runs on macOS and Windows legs too, contrary to the workflow comment. Not my area (workflow); with the harness fixed, running it there is wanted coverage.
- Fix (packages/e2e/src/harness/worker.ts): resolve wrangler's package.json `bin` entry (bin/wrangler.js) via createRequire from apps/relay-worker and spawn it with process.execPath (no shell, no shim; windowsHide). wranglerAvailable() now checks that entry. Spawn 'error' is captured into the startup error instead of going uncaught. stop() on win32 runs `taskkill /pid <pid> /T /F` (kill() would TerminateProcess only the launcher, orphaning wrangler's CLI child and workerd with the port, our pipes and the state dir); elsewhere SIGTERM as before (launcher forwards it). rm of the state dir retries (maxRetries 10) for Windows EBUSY/EPERM. The state dir goes through realpath so a Windows 8.3 short temp path (RUNNER~1) is expanded before it reaches workerd.
- New apps/relay-worker/test/harness.test.ts (runs on every OS): the launch entry is an absolute existing .js file not under .bin; stopCommand(pid, "win32") is the taskkill tree kill, undefined on linux/darwin.
- Lockfile carries @cloudflare/workerd-windows-64 and @esbuild/win32-x64, so npm ci on windows-latest installs a runnable workerd/esbuild; no reason to skip on win32.
- Verified (macOS): build-locked.sh ok; tsc -p packages/e2e clean; `npx vitest run apps/relay-worker` 2 files, 19 passed | 1 skipped (pre-existing skip) x2; no wrangler/workerd left running; oxlint --type-aware clean. cross-version.test.ts skips locally (no previous release built). Windows path (taskkill, .js entry on win32, 8.3 expansion) not runnable here: needs the next windows-latest CI run.

## Independent review
- Checked against ci-windows.log: all 17 failures plus the suite-level failure and the 3 unhandled `spawn ...\.bin\wrangler ENOENT` errors come from one cause, the spawn of npm's sh shim. Classifying it as a test-harness assumption is correct: no product code spawns .bin shims, and scripts/deploy-relay.mjs already runs wrangler/bin/wrangler.js the same way. Nothing is skipped.
- Windows semantics:
  - `process.execPath bin/wrangler.js` is what wrangler.cmd runs.
  - wrangler exports ./package.json, so createRequire resolves it on every OS.
  - The lockfile carries @cloudflare/workerd-windows-64 and @esbuild/win32-x64 0.28.2, which matches the esbuild wrangler pins. wrangler needs Node >=22.12, and setup-node 22 provides it.
  - taskkill resolves through PATH: libuv adds .exe. Its /T stops the launcher, then the CLI, then workerd, all spawned children.
  - fs.promises.realpath is native (GetFinalPathNameByHandle), so it does expand 8.3 names.
  - POSIX behavior is unchanged: the same launcher process gets SIGTERM, as it did through the .bin symlink.
- Confirmed the workflow `--exclude "apps/relay-worker/**"` has no effect: line 1 of ci-windows.log shows the flag, yet worker.test.ts ran. The workflow is outside this area. Its comment, or the flag itself, should be fixed by whoever owns it.
- Re-verified on macOS: tsc -p packages/e2e is clean, oxlint is clean, and `npx vitest run apps/relay-worker` gives 2 files, 19 passed, 1 skipped (133 s). No wrangler or workerd process was left running.
- Residual risk on Windows: if workerd still holds the state dir after 10 rm retries (about 11 s total), stop() throws in afterAll. Accepted, because a leak should fail visibly.
- Verdict: approved, no changes.
