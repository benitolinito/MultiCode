/**
 * MultiCode's provider-neutral agent policy: which workspace paths are
 * protected or sensitive, and which may leave the host. This module is pure
 * (no filesystem, no crypto) so every package and the webview can share it.
 * File-identity checks live in `@multicode/agent-adapters`' AgentPolicy.
 */

const shareableEnvironmentTemplates = new Set([".env.example", ".env.sample", ".env.template", "example.env", "sample.env", "template.env", ".dev.vars.example"]);

/** Names (lower case, `*` for any run of characters) that hold secrets wherever they are: `.env` files, an editor's backup of one, and private keys. */
const secretNames: readonly string[] = [".env", ".env.*", ".env~", "id_rsa", "id_dsa", "id_ecdsa", "id_ecdsa_sk", "id_ed25519", "id_ed25519_sk", "*.pem", "*.key", "*.p12", "*.pfx"];

/**
 * Names of tool settings that can hold a token, and that many repositories track without one. They ask before a read and
 * stay on the host like the names above, but never keep a room from starting: see isCredentialPath.
 */
const credentialStoreNames: readonly string[] = [
  ".envrc", ".npmrc", ".yarnrc.yml", ".netrc", "_netrc", ".git-credentials", ".pypirc",
  "*.env", ".dev.vars", ".dev.vars.*", "*.tfvars", "*.tfvars.json", "*.tfstate", "*.tfstate.*",
];

/** The same, for names that say so only in their folder: a project's own copy of a store that is usually in the home directory. */
const credentialStorePaths: readonly string[] = [".aws/credentials", ".cargo/credentials", ".cargo/credentials.toml", ".docker/config.json", ".kube/config"];

/** What in a git directory can hold a token: its config, whose remote URLs often embed one, and its credential store. */
const gitSecretNames: readonly string[] = ["config", "config.worktree", "credentials"];

const namesPattern = (names: readonly string[]) => new RegExp(`^(?:${names.map((name) => name.split("*").map((part) => part.replace(/\./g, "\\.")).join(".*")).join("|")})$`, "s");
const secretNamePattern = namesPattern(secretNames);
const credentialStorePattern = namesPattern(credentialStoreNames);
const credentialStoreSegments = credentialStorePaths.map((file) => file.split("/"));

/**
 * Whether any segment of `file` is a name `matches` knows. A segment counts when its lowercase form, its folded form
 * (ignorables removed, NFKC, foldPolicyCase) or the name the filesystem would open (normalizePolicySegment) is one, so
 * `id_rſa`, which APFS opens as `id_rsa`, and `.env::$DATA`, which Windows opens as `.env`, count too, and folding never
 * turns a sensitive name into a template.
 */
function someSegment(file: string, platform: PolicyPlatform, matches: (name: string) => boolean): boolean {
  return file.split(/[\\/]/).some((segment) => {
    if (matches(segment.toLowerCase())) return true;
    // Most names have that one form only: plain ASCII with nothing Windows drops (a stream, a last dot) or expands (`~1`).
    if (/^[!-9;-}]*[!--/-9;-}]$/.test(segment)) return false;
    return matches(foldPolicyCase(segment.replace(ignorableCodePoints, "").normalize("NFKC"))) || matches(normalizePolicySegment(segment, platform));
  });
}

const isSecretName = (name: string): boolean => !shareableEnvironmentTemplates.has(name) && secretNamePattern.test(name);

/**
 * Credential-like workspace files: `.env` files (but not shareable templates)
 * and private keys. Rooms refuse to start while such files are tracked, and
 * they never leave the host without the host's consent.
 */
export function isSensitiveWorkspacePath(file: string): boolean {
  return someSegment(file, defaultPlatform(), isSecretName);
}

/**
 * Files that hold or may hold credentials: the ones above, and the tools' credential files such as `.npmrc`, `.envrc`
 * and `.netrc`. An ordinary tracked `.npmrc` is common, so a room starts with one; what the host adds to it later is
 * what must not go out.
 */
