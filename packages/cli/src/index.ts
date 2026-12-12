#!/usr/bin/env node
import { userInfo } from "node:os";
import { Command, InvalidArgumentError } from "commander";
import { type AgentPermissionMode, type GrantableCapability, type HostCommand, isApprovalDecision, parseAgentPermissionMode, parseApprovalRequestId, productVersion } from "@multicode/protocol";
import { relayDefaults } from "@multicode/protocol/limits";
import { workspaceActionSummary } from "@multicode/protocol/room-reducer";
import { parseSandboxDomain } from "@multicode/agent-adapters";
import { HostControlClient } from "@multicode/session-core";
import { runInteractiveCli } from "./tui/app.js";
import { agentLoginCommand, doctor } from "./doctor.js";
import { createRoom, endRoom, hostRoom } from "./host.js";
import { parseSlashCommand, pullRequestLines, usageLines } from "./host-commands.js";
import { joinRoom } from "./join.js";
import { err, out } from "./output.js";
import { defaultRelayUrl } from "./room-common.js";
import { cleanupRoomWorkspace, exportRoom, serveRelay } from "./session-commands.js";

const defaultName = (() => {
  try {
    return userInfo().username;
  } catch {
    return "participant";
  }
})();

/** Checks a mode flag while the command line is parsed, before anything starts. */
const agentModeArgument = (value: string): AgentPermissionMode => {
  try {
    return parseAgentPermissionMode(value);
  } catch (error) {
    throw new InvalidArgumentError((error as Error).message);
  }
};

/** Collects --claude-sandbox-allow-domain, checking each domain while the command line is parsed. */
const sandboxDomainArgument = (value: string, previous: string[] = []): string[] => {
  try {
    return [...previous, parseSandboxDomain(value)];
  } catch (error) {
    throw new InvalidArgumentError((error as Error).message);
  }
};

/** The agent and room options `room host` and `host` share. */
const hostOptions = (command: Command) => command
  .option("--agent <agent>", "agent adapter: codex (the default) or claude")
  .option("--agent-executable <path>", "override the selected agent executable")
  .option("--claude-auth <mode>", "Claude billing: api-key, subscription (your Claude.ai plan), or auto (pass the environment through); detected when omitted")
  .option("--agent-mode <mode>", "approval mode: ask, auto-edit, or plan; Codex also takes sandboxed, its default (Claude's is ask)", agentModeArgument)
  .option("--claude-mode <mode>", "same as --agent-mode, for Claude rooms", agentModeArgument)
  .option("--claude-project-settings", "load the repository's .claude/settings.json; its allow rules and hooks bypass room approvals")
  .option("--claude-sandbox", "run Claude's shell commands in Claude Code's sandbox, which cannot read MultiCode's data or your credentials and has no network")
  .option("--claude-sandbox-allow-domain <domain>", "with --claude-sandbox: let sandboxed commands reach this domain, such as registry.npmjs.org or *.example.com (repeatable)", sandboxDomainArgument)
  .option("--resume", "carry on the room this checkout paused, or continue its previous agent conversation in a new room")
  .option("--resume-room-only", "with --resume: start nothing unless there is a paused room to carry on")
  .option("--resume-claude", "same as --resume (older spelling)")
  .option("--prompt <prompt>", "queue an initial prompt")
  .option("--model <model>", "override the configured agent model")
  .option("--effort <effort>", "override the configured reasoning effort")
  .option("--name <name>", "host display name", defaultName)
  .option("--prompt-limit <count>", "prompts each participant may run; the host and reviewers are exempt")
  .option("--legacy-reviewer-invite", "make the older kind of reviewer invite, for reviewers whose MultiCode is 0.4.18 or older");

/** The options `room join` and `join` share. */
const joinCommand = (command: Command, relayHelp: string) => command
  .option("--name <name>", "participant display name", defaultName)
  .option("--relay <url>", relayHelp)
  .option("--viewer", "follow the agent without prompt permissions")
  .option("--bootstrap-only", "validate the room and hand the connection to another client")
  .option("--no-credit", "don't share your git name and email with the host for co-author credit")
  .action(joinRoom);

const program = new Command()
  .name("multicode")
  .description("Collaborate around a local coding-agent session")
  .version(productVersion);

program.command("doctor").description("Check local prerequisites")
  .option("--agent <agent>", "agent provider: codex or claude", "codex")
  .option("--agent-executable <path>", "override the selected agent executable")
  .option("--claude-auth <mode>", "Claude billing: api-key, subscription (your Claude.ai plan), or auto (pass the environment through); detected when omitted")
  .action(doctor);

