import { homedir } from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import { type AgentVersionCheck, CodexAppServerAdapter, type LinuxSandboxProblem, agentVersionContracts, linuxSandboxBlocks, linuxSandboxFix, linuxSandboxProblem, systemLinuxSandboxProbe } from "@multicode/agent-adapters";
import { type AgentProvider, productVersion } from "@multicode/protocol";
import { git, hostingBlockers, inspectHosting, sensitiveFilesSummary } from "@multicode/workspace";
import { detectAgentLogin, hasPlanConsent, loginFolder, onlyInProject, planConsentText, rememberPlanConsent } from "./agent-login.js";
import { claudeAuthDetail, claudeEnvironment, explicitClaudeAuthMode, readClaudeAuthStatus, resolveClaudeApiKeySource } from "./claude-auth.js";
import { agentExecutable, agentPolicyOptions, agentProvider, agentVersionCheck, versionOf } from "./agent.js";
import { agentLogPath } from "./agent-log.js";
import { type Distribution, distribution, npmPackageName } from "./distribution.js";
import { out } from "./output.js";

/**
 * The first doctor line: the version and where this CLI came from. A source
 * checkout reports the same version for every commit after a release, so it
 * adds the short commit when git can find one.
 */
export async function productVersionLine(moduleUrl: string = import.meta.url, from: Distribution = distribution): Promise<string> {
  if (from === "vscode") return `MultiCode ${productVersion} (bundled with the VS Code extension)`;
  if (from === "npm") return `MultiCode ${productVersion} (npm ${npmPackageName})`;
  let sha = "";
  try {
    sha = await git(dirname(fileURLToPath(moduleUrl)), ["rev-parse", "--short", "HEAD"]);
  } catch {
    // No git or not a checkout: the version alone is still useful.
  }
  return `MultiCode ${productVersion} (source checkout${sha ? ` ${sha}` : ""})`;
}

/** Git, with a warning for each hardening an older git cannot give. */
export function gitVersionCheck(version: string | null): DoctorCheck {
  if (!version) return { name: "Git", ok: false, detail: "not found" };
  const [major = 0, minor = 0] = (/(\d+)\.(\d+)/.exec(version) ?? []).slice(1).map(Number);
  const atLeast = (wantMajor: number, wantMinor: number) => major > wantMajor || (major === wantMajor && minor >= wantMinor);
  const gaps = [
    ...(atLeast(2, 9) ? [] : ["repository hooks can run during MultiCode's git work (core.hooksPath needs 2.9)"]),
    ...(atLeast(2, 26) ? [] : ["sensitive files cannot be filtered from shared checkpoints and the git config tripwire is off (needs 2.26)"]),
    ...(atLeast(2, 31) ? [] : ["gh can run repository hooks when opening pull requests (git config overrides need 2.31)"]),
    ...(atLeast(2, 43) ? [] : ["an uncommitted .gitattributes can choose the filters MultiCode's undo and checkpoints run (attr.tree needs 2.43)"]),
  ];
  return { name: "Git", ok: true, ...(gaps.length ? { warn: true } : {}), detail: gaps.length ? `${version} · ${gaps.join("; ")}` : version };
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  /** Works, but less safely than it could: shown with a warning sign, and doctor still passes. */
  warn?: boolean;
  detail: string;
  /** What to do about a warning, on the next line. */
  hint?: string;
}

/**
 * The agent CLI line: its version against the contract. An older binary is a
 * warning with the update command; a newer one is noted for bug reports.
 */
function agentCliCheck(provider: AgentProvider, executable: string, check: (AgentVersionCheck & { output: string }) | undefined, picked = false): DoctorCheck {
  const name = `${provider === "claude" ? "Claude" : "Codex"} CLI`;
  const contract = agentVersionContracts[provider];
  if (!check) {
    const install = provider === "claude" ? "Install Claude Code (see https://code.claude.com/docs/en/setup)" : `Install Codex with ${contract.update}`;
    const project = onlyInProject(executable);
    // Hosting needs one agent, and joining none: say so rather than leave a bare ✗.
    return { name, ok: false, detail: `not found (${executable})`, hint: `${project ? `${project} ` : ""}${install}${picked ? ", or Claude Code (then run multicode doctor --agent claude)" : ""}. Only the host needs an agent; joining a room doesn't.` };
  }
  if (check.status === "older") return { name, ok: true, warn: true, detail: `${check.output} · ${chalk.yellow(`older than supported (min ${contract.minimum})`)}`, ...(check.message ? { hint: check.message } : {}) };
  if (check.status === "newer") return { name, ok: true, detail: `${check.output} · newer than tested (≤ ${contract.testedThrough})` };
  return { name, ok: true, detail: check.output };
}

/**
 * Whether this Codex runs commands under MultiCode's permission profile
 * (kernel-enforced read denies and read-only protected paths), from a real
 * app-server started in this workspace. No conversation is started.
 */