export function isCredentialPath(file: string, platform: PolicyPlatform = defaultPlatform()): boolean {
  if (someSegment(file, platform, (name) => isSecretName(name) || (!shareableEnvironmentTemplates.has(name) && credentialStorePattern.test(name)))) return true;
  const segments = normalizePolicyPath(file, platform);
  return credentialStoreSegments.some((store) => segments.some((_, index) => store.every((part, offset) => segments[index + offset] === part)));
}

/** `name` as a glob that matches it in any case, which ripgrep's globs otherwise don't. */
const anyCaseGlob = (name: string): string => name.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);

/**
 * The same files as globs, for a search tool to leave out (isSensitiveReadPath decides for one file). Git directories
 * are left out whole: a search that names one is judged by its path. Matched in any case. `.env` templates are left
 * out with the rest, since a glob can't except them; a search that names one puts it back.
 */
export const sensitiveSearchGlobs: readonly string[] = [...secretNames, ...credentialStoreNames, ...credentialStorePaths, ".git"].map((name) => `**/${anyCaseGlob(name)}`);

/** A Node-style platform name; only `win32` changes how names are normalized. */
export type PolicyPlatform = string;

const defaultPlatform = (): PolicyPlatform =>
  (globalThis as { process?: { platform?: string } }).process?.platform ?? "linux";

/**
 * Code points that filesystems or git ignore when comparing names. It covers
 * git's is_hfs_dotgit list (U+200C–U+200F, U+202A–U+202E, U+206A–U+206F,
 * U+FEFF), which HFS+ drops from names, so `.g‌it` is `.git` on a Mac.
 */
const ignorableCodePoints = /\p{Default_Ignorable_Code_Point}/gu;

/**
 * Case folding at least as broad as a case-insensitive filesystem's (APFS,
 * HFS+, NTFS): NFC, then lowercase, uppercase and lowercase again, so that
 * every character whose case mapping is ASCII folds to that ASCII. `ſ`
 * (U+017F) and `ı` are `s` and `i`, `K` (U+212A) is `k`, and `ß` and `ẞ` are
 * `ss`. The result folds to itself, and it never adds `/`, `\`, `.` or `:`,
 * so it is safe on whole paths.
 */
export function foldPolicyCase(text: string): string {
  return text.normalize("NFC").toLowerCase().toUpperCase().toLowerCase().normalize("NFC");
}

/**
 * One path segment as a case-insensitive, Unicode-folding filesystem would
 * see it, or more broadly: ignorable code points removed, NFKC (so
 * compatibility forms such as fullwidth letters count as their ASCII), case
 * folded with foldPolicyCase, any NTFS stream suffix (`:x`,
 * `::$INDEX_ALLOCATION`) and trailing dots and spaces dropped, and on win32
 * an 8.3 name that can stand for a name this policy knows (`git~1`,
 * `VSCODE~1`) read as that name.
 */
export function normalizePolicySegment(segment: string, platform: PolicyPlatform = defaultPlatform()): string {
  let name = foldPolicyCase(segment.replace(ignorableCodePoints, "").normalize("NFKC"));
  const stream = name.indexOf(":");
  if (stream >= 0) name = name.slice(0, stream);
  // Not a regular expression, which would take quadratic time on a long run of dots before another character.
  let end = name.length;
  while (end > 0 && (name[end - 1] === "." || name[end - 1] === " ")) end -= 1;
  name = name.slice(0, end);
  return platform === "win32" && name.includes("~") ? longName(name) : name;
}

/**
 * The known name an 8.3 name such as `vscode~1` can be Windows' alias for, else the name itself. Windows makes one from
 * the long name's first six letters and `~1` (`~2` when that is taken), without leading dots, and from its first two and
 * four hex digits once several names share those six.
 */
function longName(name: string): string {
  const [, stem, number, extension = ""] = /^([^~.]+)~(\d+)(?:\.([^.]*))?$/.exec(name) ?? [];
  if (stem === undefined || number === undefined) return name;
  // `.env.<anything>`: `env~1.loc` for `.env.local`, `envpro~1.loc` for `.env.production.local`.
  if (stem.startsWith("env") && extension) return `.env.${extension}`;
  return aliasedNames().find((known) => {
    const plain = known.replace(/^\.+/, "");
    const dot = plain.lastIndexOf(".");
    const base = (dot < 0 ? plain : plain.slice(0, dot)).replaceAll(".", "");
    if (extension !== (dot < 0 ? "" : plain.slice(dot + 1, dot + 4))) return false;
    return stem === base.slice(0, 7 - number.length) || (/^..[0-9a-f]{4}$/.test(stem) && stem.slice(0, 2) === base.slice(0, 2));
  }) ?? name;
}