program.command("agent-login", { hidden: true }).description("Report how the agent CLI is signed in, as JSON")
  .option("--agent <agent>", "agent provider: codex or claude", "codex")
  .option("--agent-executable <path>", "override the selected agent executable")
  .option("--accept-plan", "remember that the host agreed to share their Claude.ai or ChatGPT plan")
  .action(agentLoginCommand);

const room = program.command("room", { hidden: true }).description("Internal room commands");
room
  .command("create")
  .description("Create a local agent room in the current workspace")
  .option("--agent <agent>", "agent adapter", "codex")
  .option("--agent-executable <path>", "override the selected agent executable")
  .option("--claude-auth <mode>", "Claude billing: api-key, subscription (your Claude.ai plan), or auto (pass the environment through); detected when omitted")
  .option("--agent-mode <mode>", "approval mode: ask, auto-edit, or plan; Codex also takes sandboxed, its default (Claude's is ask)", agentModeArgument)
  .option("--claude-mode <mode>", "same as --agent-mode, for Claude rooms", agentModeArgument)
  .option("--claude-project-settings", "load the repository's .claude/settings.json; its allow rules and hooks bypass room approvals")
  .option("--claude-sandbox", "run Claude's shell commands in Claude Code's sandbox, which cannot read MultiCode's data or your credentials and has no network")
  .option("--claude-sandbox-allow-domain <domain>", "with --claude-sandbox: let sandboxed commands reach this domain, such as registry.npmjs.org or *.example.com (repeatable)", sandboxDomainArgument)
  .option("--resume", "continue the previous Claude or Codex conversation hosted from this workspace")
  .option("--resume-claude", "same as --resume (older spelling)")
  .option("--prompt <prompt>", "send an initial prompt")
  .option("--model <model>", "override the configured agent model")
  .option("--effort <effort>", "override the configured reasoning effort")
  .option("--dry-run", "validate the repository without starting an agent")
  .option("--include-sensitive", "explicitly include tracked credential-like files")
  .action(createRoom);

hostOptions(room
  .command("host")
  .description("Host an interactive room that other people can join"))
  .option("--listen <address>", "address to listen on", "127.0.0.1")
  .option("--port <port>", "port to listen on; use 0 for any free port", "7337")
  .option("--public-url <url>", "public ws:// or wss:// base URL for invitations")
  .option("--relay <url>", "central relay ws:// or wss:// URL")
  .option("--local", "host directly instead of using the central relay")
  .option("--include-sensitive", "explicitly include tracked credential-like files")
  .action(hostRoom);

joinCommand(room.command("join").description("Join a shared agent room using an invite URL").argument("<invite-or-code>", "room code or invite URL printed by the host"), "central relay URL (or set MULTICODE_RELAY_URL)");

hostOptions(program
  .command("host")
  .description(`Start a shared agent room through ${defaultRelayUrl}`))
  .option("--relay <url>", "override the central relay URL")
  .option("--viewer", "join without edit or prompt permissions")
  .option("--bootstrap-only", "prepare the room workspace and let another client own the live connection")
  .option("--include-sensitive", "explicitly include tracked credential-like files")
  .action((options) => hostRoom({ ...options, listen: "127.0.0.1", port: "7337" }));

joinCommand(program.command("join").description(`Join a shared room through ${defaultRelayUrl}`).argument("<full-token>", "complete room token printed by the host"), "override the central relay URL");

program
  .command("cleanup")
  .description("Remove a preserved participant room workspace")
  .argument("<room-id>", "room identifier printed when joining")
  .option("--force", "remove the room workspace even when it contains local changes")
  .action(cleanupRoomWorkspace);

