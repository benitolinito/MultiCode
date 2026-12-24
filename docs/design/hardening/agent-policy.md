# Hardening spec: agent-policy

Validated (design + adversarial challenge). Status per item is the decision field.

## policy-core: One provider-neutral AgentPolicy: path classification by file identity plus normalized names, verdicts, egress rules and host-control paths in one place

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** none
- **Files:** packages/protocol/src/policy.ts, packages/protocol/src/policy.test.ts, packages/protocol/src/index.ts, packages/protocol/src/file-policy.test.ts, packages/protocol/package.json, packages/workspace/src/control-files.ts, packages/workspace/src/control-files.test.ts, packages/workspace/src/index.ts, packages/agent-adapters/src/policy.ts, packages/agent-adapters/src/policy.test.ts, packages/agent-adapters/src/index.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/factory.ts, packages/cli/src/agent.ts, apps/vscode/src/cli.ts

**Rationale.** I confirmed the scattered state. claude.ts:365 does the boundary check. claude.ts:695 auto-allows Read, Glob and Grep. isSensitiveWorkspacePath (protocol/index.ts:6) is called at 6 sites in 5 files. Codex has only roomThreadPolicy (codex.ts:295). ~/.multicode/sessions/<room>/ holds room-state.json (secret, reviewerSecret, relay resumeToken), room-secret, token and daemon.sock (host.ts:381-405). The split between pure classification in protocol and fs/provider logic in agent-adapters is right.