export async function codexSandboxCheck(executable: string, version: string, cwd: string = process.cwd()): Promise<DoctorCheck> {
  const name = "Codex sandbox";
  try {
    const status = await CodexAppServerAdapter.checkSandbox({
      executable,
      environment: { ...process.env },
      policy: await agentPolicyOptions(cwd),
      onDiagnostic: () => undefined,
    }, cwd);
    if (status.enforcement === "full") {
      const gaps = status.warnings.length ? ` · ${status.warnings.join("; ")}` : "";
      return { name, ok: true, ...(gaps ? { warn: true } : {}), detail: `MultiCode profile enforced${gaps}` };
    }
    // The reason says why, and whether updating Codex would help: only an older Codex is fixed that way.
    const reason = status.reason ?? status.cause ?? "unknown";
    if (status.cause === "unsupported" || status.cause === "rejected") return { name, ok: true, warn: true, detail: `not available (${version}): ${reason}` };
    return { name, ok: true, warn: true, detail: `partial (${reason})` };
  } catch (error) {
    return { name, ok: true, warn: true, detail: `could not be checked: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}` };
  }
}

/**
 * Linux only: whether bubblewrap runs, which Claude Code needs for every shell command (MultiCode sets
 * CLAUDE_CODE_SUBPROCESS_ENV_SCRUB) and Codex's sandbox is built on. Undefined elsewhere and when it runs.
 */
export function linuxSandboxCheck(provider: AgentProvider, problem: LinuxSandboxProblem | undefined): DoctorCheck | undefined {
  if (!problem) return undefined;
  // Only Claude's shell sandbox nests a user namespace inside bubblewrap's; commands run without it.
  if (problem.kind === "nested") {
    return provider === "claude" ? { name: "Linux sandbox", ok: true, warn: true, detail: "bubblewrap can't nest user namespaces: Claude's shell sandbox can't run commands (with it off, they run as usual)", hint: linuxSandboxFix(problem, provider) } : undefined;
  }
  if (!linuxSandboxBlocks(problem, provider)) return undefined;
  const what = problem.kind === "missing" ? "bubblewrap not installed" : `bubblewrap blocked${problem.apparmor ? " by Ubuntu's AppArmor setting" : ""}`;
  return { name: "Linux sandbox", ok: false, detail: `${what}: ${provider === "claude" ? "Claude can't run shell commands" : "commands Codex runs in its sandbox fail"}`, hint: linuxSandboxFix(problem, provider) };
}

/** Why doctor left out a check that runs git or the agent in the current folder. */
const untrustedFolderSkip = "skipped: this folder is not trusted";

/**
 * With `repository: false` (`--no-repository`), for a folder that is not
 * trusted, doctor skips the checks that read the current folder: git status
 * (a repository's own filter drivers would run) and the Codex sandbox probe.
 * It then moves to the home directory, so git and the agent's version and
 * sign-in checks do not start in that folder either. An agent executable
 * given as a path is resolved against the folder first.
 */
