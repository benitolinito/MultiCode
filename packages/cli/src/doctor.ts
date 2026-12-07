import chalk from "chalk";
import { inspectRepository } from "@multicode/workspace";
import { claudeAuthMode, claudeEnvironment, readClaudeAuthStatus, resolveClaudeApiKeySource } from "./claude-auth.js";
import { agentExecutable, agentProvider, claudeAuthDetail } from "./agent.js";
import { out } from "./output.js";
import { execFileAsync } from "./room-common.js";

export async function versionOf(command: string, args: string[]): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, { encoding: "utf8" });
    return (stdout || stderr).trim().split("\n").at(-1) ?? null;
  } catch {
    return null;
  }
}

export async function doctor(options: { agent?: string; agentExecutable?: string; claudeAuth?: string } = {}): Promise<void> {
  const provider = agentProvider(options.agent ?? "codex");
  const executable = agentExecutable(provider, options.agentExecutable);
  const [gitVersion, agentVersion] = await Promise.all([
    versionOf("git", ["--version"]),
    versionOf(executable, ["--version"]),
  ]);

  const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split(".").map(Number);
  let claudeCheck: { name: string; ok: boolean; detail: string } | undefined;
  if (provider === "claude") {
    try {
      const mode = claudeAuthMode(options.claudeAuth);
      const environment = claudeEnvironment(mode, process.env);
      if (mode === "api-key") {
        const keySource = await resolveClaudeApiKeySource(executable, process.env);
        claudeCheck = { name: "Claude authentication", ok: true, detail: keySource === "environment" ? "Anthropic API key (ANTHROPIC_API_KEY)" : "Anthropic API key from the Claude CLI login" };
      } else {
        const status = await readClaudeAuthStatus(executable, environment);
        const wrongSource = mode === "subscription" && status.source === "api-key";
        claudeCheck = {
          name: "Claude authentication",
          ok: status.loggedIn && !wrongSource,
          detail: wrongSource ? "API key detected; subscription mode requires `claude auth login`" : claudeAuthDetail(status.source, status.subscriptionType),
        };
      }
    } catch (error) {
      claudeCheck = { name: "Claude authentication", ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  const checks = [
    { name: "Node.js", ok: nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 5), detail: process.version },
    { name: "Git", ok: Boolean(gitVersion), detail: gitVersion ?? "not found" },
    { name: `${provider === "claude" ? "Claude" : "Codex"} CLI`, ok: Boolean(agentVersion), detail: agentVersion ?? `not found (${executable})` },
    ...(claudeCheck ? [claudeCheck] : []),
  ];

  for (const check of checks) {
    const icon = check.ok ? chalk.green("✓") : chalk.red("✗");
    console.log(`${icon} ${out.label(check.name)} ${out.muted(check.detail)}`);
  }

  try {
    const repository = await inspectRepository(process.cwd());
    console.log(out.success(`${out.label("Repository")} ${out.value(repository.root)}`));
    console.log(`  ${out.muted("HEAD")} ${repository.head.slice(0, 12)}${repository.dirty ? out.muted(" (uncommitted changes excluded)") : ""}`);
  } catch (error) {
    console.log(`${chalk.red("✗")} ${out.label("Repository")} ${error instanceof Error ? error.message : String(error)}`);
  }

  if (checks.some((check) => !check.ok)) process.exitCode = 1;
}
