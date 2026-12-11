# Gate wave 14
- started: reading follow-ups; running build+typecheck
- fixed contract.test.ts codex question timeline (follow-up); approvalView now reads event.truncated/omittedBytes, dropped consumer workarounds
- added approval-view test for host-set truncated/omittedBytes; build+typecheck green; running full suite
- added permanent DOM test for two-click allow; build+typecheck+lint green; final full suite
- build, typecheck, full suite green (98 files passed, 1646 tests passed, 1 expected fail). net source lines: +469/-64
- remaining follow-up: no automated test that extension.ts host mode drops acknowledgeTruncated
- committing
