import { approvalView, sessionGrantOptionId, type AgentEvent, type ApprovalDecision, type ApprovalOption, type ApprovalScope, type ResolveDecisionOptions, type SessionGrant } from "@multicode/protocol";

/*
 * "Allow this command for the session", managed by the host (owner decision, docs/design/hardening/DECISIONS.md).
 *
 * - Only the host or a reviewer grants, by accepting a request that offered it; RoomHost checks the offer remotely.
 * - A grant is one exact command in one exact directory: never a prefix or pattern.
 * - MultiCode answers a matching request itself with a plain accept. The agent's settings are never written, and
 *   Codex's acceptForSession is never sent, so nothing outlives this process.
 * - Grants are announced to the whole room when made and when revoked, and revoked on a mode change, an agent
 *   restart, a resumed room (they are never saved) and `/revoke-grants`.
 */

type Requested = Extract<AgentEvent, { type: "approval.requested" }>;
/** `outside`: Claude asked to run it outside its sandbox, so a grant made inside never covers it (nor the reverse). */
type Subject = { command: string; cwd?: string; outside?: true };

/** Programs that run code the repository defines (scripts, tests, build files, hooks), or that hide what they run. */
const repositoryRunners = new Set([
  "npm", "npx", "pnpm", "pnpx", "yarn", "yarnpkg", "bun", "bunx", "deno", "corepack", "node", "nodejs", "tsx", "ts-node", "jest", "vitest", "mocha", "playwright",
  "make", "gmake", "cmake", "ninja", "just", "rake", "bundle", "rails", "ruby", "perl", "php", "composer", "phpunit", "lua", "awk", "gawk",
  "python", "python2", "python3", "py", "pytest", "py.test", "tox", "nox", "pip", "pip3", "pipenv", "poetry", "uv", "uvx", "hatch",
  "cargo", "rustc", "gradle", "gradlew", "mvn", "mvnw", "ant", "sbt", "java", "kotlin", "groovy", "scala", "dotnet", "swift", "mix", "elixir", "R", "Rscript", "julia",
  "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "pwsh", "powershell", "cmd", "osascript", "source", ".", "eval", "xargs", "parallel", "watch",
  // Tools that load the repository's config as code (vite.config.ts, eslint.config.js, Dockerfile, Vagrantfile, build.zig...).
  "eslint", "prettier", "vite", "webpack", "rollup", "babel", "next", "nuxt", "turbo", "nx", "lerna", "cypress", "karma", "ava", "nyc", "c8", "nodemon", "concurrently", "cross-env", "dotenv",
  "docker", "docker-compose", "podman", "terraform", "pulumi", "ansible-playbook", "vagrant", "pod", "fastlane", "xcodebuild", "msbuild", "bazel", "bazelisk", "buck", "buck2", "pants", "meson", "scons", "ctest",
  "zig", "cabal", "stack", "ghc", "runghc", "dune", "rebar3", "lein", "clojure", "clj", "bb", "nix", "nix-shell", "nix-build", "conda", "mamba", "pixi", "rye", "pdm", "rspec", "irb", "pre-commit", "mypy", "pylint",
  // Programs that run another command given as arguments.
  "flock", "unbuffer", "script", "strace", "ltrace", "gdb", "lldb", "valgrind", "hyperfine", "fakeroot", "chroot", "su", "runuser", "entr", "direnv", "tmux", "screen", "open",
]);
/** Git subcommands that run hooks (husky and friends live in the repository), and `go` subcommands that run its code. */
const gitHookCommands = new Set(["commit", "push", "merge", "rebase", "am", "pull", "checkout", "switch", "cherry-pick", "revert", "apply", "clone", "submodule", "bisect", "filter-branch", "difftool", "mergetool", "worktree", "gc", "send-email"]);
const goRunCommands = new Set(["test", "run", "generate", "build", "install", "vet", "tool"]);
/** Words that only start the real command. */
const wrappers = new Set(["env", "sudo", "doas", "time", "nice", "nohup", "timeout", "command", "builtin", "exec", "stdbuf", "caffeinate", "ionice"]);
const scriptFile = /\.(sh|bash|zsh|fish|ps1|bat|cmd|py|pyw|js|mjs|cjs|jsx|ts|mts|cts|tsx|rb|pl|pm|php|lua|r|jl|mk|gradle|kts|exs?|swift|groovy|awk)$/i;

/**
 * Whether a command runs code the repository defines, or can't be read well enough to tell. Never grantable: the agent
 * could change what it does between runs. Conservative on purpose; refusing a grant only means asking again.
 */
