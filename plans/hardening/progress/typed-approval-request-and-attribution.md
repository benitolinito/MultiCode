# typed-approval-request-and-attribution progress

- [x] 1 protocol types (ApprovalRequest, ApprovalFileChange, ApprovalOption, ResolveDecisionOptions, actorName fields)
- [x] 2 approval-view: prefer request, expose actorName (+tests)
- [x] 3 claude adapter: claudeApprovalRequest, details slimming, actorName (+tests)
- [x] 4 codex adapter: fileChanges cache, codexApprovalRequest, actorName (+tests)
- [x] 5 host.ts passes actorName; output.ts prints actor
- [x] 6 session-model actor text (+tests)


- [x] 9 TUI file list preview (+ui tests)
- [x] 10 build-locked + focused vitest

needs-followup:
- replay file snapshots (packages/agent-adapters/src/**/{claude/2.1.341,codex/0.157.0}/command-{approved,declined}.events.json) need `npx vitest run packages/agent-adapters/src/replay.test.ts -u`: approval.requested now carries `request` (not owned).
- compat-harness golden set: add an approval-with-request fixture (packages/protocol/src/fixtures, compat.test.ts; not owned).
- [x] 7 chat-model actorName on approval view + test
- [x] 8 webview renderFiles/options/actor label, chat-view approvalPatchSource + tests
DONE: build-locked ok, oxlint ok, webview tsc ok; focused tests pass except replay snapshots (needs-followup).

## Review

Independent review of the diff against approvals.md#typed-approval-request, approvals.md#decision-attribution and DECISIONS.md.

Verified:
- Protocol: ApprovalFileChange / ApprovalOption / ApprovalRequest / ResolveDecisionOptions as specified; `request?` on approval.requested, `actorName?` on approval.resolved / input.answered / input.cancelled; optional third arg on resolveApproval/resolveInput (only Claude and Codex implement AgentAdapter). Additive only.
- approvalView prefers a typed request of a known kind, checks every field, unknown/malformed file changes become path-only, unknown kinds fall back to details. The byte-fit stub keeps request.kind/title, and water-fill cuts request strings with the visible marker and sets `truncated`, so the budget and truncation marking hold.
- Claude: request built after the policy check; Write stat happens before the abort test; heavy keys removed from details.input only for file tools (grep: no client reads them); summary capped at 1 KiB; digest covers request. actorName stamped only after the synchronous pending delete; withdrawn events carry none.
- Codex: cache fed from item/started, patchUpdated and item/completed, bounded to 64, cleared on turn/completed; writeStdin title, network kind, array commands joined, grantRoot appended, uncached item gives files [] and 'Codex wants to change files'. actorName race-free.
- host.ts passes the participant name for room decisions and the host's name for IPC and /approve, /answer. Clients (output, session-model, chat-model, webview, TUI) render the actor, and an old host renders as before. Terminal text is sanitized (session-model sanitizes room messages; output.ts sanitizes events); webview uses textContent.
- No new source files; no consolidation duties for this task.

Fixed in review:
- TUI: file previews colored any line starting with "+" or "-" green/red, including a created file's own content (e.g. markdown bullets). FileDisplay now has `diff`, set only for edit and patch changes; tests updated.
- VS Code: approvalPatchSource treated any Codex diff containing a "@@ " line as a unified diff, so an added/deleted file whose content holds such a line (a .patch file) would render wrongly. Only `update` diffs are taken as unified hunks now; test added.

Still open (files not owned by this task; for the gate):
- packages/agent-adapters/src/replay.test.ts: 4 file snapshots (claude/2.1.341, codex/0.157.0 command-approved/declined) fail until regenerated with `npx vitest run packages/agent-adapters/src/replay.test.ts -u`; the diff only adds `request` blocks (confirmed).
- compat-harness golden set lacks the approval-with-request fixture the spec's Compatibility section asks for.
- Nits: claude.ts `workspacePath` duplicates codex.ts `shownPath` (same package; no shared owned module to put it in). webview/decisions.ts `fileVerbs` mirrors protocol `fileLine` because the webview imports no protocol runtime values. The VS Code question card does not show actorName (needs chat-snapshot.ts).

Checks: build-locked.sh clean; oxlint clean on touched files; focused vitest (approval-view, claude, codex, session-model, tui/decisions, ui, chat-model, chat-view) pass; replay.test fails only on the 4 snapshots above.