let aliased: readonly string[] | undefined;
/** The names, folded, that longName looks for. */
function aliasedNames(): readonly string[] {
  aliased ??= [...new Set([...protectedWorkspaceRules.flatMap((rule) => rule.names), ...secretNames, ...credentialStoreNames, ...credentialStorePaths]
    .flatMap((name) => name.split("/")).filter((name) => !name.includes("*")).map(foldPolicyCase))];
  return aliased;
}

/**
 * The normalized segments of a workspace-relative path. `.` and empty
 * segments are dropped and `..` removes the segment before it.
 */
export function normalizePolicyPath(file: string, platform: PolicyPlatform = defaultPlatform()): string[] {
  const segments: string[] = [];
  for (const raw of file.split(/[\\/]/)) {
    if (raw === "" || raw === ".") continue;
    if (raw === "..") { segments.pop(); continue; }
    const name = normalizePolicySegment(raw, platform);
    if (name) segments.push(name);
  }
  return segments;
}

export type ProtectedWorkspaceRuleId =
  | "git-directory"
  | "agent-settings"
  | "agent-instructions"
  | "editor-settings"
  | "container-settings"
  | "git-hooks"
  | "multicode-settings"
  | "environment-loader"
  | "mcp-servers"
  | "git-attributes"
  | "ci-workflows";

export interface ProtectedWorkspaceRule {
  id: ProtectedWorkspaceRuleId;
  /** The names this rule matches, for documentation. */
  pattern: string;
  /**
   * The names it protects, as workspace-relative paths: a single name protects it at any depth (`*` stands for any run
   * of characters), and a path with a slash protects it at the workspace root only. The Codex sandbox profile is built
   * from these.
   */
  names: readonly string[];
  /** Why changing a matching path needs approval. */
  why: string;
  /** Whether normalized path segments fall under this rule. */
  matches(segments: readonly string[]): boolean;
}

/** A rule's names, and the matcher for them. */
const named = (names: readonly string[]): Pick<ProtectedWorkspaceRule, "names" | "matches"> => {
  const folded = names.map(foldPolicyCase);
  const anywhere = namesPattern(folded.filter((name) => !name.includes("/")));
  const atRoot = folded.filter((name) => name.includes("/")).map((name) => name.split("/"));
  return { names, matches: (segments) => segments.some((segment) => anywhere.test(segment)) || atRoot.some((parts) => parts.every((part, index) => segments[index] === part)) };
};

/** The files Claude Code and Codex read as instructions when they start, written as the agents look for them. */
export const agentInstructionFiles: readonly string[] = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "AGENTS.override.md"];

/**
 * Workspace paths an agent must not change without a room decision, because
 * they run code or change how tools behave on the host.
 */