/** The running room's control socket, for the subcommands that drive it. */
const control = (options: { session?: string }) => HostControlClient.forSession(options.session);
const workspaceAction = async (options: { session?: string }, action: Extract<HostCommand, { type: "workspace.action" }>["action"]) => { console.log(out.success(workspaceActionSummary(await control(options).request({ type: "workspace.action", action })))); };
program.command("status").description("Show a live room's daemon status").argument("[room-id]").action(async (session?: string) => {
  const status = await control({ ...(session ? { session } : {}) }).request({ type: "status" });
  console.log(`${out.label("Room")} ${out.value(status.roomId)} ${out.muted(status.mode)}`);
  console.log(`${out.label("Workspace")} ${status.workspacePath}`);
  console.log(`${out.label("Relay")} ${status.relayConnected === false ? err.error("reconnecting") : out.success("connected")}`);
  console.log(`${out.label("Participants")} ${status.participants.length || "none"}`);
  if (status.sessionGrants?.length) {
    console.log(`${out.label("Allowed for the session")} ${out.muted("(multicode revoke-grants to clear)")}`);
    for (const grant of status.sessionGrants) console.log(`  ${out.command(grant.command)}${grant.cwd ? out.muted(` in ${grant.cwd}`) : ""} ${out.muted(`by ${grant.actorName}`)}`);
  }
});
program.command("prompt").description("Submit a prompt through a live room daemon").argument("<text>").option("--session <room-id>").action(async (text: string, options: { session?: string }) => { await control(options).request({ type: "prompt", text }); console.log(out.success("Prompt queued")); });
program.command("mode").description("Change the host agent's approval mode").argument("<mode>", "ask, auto-edit, plan, or (Codex) sandboxed", agentModeArgument).option("--session <room-id>").action(async (mode: AgentPermissionMode, options: { session?: string }) => { const result = await control(options).request({ type: "mode", mode }); console.log(out.success(`${out.label("Agent mode")} ${out.value(result.mode)}`)); });
program.command("usage").description("Show what each person's prompts have used in a live room").option("--session <room-id>").option("--json", "print JSON").action(async (options: { session?: string; json?: boolean }) => {
  const report = await control(options).request({ type: "usage" });
  if (options.json) { console.log(JSON.stringify(report)); return; }
  for (const line of usageLines(report)) console.log(line);
});
program.command("limit").description("Limit how many prompts each participant may run (the host and reviewers are exempt)").argument("<count>", "a whole number, or off").option("--session <room-id>").action(async (count: string, options: { session?: string }) => {
  const report = await control(options).request({ type: "limit", limit: count });
  console.log(out.success(report.promptLimit ? `${out.label("Prompt limit")} ${out.value(String(report.promptLimit))} ${out.muted("per participant")}` : out.label("Prompt limit removed")));
});
program.command("pr").description("Open a draft pull request with the room's changes, crediting everyone who prompted").option("--title <title>", "pull request title (defaults to the first prompt)").option("--ready", "open it ready for review instead of as a draft").option("--json", "print JSON").option("--session <room-id>").action(async (options: { title?: string; ready?: boolean; json?: boolean; session?: string }) => {
  const result = await control(options).request({ type: "pr", ...(options.title ? { title: options.title } : {}), draft: !options.ready });
  if (options.json) { console.log(JSON.stringify(result)); return; }
  for (const line of pullRequestLines(result)) console.log(result.url ? out.success(line) : line);
});
program.command("end").description("End the room hosted from this checkout, whether it is running or paused").option("--session <room-id>").action(endRoom);
program.command("reviewer-invite").description("Print the running room's reviewer invite (it can approve commands)").option("--new", "replace it; people who joined with the old one stop being reviewers").option("--session <room-id>").action(async (options: { session?: string; new?: boolean }) => {
  const result = await control(options).request({ type: "reviewer-invite", rotate: Boolean(options.new) });
  if (options.new) console.log(out.warning("Replaced the reviewer invite. People who joined with the old one are no longer reviewers."));
  console.log(`${out.label("Reviewer invite")} ${out.muted("(can approve commands and undo turns; share it only with people you trust)")}\n  ${out.command(result.command)}`);
});
program.command("interrupt").description("Interrupt the active agent turn").option("--session <room-id>").action(async (options: { session?: string }) => { await control(options).request({ type: "interrupt" }); console.log(out.success("Interrupt requested")); });
program.command("undo").description("Undo the agent's most recent turn, restoring the files it changed").option("--turn <turn-id>", "Turn to undo (defaults to the most recent)").option("--session <room-id>").action(async (options: { turn?: string; session?: string }) => workspaceAction(options, { action: "undo-turn", ...(options.turn ? { turnId: options.turn } : {}) }));
program.command("revert").description("Discard all uncommitted changes to one file in the room workspace").argument("<path>", "Repository-relative file path").option("--session <room-id>").action(async (file: string, options: { session?: string }) => workspaceAction(options, { action: "revert-file", path: file }));
program.command("accept").description("Accept one changed file by staging it in the host's Git index").argument("<path>", "Repository-relative file path").option("--session <room-id>").action(async (file: string, options: { session?: string }) => workspaceAction(options, { action: "accept-file", path: file }));
program.command("approve").description("Resolve a pending agent approval on the host").argument("<request-id>").argument("<decision>", "accept, accept-session (allow this exact command for the session), decline, or cancel").option("--session <room-id>").action(async (requestId: string, decision: string, options: { session?: string }) => {
  const session = decision === "accept-session";
  const resolved = session ? "accept" : decision;
  if (!isApprovalDecision(resolved)) throw new Error("Approval decision must be accept, accept-session, decline, or cancel");
  await control(options).request({ type: "approval.resolve", requestId: parseApprovalRequestId(requestId), decision: resolved, ...(session ? { scope: "session" as const } : {}) });
  console.log(out.success(`${out.label("Approval resolved")} ${out.muted(`request ${requestId}: ${decision}`)}`));
});
program.command("revoke-grants").description("Drop every command allowed for the session").option("--session <room-id>").action(async (options: { session?: string }) => {
  const result = await control(options).request({ type: "revoke-grants" });
  console.log(result.revoked ? out.success(`${out.label("Session grants revoked")} ${out.muted(String(result.revoked))}`) : out.muted("There are no session grants to revoke."));
});
program.command("answer").description("Answer a pending structured agent question").argument("<request-id>").argument("<answers>", "JSON object keyed by question ID, or cancel").option("--session <room-id>").action(async (requestId: string, answers: string, options: { session?: string }) => {
  const parsed = parseSlashCommand(`/answer ${requestId} ${answers}`);
  if (!("command" in parsed)) throw new Error("error" in parsed ? parsed.error : "Answers must be a JSON object or cancel");
  await control(options).request(parsed.command);
  console.log(out.success(`${out.label("Input resolved")} ${out.muted(`request ${requestId}`)}`));
});
program.command("participants").description("List participants and capabilities").option("--session <room-id>").action(async (options: { session?: string }) => { const status = await control(options).request({ type: "status" }); for (const participant of status.participants) console.log(`${participant.id}\t${participant.name}\t${participant.capabilities.join(",")}`); });
for (const grant of [true, false]) program.command(grant ? "grant" : "revoke").description(`${grant ? "Grant" : "Revoke"} a participant capability`).argument("<participant>").argument("<capability>").option("--session <room-id>").action(async (query: string, capability: string, options: { session?: string }) => {
  if (!["viewer", "prompter", "reviewer"].includes(capability)) throw new Error("Invalid capability");
  const participant = await control(options).setRole(query, capability as GrantableCapability, grant);
  console.log(out.success(`${grant ? "Granted" : "Revoked"} ${capability} ${grant ? "to" : "from"} ${participant.name}`));
});
program.command("export").description("Export a preserved room as a patch, branch, or commit").argument("<room-id>").option("--format <format>", "patch, branch, or commit", "patch").option("--output <path>").option("--branch <name>").action(async (roomId: string, options: { format: string; output?: string; branch?: string }) => { if (!["patch", "branch", "commit"].includes(options.format)) throw new Error("Invalid export format"); await exportRoom(roomId, options as { format: "patch" | "branch" | "commit"; output?: string; branch?: string }); });
program.command("leave").description("Remove a preserved room workspace").argument("<room-id>").option("--force").action(cleanupRoomWorkspace);

