/**
 * MultiCode's provider-neutral agent policy: which workspace paths are
 * protected or sensitive, and which may leave the host. This module is pure
 * (no filesystem, no crypto) so every package and the webview can share it.
 * File-identity checks live in `@multicode/agent-adapters`' AgentPolicy.
 */

const shareableEnvironmentTemplates = new Set([".env.example", ".env.sample", ".env.template"]);

/**
 * Credential-like workspace files: `.env` files (but not shareable templates)
 * and private keys. Rooms refuse to start while such files are tracked, and
 * they never leave the host without the host's consent. A segment counts when
 * either its lowercase form or its folded form (ignorables removed, NFKC,
 * foldPolicyCase) is such a name, so `id_rſa`, which APFS opens as `id_rsa`,
 * counts too, and folding never turns a sensitive name into a template.
 */
export function isSensitiveWorkspacePath(file: string): boolean {
  return file.split(/[\\/]/).some((segment) =>
    isSensitiveName(segment.toLowerCase())
    || isSensitiveName(foldPolicyCase(segment.replace(ignorableCodePoints, "").normalize("NFKC"))));
}

function isSensitiveName(name: string): boolean {
  if (shareableEnvironmentTemplates.has(name)) return false;
  return name === ".env"
    || name.startsWith(".env.")
    || /^(id_(rsa|dsa|ecdsa|ed25519)|.*\.(pem|key|p12|pfx))$/.test(name);
}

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
 * the 8.3 name `git~1` read as `.git`.
 */
export function normalizePolicySegment(segment: string, platform: PolicyPlatform = defaultPlatform()): string {
  let name = foldPolicyCase(segment.replace(ignorableCodePoints, "").normalize("NFKC"));
  const stream = name.indexOf(":");
  if (stream >= 0) name = name.slice(0, stream);
  name = name.replace(/[. ]+$/, "");
  if (platform === "win32" && name === "git~1") return ".git";
  return name;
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
  /** The names this rule matches, for documentation: `names` as people read them. */
  pattern: string;
  /**
   * The normalized names this rule protects. Each is one path segment,
   * matched at any depth, or with `rootOnly` a path of segments (such as
   * `.github/workflows`) matched only from the workspace root.
   */
  names: readonly string[];
  rootOnly: boolean;
  /** Why changing a matching path needs approval. */
  why: string;
  /** Whether normalized path segments fall under this rule. */
  matches(segments: readonly string[]): boolean;
}

/** A rule's matcher, built from its names. */
function protectedRule(rule: Omit<ProtectedWorkspaceRule, "matches">): ProtectedWorkspaceRule {
  const roots = rule.names.map((name) => name.split("/"));
  const matches = rule.rootOnly
    ? (segments: readonly string[]) => roots.some((root) => root.every((part, index) => segments[index] === part))
    : (segments: readonly string[]) => segments.some((segment) => rule.names.includes(segment));
  return { ...rule, matches };
}

/**
 * Workspace paths an agent must not change without a room decision, because
 * they run code or change how tools behave on the host.
 */
export const protectedWorkspaceRules: readonly ProtectedWorkspaceRule[] = ([
  {
    id: "git-directory", pattern: ".git (any depth)", names: [".git"], rootOnly: false,
    why: "Git's own data: hooks and config here run code on the host's next git command.",
  },
  {
    id: "agent-settings", pattern: ".claude/, .codex/, .agents/ (any depth)", names: [".claude", ".codex", ".agents"], rootOnly: false,
    why: "Agent settings can approve tools, add hooks or change instructions for every later turn.",
  },
  {
    id: "editor-settings", pattern: ".vscode/, .idea/ (any depth)", names: [".vscode", ".idea"], rootOnly: false,
    why: "Editor settings and tasks can run programs when the workspace is opened.",
  },
  {
    id: "container-settings", pattern: ".devcontainer/ (any depth)", names: [".devcontainer"], rootOnly: false,
    why: "Dev container settings run commands when a container is built or opened.",
  },
  {
    id: "git-hooks", pattern: ".husky/ (any depth)", names: [".husky"], rootOnly: false,
    why: "Husky hooks run on every commit or push.",
  },
  {
    id: "multicode-settings", pattern: ".multicode/ (any depth)", names: [".multicode"], rootOnly: false,
    why: "MultiCode's own workspace settings.",
  },
  {
    id: "environment-loader", pattern: ".envrc (any depth)", names: [".envrc"], rootOnly: false,
    why: "direnv runs .envrc when a shell enters the directory.",
  },
  {
    id: "mcp-servers", pattern: ".mcp.json (any depth)", names: [".mcp.json"], rootOnly: false,
    why: "MCP server definitions start programs for agents.",
  },
  {
    id: "git-attributes", pattern: ".gitattributes, .lfsconfig (any depth)", names: [".gitattributes", ".lfsconfig"], rootOnly: false,
    why: "Git attributes pick the filter programs git runs when files are checked out or staged, and .lfsconfig picks the server Git LFS contacts.",
  },
  {
    id: "ci-workflows", pattern: ".github/workflows/ (root only)", names: [".github/workflows"], rootOnly: true,
    why: "CI workflows run with the repository's secrets when pushed.",
  },
] satisfies Array<Omit<ProtectedWorkspaceRule, "matches">>).map(protectedRule);

/** The protected rule a workspace-relative path falls under, if any. */
export function protectedWorkspaceRule(file: string, platform: PolicyPlatform = defaultPlatform()): ProtectedWorkspaceRule | undefined {
  const segments = normalizePolicyPath(file, platform);
  return protectedWorkspaceRules.find((rule) => rule.matches(segments));
}

/**
 * A protected path that is part of the checked-out project (editor, agent and
 * CI settings), as opposed to git's own data or MultiCode's settings.
 */
export function isWorkspaceControlPath(file: string, platform: PolicyPlatform = defaultPlatform()): boolean {
  const rule = protectedWorkspaceRule(file, platform);
  if (!rule) return false;
  if (rule.id !== "git-directory" && rule.id !== "multicode-settings") return true;
  // A path can match more than one rule, such as .vscode/.git.
  const segments = normalizePolicyPath(file, platform);
  return protectedWorkspaceRules.some((other) => other.id !== "git-directory" && other.id !== "multicode-settings" && other.matches(segments));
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
  if (isSensitiveWorkspacePath(file)) return true;
  const segments = normalizePolicyPath(file, platform);
  const name = segments.at(-1);
  return segments.length >= 2 && segments.at(-2) === ".git" && (name === "config" || name === "credentials");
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
 * audience (and CI) than the room the consent covered.
 */
export function mayLeaveHost(point: EgressPoint, file: string, consent: EgressConsent, platform: PolicyPlatform = defaultPlatform()): boolean {
  if (isGitMetadataPath(file, platform)) return false;
  if (!isSensitiveWorkspacePath(file)) return true;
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
