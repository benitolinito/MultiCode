# relay-close-codes progress
- [ ] 1 read protocol pipe.ts exports (closeCode, kickControl, allowlists)
- [ ] 2 Worker: import table, refuse w/ code, plain closes 4008/4009, kick rules, 4007
- [ ] 3 Node relay: same + 4005 on close, 4012 slow, 4006 text, 4009, 4008
- [ ] 4 conformance.ts tests
- [ ] 5 server.test.ts Node-only tests
- [ ] 6 build + focused vitest
- done 1,2: Worker uses closeCode/relayOutdatedMessage; refuse coded; closeSocket for 4008/4009; kickDisposition allowlist; full=4007
- done 3: Node relay: closeCode everywhere, coded refuse, kickDisposition, 4005 to participants on close, 4012/4006/4009/4008, full=4007
- needs-followup: pipe.ts comment on relayReaderInFlightBudgetBytes still says Node relay uses 1013 (now 4012)
- done 4: conformance assertions + kick-code table test
- done 5: server.test shutdown test (slow reader 4012 pinned in conformance runIf Node-only)
- done 6a: build-locked ok; server.test.ts 20/20 pass; relay-worker tsc ok. conformance 4000 -> closeCode.hostReplaced
- next: worker.test.ts (wrangler dev) running
- 6b: oxlint clean on owned files. First worker.test.ts run hung idle (stopped it); rerunning with verbose to scratchpad log
- 6c: Worker kick-table test timed out: wrangler dev ends TCP late so ws 'close' fires ~30s after the frame; 8 sequential kicks > 90s. Codes verified correct by hand. Test now kicks all at once. Next: rerun server.test + worker kick tests
- 6d: by-hand Worker check: all 8 kick cases give the expected codes. wrangler dev ends TCP ~14s after a close; on this machine idle processes' timers stall (closes seen 900s+ late), so Worker suite times out environmentally (also an untouched test). Retrying under caffeinate -i
- done 6: Node server.test 20/20. Worker suite: every test passed in at least one run (caffeinate full run 16/17 + host-away alone 11s with keep-awake); failures were only timer-stall timeouts (900s+ elapsed vs 90s limit), environmental. tsc relay + relay-worker ok, oxlint ok.
- needs-followup (outside owned files): pipe.ts comment near relayReaderInFlightBudgetBytes still mentions Node relay 1013

## Review
Verdict: good. No code changes were needed in the owned files.
- I compared the diff with protocol-evolution.md#relay-close-codes item by item:
  - refuse() sends a coded fatal control and then closes with the same code.
  - Kicks use the allowlists: `fatal:false` closes with a reconnect-allowlist code, otherwise 4021; any other kick uses a fatal-allowlist code, otherwise 4003.
  - Rate limit (4008), too large (4009) and Node's slow reader (4012) are plain closes with no control. A full room closes with 4007, and not-found, closed room and bad resume stay 4004.
  - On the Node relay, participants get 4005 when a room ends, while the host keeps its code (1001 on shutdown). A text frame is refused with 4006.
  - The informational controls carry no code. The Worker's local `close` table and `outdatedClientMessage` are deleted, with no leftover copies. Reason strings are unchanged.
- Every test the spec lists is in conformance.ts (the 4012 test runs only on the Node relay) or in server.test.ts, and every existing reason assertion is still there.
- Compatibility: old hosts send no `code`, so the relay falls back to `fatal` as before. For old clients the reasons and fatal flags are the same, apart from the accepted benign change to Worker rate-limit and too-large. There are no Durable Object storage changes.
- Verified:
  - build-locked.sh passes, and relay-worker `tsc --noEmit` is clean.
  - oxlint is clean on the owned files.
  - `npx vitest run packages/relay/src/server.test.ts`: 20/20 pass.
  - Worker suite under caffeinate: 16 passed and 1 skipped, including the new kick-table test. The one failure, "truncates a long multibyte kick reason", timed out after 787 s against a 90 s limit; that is the timer stall on this machine. It then passed on its own.
- Follow-ups outside the owned files:
  - The comment in pipe.ts near `relayReaderInFlightBudgetBytes` still says the Node relay uses 1013.
  - packages/cli/src/room/room-host.test.ts:457: the comment "Until the Node relay adopts the close-code table…" and `closeCodes` returning `[code, closeCode.kicked]` can now be tightened to `[code]`.
  - packages/e2e/src/compat/scenario.ts `kick()` still models every kick as 4003 with an uncoded control. That is fine as a pre-change relay model, but its doc comment says "As the relay does".
  - `kickDisposition` (6 lines) is identical in both relays. Its natural shared home is protocol/pipe.ts next to the allowlists, which this task does not own.