const relay = program.command("relay", { hidden: true }).description("Run central relay infrastructure");
relay
  .command("serve")
  .description("Serve authenticated rooms for remote hosts and participants")
  .option("--host <address>", "address to listen on", process.env.MULTICODE_RELAY_HOST ?? "127.0.0.1")
  .option("--port <port>", "port to listen on", process.env.MULTICODE_RELAY_PORT ?? "7337")
  .option("--max-rooms <count>", "maximum concurrent rooms", process.env.MULTICODE_MAX_ROOMS ?? String(relayDefaults.maxRooms))
  .option("--rooms-per-ip <count>", "maximum active rooms per originating IP", process.env.MULTICODE_ROOMS_PER_IP ?? String(relayDefaults.maxRoomsPerIp))
  .option("--max-participants-per-room <count>", "maximum participants per room, not counting the host", process.env.MULTICODE_MAX_PARTICIPANTS_PER_ROOM ?? String(relayDefaults.maxParticipantsPerRoom))
  // No default: serveRelay resolves `flag ?? MULTICODE_TRUST_PROXY` so it can tell an explicit choice from none.
  .option("--trust-proxy <mode>", "how to find a client's address behind a proxy: none, cloudflare, legacy, or the number of proxies")
  .action(serveRelay);

const shouldLaunchInteractiveUi = process.argv.length === 2
  && process.env.MULTICODE_TUI_CHILD !== "1"
  && process.stdin.isTTY
  && process.stdout.isTTY;

const execution = shouldLaunchInteractiveUi
  ? runInteractiveCli({ entryPath: process.argv[1] as string, cwd: process.cwd(), name: defaultName })
  : program.parseAsync();

execution.catch((error: unknown) => {
  console.error(err.error(`${err.label("Error")} ${error instanceof Error ? error.message : String(error)}`));
  process.exitCode = 1;
});
