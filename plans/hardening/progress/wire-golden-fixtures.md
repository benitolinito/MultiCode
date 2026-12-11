# wire-golden-fixtures progress

- [x] 1. Explore repo
- [x] 2. Built v0.4.18 in scratch (git archive + npm ci --ignore-scripts + tsc -b cli room-client); later recaptured via --old-ref
- [x] 3. recording-proxy.ts, old-client.ts, scenario.ts, capture-wire.ts; harness: spawnHost `cli` option, fakeCodexPath always src; e2e tsconfig refs ../cli
- [x] 4. Captures: 0.4.18 (process), 0.4.18-client-head-host (process, [pause-resume]), head (in-process, [reviewer-invite, digest]); manifest floor 0.4.18
- [x] 5. L1 packages/protocol/src/compat.test.ts
- [x] 6. L2 room-host.compat.test.ts (process captures)
- [x] 7. L3 session-model, chat-model, room-client compat tests
- [x] 8. wire-freshness.test.ts
- [x] 9. compat-fixtures/README.md wire section; root script compat:capture
- [x] 10. build-locked OK, lint OK, focused tests 54 pass / 6 skipped; host-resume e2e still passes

## needs-followup
- packages/e2e/package.json should list "@multicode/cli": "0.1.0" (scenario.ts imports @multicode/cli/dist/room/room-host.js; resolves via the workspace link). Not added: package-lock.json (not owned) must change with it or `npm ci` fails.
- If concurrent wave-4 changes alter what RoomHost/protocol put on the wire, wire-freshness fails: rebuild, run `npm run compat:capture -- --in-process`, commit compat-fixtures/wire/head.

## Review

Independent review against compat-harness.md#wire-golden-fixtures and DECISIONS.md.

Verified:
- Every planned item is in place: manifest (floor 0.4.18), the 0.4.18 capture from the real tag (gitSha a7aacab9 = `v0.4.18^{commit}`, apps/vscode version 0.4.18), the old-client-with-HEAD-host capture, and the in-process HEAD capture with every AgentEvent variant (the `EverySample` mapped type makes a new variant a compile error) and every client message type. The capture tool, the recording proxy, the feature gating, L1, L2, L3 (session model, ChatModel, RoomClient), freshness, the README section and the root `compat:capture` script are all present. All three captures cover every RoomServerMessage type.
- The harness change (`spawnHost` takes an optional `cli`, `fakeCodexPath` always points at src) is backward compatible. The host-resume.test.ts diff comes from other tasks, not this one.
- Fixtures hold only throwaway secrets and /private/tmp paths, nothing personal. Each is 120–152 KB.
- The in-process scenario is deterministic: the freshness test passed 5 times in a row.

Fixed:
- Hello fidelity. old-client.ts built hellos with no `author` and with no `requestedRole` for non-viewers. A real v0.4.18 VS Code client (apps/vscode/src/collaboration.ts at the tag) always sends `requestedRole` ("participant" by default) and sends `author` whenever git has a user configured. The adapter now sends the VS Code hello. I rebuilt v0.4.18 from `git archive` in the session scratchpad (outside the repo) and recaptured `0.4.18` and `0.4.18-client-head-host` with `--host-root`/`--client-root` and `--git-sha`. Their hellos now carry `author` and `requestedRole`. `head` is unchanged.
- Retention. wire-freshness.test.ts now also enforces the README's rule: below the floor, only captures of the newest such version may remain. The README's freshness list now also describes the sameAs and orphan-directory checks, plus the hello the adapter sends.
- Fixed the doc-comment label in capture-wire.ts (`0.4.18-client+head-host` → `0.4.18-client-head-host`).

Accepted deviations: the hello.history self-check cannot trip on 0.4.18 (it really sends `history: {}`); one refused-outdated capture is kept below the floor; the refused-outdated L1 check is a todo until protocol-evolution adds the floor.

Rebuilt through build-locked.sh (OK). Focused tests: 6 files, 54 passed and 6 skipped (feature-gated). oxlint clean.

Still needs-followup (outside owned files): `"@multicode/cli": "0.1.0"` in packages/e2e/package.json together with a package-lock.json update. If concurrent wave-4 wire changes trip the freshness test, recapture `head` in-process.