export const protectedWorkspaceRules: readonly ProtectedWorkspaceRule[] = [
  {
    id: "git-directory", pattern: ".git (any depth)",
    why: "Git's own data: hooks and config here run code on the host's next git command.",
    ...named([".git"]),
  },
  {
    id: "agent-settings", pattern: ".claude/, .codex/, .agents/ (any depth)",
    why: "Agent settings can approve tools, add hooks or change instructions for every later turn.",
    ...named([".claude", ".codex", ".agents"]),
  },
  {
    id: "agent-instructions", pattern: `${agentInstructionFiles.join(", ")} (any depth)`,
    why: "Agents follow this file in every later turn, whoever prompts, and in the host's own sessions.",
    ...named(agentInstructionFiles),
  },
  {
    id: "editor-settings", pattern: ".vscode/, .idea/, .cursor/, .windsurf/, *.code-workspace (any depth)",
    why: "Editor settings, tasks and hooks can run programs when the workspace is opened.",
    ...named([".vscode", ".idea", ".cursor", ".windsurf", "*.code-workspace"]),
  },
  {
    id: "container-settings", pattern: ".devcontainer/, .devcontainer.json (any depth)",
    why: "Dev container settings run commands when a container is built or opened.",
    ...named([".devcontainer", ".devcontainer.json"]),
  },
  {
    id: "git-hooks", pattern: ".husky/, .pre-commit-config.yaml, *lefthook*.yml, *lefthook*.yaml, *lefthook*.toml, *lefthook*.json* (any depth)",
    why: "Git hooks defined here run on every commit or push.",
    ...named([".husky", ".pre-commit-config.yaml", "*lefthook*.yml", "*lefthook*.yaml", "*lefthook*.toml", "*lefthook*.json*"]),
  },
  {
    id: "multicode-settings", pattern: ".multicode/ (any depth)",
    why: "MultiCode's own workspace settings.",
    ...named([".multicode"]),
  },
  {
    id: "environment-loader", pattern: ".envrc, .yarnrc.yml, .yarnrc (any depth)",
    why: "direnv runs .envrc when a shell enters the directory, and Yarn runs the program its settings name.",
    ...named([".envrc", ".yarnrc.yml", ".yarnrc"]),
  },
  {
    id: "mcp-servers", pattern: ".mcp.json (any depth)",
    why: "MCP server definitions start programs for agents.",
    ...named([".mcp.json"]),
  },
  {
    id: "git-attributes", pattern: ".gitattributes, .lfsconfig (any depth)",
    why: "Git attributes pick the filter programs git runs when files are checked out or staged, and .lfsconfig picks the server Git LFS contacts.",
    ...named([".gitattributes", ".lfsconfig"]),
  },
  {
    id: "ci-workflows", pattern: ".github/workflows/, .github/actions/, .gitlab-ci.yml, .circleci/, azure-pipelines.yml, bitbucket-pipelines.yml, Jenkinsfile (.github at the root only)",
    why: "CI workflows run with the repository's secrets when pushed.",
    ...named([".github/workflows", ".github/actions", ".gitlab-ci.yml", ".circleci", "azure-pipelines.yml", "bitbucket-pipelines.yml", "Jenkinsfile"]),
  },
];

/** The protected rule a workspace-relative path falls under, if any. */
export function protectedWorkspaceRule(file: string, platform: PolicyPlatform = defaultPlatform()): ProtectedWorkspaceRule | undefined {
  const segments = normalizePolicyPath(file, platform);
  return protectedWorkspaceRules.find((rule) => rule.matches(segments));
}

/** Protected, but not files that run something when a checkout is opened: git's and MultiCode's own data, and instructions, which are only text. */
const notControlFiles: ReadonlySet<ProtectedWorkspaceRuleId> = new Set(["git-directory", "multicode-settings", "agent-instructions"]);

/**
 * A protected path of the checked-out project that can run code or change
 * tools there (editor, agent and CI settings); see notControlFiles for the rest.
 */
export function isWorkspaceControlPath(file: string, platform: PolicyPlatform = defaultPlatform()): boolean {
  const segments = normalizePolicyPath(file, platform);
  // A path can match more than one rule, such as .vscode/.git.
  return protectedWorkspaceRules.some((rule) => !notControlFiles.has(rule.id) && rule.matches(segments));
}

/** Whether a path is inside a `.git` directory, or is one. */
export function isGitMetadataPath(file: string, platform: PolicyPlatform = defaultPlatform()): boolean {
  return normalizePolicyPath(file, platform).includes(".git");
}

/**
 * Files an agent should not read without a room decision: credential-like
 * files, and git's config and credential store, whose remote URLs often
 * embed tokens.
 */
export function isSensitiveReadPath(file: string, platform: PolicyPlatform = defaultPlatform()): boolean {
  if (isCredentialPath(file, platform)) return true;
  const segments = normalizePolicyPath(file, platform);
  // Submodules and linked worktrees keep a config of their own there (`.git/modules/lib/config`).
  const inner = segments.slice(segments.lastIndexOf(".git", segments.length - 2) + 1);
  return inner.length < segments.length && gitSecretNames.includes(inner.at(-1) as string)
    && (inner.length === 1 || inner[0] === "modules" || inner[0] === "worktrees");
}

