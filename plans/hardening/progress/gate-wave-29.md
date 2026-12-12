# Gate wave 29: Dependency automation and release notes

- Started gate. Running build + typecheck.
- `npm run build && npm run typecheck`: green.
- `npx vitest run` (full): 119 files passed / 6 skipped; 2269 tests passed, 1 expected fail, 56 skipped, 1 todo.
- No fixes needed.
- Follow-up (not small, owner/CI): actionlint not run locally (not installed; download blocked). The PR's workflow-lint job (pinned actionlint 1.7.12) covers it. Dependabot "Last checked" status and PR CI can only be verified on GitHub after merge.
- Net source lines (excluding tests/fixtures/plans/package-lock): +143/-33 (workflows +27/-27, dependabot.yml +60, CHANGELOG +56/-6).
- git status checked: only wave files + progress logs; no build output, .vsix or secrets.
- Committed.
