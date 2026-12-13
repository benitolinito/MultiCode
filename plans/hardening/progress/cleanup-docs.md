# cleanup-docs

Branch `cleanup-docs`, based on `idkbro/main` at 238a418. It changes documentation and website text only: no code, package.json, CI workflows or other files under plans/.

## What changed

- **README.md** (readme-full and every readme-* item, root-readme-commands, root-readme-npx, doc-4, doc-5, doc-6, ext-readme-requirements). I started from the verified draft and applied each skeptic correction:
  - The CLI is not on npm yet. It will be published as `@benitolinito/multicode`. Until then, install it from a clone and update it with `git pull` plus a rebuild. The README warns that the npm package called `multicode` is an unrelated project. `npx multicode relay serve` is replaced by `npm run relay:serve` (or `multicode relay serve` once the CLI is linked).
  - Install paths:
    - VS Code: the Marketplace.
    - Cursor and Windsurf: Open VSX. The listing is coming; today, install the VSIX from GitHub Releases.
    - People on the removed `benitolinito1.multicode-vscode` get a note on moving to the new extension.
  - Requirements:
    - Node.js 22.5+ for everyone, because the extension runs its CLI with `node`.
    - Hosts need a clean working tree, Codex 0.157.0+ or Claude Code 2.1.239+, and one of the listed Claude sign-in methods.
    - A note on mismatched MultiCode versions.
  - Commands:
    - Join Room needs the full token.
    - Added Copy Reviewer Invite, Add File/Selection to Prompt and Open Agent Preview.
    - Show Room Usage is no longer marked host only.
    - "Observer" is now "Viewer".
    - Added `/mode`, `/answer`, `/stop`, and the `mode`, `answer` and `end` thin-client commands.
    - Replaced the "without --session" list with the commands that take `--session` or a room ID: `status`, `mode`, `undo`, `usage`, `limit`, `pr`, `reviewer-invite`, `interrupt` and `end`. `leave` is gone from it: it removes a preserved workspace and has no `--session`.
  - Other fixes:
    - The `--help` sentences no longer claim it lists every command (`relay` and `room` are hidden).
    - The Durable Objects quota text drops the unsupported 20:1 claim.
    - The systemd note adds `Environment=PATH`.
    - Commands with options run through `npm run dev -w packages/cli -- ...`.
    - New Contributing and License sections.
  - The package table now lists directories, and the dev and link commands use `-w packages/cli`. The README no longer names the unpublished `@multicode/cli`.
- **apps/vscode/README.md** (ext-readme-title, ext-readme-commands, ext-readme-requirements, doc-3, doc-4, vscode-readme-stale):
  - The title is `# MultiCode`.
  - It lists all 17 contributed commands with their current titles.
  - It says Claude authentication defaults to detection.
  - Host and participant requirements are updated.
  - It adds notes on Open VSX/VSIX installs and on moving from the old extension.
  - The logo stays a repo-relative `media/` path.
- **packages/cli/README.md and five library READMEs** (pkg-readmes-npm, doc-1, doc-2): removed `npm install -g @multicode/cli` and the npmjs links. Added **packages/room-client/README.md** (room-client-readme).
- **RELEASING.md** (releasing-openvsx, releasing-jobs, releasing-store-steps, doc-8):
  - The Open VSX step is described with the token set.
  - VS Code e2e and Cross-version compatibility (N-1) are listed as jobs that don't gate a release.
  - The CI artifact is named `multicode-<run_number>`.
  - Store accounts now reads as current state:
    - Done: Trusted Publishing, the Open VSX namespace and secret, the 0.5.0 upload, removal of the old listing.
    - Open: EclipseFdn/open-vsx.org#17169 and microsoft/vsmarketplace#2384.
- **website/** (website-install-cmd, website-download-links, doc-7):
  - The primary buttons go to the Marketplace, and the hero button reads "Install for VS Code".
  - The install command is `code --install-extension benitolinito.multicode` in both index.html and multicode.js.
  - The footer Docs link goes to `#readme`.
  - The footer Releases link stays, and a new FAQ entry gives the VSIX path for Cursor and Windsurf. One CSS line underlines links in FAQ answers.
  - The relay FAQ mentions the addresses people connect from.
  - "Isolated agent changes" is now "Changes stay on the host".

## Deviations from the inventory

- **releasing-openvsx / doc-8.** The corrected proposals said 0.5.0 skipped Open VSX and should be published by hand. The current facts say 0.5.0 was uploaded and is waiting on Open VSX's checks, so the doc says that instead.
- **releasing-store-steps.** The proposal said the old listing is deprecated and must never be removed. It has since been removed, so the doc records the removal and lists the deprecation entry as still pending.
- **CLI README.** The inventory dropped the word "clean" from the host requirement. I kept the requirement as "no uncommitted changes", because hosting refuses a dirty tree.

## How it was verified

- **CLI.** Built with `sh plans/hardening/build-locked.sh`, then ran `node packages/cli/dist/index.js --help` and `--version` (0.5.0). Also ran `--help` for host, join, doctor, status, mode, answer, end, export, leave, pr, usage, limit, reviewer-invite, interrupt, grant and the hidden `relay serve`. Every command and flag in the docs appears in that output.
- **Extension.**
  - Read the commands, keybinding, menus and settings (defaults, `machine` scope, enum descriptions) from the apps/vscode/package.json contributes.
  - apps/vscode/src/commands.ts: the host-only checks for Open Pull Request and Limit Prompts, and the participant path for Show Room Usage.
  - cli.ts: the `node` spawn and the ChatGPT-extension Codex lookup.
  - old-publisher.ts: the old-extension handling.
- **Dev commands.** `npm run dev -w @multicode/cli -- join --help` and `npm run dev -w packages/cli -- join --help` print the CLI help; `npm run dev -- join --help` prints npm's help. Checked `relay:serve` and the `MULTICODE_RELAY_HOST`/`PORT` defaults in package.json and packages/cli/src/index.ts.
- **CI.** Read job names, `needs`, `continue-on-error` and artifact retention in .github/workflows/build-vscode-extension.yml.
- **Links.** Checked every `#anchor` link in the READMEs, package READMEs and website against the README and RELEASING headings.
- **Website.** Opened it locally in Chrome. Checked the hero button's target and text and the install command, and opened the new FAQ entry to check it renders.
- **Gate.** build-locked, `npm run typecheck`, `npm run lint`, and `npx vitest run --maxWorkers=3`: 126 files passed, 6 skipped, 2467 tests passed. That includes policy-readme.test.ts, which checks the README's policy-statement block.