I changed six things:
(1) Identity checks for .git and host-control paths. Lexical matching alone misses case and Unicode aliases: HFS+ ignorable code points (the CVE-2014-9390 class), NFD forms, NTFS `.git::$INDEX_ALLOCATION` streams and 8.3 names. For paths that exist (the repo's absolute git dir and common dir, and the dataDirectory), compare dev+ino of the target's nearest existing ancestors with those directories. That is immune to spelling tricks and symlinks, and it covers linked worktrees, whose gitdir is outside the workspace. Lexical normalization stays for names that may not exist yet (.vscode, .claude, ...): removing default-ignorable code points, NFKC, full case folding (`foldPolicyCase`), removing trailing dots and spaces, removing `:stream`/`::$...` suffixes, and mapping `git~1` on win32.
(2) A bug in mayLeaveHost. The draft let consented sensitive files out at 'pull-request'. Today pull-request.ts:135 resets every changed sensitive file, consented or not. Pushing to a remote reaches a wider audience (and CI) than the room's consent covers, so the PR rule must stay 'never'.
(3) The protected set is too narrow. Claude Code's own DANGEROUS_DIRECTORIES list in the bundled binary includes .husky, .idea, .cargo, .yarn and .mvn. .husky matters most, because it is the hooks dir that husky points core.hooksPath at. Add .husky and .idea. Also protect workspace files that git config references: include.path origins and a core.hooksPath target inside the workspace. These are discovered at start.
(4) .git/config is a sensitive read for file tools, because remote URLs often embed tokens. This is best effort: `git remote -v` still prints them.
(5) Wiring was missing. The CLI must build the policy options once and pass them to both providers.
(6) The VS Code extension's globalStorage holds other rooms' mirrors. It becomes an extra host-control path, passed through an env var.

I rejected extending isSensitiveWorkspacePath itself (for example to .npmrc). prepareRoom refuses to start when tracked sensitive files exist, so widening the list would block existing hosts from starting.

**Design.** A) packages/protocol/src/policy.ts (new, pure: no node:crypto, no fs), exported from index.ts and from a new `./policy` subpath (same pattern as `./pipe`):
- `normalizePolicySegment(s, platform)`: remove Unicode default-ignorables (git's is_hfs_dotgit list), NFKC, full case folding with `foldPolicyCase` (lowercase, uppercase, lowercase, so `ſ` is `s` as on APFS and NTFS; `ı` also folds to `i`, which is broader than APFS), strip trailing dots/spaces, strip `:...` stream suffixes, and on win32 map `git~1` to `.git`. `AgentPolicy`'s darwin/win32 path comparison uses the same `foldPolicyCase` (without NFKC, which can turn `／` or `‥` into path syntax).
- `isSensitiveWorkspacePath`: moved here and re-exported from index.ts. The list is unchanged, but a name also counts when its folded form (ignorables removed, NFKC, `foldPolicyCase`) is on it, so `id_rſa` is `id_rsa`.
- `protectedWorkspaceRules`, each with a `why` line:
  - a `.git` segment at any depth
  - `.claude/`, `.codex/`, `.agents/`, `.vscode/`, `.idea/`, `.devcontainer/`, `.husky/` and `.multicode/` at any depth
  - `.envrc` and `.mcp.json` at any depth
  - `.gitattributes` and `.lfsconfig` at any depth. Added later: an agent-written `.gitattributes` names filters, such as Git LFS's, that the host's own git runs when it restores files, and `.lfsconfig` picks the server Git LFS downloads from.
  - `.cursor/` and `.windsurf/` at any depth, and the agents' instructions, `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md` and `AGENTS.override.md`. Added later: later sessions follow what those say. `isWorkspaceControlPath` leaves the instructions out, since they are edited often and run nothing.
  - `.github/workflows/` at the root only
- `isProtectedWorkspacePath(rel)`.
- `isWorkspaceControlPath(rel)`: the protected set minus .git and .multicode.
- `isSensitiveReadPath(rel)`: isSensitiveWorkspacePath, plus `.git/config` and `.git/credentials`.
- Egress: `type EgressPoint = 'checkpoint'|'preview'|'mention'|'pull-request'|'workspace-action'`; `EgressConsent { sharedSensitive: ReadonlySet<string> }`; `mayLeaveHost(point, rel, consent)`. Rules:
  - .git/** never leaves.
  - A sensitive path leaves only at checkpoint or preview, and only if it is in sharedSensitive.
  - pull-request, mention and workspace-action never take sensitive paths. That is today's behavior for all three.
- `PolicyRule` union and `AgentPolicySummary { version: 1; enforcement: 'full'|'partial'; withoutApproval; alwaysAsks; neverAllowed; warnings? }`.

B) packages/workspace/src/control-files.ts (new):
- `repositoryControlFiles(root)` runs `git config --local --list --show-origin --includes -z`. It returns workspace-relative include origins and a core.hooksPath target when that target is inside root.
- `repositoryGitDirectories(root)` returns the absolute realpaths from `rev-parse --absolute-git-dir --git-common-dir`.
- Pure git reads; no hooks run for `config` or `rev-parse`.

C) packages/agent-adapters/src/policy.ts (new):
- `AgentPolicyOptions { dataDirectory?; home?; extraProtected?: string[]; hostControlPaths?: string[]; gitDirectories?: string[] }`.
- `AgentPolicy.create({ workspace, ...options })`:
  - realpaths everything
  - stats (dev, ino) for the dataDirectory, each hostControlPath and each git dir
  - credentialPaths: ~/.ssh, ~/.aws, ~/.gnupg, ~/.config/gh, ~/.netrc, ~/.git-credentials, ~/.config/git/credentials, ~/.codex/auth.json, ~/.claude/.credentials.json, ~/.npmrc, ~/.docker/config.json, ~/.kube, ~/.config/gcloud, ~/.azure, ~/.pypirc, ~/.cargo/credentials, ~/.cargo/credentials.toml, ~/.terraform.d/credentials.tfrc.json
- `nearestExistingRealpath` moves here from claude.ts unchanged. New `ancestorIdentities(path)` returns dev:ino for each existing ancestor.
- `evaluate({ operation: 'read'|'write'|'search'|'list', path })`, checked in this order:
  1. An ancestor identity equals a host-control dir, or the path is under a credential path: deny 'host-control'.
  2. Outside the workspace: deny.
  3. An ancestor identity equals a git dir, or the normalized relative path is protected, or it is in extraProtected:
     - write gives ask 'protected-write'
     - read and search are allowed, except a sensitive read
  4. A read or search of isSensitiveReadPath gives ask.
  5. list gives allow.
  6. Otherwise allow.
- `evaluateCommand(command)`: lexical and best effort.
  - Tokenize on whitespace, quotes, redirections and `;|&=`. Expand `~`, `$HOME` and `${HOME}`.
  - Host-control or credential path: deny.
  - Protected or sensitive token: ask.
  - Otherwise 'default'.
  - Every verdict has `bestEffort: true`.
- `PolicyVerdict { decision: 'allow'|'ask'|'deny'|'default'; rule?; path?; message?; why?; sessionGrantable: boolean }`. sessionGrantable is false for every rule.
- `summary(provider, mode, enforcement)`.
- claude.ts keeps `assertToolPathsWithinWorkspace` as a thin wrapper, so the export in index.ts is unchanged.

D) Wiring:
- factory.ts gains `policy?: AgentPolicyOptions`, passed to both adapters.
- Each adapter's start() calls `AgentPolicy.create({ workspace: cwd, ...policy })`. Default: ~/.multicode.
- cli/agent.ts adapterFor computes extraProtected and gitDirectories with the workspace helpers for the repo root. It reads `MULTICODE_HOST_CONTROL_PATHS` (path-delimited) into hostControlPaths.
- apps/vscode/src/cli.ts environment() sets MULTICODE_HOST_CONTROL_PATHS to context.globalStorageUri.fsPath.

**Compatibility.** Additive. isSensitiveWorkspacePath keeps its name, semantics and index export, so room-start refusal is unchanged. No wire or saved-state change. The `./policy` subpath follows `./pipe`. The new env var is ignored by older CLIs, and a new CLI without it falls back to ~/.multicode only. agent-adapters gains no dependency; the CLI computes the git-derived inputs.

**Tests.** protocol policy.test.ts, table-driven:
- Protected: .git/config, .GIT/hooks/x, `.g‌it/config`, NFD forms, sub/.git/config, .vscode/settings.json, pkg/.vscode/tasks.json, .husky/pre-commit, .envrc, a/.envrc, .mcp.json, .claude/settings.json, .github/workflows/ci.yml.
- win32: `.git./config`, `GIT~1/config` and `.git::$INDEX_ALLOCATION/config`.
- Not protected: .github/ISSUE_TEMPLATE/x, .gitignore, .gitattributes.bak, src/git/x. (.gitattributes was here until it was added to the protected set.)
- All file-policy.test.ts cases pass unchanged.
- mayLeaveHost matrix: 5 points × {consented, unconsented, .git}. pull-request with a consented .env must be false (regression guard).

agent-adapters policy.test.ts, on temp dirs with real symlinks:
- Writes to .git/config, through `link -> .git/hooks`, `sub/../.git/x`, and a differently-cased path on a case-insensitive volume (skipped when the volume is case-sensitive) all give ask.
- A linked-worktree fixture: a write to its gitdir outside the workspace gives deny.
- A workspace symlink to dataDirectory, and to a hostControlPaths dir, gives deny.
- Read .env gives ask. Read .env.example gives allow. Read .git/config gives ask. List .env gives allow. ../x gives deny.
- An extraProtected `.gitconfig-shared` write gives ask.
- evaluateCommand: `cat .env` gives ask; `cp x .git/hooks/pre-push` gives ask; `cat ~/.multicode/sessions/a/token` and `cat "$HOME/.multicode/x"` give deny; `ls -la` and `git status` give default.

workspace control-files test: include.path=../shared.gitconfig and core.hooksPath=.githooks are both reported.

## claude-enforcement: Claude: enforce AgentPolicy in the PreToolUse hook (ask for protected writes, sensitive reads and risky commands in every mode) and stop blind Read/Glob/Grep auto-allow

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** agent-policy:policy-core, adapter-tests:contract-suite
- **Files:** packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/claude.test.ts, packages/agent-adapters/src/claude.live.test.ts

**Rationale.** The core design is right. The PreToolUse hook (claude.ts:426) runs for every call, and `permissionDecision: 'ask'` exists in the pinned SDK (sdk.d.ts:864, 2365), so the hook is the enforcement point. canUseTool only covers calls Claude would prompt for anyway.

One claim needed correcting: 'nothing protects .git' is not quite true for Claude. The Claude Code binary contains a DANGEROUS_DIRECTORIES list ([.git, .vscode, .idea, .claude, .husky, .cargo, .devcontainer, .yarn, .mvn]) and DANGEROUS_FILES, and acceptEdits treats those specially. However, MultiCode runs whatever `claude` is on PATH (agent.ts:29), whose version it does not control. That built-in check also does not cover reads, Bash, .envrc, .mcp.json at depth, .github/workflows, or config-include files. So the hook stays primary, and Claude Code's check is a version-dependent second layer that a test should not rely on.

Other notes:
- README:112 already scopes 'commands still ask' to Claude rooms. The gap is that Codex has no statement at all (see policy-statement).
- The live test is the right way to settle the SDK unknowns. They are: hook 'ask' reaching canUseTool under acceptEdits, hooks firing for subagent (Task) tool calls, read-only Bash auto-allow, and whether Grep searches gitignored or hidden files.
- Rejected alternatives: settings-only ask rules (a glob cannot express the template exception), always-deny (too strict for reviewers), and forcing every Bash call through ask (a UX change that the lexical check makes unnecessary). Revised later: checked on Claude Code 2.1.337 and 2.1.347, commands the lexical check does not flag and Claude Code counts as read-only (`git remote -v`, `cat .e""nv`, `grep -r TOKEN .`, `git show HEAD:.env`) ran without reaching canUseTool and printed secrets in every mode. The hook now returns ask for every Bash call it does not deny; session grants answer repeats.

**Design.** In claude.ts:
- start(): `this.policy = await AgentPolicy.create({ workspace: this.cwd, ...this.options.policy })`. The policy option is wired in policy-core.
- New exported `claudeToolAccesses(toolName, input): Access[]`:
  - Read and NotebookRead give read.
  - Write, Edit, MultiEdit and NotebookEdit give write.
  - Grep gives search(path ?? '.'), plus search(glob) when the glob names a concrete file.
  - Glob and LS give list.
  - Bash gives command.
  - Any other tool with candidatePaths keys gives write. This is conservative and keeps today's outside-workspace deny.
- Hook, over all accesses:
  - Any deny returns `{permissionDecision:'deny', permissionDecisionReason: verdict.message}`.
  - Else any ask returns `{permissionDecision:'ask', permissionDecisionReason: verdict.why}`.
  - Else it returns {}.
- requestToolPermission re-evaluates the same accesses:
  - deny returns deny.
  - The Read/Glob/Grep auto-allow applies only when no verdict is ask.
  - Otherwise it pushes approval.requested, with additive `details.policy: { rule, path, why, sessionGrantable: false }` and `reason` set to the why text when a policy verdict caused the prompt.
- This applies in ask, auto-edit and plan alike.
- Grep: if the live test shows that Grep searches .env-like files, the hook adds a negated glob `!{**/.env,**/.env.*,**/*.pem,**/*.key,**/*.p12,**/*.pfx,**/id_rsa,**/id_dsa,**/id_ecdsa,**/id_ed25519}` through `updatedInput` when the input has no glob. It returns ask when a glob is present and could match a sensitive name. A `settings.permissions.ask` backstop is passed only if the live test shows it is honored with settingSources [].
- The approvals cluster must refuse accept-for-session when details.policy.sessionGrantable is false. The approval-normalization item (approvalView) should surface `policy.why`.

**Compatibility.** No wire change. details.policy is additive; older clients show the generic approval. CHANGELOG/README behavior changes:
- Auto-edit now asks before editing .git, .vscode, .idea, .claude, .husky, .devcontainer, .envrc, .mcp.json, .github/workflows and git-config include files.
- Claude asks before reading credential-like files and .git/config.
- Shell commands that mention those paths ask, and commands that mention MultiCode's data directory are refused.

**Tests.** claude.test.ts, using the fake queryFactory, for both the hook and canUseTool:
- Write .git/config gives ask. Edit .vscode/settings.json in auto-edit gives ask. Read .env gives ask. Read .env.example gives {}. Read ../x gives deny.
- Bash `cat ~/.multicode/sessions/x/token` gives deny. Bash `cp a .git/hooks/pre-push` gives ask.
- canUseTool Read .env produces approval.requested with details.policy.rule 'sensitive-read'. Read src/a.ts auto-allows.
- Existing symlink tests stay green.
- The same cases go into adapter-tests:contract-suite.

Gated live test (`MULTICODE_LIVE_CLAUDE=1`, local only) records five facts as fixtures:
- hook ask reaches canUseTool in acceptEdits
- hooks fire for Task subagent calls
- read-only Bash bypasses canUseTool
- Grep includes gitignored or hidden .env
- the settings ask rules are honored

## codex-stderr: Route Codex stderr and non-JSON stdout to the host log, never to the room

- **Decision:** implement
- **Risk:** low
- **Depends on:** none
- **Files:** packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/agent-adapters/src/factory.ts, packages/cli/src/agent.ts

**Rationale.** Confirmed: codex.ts:358-361 sends every stderr chunk as agent.error, and handleLine sends `Invalid JSON from Codex: ${line}`. Both go into the replay transcript, which viewers and late joiners receive. Real failures already reach the room through JSON-RPC errors, turn/completed and agent.exited.

The one loss is startup diagnostics, such as a Codex auth or config error, so the ring buffer is attached to start() failures, which are printed on the host only. This item is also a prerequisite for codex-permission-profile, which reads stderr to detect a rejected config. It has no dependencies and should ship first.

**Design.** - codex.ts constructor options gain `log?: (line: string) => void`, defaulting to a process.stderr write. The factory passes it through. cli/agent.ts passes `(line) => console.error(err.muted(line))`, which reaches the terminal and the VS Code Output channel through the existing child-stderr capture.
- stderr: strip ANSI, split into lines, call log for each, and keep a 50-line ring buffer.
- Non-JSON stdout goes to log only.
- On exit with a non-zero code or a signal: agent.exited, plus one generic agent.error 'Codex exited with code N. Details are in the host's MultiCode log.' The ring buffer is flushed to log.
- If start() fails before thread/start, the thrown Error message includes the last 10 buffered lines. That message is host-local; host.ts prints start errors and does not broadcast them.
- Export `codexStderrTail()` for codex-permission-profile's config-error detection.

**Compatibility.** This only removes leaky and noisy room events. No wire change.

**Tests.** codex.test.ts with the fake process:
- A stderr chunk (with ANSI) produces no agent.error, and the log spy receives clean lines.
- Non-JSON stdout behaves the same way.
- Exit code 1 produces agent.exited plus the generic message with no stderr content.
- A failure before initialize rejects start() with the tail included.

## codex-permission-profile: Codex: kernel-enforce read-deny of host secrets and credentials and read-only protected paths through a MultiCode permission profile using absolute paths; self-test it and degrade visibly

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** agent-policy:policy-core, agent-policy:codex-stderr, adapter-tests:codex-transport-seam
- **Files:** packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/codex.test.ts, packages/agent-adapters/src/policy.ts, packages/agent-adapters/src/factory.ts, packages/agent-adapters/src/codex-sandbox.live.test.ts, packages/workspace/src/control-files.ts, packages/cli/src/agent.ts, packages/cli/src/doctor.ts

**Rationale.** I re-checked against the installed codex-cli 0.157.0 with `codex sandbox -P` and a scratch CODEX_HOME. Confirmed:
- Absolute-path 'none' entries deny reads (data-dir canary: EPERM).
- `:project_roots` globs set to 'none' deny reading .env and *.key, and they also deny creating new matching files (new.key, sub/.env).
- .env.example stays readable.
- An exact-path allow cannot override a glob deny. `.env.example`='read'/'write' under `**/.env.*`='none' was still denied, so templates cannot be carved out of a broad glob.

Two findings change the design. First, project-relative 'read' entries for .git and .vscode did not stop writes in a workspace under /tmp, while absolute 'read' entries did. The built-in :workspace .git protection was also bypassed there. :workspace makes /tmp and $TMPDIR writable roots, and that write grant beats the project-relative carve-outs. Absolute 'read' entries also worked for paths that did not exist yet (.claude, .envrc). So: put protected paths in the profile as absolute realpaths, use globs only for 'none', and never run the live test from os.tmpdir(), which would mask failures.

Second, the draft collected sensitive files with `git ls-files --others --ignored --directory`, which collapses ignored directories. A `config/.env.production` inside an ignored dir would be missed. Use a bounded filesystem walk, plus globs for common names that are never templates.

Other changes:
- 'Fail closed' was the wrong label: falling back to the legacy policy degrades visibly. Refusing to host would break hosts with an older Codex, so visible degradation with a warning is the right compatibility choice.
- Depends on codex-stderr.
- Dropped the version-contract dependency, because per-process feature detection makes it unnecessary.
- The credential deny list must not include files that toolchains read at startup (~/.npmrc, ~/.gitconfig). EPERM would break `npm test` in the sandbox. Revised later: checked with Codex 0.177, npm runs with ~/.npmrc unreadable (`npm --version` and `npm config get registry` both succeed), so ~/.npmrc is denied for the registry and publish tokens it holds. Only an install from a private registry that needs its token fails in the sandbox, which has no network anyway. ~/.gitconfig stays readable.

**Design.** agent-adapters/policy.ts: `codexRoomProfile({ mode, workspace, policy, sensitiveFiles, nestedProtected }): { id: 'multicode-room', flags: string[] }`. Flags:
- `-c default_permissions="multicode-room"`
- `-c permissions.multicode-room.extends=":workspace"`. ':read-only' for ask and plan once codex-parity adds modes.
- `-c permissions.multicode-room.filesystem={...}` as a TOML inline table with TOML-escaped keys:
  - 'none': dataDirectory, each hostControlPaths entry, and credential paths (~/.ssh, ~/.aws, ~/.gnupg, ~/.config/gh, ~/.netrc, ~/.git-credentials, ~/.config/git/credentials, ~/.codex/auth.json, ~/.claude/.credentials.json, ~/.npmrc, ~/.docker/config.json, ~/.kube, ~/.config/gcloud, ~/.azure, ~/.pypirc, ~/.cargo/credentials, ~/.cargo/credentials.toml, ~/.terraform.d/credentials.tfrc.json), all absolute, plus the same stores where the agent's environment moves them (credentialPathVariables: $CARGO_HOME/credentials{,.toml}, $XDG_CONFIG_HOME/gh, gcloud and git/credentials, $GH_CONFIG_DIR, $DOCKER_CONFIG/config.json, $CODEX_HOME/auth.json and the like), since room commands get CARGO_HOME and the XDG_* variables. A moved place that is a filesystem root or holds the home directory (GNUPGHOME=$HOME) is dropped, and Claude's denyRead, like this profile, leaves out a path that holds the workspace.
  - 'read', absolute realpaths: <ws>/.git, the git dir and common dir (from policy-core gitDirectories, which covers linked worktrees), <ws>/.codex, .agents, .claude, .vscode, .idea, .husky, .devcontainer, .multicode, .envrc, .mcp.json, .gitattributes, .lfsconfig, .github/workflows, extraProtected files, and nestedProtected. nestedProtected is existing nested .git/.vscode/.claude/... dirs found by the walk. Revised later: nested names created after launch were writable (checked on Codex 0.177.4: an unapproved sandboxed command made `sub/.git/HEAD` and `sub/.vscode/settings.json`). Codex 0.177.4 rejects a glob with any access but 'none' ("only supports `deny` access"), and a 'none' glob that names a path denies that path alone, not what is inside it. So the profile adds `*/**/<name>` = 'none' for each protected name that has no copy below the root at launch, among the names whose nested copy changes host behaviour (.git, .gitattributes, .envrc, .vscode, .claude, .codex, .agents; not the root-only .lfsconfig, .husky, .idea, .devcontainer, .mcp.json, .multicode, which packages ship and offline installs would then fail to write): a sandboxed command can then not create it by mkdir, rename, symlink or gitfile, and the root copies stay readable. A name that does exist below the root gets no glob, since the glob would hide the existing copies (git refuses a nested repository or submodule it cannot stat, and warns on every nested .gitattributes it cannot read); the room is warned that new copies of that name are not blocked. Codex applies the globs below the command's working directory, so the self-test also runs `mkdir sub/<name>` in a throwaway directory of its own and keeps the profile and full enforcement but adds a warning if that succeeds, as it would where Codex expands globs only at launch. Revised later: a glob checks only the path a command creates, so a folder built in the command's writable temp directory and then moved into the workspace still brings a protected name with it (checked on Codex 0.177.4: `mv $TMPDIR/x moved` with `x/.vscode/settings.json`, and a `git init` repository moved in the same way, ran without approval). The profile cannot block this, so after each command, at each turn end and once more after stop() has killed Codex (then at most the running walk and one more, and only if a thread ran; the event stream ends, with agent.exited, only after that walk, so a paused room still gets its warning) the adapter repeats the bounded walk and tells the room and the host about each watched name that was not there before, naming its path. A folder a background process moves in after the last walk is not seen until the next one. The walk lists the entries of a directory with a credential-like name (`.env.backup/`), as it does for node_modules and dist; names found there only feed this comparison (nestedInSensitive), not nestedProtected, since the profile denies that directory whole and a `.env.d/.git` must not cost the workspace its `*/**/.git` glob. A caller that passes its own sensitiveFiles and nestedProtected passes nestedInSensitive too, or start() still walks, so that names already in such a directory are not reported later. Skipped, with a warning, when the launch walk hit a cap or failed, since it then has no full list to compare with. Revised later: a warning was not enough, since VS Code's Git extension opens a nested repository when the folder is next opened (not while the window that was open during the room stays open) and runs its core.fsmonitor and the like as the host user. So the adapter renames each new name it finds to `<name>.multicode-quarantined-<8 hex>` (random, so a command cannot take the name first and make the rename fail) and tells the room and the host, and warns as before only when the rename fails. It renames only where the folder's realpath is still the path the walk saw, so a folder swapped for a symlink in between cannot point the rename outside the workspace; names from the launch walk are never touched, and a renamed path stays unknown, so it is renamed again if it comes back. Also revised: on macOS a name that has copies below the root gets globs that leave out just those folders instead of none (nestedExceptGlobs), checked on Codex 0.177.4. An exact 'read' entry does not win over a 'none' glob, and with `*/**/.git` an existing nested repository is unreadable and `git status` at the root fails. Codex makes each glob a Seatbelt regex (`*` as `[^/]*`, `**/` as `(.*/)?`, `?` as `[^/]`, `[!x]` as `[^x]`, `{a,b}` a group), matched regardless of case, relative to the thread's cwd (a command run with a subfolder as workdir still sees the same globs; `command/exec` uses its own cwd). So a trie of the folders, lowercased, gives a `{…}/[.]git` list of their proper prefixes and a `{…}*/**/.git` list of the ways to leave them (`v[!Ee]`, `vendor/lib?`, `vendor/lib/`). Seatbelt mishandles a negated class with two neighbouring characters (`[!ab]`, and `[!aB]` after case folding, match everything), so letters go in both cases and neighbours as ranges; `-` works only first and before single characters, so `-` beside `.` gives up. A glob without wildcards becomes an exact path excluded from each readable root and a hundred of them add seconds to every command, hence `[.]git`; Seatbelt cannot read a string over about 1024 characters, so the lists are split by an estimate of the regex length, and past 16 globs for one name (about 80 repositories) it gives up. A name it gives up on, and every name on other platforms (where Codex's glob handling is unchecked), keeps the earlier no-glob behaviour and its warning. The self-test's probe folder has a random name, so the workspace cannot already have a copy there. Revised later: a repository needs no `.git` (checked on Codex 0.177.4: an unapproved sandboxed `git init --bare sub` with `core.worktree` and `core.fsmonitor` set ran, and VS Code's Git extension runs `git rev-parse --show-toplevel` in each depth-1 folder, which then answers `sub`). So the walk also reports each folder that git's is_git_directory accepts (a `HEAD` beside `objects` and `refs`, or beside `commondir`; names lower-cased, types unchecked) as gitDirectories. Those at launch (not the root, which would take the whole workspace) join the AgentPolicy's gitDirectories, rebuilt after the walk, so the profile makes them read entries and screenPath, evaluate and evaluateCommand ask with gitDirectoryWhy for a write to them, as for a nested `.git` (before that they were only read entries, so an auto-edit patch to `<bare>/config` was accepted without asking and a permission request for `<bare>/hooks` carried no warning); a new one has its `HEAD` renamed with the same random suffix, which is all git needs to stop taking it for a repository, and a renamed `.git` folder has its `HEAD` renamed too, since git run inside it would otherwise find it as a bare repository. The walk can't tell the host's own new copies (a `git clone` in a terminal) from a command's, so it renames those too and the notice does not say who made them. Also revised: a walk that stops early mid-room was an off switch a command could flip on purpose (50,001 files, then `mv` a repository in), so in sandboxed mode the adapter now fails closed: it switches its mode to ask before the notice (an agent.status, on which the host republishes the agent config) and interrupts the active turn. Other modes already ask before commands, and stop()'s last walk changes nothing.
  - ':project_roots' globs set to 'none': `**/.env`, `**/.env.local`, `**/.env.*.local`, `**/.env.production`, `**/.env.prod`, `**/.env.development`, `**/.env.dev`, `**/.env.staging`, `**/.env.test`, `**/*.pem`, `**/*.key`, `**/*.p12`, `**/*.pfx`, `**/id_rsa`, `**/id_dsa`, `**/id_ecdsa`, `**/id_ed25519`.
  - Exact absolute 'none' entries for every other sensitive file from the walk.
  - Revised later: the flags hold only what does not come from the walk. The number and length of what the walk finds is up to anyone who can prompt or commit, and one `-c` argument is limited (128 KiB on Linux, 32,767 characters for a Windows command line), so the room failed to start or ran without the profile. The whole table goes in the thread's `config` instead (`permissions.multicode-room.filesystem`), which replaces the flags' table on that thread, on its sub-agents' and after each turn's `permissions` (checked on Codex 0.157.0 and 0.180.0, on Linux). The self-test runs under the flags' profile, since `command/exec` takes no config. Codex still passes the table to its sandbox helper with each command, and on Linux every path is a mount (measured: 256 take 4 s for each command, 430 fail), so the walk's entries have a budget (workspaceEntryLimits). Past it protected names collapse into a folder that holds them, or `extends=":read-only"`, and credential-like files into any-case globs or, on Linux, the oldest ones without globs, since a glob is a mount for each file it matches.
  - Revised later: Codex reads an absolute key with `*`, `?`, `[` or `]` as a glob, has no escape for them and refuses a glob with 'read', so such a name in the workspace cost the room its profile. A 'none' path has those characters as `?`. A 'read' path is a literal below `:project_roots` (Codex joins it to the root as it is), with the folder it is in as another root (`workspace_roots`) when the characters are in that folder's path. A glob scoped to a root with such characters denies the root whole, so the globs are then absolute.
- The walk:
  - Done by the CLI through a workspace helper. It skips .git, and checks only the direct entries of node_modules and dist, so that it stays quick; stops at 50k entries or 2 s; caps results at 512; and keeps names that isSensitiveWorkspacePath matches and that are not templates.
  - If it hits a cap, enforcement stays 'full', and the summary gains a warning that some sensitive files may not be protected.

codex.ts:
- The constructor takes an options object `{ executable, environment, resumeThreadId, policy, sensitiveFiles, nestedProtected, log }`. The factory keeps its signature mapping.
- start() spawns `codex app-server <flags> --stdio`. If the process exits before initialize answers, or the stderr tail matches a config-parse error, it respawns once without the flags and sets enforcement 'partial'.
- After initialize it probes `permissionProfile/list {cwd}`. Profiles are supported only when an entry has id 'multicode-room' and allowed:true. Method-not-found or no such entry means legacy.
- Supported: thread/start and thread/resume send `{approvalPolicy:'on-request', approvalsReviewer:'user', permissions:'multicode-room'}` with no `sandbox`. Then it requires `result.activePermissionProfile?.id === 'multicode-room'`. On a mismatch it restarts the thread, or resumes, with the legacy roomThreadPolicy and sets enforcement 'partial'.
- Runtime self-test (non-Windows, when supported), through `command/exec {permissionProfile:'multicode-room'}`:
  - (a) Write a random canary (0600) to `<dataDirectory>/sandbox-canary` and `cat` it. Reading it must fail.
  - (b) `sh -c 'echo x > <ws>/.git/multicode-sandbox-probe-<rand>'` must fail. If it succeeds, the host deletes the file.
  - (c) Added later: `mkdir <tmp>/multicode-sandbox-probe-<rand>/multicode-probe-<rand>/.git` (or the first protected name the profile globs), run with that directory as its working directory, must fail. If it succeeds, enforcement stays 'full' and the room gets the nested-unchecked warning. The directory is always removed.
  - If (a) or (b) fails, set 'partial' with the warning 'Codex can't keep commands from reading MultiCode's room secrets or changing protected files on this system'. The canary is always deleted.
- Approval pre-screen in handleLine, before anything reaches the room:
  - An `item/permissions/requestApproval` whose fileSystem entries touch a host-control or credential path is auto-declined (`{permissions:{}}`). The room gets one info line.
  - An `item/commandExecution/requestApproval` whose command scores deny under evaluateCommand is auto-declined the same way.
  - Protected-path approvals are forwarded with `details.policy`.
- configuration() exposes the enforcement value for policy-statement.

CLI: agent.ts computes sensitiveFiles and nestedProtected and passes them with log. doctor.ts reports 'Codex sandbox: MultiCode profile enforced / partial (reason) / not available (version X)'.

**Compatibility.** No wire change. Feature-detected per process, so an older Codex runs in legacy mode with a visible 'partial' warning, and versions that reject the config get the respawn. `-c` overrides affect only this app-server process and never ~/.codex/config.toml. permissions is a per-thread setting, so resuming a thread started under legacy works.

Behavior changes for the CHANGELOG:
- In-sandbox commands can no longer read credential stores, ~/.multicode or credential-like workspace files.
- They cannot create .env/.key-style files without escalating.
- Edits to protected paths escalate to the room.
- A workspace under /tmp gets weaker write protection. The self-test reports this as 'partial'.

**Tests.** codex.test.ts through the codex-transport-seam with a fake app-server (no `as unknown as`):
- Probe ok: the profile flags are in the spawn args, and thread/start has permissions and no sandbox.
- activePermissionProfile mismatch gives legacy plus 'partial'.
- Method-not-found gives legacy.
- An early exit with flags gives a respawn without them.
- Resume sends permissions.
- A permissions request touching ~/.multicode is auto-declined and never reaches the room.
- An escalated `cat ~/.multicode/...` is auto-declined.
- A .vscode approval is forwarded with details.policy.
- Self-test failure, simulated through command/exec stdout, gives 'partial'.

Profile-builder snapshot test: TOML escaping of paths with quotes, backslashes and unicode; absolute protected entries; no relative 'read' entries.

Gated live test (only when `codex` is on PATH; CI macOS and Linux). The workspace and data dirs must be created outside os.tmpdir() and $TMPDIR, for example under RUNNER_TEMP or ~/.cache/multicode-live-*, because tmp is a writable root and would mask failures. Through command/exec under the builder's flags it asserts:
- Reads denied: data canary, .env, sub/.env.production, id_rsa.
- Reads allowed: .env.example, src.
- Writes denied: .git/x, .vscode/x, .claude/x (not yet existing), new.key.
- Writes allowed: src/x.
- `git status`, `node --version` and `npm --version` succeed. This guards against toolchain breakage.

## policy-statement: Per-provider statement of what runs without approval, published in AgentConfig, shown in the room and documented truthfully

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** agent-policy:policy-core, agent-policy:codex-permission-profile
- **Files:** packages/protocol/src/index.ts, packages/agent-adapters/src/policy.ts, packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/codex.ts, packages/agent-adapters/src/policy-readme.test.ts, packages/cli/src/host.ts, packages/cli/src/session-model.ts, packages/cli/src/session-model.test.ts, apps/vscode/src/chat-model.ts, apps/vscode/src/chat-model.test.ts, apps/vscode/src/webview/chat.ts, README.md

**Rationale.** Participants trust the host's agent, so they need a statement they can see. Generating it from AgentPolicy keeps behavior and docs in sync.

Two truthfulness fixes:
- Claude's neverAllowed must not promise that room secrets are unreachable. An approved Bash command runs unsandboxed, and the lexical check is best effort.
- Codex 'full' still lets in-sandbox commands read files outside the workspace (other projects in the home dir), except credentials and room secrets.

Also, README:112 is already under 'Claude rooms'. The gap is that Codex has no statement at all.

Sending host-rendered strings, rather than client-rendered rule IDs, is deliberate: hosts lag or lead clients, and strings stay correct across that skew. `enforcement` stays an enum so clients can drive logic (the warning banner) from it.

**Design.** AgentConfig (protocol/index.ts) gains optional `policy?: AgentPolicySummary`. Both adapters' configuration() fill it from `policy.summary(provider, mode, enforcement)`, and changeAgentMode republishes it.

Claude ask:
- withoutApproval: ['Reading and searching workspace files (not credential-like files or .git/config)']
- alwaysAsks: ['File edits', 'Shell commands', 'Edits to .git, .vscode, .idea, .claude, .husky, .devcontainer, .envrc, .mcp.json, .github/workflows', 'Reading credential-like files']
- neverAllowed: ['File tools outside the workspace', "File tools on MultiCode's room secrets", "Reaching the host's other Claude sessions, scheduling later runs or using the host's Claude account"]
- warnings: none
- A fixed note: 'Approved shell commands run as the host user without a sandbox.'

Claude auto-edit moves 'File edits inside the workspace' to withoutApproval and keeps protected edits in alwaysAsks.

Codex full:
- withoutApproval: ['File edits inside the workspace (not protected paths)', 'Commands inside the sandbox: no network; can read files outside the workspace except credentials and room secrets']
- alwaysAsks: ['Commands that need network or files outside the sandbox', 'Edits to protected paths']

Codex partial:
- withoutApproval says sandboxed commands can read any file this user can, including MultiCode's room secrets.
- warnings: ['Anyone who can prompt can read the host's files; update Codex to restore the read sandbox'].

Rendering:
- host.ts prints the statement and warnings at room start.
- session-model.ts and chat-model.ts show warnings as a persistent notice and the statement under room info.
- webview chat.ts renders it.
- If the shared room reducer has landed, this is one selector there.

The README 'Approval modes' table is generated from summary(), and policy-readme.test.ts checks it against the README block.

**Compatibility.** Additive optional field on agent.config, which clients cast without strict validation, so older clients ignore it. Older hosts send nothing, and new clients then show nothing (no false claims). The size is a few hundred bytes, well within fitEvent.

**Tests.** - Snapshot of summary() for each provider × mode × enforcement.
- README-sync test.
- session-model and chat-model tests: an agent.config with policy.warnings gives the notice; without policy, no notice; a mode change updates the statement.

## egress-policy: Apply one egress rule where data leaves the host: filter checkpoint trees, list-then-diff previews, symlink-safe mentions, and keep PRs sensitive-free

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** agent-policy:policy-core
- **Files:** packages/protocol/src/policy.ts, packages/workspace/src/checkpoints.ts, packages/workspace/src/index.ts, packages/workspace/src/index.test.ts, packages/cli/src/room-workspace.ts, packages/cli/src/room-workspace.test.ts, packages/cli/src/workspace-actions.ts, packages/cli/src/workspace-actions.test.ts, packages/cli/src/pull-request.ts, packages/cli/src/pull-request.test.ts, packages/cli/src/host.ts

**Rationale.** Confirmed: createWorkspaceCheckpoint (checkpoints.ts:41) runs `add -A` into a temp index, so untracked, non-ignored .env.local and server.key reach every participant, viewers included.

Three gaps the draft missed:
(1) readWorkspaceDiff (room-workspace.ts:29) also sends `git status --short` text, which lists untracked sensitive names. `git diff HEAD` includes any sensitive file that has been `git add`-ed to the real index, with its content. Filtering only the files[] list is not enough. Previews must list, filter, and then diff only the allowed paths.
(2) PR behavior must not change. pull-request.ts:135 resets every changed sensitive file today, including consented tracked ones. Pushing to a remote, where CI and repo readers see it, goes beyond what --include-sensitive consented to.
(3) Mention expansion is a symlink escape. workspace-actions.ts checks paths lexically (safeRoomFile) and then calls readFile, which follows symlinks. A sandboxed Codex command can create `link -> ~/.multicode/sessions/<room>/room-state.json` inside the workspace. A prompter then mentions `@link`, and the unsandboxed host process reads the reviewer secret into the prompt. That bypasses the kernel read-deny.

Deriving consent from 'sensitive and tracked at baseCommit' is right. prepareRoom refuses tracked sensitive files without --include-sensitive and requires a clean tree, so no SavedRoom change is needed. The Conflicts section's ordering holds: this filtered tree is the canonical mirror tree for later thin bundles.

**Design.** - host.ts: at start and resume, `consent = { sharedSensitive: new Set((git ls-tree -r -z --name-only baseCommit).filter(isSensitiveWorkspacePath)) }`, passed to the publishers.
- workspace/checkpoints.ts: shared `filteredIndexTree(root, env, head, consent)`:
  1. read-tree, then add -A.
  2. `git diff --cached --name-only -z <head>`.
  3. For paths where `!mayLeaveHost('checkpoint', p, consent)`: `git --literal-pathspecs rm -q --cached --ignore-unmatch --pathspec-from-file=<tmp> --pathspec-file-nul`.
  4. write-tree.
  - It returns `{ tree, withheld }`. createWorkspaceCheckpoint uses it, and the portable checkpoint inherits it through sourceCommit.
  - The host logs each newly withheld path once, host-only.
  - captureWorkspaceTree (undo snapshots) stays unfiltered because it is host-local.
- room-workspace.ts readWorkspaceDiff:
  - `status --porcelain=v1 -z`, numstat -z and ls-files --others -z first.
  - Drop every path that fails mayLeaveHost('preview'), using both sides of renames.
  - Rebuild the Status text from the kept entries.
  - Run `git diff --no-ext-diff --no-textconv --unified=3 HEAD --pathspec-from-file=<tmp> --pathspec-file-nul` with only the kept tracked paths, or skip it when there are none.
  - Untracked sensitive files are never read.
  - The watchers keep their isSensitiveWorkspacePath trigger filter.
- workspace-actions.ts:
  - expandFileMentions and file actions resolve the target with AgentPolicy.evaluate({operation:'read'}) from agent-adapters, which the CLI already depends on.
  - deny (outside the workspace or host-control) skips the mention, with a host log line.
  - Sensitive targets and .git/** are skipped through mayLeaveHost('mention').
  - Revert and stage keep refusing sensitive paths through mayLeaveHost('workspace-action').
- pull-request.ts: switch to the shared helper with point 'pull-request'. That rule never lets sensitive paths out, so behavior is identical to today. The reset-based removal becomes the helper's rm --cached on a temp index.
- policy.ts documents all egress points next to the agent rules.

**Compatibility.** Mirror content changes only by leaving out non-consented sensitive files that were never in base. They appear as never-present, or as deleted for a mirror that received them from an older host in a room resumed across the upgrade. That is intended.

No wire or saved-state change. applyPortableWorkspaceCheckpoint is unchanged. Preview text loses status lines for withheld files only. PR content is unchanged.

Land after git-hardening (same files) to avoid conflicts. This is an ordering note, not a logical dependency.

**Tests.** workspace index.test.ts, temp repos:
- untracked .env.local, server.key and src/a.ts: the checkpoint tree has only src/a.ts.
- A consented tracked .env, modified: kept.
- An unchanged tree with only withheld files still returns null.
- The portable bundle applied to a mirror lacks the withheld files.
- Paths with spaces, leading dashes and newlines.

room-workspace.test.ts:
- An untracked .env.local name is absent from files[] and from the Status text, and readFile is never called on it (spy).
- A `git add`-ed .env.local is absent from the diff text.
- A consented tracked .env diff is present.

workspace-actions.test.ts: `@link` where link points to a file outside the workspace, and `@.git/config`, are both skipped; a normal mention still expands.

pull-request.test.ts: a modified consented tracked .env is excluded from the PR commit (regression guard).

## git-hardening: Harden every MultiCode git call (core.fsmonitor=, core.hooksPath=/dev/null, --no-textconv) and gate all host-side git work on a local-config tripwire

- **Decision:** implement_modified
- **Risk:** medium
- **Depends on:** none
- **Files:** packages/workspace/src/git.ts, packages/workspace/src/config-guard.ts, packages/workspace/src/config-guard.test.ts, packages/workspace/src/checkpoints.ts, packages/workspace/src/index.ts, packages/workspace/src/index.test.ts, packages/cli/src/room-workspace.ts, packages/cli/src/room-workspace.test.ts, packages/cli/src/room-common.ts, packages/cli/src/session-commands.ts, packages/cli/src/pull-request.ts, packages/cli/src/pull-request.test.ts, packages/cli/src/host.ts, packages/cli/src/doctor.ts

**Rationale.** The -c flags are cheap and correct. `core.fsmonitor=` (empty) parses as false on git 2.36 and later, and as 'no hook' before that. `=false` would make old git try to run a program called 'false'.

Three corrections to the tripwire:
(1) Coverage. The draft checked the guard only before checkpoints and PRs. But `git status` and `git diff` (previews every 2 s, AgentPreviewWatcher), `add -A` in turn snapshots (captureWorkspaceTree), and undo all run clean filters on the working tree. Every host-side git entry point must be gated. The structural way is a guard registry inside the workspace git helpers, which every call site routes through.
(2) Reach. On a VS Code host, the built-in Git extension and git-aware shell prompts run `git status` with the user's config within seconds of a .git/config change. MultiCode's hardening cannot stop that, so write protection of .git (claude-enforcement, codex-permission-profile) is the real fix. The tripwire is a narrow extra layer, mainly for CLI or server hosts.
(3) Simplification. Persisting a fingerprint in SavedRoom and adding a `git-config accept` IPC command adds saved-state and HostCommand surface for little gain. Pause while config differs from the baseline, resume automatically if it is reverted, and re-baseline on host restart, which prints a list of risky local keys at start.

`gh pr create` cannot take -c flags. GIT_CONFIG_COUNT/KEY/VALUE env (git 2.31 and later; ignored by older git) passes the same overrides to gh's child git processes.

**Design.** - packages/workspace/src/git.ts:
  - `hardenedGitArgs = ['-c','core.fsmonitor=','-c','core.hooksPath=/dev/null']`, and `hardenedGitEnv()` for GIT_CONFIG_COUNT/KEY_n/VALUE_n with the same two keys.
  - git(), gitRaw() and gitWithEnv() prepend the args.
  - A new `gitDiffArgs` helper always adds `--no-ext-diff --no-textconv`.
  - Added later: `committedAttributesArgs = ['-c','attr.tree=HEAD']` on the git that checks files out or hashes the working tree for undo (checkout-index), revert (restore), capture (read-tree -m, add, write-tree, which rehashes racily clean entries), inspectRepository's status, readWorkspaceDiff's status and diffs against HEAD, and stageFile's add. Checked with git 2.50.1 and git-lfs 3.7.1: an agent-written `.gitattributes` naming the LFS filter plus a `.lfsconfig` URL made host undo send a batch request to that URL; with GIT_ATTR_SOURCE=HEAD it sent none, and index.test.ts shows attr.tree=HEAD keeps such a filter from running. `attr.tree` (git 2.43) rather than `--attr-source`/GIT_ATTR_SOURCE (git 2.40), because those are fatal when HEAD is unborn, while attr.tree falls back to an empty tree and older git ignores it; `multicode doctor` warns below 2.43.
- Route every direct `execFileAsync('git', …)` through these helpers: cli/room-workspace.ts (status, diff, numstat, ls-files), room-common.ts:34, session-commands.ts:109/111, and the pull-request.ts `git` wrapper (push included). pull-request's `gh` call gets hardenedGitEnv().
- packages/workspace/src/config-guard.ts:
  - `RepositoryConfigGuard.snapshot(root)` runs `git config --list --show-origin --show-scope --includes -z`. It keeps local and worktree entries whose keys match: ^core\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy|attributesfile)$, ^filter\., ^diff\..+\.(textconv|command)$, ^merge\..+\.driver$, ^credential, ^include(if)?\., ^url\., ^remote\..+\.(url|pushurl|uploadpack|receivepack|proxy)$, ^http\., ^gpg\., ^commit\.gpgsign$, ^protocol\., ^lfs\.
  - The fingerprint is the sha256 of the sorted entries.
  - `check()` is mtime-cached over .git/config, config.worktree and every origin file. It returns {ok} or {changed: keys[]}.
  - `registerConfigGuard(root, guard)`: once registered, the git helpers call check() for any cwd under root and throw GitConfigChangedError when it reports changed. The guard's own `git config` call bypasses this check.
- host.ts:
  - Snapshot and register as the first git operation after the room is prepared or resumed, before the watchers start.
  - Print any risky local keys present at start as a one-time host note.
  - Catch GitConfigChangedError in the publishers, previews, turn snapshots and PR. Skip the operation and send one host-only alert: 'The repository's git configuration changed during the room (filter.x.clean). MultiCode paused workspace sharing, previews and pull requests until it is restored. Review .git/config; restart the room to accept the change.'
  - Re-arm the alert when check() returns ok again.
- doctor.ts warns when git is older than 2.9 (hooksPath) or 2.31 (env overrides for gh).

**Compatibility.** No wire or saved-state change; SavedRoom is untouched. Behavior changes for the CHANGELOG:
- MultiCode's PR push no longer runs the user's git hooks (CI still runs).
- Textconv drivers no longer affect previews.
- Changes to local git config during a room pause MultiCode's git work until reverted or the room restarts.
- On restart, a changed config is re-baselined (this is the accept path), after the start-time note lists it.

**Tests.** Temp repos:
- core.fsmonitor pointing at a marker script: createWorkspaceCheckpoint and readWorkspaceDiff leave no marker.
- post-index-change hook marker: absent after a checkpoint.
- pre-push hook marker: absent after openPullRequest pushes to a local bare remote.
- diff.x.textconv plus `*.txt diff=x`: the preview is raw.
- Guard:
  - filter.evil.clean added mid-room: check() reports changed, and checkpoint, readWorkspaceDiff and captureWorkspaceTree all throw GitConfigChangedError without running the filter (marker absent).
  - Removing the key resumes.
  - `git push -u` adding branch.* does not trip.
  - An include.path origin file edit trips.
- A static test asserts there are no `execFileAsync("git"` calls outside packages/workspace/src/git.ts.

## vscode-machine-scoped-executables: VS Code: make the CLI/Codex/Claude executable settings machine-scoped (prompter-to-participant code execution through the mirror's .vscode/settings.json)

- **Decision:** implement
- **Risk:** low
- **Depends on:** none
- **Files:** apps/vscode/package.json, apps/vscode/src/extension.ts, apps/vscode/src/cli.ts, apps/vscode/CHANGELOG.md

**Rationale.** I split this out of vscode-untrusted-workspaces because it is the most urgent fix in the cluster and has no dependencies.

multicode.executable, codexExecutable and claudeExecutable have no `scope` (verified in apps/vscode/package.json), so a workspace's .vscode/settings.json can set them. cli.ts:27 spawns `executable` with cwd in the workspace. A mirror settings file that sets `"multicode.executable": "bash"` would therefore run a `join` script shipped in the mirror itself, without guessing any path.

Today the extension is disabled in Restricted Mode, which pushes participants to trust the mirror. Any prompter can get the agent to write .vscode/settings.json: Codex in-sandbox with no approval, or Claude depending on its version. `scope: 'machine'` makes VS Code ignore workspace values even in trusted folders. It is a one-line manifest change per setting.

**Design.** - apps/vscode/package.json: `"scope": "machine"` on multicode.executable, multicode.codexExecutable and multicode.claudeExecutable.
- extension.ts activation: for each of the three, if `inspect(key)?.workspaceValue ?? workspaceFolderValue` is set, show a one-time warning that MultiCode now ignores executable paths from workspace settings and they belong in User settings.
- No code change is needed in cli.ts or extension.ts:197, because get() then ignores workspace values.

**Compatibility.** Users who set an executable at workspace level lose that override and must move it to User settings. This goes in the CHANGELOG, and the one-time notice covers it. Engine ^1.96 supports scope. No protocol change.

**Tests.** - Manifest test: the three settings have scope 'machine'.
- Activation test with mocked vscode: a workspaceValue for multicode.executable triggers the notice once and is not used by cli.ts.

## vscode-untrusted-workspaces: VS Code: limited untrusted-workspace support, trust required to host, and warnings when a trusted mirror's control files change

- **Decision:** implement_modified
- **Risk:** low
- **Depends on:** agent-policy:policy-core, agent-policy:vscode-machine-scoped-executables
- **Files:** apps/vscode/package.json, apps/vscode/src/extension.ts, apps/vscode/src/collaboration.ts, apps/vscode/src/collaboration.test.ts, apps/vscode/src/workspace-trust.ts, apps/vscode/src/workspace-trust.test.ts, README.md

**Rationale.** Confirmed: package.json declares no capabilities, and extension.ts:769 opens the mirror with vscode.openFolder. Mirrors live under globalStorage, so they do not inherit trust from a trusted parent folder in the usual case.

With limited support declared, joining and viewing work in Restricted Mode and nobody needs to trust a mirror. Hosting requires trust, because it runs an agent on that folder.

Changes from the draft:
- The machine-scope fix moved to its own item, which ships first.
- The dependency on git-hardening is dropped. The mirror diff uses the workspace git helper as it stands; hardened args arrive when that item lands.
- restrictedConfigurations matters only for settings read while the extension runs in Restricted Mode. Hosting is blocked there, so claudeProjectSettings and claudeMode are listed defensively. relayUrl matters for joins.

**Design.** apps/vscode/package.json:
- `capabilities: { untrustedWorkspaces: { supported: 'limited', description: 'Joining and viewing rooms works in Restricted Mode. Hosting a room requires a trusted folder.', restrictedConfigurations: ['multicode.claudeProjectSettings','multicode.claudeMode','multicode.relayUrl','multicode.defaultAgent','multicode.promptLimit'] }, virtualWorkspaces: false }`.

extension.ts host entry points:
- If `!vscode.workspace.isTrusted`, show a modal 'Hosting runs an agent with this folder's code. Trust the folder first.' with [Manage Workspace Trust], which runs `workbench.trust.manage`. Then return without spawning.
- Join and view are unchanged.

New apps/vscode/src/workspace-trust.ts:
- Pure `controlFileChanges(paths)` built on isWorkspaceControlPath from @multicode/protocol/policy.
- `mirrorChangeWarning(changed, trusted)`:
  - Trusted mirror: a warning listing the changed files, with [Review changes] (the existing diff command, previous commit against new) and [Manage Workspace Trust].
  - Untrusted: a status-bar tooltip note only.
  - Deduplicated per sequence.
- collaboration.ts: after applyPortableWorkspaceCheckpoint, run `git diff --name-only -z <prevCommit> <newCommit>` in the mirror through the workspace git helper, then call the warning.
- First mirror open: a one-time info message, 'You don't need to trust the shared workspace; MultiCode works in Restricted Mode.'

**Compatibility.** Additive manifest capability (engine ^1.96 supports it). In Restricted Mode, behavior for already-trusted folders is unchanged. Users who hosted from untrusted folders must now trust them, which goes in the CHANGELOG. No protocol change.

**Tests.** - Manifest test: capabilities and restrictedConfigurations are present.
- workspace-trust.test.ts: controlFileChanges picks .vscode/tasks.json, .devcontainer/devcontainer.json, .envrc, pkg/.vscode/settings.json, .github/workflows/ci.yml, .mcp.json and .husky/pre-commit, and ignores src/x and .gitignore.
- collaboration.test.ts (mocked vscode): a trusted mirror plus a checkpoint touching .vscode/settings.json gives one warning per sequence; an untrusted mirror gives no modal.
- Host command test: an untrusted folder gives no CLI spawn.

## asymmetric-reviewer-invite: Asymmetric v2 reviewer invites (host stores only public keys), in a backward-compatible three-segment encoding

- **Decision:** needs_user_decision
- **Risk:** high
- **Depends on:** agent-policy:policy-core, agent-policy:codex-permission-profile, compat-harness:wire-golden-fixtures, compat-harness:saved-room-state-fixtures, protocol-evolution:hello-versioning, host-engine:loopback-transport
- **Files:** packages/protocol/src/session.ts, packages/protocol/src/session.test.ts, packages/cli/src/host.ts, packages/cli/src/room/room-host.ts, packages/cli/src/room/room-state.ts, packages/cli/src/room/room-state.test.ts, packages/room-client/src/index.ts, apps/vscode/src/invite.ts, README.md

**Rationale.** Phase 1 of the draft adds no work of its own. Its read-deny of ~/.multicode is already delivered by policy-core, claude-enforcement, codex-permission-profile and egress-policy (the mention symlink fix), so this item is now only the protocol change.

Corrected threat analysis. The IPC token is local-only: it unlocks daemon.sock or a named pipe, and the Codex sandbox denies socket connects. If it leaks to the room, a remote prompter gains nothing without host code execution. The reviewer secret is different. It is the one on-disk secret whose disclosure gives a remote prompter escalation, because they can then approve their own unsandboxed commands. So 'moving the reviewer secret alone does not close the class' overstated the case. The asymmetric invite closes remote escalation from any read disclosure, whether the cause is partial Codex enforcement, a future provider, an approved command, a backup or a support bundle. The relay resumeToken (host-slot takeover) remains protected only by the read-deny.

The encoding is sound. parseInvite (session.ts:449-453) rejects a fourth segment, while secretPattern accepts 44 characters. Old hosts' hello schema drops `{v:2,...}` through `.catch(undefined)` (proof regex is 43 characters), so mixed versions degrade to 'participant, reviewer refused'.

Simplification: depending on host-engine loopback makes the draft's 'host-ui key minted per process' path unnecessary. Over loopback the host UI is admitted with a local credential, not a reviewer invite. I removed it.

QUESTION FOR THE OWNER. Do you accept these product trade-offs, with this item landing after compat fixtures, hello versioning and loopback?
(a) Newly created rooms mint v2 reviewer invites only. Reviewers on older git-cloned CLIs or older extensions join as ordinary participants and see the existing 'refused' notice until they update. An opt-in `--legacy-reviewer-invite` keeps v1 for one room.
(b) `multicode reviewer-invite` can reprint an invite only while the minting host process is alive. After a host restart it mints an additional invite. Earlier ones stay valid until `--new` revokes them all.
My recommendation is yes to both. Otherwise, keep v1 and rely on the read-deny plus the 'partial' warning.

**Design.** Invite: the third segment is base64url(0x02 || seed32), which is 44 characters. v1 is 43 characters. New clients parse it to `{ reviewerSeed }`; old clients treat it as a v1 secret, so their HMAC proof is refused.

Keys: HKDF(seed) gives Ed25519 ('multicode/v4/reviewer-sign') and X25519 ('multicode/v4/reviewer-dh').

Host state: SavedRoom gets optional `reviewerKeys: [{ id: base64url(ed25519Pub), x25519Pub, createdAt }]`. The seed is never persisted.

Handshake:
- SessionChallenge gets optional `reviewerDh` (a host ephemeral X25519 key per challenge).
- hello.reviewer becomes a union: v1 `{proof(43)}` or v2 `{v:2, key(43), proof(86)}`. The proof is an Ed25519 signature over 'multicode/v4/reviewer\0' + challenge + sid + rejoinKey + name + reviewerDh + canonicalCode.
- Channel key: HKDF(X25519(eph, reviewerX), salt = sha256(challenge‖sid‖rejoinKey‖reviewerDh), 'multicode/v4/reviewer-channel').

CLI:
- reviewer-invite reprints while the process holds the seed. Otherwise it mints an additional key.
- `--new` revokes all keys and mints one.
- A resumed SavedRoom that has a v1 reviewerSecret keeps verifying v1 until the first `--new`, which deletes it.
- New rooms mint v2 unless `--legacy-reviewer-invite` is given.

Rollout: compat fixtures, then hello versioning, then clients that understand v2 (auto-updated VSIX first, then CLI), then hosts that mint v2.

**Compatibility.** - Old client with a v2 invite: joins as a participant with the 'refused' notice.
- New client with a v1 invite against a new host: works for resumed rooms until rotation, and for --legacy rooms.
- New client with a v2 invite against an old host: admitted as a participant.
- SavedRoom stays version 1 with an optional field. It needs a saved-room-state fixture.
- An old CLI resuming new state finds no reviewerSecret and mints v1, so v2 invites stop working on downgrade. This is acceptable and documented.

**Tests.** session.test.ts:
- A v2 segment parses, and the old parser (golden fixture) accepts it as a plain secret.
- A v2 proof verifies.
- Proofs fail for a swapped reviewerDh, a different name, rejoinKey or sid, or a revoked key.
- A v1 client against a v2-only host gets 'refused'.
- A saved v1 secret verifies until rotation.
- Both sides derive equal channel keys.

room-state tests: no seed in the serialized state, and the v1 fixture resumes.

room-host integration: a v2 reviewer's digest-bound approval is accepted; a forged room-key d: frame on the reviewer channel is refused.

## host-signed-broadcasts: Host-signed broadcasts and checkpoint descriptors: not now; record the compatible encoding

- **Decision:** drop
- **Risk:** low
- **Depends on:** none
- **Files:** 

**Rationale.** The threat is an invitee who also runs the relay forging host frames. The impact that mattered, a forged mirror leading to code execution in VS Code, is removed by vscode-machine-scoped-executables and vscode-untrusted-workspaces. What remains is misleading transcript content. For a one- or two-person team on its own relay, that does not justify a protocol change across lagging clients and hosts.

The review's proposed fourth invite segment would break every deployed parseInvite. Revisit if third-party relays or larger rooms appear.

**Design.** Implemented since, in this encoding: see [HOST-IDENTITY.md](../HOST-IDENTITY.md), which overrides the details below. As recorded then:
- The second invite segment becomes base64url(secret32 ‖ hostEd25519Pub32), 86 characters. Old clients treat it all as the secret: secretPattern allows 40 or more characters, and the key derivation hashes all the bytes, so the host must derive the same way.
- New clients take the last 32 bytes as the host key.
- The host signs session.accepted, broadcasts (over ch‖n‖m) and checkpoint descriptors including the bundle hash.
- Refusing unsigned frames waits for the protocol-evolution minimum version.
- The signing key lives in SavedRoom under the same read-deny.

**Compatibility.** No change now.

**Tests.** None now.

## claude-bash-sandbox: Optional: kernel-sandbox Claude's Bash with the SDK sandbox (denyRead for ~/.multicode and credentials)

- **Decision:** needs_user_decision
- **Risk:** medium
- **Depends on:** agent-policy:claude-enforcement
- **Files:** packages/agent-adapters/src/claude.ts, packages/agent-adapters/src/policy.ts, packages/cli/src/agent.ts, packages/cli/src/index.ts, apps/vscode/package.json, apps/vscode/src/extension.ts

**Rationale.** After claude-enforcement, Claude's file tools are confined and risky Bash asks. But an approved command still runs unsandboxed. For example, approving `npm test` runs a test the agent wrote, and that test can read ~/.multicode/sessions/*/token and drive daemon.sock, which is host control. The pinned SDK exposes `sandbox` with filesystem.denyRead, failIfUnavailable, autoAllowBashIfSandboxed and allowUnsandboxedCommands (sdk.d.ts:1935-1944, 2892-2931).

QUESTION FOR THE OWNER: add an opt-in `--claude-sandbox` / `multicode.claudeSandbox` (machine scope, off by default) that sandboxes Claude's Bash to the same read-deny as Codex? It changes behavior:
- network goes through the sandbox proxy with per-domain prompts
- some builds fail
- `dangerouslyDisableSandbox` requests become a new approval kind
- platform support varies: macOS, Linux and WSL work; Windows differs

I recommend shipping it opt-in after a spike, with policy-statement reporting it, and deciding about default-on after real use.

**Design.** If approved:
- A host flag and a machine-scoped setting, passed from extension.ts to the CLI and then to adapterFor.
- When on, pass `sandbox: { enabled: true, failIfUnavailable: false, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: true, filesystem: { denyRead: [dataDirectory, ...hostControlPaths, ...credentialPaths] } }`, plus network settings chosen after the spike.
- autoAllowBashIfSandboxed:false keeps every command prompting.
- policy-statement reports 'Approved shell commands run in a sandbox that cannot read room secrets' or 'partial' when the sandbox is unavailable.

**Compatibility.** Opt-in. No compatibility impact when off.

**Tests.** Gated live test: with the sandbox on, an approved Bash `cat <dataDir>/sandbox-canary` fails and `node --version` works. With it off, behavior is unchanged. Unit test: the flag maps to SDK options.

