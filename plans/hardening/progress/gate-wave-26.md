# Gate wave 26: Thin bundles and asymmetric reviewer invites

- Applied plans/hardening/progress/asymmetric-reviewer-invite.followup.patch (room-state-schema reviewerKeys, cli --legacy-reviewer-invite, compat-fixtures README row, e2e host-resume assertions).
- thin-bundles-have follow-up: room-host.ts passes `message.have` to onCheckpointRequest; hosted-room.ts forwards it to MirrorPublisher.bundleFor. Removed the mirror-sync.test.ts harness workaround that read `have` from the sent request.
- Compat follow-up (asymmetric-reviewer-invite #2): ClientRoot gains `legacyReviewerInviteFlag` (detected from the host CLI's dist); runProcessScenario passes `--legacy-reviewer-invite` to such hosts, so N-1 clients and capture-wire's v1 reviewer channel keep working in process captures/cross-version runs.
- `npm run build && npm run typecheck`: green. Full `npx vitest run`: 115 files passed, 6 skipped; Tests 2159 passed | 1 expected fail | 56 skipped | 1 todo (2217). Compat dir re-run after the compat edit: pass. oxlint clean on gate-touched files.
- Left open: packages/e2e compat wire fixture replaying a request with `have` through the N-1 host schema (covered by protocol index.test.ts with an older zod schema); VS Code-hosted rooms mint one v2 reviewer key per window reload (32-key cap, documented).
- Net source lines: +604/-180.
