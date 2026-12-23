/**
 * The command-line options the hosting commands share, apart from index.ts
 * (which parses the command line as soon as it is imported) so tests can
 * parse them with a fresh Command.
 */
import { userInfo } from "node:os";
import { type Command, InvalidArgumentError } from "commander";
import { type AgentPermissionMode, parseAgentPermissionMode, parseSpendLimit } from "@multicode/protocol";
import { parseMcpServerName, parseProjectCommandName, parseSandboxDomain } from "@multicode/agent-adapters";

export const defaultName = (() => {
  try {
    return userInfo().username;
  } catch {
    return "participant";
  }
})();

/** Checks a mode flag while the command line is parsed, before anything starts. */
export const agentModeArgument = (value: string): AgentPermissionMode => {
  try {
    return parseAgentPermissionMode(value);
  } catch (error) {
    throw new InvalidArgumentError((error as Error).message);
  }
};

/** Collects --claude-sandbox-allow-domain, checking each domain while the command line is parsed. */
export const sandboxDomainArgument = (value: string, previous: string[] = []): string[] => {
  try {
    return [...previous, parseSandboxDomain(value)];
  } catch (error) {
    throw new InvalidArgumentError((error as Error).message);
  }
};

/** Checks --spend-limit while the command line is parsed; the room reads it again with parseSpendLimit. */
export const spendLimitArgument = (value: string): string => {
  try {
    parseSpendLimit(value);
    return value;
  } catch (error) {
    throw new InvalidArgumentError((error as Error).message);
  }
};

/** Collects --mcp-server, checking each name while the command line is parsed. */
export const mcpServerArgument = (value: string, previous: string[] = []): string[] => {
  try {
    return [...previous, parseMcpServerName(value)];
  } catch (error) {
    throw new InvalidArgumentError((error as Error).message);
  }
};

/** Collects --claude-command, checking each name while the command line is parsed. */
export const claudeCommandArgument = (value: string, previous: string[] = []): string[] => {
  try {
    return [...previous, parseProjectCommandName(value)];
  } catch (error) {
    throw new InvalidArgumentError((error as Error).message);
  }
};

/**
 * The agent and room options `room host` and `host` share.
 *
 * --claude-sandbox and --no-claude-sandbox are both declared, so Commander
 * leaves `claudeSandbox` undefined when neither is given: a resumed room, or
 * a conversation --resume continues in a new room, then keeps the sandbox it
 * was started with, and only --no-claude-sandbox turns it off.
 */
export const hostOptions = (command: Command) => command
  .option("--agent <agent>", "agent: codex or claude (default: the one installed, Codex if both are)")
  .option("--agent-executable <path>", "override the selected agent executable")
  .option("--claude-auth <mode>", "Claude billing: api-key, subscription (your Claude.ai plan), or auto (pass the environment through); detected when omitted")
  .option("--agent-mode <mode>", "approval mode: ask, auto-edit, or plan; Codex also takes sandboxed, its default (Claude's is ask)", agentModeArgument)
  .option("--claude-mode <mode>", "same as --agent-mode, for Claude rooms", agentModeArgument)
  .option("--claude-project-settings", "load the repository's .claude/settings.json; its allow rules and hooks bypass room approvals")
  .option("--claude-sandbox", "run Claude's shell commands in Claude Code's sandbox, which cannot read MultiCode's data or your credentials and has no network; --resume keeps it")
  .option("--no-claude-sandbox", "with --resume: turn off the Claude sandbox the paused room or continued conversation was started with")
  .option("--claude-sandbox-allow-domain <domain>", "with --claude-sandbox: let sandboxed commands reach this domain, such as registry.npmjs.org or *.example.com (repeatable)", sandboxDomainArgument)
  .option("--mcp-server <name>", "let the room use this MCP server from your Claude Code or Codex configuration (`claude mcp add`, `codex mcp add`); everyone sees its name and every call asks the room (repeatable)", mcpServerArgument)
  .option("--claude-command <name>", "let a Claude room run this project command or skill (.claude/commands/<name>.md or .claude/skills/<name>/SKILL.md) as /<name>; everyone sees its name (repeatable)", claudeCommandArgument)
  .option("--resume", "carry on the room this checkout paused, or continue its previous agent conversation in a new room")
  .option("--resume-room-only", "with --resume: start nothing unless there is a paused room to carry on")
  .option("--resume-claude", "same as --resume (older spelling)")
  .option("--resume-conversation <id>", "continue this earlier agent conversation from this workspace in a new room; `multicode conversations` lists them")
  .option("--prompt <prompt>", "queue an initial prompt")
  .option("--model <model>", "override the configured agent model")
  .option("--effort <effort>", "override the configured reasoning effort")
  .option("--name <name>", "host display name", defaultName)
  .option("--prompt-limit <count>", "prompts each participant may run; the host and reviewers are exempt")
  .option("--spend-limit <usd>", "pause the queue once the agent's cost estimate for the room reaches this many US dollars, such as 5; on a plan it is the API-equivalent price", spendLimitArgument)
  .option("--legacy-reviewer-invite", "make the older kind of reviewer invite, for reviewers whose MultiCode is 0.4.18 or older");
