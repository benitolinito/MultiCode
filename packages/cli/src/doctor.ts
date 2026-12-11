import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import chalk from "chalk";
import { CodexAppServerAdapter } from "@multicode/agent-adapters";
import { productVersion } from "@multicode/protocol";
import { git, inspectRepository } from "@multicode/workspace";
import { detectAgentLogin, hasPlanConsent, planConsentText, rememberPlanConsent } from "./agent-login.js";
import { claudeEnvironment, explicitClaudeAuthMode, readClaudeAuthStatus, resolveClaudeApiKeySource } from "./claude-auth.js";
import { agentExecutable, agentPolicyOptions, agentProvider, claudeAuthDetail } from "./agent.js";
import { agentLogPath } from "./agent-log.js";
import { out } from "./output.js";

const execFileAsync = promisify(execFile);

export async function versionOf(command: string, args: string[]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, { encoding: "utf8" });
    return (stdout || stderr).trim().split("\n").at(-1) ?? null;
  } catch {
    return null;
  }
}

/**
 * The first doctor line. A source checkout reports the same version for every
 * commit after a release, so it adds the short commit when git can find one.
 */
export async function productVersionLine(moduleUrl: string = import.meta.url): Promise<string> {
  if (moduleUrl.endsWith("multicode-cli.mjs")) return `MultiCode ${productVersion} (bundled with the VS Code extension)`;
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
  ];
  return { name: "Git", ok: true, ...(gaps.length ? { warn: true } : {}), detail: gaps.length ? `${version} · ${gaps.join("; ")}` : version };
}

interface DoctorCheck {
  name: string;
  ok: boolean;
  /** Works, but less safely than it could: shown with a warning sign, and doctor still passes. */
  warn?: boolean;
  detail: string;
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
    if (status.cause === "unsupported" || status.cause === "rejected") return { name, ok: true, warn: true, detail: `not available (${version}); update Codex to restore the read sandbox` };
    return { name, ok: true, warn: true, detail: `partial (${status.reason ?? status.cause ?? "unknown"})` };
  } catch (error) {
    return { name, ok: true, warn: true, detail: `could not be checked: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}` };
  }
}

export async function doctor(options: { agent?: string; agentExecutable?: string; claudeAuth?: string } = {}): Promise<void> {
  const provider = agentProvider(options.agent ?? "codex");
  const executable = agentExecutable(provider, options.agentExecutable);
  const [versionLine, gitVersion, agentVersion] = await Promise.all([
    productVersionLine(),
    versionOf("git", ["--version"]),
    versionOf(executable, ["--version"]),
  ]);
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

  const sandboxCheck = provider === "codex" && agentVersion ? await codexSandboxCheck(executable, agentVersion) : undefined;

  const checks: DoctorCheck[] = [
    { name: "Node.js", ok: nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 5), detail: process.version },
    gitVersionCheck(gitVersion),
    { name: `${provider === "claude" ? "Claude" : "Codex"} CLI`, ok: Boolean(agentVersion), detail: agentVersion ?? `not found (${executable})` },
    ...(loginCheck ? [loginCheck] : []),
    ...(sandboxCheck ? [sandboxCheck] : []),
  ];

  for (const check of checks) {
    const icon = !check.ok ? chalk.red("✗") : check.warn ? chalk.yellow("!") : chalk.green("✓");
    console.log(`${icon} ${out.label(check.name)} ${out.muted(check.detail)}`);
  }

  try {
    const repository = await inspectRepository(process.cwd());
    console.log(out.success(`${out.label("Repository")} ${out.value(repository.root)}`));
    console.log(`  ${out.muted("HEAD")} ${repository.head.slice(0, 12)}${repository.dirty ? out.muted(" (uncommitted changes excluded)") : ""}`);
  } catch (error) {
    console.log(`${chalk.red("✗")} ${out.label("Repository")} ${error instanceof Error ? error.message : String(error)}`);
  }

  // Agent stderr and failure details go here, never to the room.
  console.log(`${out.label("Agent log")} ${out.muted(agentLogPath())}`);

  if (checks.some((check) => !check.ok)) process.exitCode = 1;
}

/** Hidden command for the VS Code extension: prints the detected sign-in as JSON. */
export async function agentLoginCommand(options: { agent?: string; agentExecutable?: string; acceptPlan?: boolean }): Promise<void> {
  const provider = agentProvider(options.agent ?? "codex");
  if (options.acceptPlan) await rememberPlanConsent(provider);
  const login = await detectAgentLogin(provider, agentExecutable(provider, options.agentExecutable));
  const consent = login.kind === "plan" ? { consent: planConsentText(login) } : {};
  process.stdout.write(`${JSON.stringify({ ...login, consented: await hasPlanConsent(provider), ...consent })}\n`);
}