export function runsRepositoryCode(command: string): boolean {
  // Substitutions, process substitution and functions hide what runs.
  if (/\$\(|`|<\(|>\(|\(\)\s*\{/.test(command)) return true;
  for (const segment of command.split(/&&|\|\||[;|&\n(){}]/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean).map((word) => word.replace(/^['"]|['"]$/g, ""));
    if (words.some((word) => word === "-exec" || word === "-execdir" || word === "-ok" || word === "-okdir")) return true;
    let index = 0;
    // Variable assignments come before the program.
    while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index] as string)) index += 1;
    const first = words[index];
    if (!first) continue;
    // A wrapper's own arguments (sudo -u bob, timeout -s KILL 5) can't be told from the command it runs, so every later
    // word is read as that command could be: any runner, script or path refuses the grant.
    const wrapped = wrappers.has(first) ? words.slice(index + 1) : undefined;
    for (const program of wrapped ?? [first]) {
      // A path (./configure, bin/rails, node_modules/.bin/x, /usr/bin/env) or a variable names something the command line can't show.
      if (program.includes("/") || program.includes("\\") || program.startsWith("$") || program.startsWith("~")) return true;
      const name = program.toLowerCase().replace(/\.exe$/, "");
      // Interpreters are refused here, so a script only runs as the program itself (one found on PATH, say).
      if (repositoryRunners.has(name) || repositoryRunners.has(program) || wrappers.has(name) || scriptFile.test(program)) return true;
    }
    if (wrapped) continue;
    // Any word, not only the first: global options take values (git -C dir commit, go -C dir test).
    const rest = words.slice(index + 1), name = first.toLowerCase().replace(/\.exe$/, "");
    if (name === "git" && rest.some((word) => word === "-c" || word.startsWith("--exec-path") || word.startsWith("--config-env") || gitHookCommands.has(word))) return true;
    if (name === "go" && rest.some((word) => goRunCommands.has(word))) return true;
  }
  return false;
}

/**
 * What a session grant for this request would cover, or undefined when it can't have one: only a plain command (Claude's
 * Bash, Codex's commandExecution of kind "command") with a typed request, never one that widens access (writeStdin,
 * additionalPermissions, network), one AgentPolicy flagged (`details.policy`: protected or sensitive paths), or one that
 * runs repository-defined code.
 */
export function sessionGrantSubject(event: Requested): Subject | undefined {
  const details: Record<string, unknown> = event.details && typeof event.details === "object" ? event.details : {};
  const view = approvalView(event);
  const command = view.command; // the exact text every client shows (approvalView's normalization)
  const plainCommand = event.approvalKind === "item/commandExecution/requestApproval" ? details.kind === undefined || details.kind === "command" : view.toolName === "Bash";
  if (event.request?.kind !== "command" || view.kind !== "command" || !command || !plainCommand) return undefined;
  if (details.additionalPermissions != null || details.networkApprovalContext != null || details.policy != null) return undefined;
  if (runsRepositoryCode(command)) return undefined;
  const input = details.input && typeof details.input === "object" ? details.input as Record<string, unknown> : {};
  return { command, ...(view.cwd ? { cwd: view.cwd } : {}), ...(input.dangerouslyDisableSandbox === true ? { outside: true as const } : {}) };
}

/** Canonical: the exact command text and directory, nothing else. */
const grantKey = (subject: Subject): string => JSON.stringify([subject.command, subject.cwd ?? null, subject.outside ?? false]);
const where = (subject: Subject): string => subject.cwd ? ` in ${subject.cwd}` : "";

export interface SessionGrantHost {
  /** The adapter's resolveApproval. */
  resolveApproval(requestId: string | number, decision: ApprovalDecision, options: ResolveDecisionOptions): Promise<void>;
  /** Tell the whole room (and the host's terminal) about a grant or a revoke. */
  announce(text: string): void;
  warn(text: string): void;
}

/** The host's session grants: which requests offered one, the grants made, and the requests they answered. */
export class SessionGrants {
  private readonly grants = new Map<string, SessionGrant & Subject>();
  /** Open requests that offered a grant, by request ID. */
  private readonly offered = new Map<string, Subject>();
  /** Requests settled by or for a grant, whose approval.resolved the room sees with the scope and command. */
  private readonly stamps = new Map<string, { command: string; actorName: string }>();

  constructor(private readonly host: SessionGrantHost) {}

  /** The agent's mode as the room last saw it; see `modeChanged`. */
  private mode: { current: string | undefined } | undefined;

  list(): SessionGrant[] { return [...this.grants.values()].map(({ command, cwd, actorName }) => ({ command, ...(cwd ? { cwd } : {}), actorName })); }

  /** The agent's configuration was published: a mode other than the last one revokes every grant. */
  modeChanged(mode: string | undefined): void {
    if (this.mode && this.mode.current !== mode) this.revokeAll(`the agent's mode changed to ${mode ?? "its default"}`);
    this.mode = { current: mode };
  }

  /**
   * An adapter event on its way to the room. A request a grant covers is answered here and returns undefined: it is
   * never published, so no reviewer is alerted. A grantable one comes back offering "Allow for this session".
   */
  agentEvent(event: AgentEvent): AgentEvent | undefined {
    if (event.type === "approval.requested") {
      const subject = sessionGrantSubject(event);
      if (!subject) return event;
      const id = String(event.requestId), grant = this.grants.get(grantKey(subject));
      if (grant) {
        this.stamps.set(id, { command: subject.command, actorName: grant.actorName });
        void this.host.resolveApproval(event.requestId, "accept", { actorName: grant.actorName }).catch((error: unknown) => {
          this.stamps.delete(id);
          this.host.warn(`A session grant could not allow \`${subject.command}\`: ${error instanceof Error ? error.message : String(error)}`);
        });
        return undefined;
      }
      this.offered.set(id, subject);
      return withSessionOption(event, subject);
    }
    if (event.type === "approval.resolved") {
      const id = String(event.requestId), stamp = this.stamps.get(id);
      this.offered.delete(id);
      this.stamps.delete(id);
      return stamp && event.decision === "accept" && !event.withdrawn ? { ...event, scope: "session", subject: stamp.command, actorName: event.actorName ?? stamp.actorName } : event;
    }
    if (event.type === "turn.completed") this.offered.clear();
    // A restarted or new agent session starts with no grants.
    if (event.type === "agent.exited" || event.type === "agent.started") { this.offered.clear(); this.revokeAll("the agent restarted"); }
    return event;
  }

  /** Answer a request as `actorName`; a session scope also grants its command, once the agent took the accept. */
  async resolve(requestId: string | number, decision: ApprovalDecision, actorName: string, scope?: ApprovalScope): Promise<void> {
    if (scope !== "session") return this.host.resolveApproval(requestId, decision, { actorName });
    const id = String(requestId), subject = this.offered.get(id);
    if (decision !== "accept") throw new Error("Only an accept can be for the session.");
    if (!subject) throw new Error("That request can't be allowed for the session.");
    const key = grantKey(subject), grant: SessionGrant & Subject = { ...subject, actorName };
    // Granted and stamped before the call: the agent may ask again as soon as it has the accept.
    const previous = this.grants.get(key);
    this.grants.set(key, grant);
    this.stamps.set(id, { command: subject.command, actorName });
    try { await this.host.resolveApproval(requestId, "accept", { actorName }); } catch (error) {
      if (previous) this.grants.set(key, previous); else this.grants.delete(key);
      this.stamps.delete(id);
      throw error;
    }
    this.host.announce(`${actorName} allowed \`${subject.command}\`${where(subject)} for this session: it runs again without asking until the host revokes it (/revoke-grants), changes mode or restarts the agent.`);
  }

  /** Drop every grant, telling the room when there were any; returns how many. */
  revokeAll(reason: string): number {
    const count = this.grants.size;
    this.grants.clear();
    if (count) this.host.announce(`Session grants revoked (${reason}): ${count === 1 ? "1 command asks" : `${count} commands ask`} for approval again.`);
    return count;
  }
}

/**
 * The request offering "Allow for this session" after its own options. A plain accept option goes first when it has
 * none, so clients that look up a button label by decision still label the plain accept "Allow".
 */
function withSessionOption(event: Requested, subject: Subject): Requested {
  const request = event.request;
  if (!request) return event;
  const options = request.options ?? [];
  const accept: ApprovalOption[] = options.some((option) => option.decision === "accept") ? [] : [{ id: "accept", decision: "accept", label: "Allow" }];
  const session: ApprovalOption = { id: sessionGrantOptionId, decision: "accept", label: "Allow for this session", description: `This exact command${where(subject)}, until the session ends or the host revokes it` };
  return { ...event, request: { ...request, options: [...options, ...accept, session] } };
}
