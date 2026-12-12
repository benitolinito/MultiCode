# close-code-registry progress
- [x] read spec + DECISIONS + pipe.ts (no frozen RoomClient logic exists in compat-fixtures; freeze HEAD copy inside pipe.test.ts)
- [x] close-code table + kickControl + messages + regexes + controlDisposition/closeDisposition/legacyCloseDisposition/isRoomGoneClose in pipe.ts
- [x] tests in pipe.test.ts (30 pass) (table rows, legacy rows, recorded relay.jsonl outcomes, property test vs frozen HEAD logic)
- [x] build-locked + vitest (protocol + relay server tests) + oxlint + relay-worker tsc: all green. DONE

## needs-followup (other tasks' files)
- room-client/src/index.ts: delete local fatalCloseReason/routineCloseReason, use controlDisposition/closeDisposition (client-close-handling)
- relay server.ts + relay-worker index.ts: delete outdatedClientMessage/local close table, import closeCode/relayOutdatedMessage (relay-close-codes)
- cli transports.ts:200 + host.ts:578: use isRoomGoneClose (host-close-handling)

## deviation
- relayOutdatedMessage kept verbatim (spec: exact text) but it does not match the fatal regex ("Update the MultiCode" != "update multicode"); spec's test asked for both. Test asserts the frozen text plus that its paired close reason "Update MultiCode" matches. It only goes to pre-pipe clients as a fatal room.error, so no behaviour gap.

## Review
- Verdict: good, no changes made. All Design items are present in pipe.ts: the close-code table with its documentation, the kick allowlists, KickKind and kickControl, the optional `code` on the kick and error controls, both messages, the two regexes, Disposition, controlDisposition, closeDisposition, legacyCloseDisposition and isRoomGoneClose. pipe.ts still has no imports, so the Worker can keep importing it.
- Legacy equivalence: I compared the code line by line with room-client/src/index.ts at HEAD (the close handler and receiveControl). Both regexes are unchanged. The isRoomGoneClose regex is the same as in transports.ts:200 and host.ts:578, and relayOutdatedMessage is the same as in both relays. The property test and the relay.jsonl replay pin uncoded behaviour to a frozen copy of the HEAD logic.
- Code-table safety: none of the codes decided by the table (4004-4007, 4010, 4012, 4021, 4022, 4008, 4009) means anything different in the v0.4.18 or HEAD Worker, the Node relay or DirectTransport. 4003, 4000 and 1xxx all take the legacy path.
- Deviation 1 (relayOutdatedMessage does not match the fatal regex) is accepted. The text has to stay frozen, it only reaches pre-pipe clients as a fatal room.error, and its paired close reason "Update MultiCode" does match.
- Spec-level note for client-close-handling and compat-matrix-tests, not a defect here: with a new relay, a new host and a new client, the 'removed' kick "The room handshake timed out" becomes a coded 4003 control, which is ignored, followed by close 4003, which goes to legacy, which gives reconnect with a notice. Today it is fatal. Every other 'removed' reason still ends fatal through the regex. This follows the spec ("any other code gives ignore") and looks benign, since a retry can succeed.
- Duplication rule (b): the old copies live in files this task does not own. The plan gives their deletion to client-close-handling, relay-close-codes and host-close-handling, as listed under needs-followup. Rule (c) does not apply, because this is not a consolidation task.
- Checks re-run: build-locked.sh passes. vitest passes for pipe.test.ts (30) and relay server.test.ts (18). oxlint --type-aware --deny-warnings is clean, and tsc -p apps/relay-worker is clean. The protocol/src/index.ts diff in the tree belongs to another task (withdrawn approvals), not this one.