export async function doctor(options: { agent?: string; agentExecutable?: string; claudeAuth?: string; repository?: boolean } = {}): Promise<void> {
  const inFolder = options.repository !== false;
  const resolve = (configured: string) => !inFolder && /[\\/]/.test(configured) ? path.resolve(configured) : configured;
  // With no --agent, check the agent that's installed: Codex when both or neither are, as hosting defaults to it.
  // An --agent-executable alone keeps meaning Codex, as before.
  const picked = options.agent === undefined && options.agentExecutable === undefined;
  const requested = agentProvider(options.agent ?? "codex");
  // Every path is resolved here, before the move to the home directory: a relative one names a file in this folder.
  const executables: Record<AgentProvider, string> = {
    codex: resolve(agentExecutable("codex", !picked && requested === "codex" ? options.agentExecutable : undefined)),
    claude: resolve(agentExecutable("claude", !picked && requested === "claude" ? options.agentExecutable : undefined)),
  };
  if (!inFolder) process.chdir(homedir());
  const [versionLine, gitVersion, codexCheck] = await Promise.all([
    productVersionLine(),
    versionOf("git", ["--version"]),
    picked || requested === "codex" ? agentVersionCheck("codex", executables.codex) : Promise.resolve(undefined),
  ]);
  let provider = requested;
  let agentCheck = codexCheck;
  if (picked && !codexCheck) {
    const claudeCheck = await agentVersionCheck("claude", executables.claude);
    if (claudeCheck) { provider = "claude"; agentCheck = claudeCheck; }
  } else if (provider === "claude") {
    agentCheck = await agentVersionCheck("claude", executables.claude);
  }
  const executable = executables[provider];
  const agentVersion = agentCheck?.output ?? null;
  console.log(out.label(versionLine));

  const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split(".").map(Number);
  let loginCheck: DoctorCheck | undefined;
  const loginName = `${provider === "claude" ? "Claude" : "Codex"} sign-in`;
  const mode = provider === "claude" ? explicitClaudeAuthMode(options.claudeAuth) : undefined;
  try {
    if (mode === "api-key") {
      const keySource = await resolveClaudeApiKeySource(executable, process.env);
      loginCheck = { name: loginName, ok: true, detail: keySource === "environment" ? "Anthropic API key (ANTHROPIC_API_KEY)" : "Anthropic API key from the Claude CLI login" };
    } else if (mode) {
      const status = await readClaudeAuthStatus(executable, claudeEnvironment(mode, process.env));
      const wrongSource = mode === "subscription" && status.source === "api-key";
      loginCheck = {
        name: loginName,
        ok: status.loggedIn && !wrongSource,
        detail: wrongSource ? "API key detected; subscription mode requires `claude auth login`" : claudeAuthDetail(status.source, status.subscriptionType),
      };
    } else if (agentVersion) {
      const login = await detectAgentLogin(provider, executable);
      const note = login.kind === "plan" ? (await hasPlanConsent(provider) ? " · you agreed to share it" : " · MultiCode asks before hosting with it")
        : login.kind === "signed-out" ? ` · run \`${provider === "claude" ? "claude auth login" : "codex login"}\`` : "";
      loginCheck = { name: loginName, ok: login.kind !== "signed-out" || provider === "codex", detail: `${login.label}${note}` };
    }
  } catch (error) {
    loginCheck = { name: loginName, ok: false, detail: error instanceof Error ? error.message : String(error) };
  }

  const sandboxCheck = provider === "codex" && agentVersion
    ? inFolder ? await codexSandboxCheck(executable, agentVersion) : { name: "Codex sandbox", ok: true, warn: true, detail: untrustedFolderSkip }
    : undefined;

  const linuxCheck = linuxSandboxCheck(provider, await linuxSandboxProblem(process.platform, systemLinuxSandboxProbe(process.env)).catch(() => undefined));
  const checks: DoctorCheck[] = [
    { name: "Node.js", ok: nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 5), detail: process.version },
    gitVersionCheck(gitVersion),
    agentCliCheck(provider, executable, agentCheck, picked),
    ...(loginCheck ? [loginCheck] : []),
    ...(linuxCheck ? [linuxCheck] : []),
    ...(sandboxCheck ? [sandboxCheck] : []),
  ];

  for (const check of checks) {
    const icon = !check.ok ? chalk.red("✗") : check.warn ? chalk.yellow("!") : chalk.green("✓");
    console.log(`${icon} ${out.label(check.name)} ${out.muted(check.detail)}`);
    if (check.hint) console.log(`  ${out.muted(check.hint)}`);
  }

  if (inFolder) {
    // Only hosting needs a repository, so none (or one that can't host yet) is a warning: joiners run doctor anywhere.
    try {
      const readiness = await inspectHosting(process.cwd());
      const { repository, sensitivePaths } = readiness;
      const blockers = hostingBlockers(readiness);
      console.log(`${blockers.length ? chalk.yellow("!") : chalk.green("✓")} ${out.label("Repository")} ${out.value(repository.root)} ${out.muted(`HEAD ${repository.head.slice(0, 12)}`)}`);
      for (const blocker of blockers) console.log(`  ${out.muted(`Needed to host: ${blocker}`)}`);
      if (sensitivePaths.length) console.log(`  ${out.muted(`${sensitiveFilesSummary(sensitivePaths)} Hosting asks you to confirm (--include-sensitive).`)}`);
    } catch (error) {
      console.log(`${chalk.yellow("!")} ${out.label("Repository")} ${out.muted(`${error instanceof Error ? error.message : String(error)} Only hosting needs one.`)}`);
    }
  } else {
    console.log(`${chalk.yellow("!")} ${out.label("Repository")} ${out.muted(untrustedFolderSkip)}`);
  }

  // Agent stderr and failure details go here, never to the room.
  console.log(`${out.label("Agent log")} ${out.muted(agentLogPath())}`);

  if (checks.some((check) => !check.ok)) process.exitCode = 1;
}

/** Hidden command for the VS Code extension: prints the detected sign-in as JSON. */
export async function agentLoginCommand(options: { agent?: string; agentExecutable?: string; acceptPlan?: boolean; claudeProjectSettings?: boolean }): Promise<void> {
  const provider = agentProvider(options.agent ?? "codex");
  if (options.acceptPlan) await rememberPlanConsent(provider);
  const login = await detectAgentLogin(provider, agentExecutable(provider, options.agentExecutable), process.env, undefined, loginFolder(options.claudeProjectSettings));
  const consent = login.kind === "plan" ? { consent: planConsentText(login) } : {};
  process.stdout.write(`${JSON.stringify({ ...login, consented: await hasPlanConsent(provider), ...consent })}\n`);
}
