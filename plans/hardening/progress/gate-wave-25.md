# Gate wave 25: Demand-gated bundles

- [x] build + typecheck: green on first run
- [x] follow-up (a): e2e `participant()` takes `protocolCapabilities`; host-resume Alice joins with workspace-mirror-v1 (tests 1-2 now pass, 11 passed + 1 todo)
- [x] full vitest: 115 files passed, 6 skipped; 2117 tests passed, 1 expected fail, 56 skipped, 1 todo
- [x] oxlint on packages/e2e/src, packages/cli/src/room, packages/protocol/src: clean
- [x] follow-up (b) (done in "Hardening follow-up: remove createPortableWorkspaceCheckpoint"): delete `createPortableWorkspaceCheckpoint` in packages/workspace once its tests (workspace index.test.ts, VS Code) move to createMirrorCommit/createMirrorBundle
- net source lines: +287/-90
- committed as "Hardening wave 25: Demand-gated bundles"
