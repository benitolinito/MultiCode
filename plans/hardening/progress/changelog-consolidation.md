# changelog-consolidation progress
- [x] read spec, DECISIONS, RELEASING.md, changelog.mjs, current CHANGELOG
- [x] collect user-visible changes (wave commit bodies, README diff, package.json, specs); verified labels/settings in code
- [x] wrote `## Unreleased` in apps/vscode/CHANGELOG.md, grouped with ### subsections (existing 8 entries merged in; no version bump)
- [x] verified: `node scripts/changelog.mjs section Unreleased` ok; renameUnreleased+section on real file ok; vitest scripts/changelog, prepare-release, release-metadata pass (26)
- dropped: Claude in-loop steering (dogfood-only, env-gated), so not user-visible
- needs-followup: none
DONE

## Review
- Checked the Unreleased section against the coordinated-bump spec (all three required release-gate sentences present), RELEASING.md and the wave commit bodies; spot-checked setting names, scopes, CLI flags, command titles, mode labels and the refusal/update paths in code (package.json, commands.ts, room-host.ts, features.ts, collaboration.ts, mirror-publisher.ts). All match.
- Fixed one overclaim: "repositories over 32 MiB work" was wrong for participants, because a mirror bundle is still capped at 32 MiB (mirror-publisher.ts). It now says such a repository can be hosted and a participant who needs the shared copy is told it is too large.
- No version bump; only the owned file changed. Line growth is expected for a release-notes task (markdown, not source).
- `node scripts/changelog.mjs section Unreleased` still finds the section; vitest scripts/changelog + prepare-release pass.
- Verdict: good after correction.