/** Whether a path in a git directory, relative to it, is one of the files isSensitiveReadPath asks about. */
export function isGitSecretFile(inner: string, platform: PolicyPlatform = defaultPlatform()): boolean {
  return isSensitiveReadPath(`.git/${inner}`, platform);
}

/**
 * Where workspace content can leave the host, next to the agent rules above:
 * - `checkpoint`: workspace trees shared with the room (createWorkspaceCheckpoint
 *   in @multicode/workspace, through egressTreeFilter; portable mirrors inherit it).
 * - `preview`: the status, file list and diff in agent previews (readWorkspaceDiff
 *   in the CLI lists paths, drops withheld ones, then diffs only what is kept).
 * - `mention`: files attached to a prompt with `@path` (expandFileMentions, after
 *   AgentPolicy resolves the real target, so a symlink cannot lead elsewhere).
 * - `pull-request`: the commit pushed by `multicode pr` (openPullRequest).
 * - `workspace-action`: files a room member reverts or stages on the host.
 */
export type EgressPoint = "checkpoint" | "preview" | "mention" | "pull-request" | "workspace-action";
export const egressPoints: readonly EgressPoint[] = ["checkpoint", "preview", "mention", "pull-request", "workspace-action"];

export interface EgressConsent {
  /** Sensitive workspace-relative paths the host agreed to share with the room. */
  sharedSensitive: ReadonlySet<string>;
}

/**
 * Whether a workspace-relative path may leave the host at this point.
 * Git's own data never does. A sensitive file leaves only in checkpoints and
 * previews, and only with the host's consent: a pull request reaches a wider
 * audience (and CI) than the room the consent covered. What a room did to a
 * tool's credential file (isCredentialPath), tracked or new, stays here too: a
 * tracked `.npmrc` goes out as it was at the base. A mention or a reviewer's
 * action is judged by AgentPolicy first, which lets one through only while it
 * is what the repository has committed.
 */
export function mayLeaveHost(point: EgressPoint, file: string, consent: EgressConsent, platform: PolicyPlatform = defaultPlatform()): boolean {
  if (isGitMetadataPath(file, platform)) return false;
  const judged = point === "mention" || point === "workspace-action";
  if (!(judged ? isSensitiveWorkspacePath(file) : isCredentialPath(file, platform))) return true;
  return (point === "checkpoint" || point === "preview") && consent.sharedSensitive.has(file);
}

/** Why a policy verdict was reached. */
export type PolicyRule =
  /** MultiCode's data directory, a host-control path or a credential path: refused. */
  | "host-control"
  /** A file tool path outside the agent's workspace: refused. */
  | "outside-workspace"
  /** A write to a protected path: asks. */
  | "protected-write"
  /** A read of a credential-like file or git config: asks. */
  | "sensitive-read"
  /** A shell command that names a protected or sensitive path: asks. */
  | "protected-command";

export type PolicyDecision = "allow" | "ask" | "deny" | "default";

export interface PolicyVerdict {
  /** `default` leaves the call to the provider's own approval flow. */
  decision: PolicyDecision;
  rule?: PolicyRule;
  /** The path the verdict is about. */
  path?: string;
  /** Text for a refusal. */
  message?: string;
  /** One line a participant sees with the approval. */
  why?: string;
  /** Never true: policy prompts cannot be accepted for the whole session. */
  sessionGrantable: boolean;
  /** Set for verdicts from lexical command checks, which can be evaded. */
  bestEffort?: boolean;
}

/**
 * What an agent may do without approval in a room, as host-rendered strings.
 * Strings rather than rule IDs keep the statement right when hosts and
 * clients run different versions.
 */
export interface AgentPolicySummary {
  version: 1;
  /** `partial` when the provider cannot enforce part of the policy on this host. */
  enforcement: "full" | "partial";
  withoutApproval: string[];
  alwaysAsks: string[];
  neverAllowed: string[];
  warnings?: string[];
}
