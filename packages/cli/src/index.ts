#!/usr/bin/env node
import path from "node:path";
import { Command } from "commander";
import { type AgentPermissionMode, formatSpendLimit, type GrantableCapability, type HostCommand, isApprovalDecision, joinInviteEnv, parseApprovalRequestId, productVersion, sessionErrorMaxLength, shortParticipantId } from "@multicode/protocol";
import { emitSessionStatus } from "./ui-events.js";
import { relayDefaults } from "@multicode/protocol/limits";
import { leaveWorkspaceOutOfPath } from "@multicode/protocol/search-path";
import { skipCurrentDirectoryForPrograms } from "@multicode/protocol/windows-command";
import { workspaceActionSummary } from "@multicode/protocol/room-reducer";
import { HostControlClient } from "@multicode/session-core";
import { agentLoginCommand, doctor } from "./doctor.js";
import { createRoom, endRoom, hostRoom } from "./host.js";
import { handoffConversationChoice, newcomersText, offeredTo, parseSlashCommand, pullRequestLines, pullRequestPreviewText, reviewerInviteLines, shareExportLines, usageLines } from "./host-commands.js";
import { agentModeArgument, defaultName, hostOptions, sandboxDomainArgument } from "./host-options.js";
import { joinRoom } from "./join.js";
import { receiveHandoff } from "./receive-handoff.js";
import { err, out } from "./output.js";
import { defaultRelayUrl } from "./room-common.js";
import { defaultShareDirectory } from "./room/share-html.js";
import { cleanupRoomWorkspace, exportRoom, listConversations, serveRelay } from "./session-commands.js";
import { guardConsole } from "./terminal-output.js";
import { sanitizeTerminalText } from "./terminal-text.js";

// Before anything is printed: names and messages from a repository, an agent or another person never reach the terminal raw.
guardConsole();

// Before anything is spawned: on Windows, a program named without a path (git, gh, node, an agent) is otherwise looked
// for first in the folder it runs in, which is the room's workspace or a mirror another person's host writes.
skipCurrentDirectoryForPrograms();
// And everywhere, in folders of this checkout that npx, an npm script or the shell put on PATH: whoever may prompt can
// have programs written there. The agent, its commands and MCP servers, git and the terminal UI's room get this PATH.
leaveWorkspaceOutOfPath();

const program = new Command()
  .name("multicode")
  .description("Collaborate around a local coding-agent session")
  .version(productVersion);

program.command("doctor").description("Check local prerequisites")
  .option("--agent <agent>", "agent provider: codex or claude (default: the one installed, Codex if both are)")
  .option("--agent-executable <path>", "override the selected agent executable")
  .option("--claude-auth <mode>", "Claude billing: api-key, subscription (your Claude.ai plan), or auto (pass the environment through); detected when omitted")
  .option("--no-repository", "for a folder you do not trust: skip the repository and Codex sandbox checks, which read the current folder, and run the other checks from the home directory")
  .action(doctor);

program.command("agent-login", { hidden: true }).description("Report how the agent CLI is signed in, as JSON")
  .option("--agent <agent>", "agent provider: codex or claude", "codex")
  .option("--agent-executable <path>", "override the selected agent executable")
  .option("--accept-plan", "remember that the host agreed to share their Claude.ai or ChatGPT plan")
  .option("--claude-project-settings", "the room will load the repository's .claude/settings.json, so ask with it")
  .action(agentLoginCommand);

// What Codex runs for an MCP server a Codex room shares (mcpServerCommand): the server, with its resources hidden.
program.command("mcp-filter", { hidden: true }).description("Run an MCP server for a Codex room, hiding its resources")
  .argument("<command>").argument("[args...]").helpOption(false)
  .action(async (command: string, args: string[]) => {
    const { runMcpResourceFilter } = await import("@multicode/agent-adapters");
    runMcpResourceFilter(command, args);
  });
// And what Claude Code runs for one a Claude room shares: the server, outside the workspace.
program.command("mcp-start", { hidden: true }).description("Run an MCP server for a Claude room in the home folder")
  .argument("<command>").argument("[args...]").helpOption(false)
  .action(async (command: string, args: string[]) => {
    const { runMcpServer } = await import("@multicode/agent-adapters");
    runMcpServer(command, args);
  });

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
  .option("--resume-conversation <id>", "continue this earlier agent conversation from this workspace; `multicode conversations` lists them")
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

hostOptions(program
  .command("host")
  .description(`Start a shared agent room through ${defaultRelayUrl}`))
  .option("--relay <url>", "override the central relay URL")
  .option("--include-sensitive", "explicitly include tracked credential-like files")
  .action((options) => hostRoom({ ...options, listen: "127.0.0.1", port: "7337" }));

program
  .command("join")
  .description(`Join a shared room through ${defaultRelayUrl}`)
  .argument("[invite]", `room token or invite link from the host; leave it out to paste it (or the whole invite message) at a hidden prompt (a program starting join can set ${joinInviteEnv} instead)`)
  .option("--name <name>", "participant display name", defaultName)
  .option("--relay <url>", "override the central relay URL")
  .option("--viewer", "follow the agent without prompt permissions")
  .option("--bootstrap-only", "validate the room and hand the connection to another client")
  .option("--no-credit", "don't share your git name and email with the host for co-author credit")
  .action(joinRoom);

program
  .command("receive-handoff", { hidden: true })
  // A CLI that can't refuses the flag, and so ends before anything is answered.
  .option("--host-identity", "the room's host proves itself to the people in it, so this CLI must too")
  .description("Take over a room offered to a client that holds the room connection itself (the VS Code extension), in the current checkout; JSON lines on stdin and stdout")
  .action((options: { hostIdentity?: boolean }) => receiveHandoff({ input: process.stdin, output: (line) => process.stdout.write(`${JSON.stringify(line)}\n`), cwd: process.cwd(), signed: options.hostIdentity === true }));

program
  .command("cleanup")
  .description("Remove a preserved participant room workspace")
  .argument("<room-id>", "room identifier printed when joining")
  .option("--force", "remove the room workspace even when it contains local changes")
  .action(cleanupRoomWorkspace);

/** The running room's control socket, for the subcommands that drive it. */
const control = (options: { session?: string }) => HostControlClient.forSession(options.session);
/** `--output`: an absolute path, or a bare file name under ~/.multicode/shares/, so a share never lands in the checkout by accident. */
function shareOutputPath(output: string): string {
  if (path.isAbsolute(output)) return output;
  if (path.basename(output) !== output || output === "." || output === "..") throw new Error("--output takes an absolute path, or a bare file name for ~/.multicode/shares/.");
  return path.join(defaultShareDirectory(), output);
}
const workspaceAction = async (options: { session?: string }, action: Extract<HostCommand, { type: "workspace.action" }>["action"]) => { console.log(out.success(workspaceActionSummary(await control(options).request({ type: "workspace.action", action })))); };
// `[room-id]` predates `--session`, which every other control command takes; both still work.
program.command("conversations").description("List the agent conversations hosted from this workspace, to continue one with --resume-conversation").option("--agent <agent>", "only this agent's: claude or codex").option("--json", "print JSON").action(listConversations);
program.command("status").description("Show a live room's daemon status").argument("[room-id]").option("--session <room-id>").action(async (positional: string | undefined, options: { session?: string }) => {
  const session = options.session ?? positional;
  const status = await control({ ...(session ? { session } : {}) }).request({ type: "status" });
  console.log(`${out.label("Room")} ${out.value(status.roomId)} ${out.muted(status.mode)}`);
  console.log(`${out.label("Workspace")} ${status.workspacePath}`);
  console.log(`${out.label("Relay")} ${status.relayConnected === false ? err.error("reconnecting") : out.success("connected")}`);
  console.log(`${out.label("Participants")} ${status.participants.length || "none"}`);
  if (status.sessionGrants?.length) {
    console.log(`${out.label("Allowed for the session")} ${out.muted("(multicode revoke-grants to clear)")}`);
    for (const grant of status.sessionGrants) console.log(`  ${out.command(sanitizeTerminalText(grant.command))}${grant.cwd ? out.muted(` in ${sanitizeTerminalText(grant.cwd)}`) : ""} ${out.muted(`by ${sanitizeTerminalText(grant.actorName)}`)}`);
  }
});
program.command("prompt").description("Submit a prompt through a live room daemon").argument("<text>").option("--session <room-id>").action(async (text: string, options: { session?: string }) => { await control(options).request({ type: "prompt", text }); console.log(out.success("Prompt queued")); });
program.command("mode").description("Change the host agent's approval mode").argument("<mode>", "ask, auto-edit, plan, or (Codex) sandboxed", agentModeArgument).option("--session <room-id>").action(async (mode: AgentPermissionMode, options: { session?: string }) => { const result = await control(options).request({ type: "mode", mode }); console.log(out.success(`${out.label("Agent mode")} ${out.value(result.mode)}`)); });
program.command("usage").description("Show what each person's prompts have used in a live room").option("--session <room-id>").option("--json", "print JSON").action(async (options: { session?: string; json?: boolean }) => {
  const client = control(options), report = await client.request({ type: "usage" });
  if (options.json) { console.log(JSON.stringify(report)); return; }
  for (const line of usageLines(report, (await client.request({ type: "status" })).participants)) console.log(line);
});
program.command("limit").description("Limit how many prompts each participant may run (the host and reviewers are exempt)").argument("<count>", "a whole number, or off").option("--session <room-id>").action(async (count: string, options: { session?: string }) => {
  const report = await control(options).request({ type: "limit", limit: count });
  console.log(out.success(report.promptLimit ? `${out.label("Prompt limit")} ${out.value(String(report.promptLimit))} ${out.muted("per participant")}` : out.label("Prompt limit removed")));
});
program.command("spend").description("Pause the queue once the agent's cost estimate for the room reaches an amount in US dollars").argument("<usd>", "an amount such as 5 or 2.50, or off").option("--session <room-id>").action(async (usd: string, options: { session?: string }) => {
  const report = await control(options).request({ type: "spend-limit", limit: usd });
  console.log(out.success(report.spendLimitUsd ? `${out.label("Spending cap")} ${out.value(formatSpendLimit(report.spendLimitUsd))} ${out.muted("for the room")}` : out.label("Spending cap removed")));
});
program.command("pr").description("Push the room’s changes and open a pull request with prompts and contributor credits")
  .option("--title <title>", "pull request title (defaults to the first prompt)")
  .option("--preview", "show the proposed pull request and commit message without pushing")
  .option("--no-credit-multicode", "leave out the line saying the pull request was created with MultiCode")
  .option("--credit-multicode", "include that line (the default)")
  .option("--ready", "open it ready for review instead of as a draft")
  .option("--json", "print JSON").option("--session <room-id>")
  .action(async (options: { title?: string; preview?: boolean; creditMulticode?: boolean; ready?: boolean; json?: boolean; session?: string }) => {
    const fields = { ...(options.title ? { title: options.title } : {}), ...(options.creditMulticode === false ? { creditMultiCode: false } : {}) };
    if (options.preview) {
      const preview = await control(options).request({ type: "pr-preview", ...fields });
      console.log(options.json ? JSON.stringify(preview) : pullRequestPreviewText(preview));
      return;
    }
    const result = await control(options).request({ type: "pr", ...fields, draft: !options.ready });
    if (options.json) { console.log(JSON.stringify(result)); return; }
    for (const line of pullRequestLines(result)) console.log(result.url ? out.success(line) : line);
  });
program.command("end").description("End the room hosted from this checkout, whether it is running or paused").option("--session <room-id>").action(endRoom);
program.command("viewer-invite").description("Create a one-hour read-only guest link for new room messages. Replaces the previous link.")
  .option("--patches", "also share upcoming workspace diffs, which may contain private code")
  .option("--stop", "revoke the link for all browser guests")
  .option("--session <room-id>")
  .action(async (options: { session?: string; patches?: boolean; stop?: boolean }) => {
    const result = await control(options).request({ type: "viewer-invite", action: options.stop ? "stop" : options.patches ? "share-patches" : "share" });
    if (!result.url) { console.log("Browser sharing stopped."); return; }
    console.error("Anyone with this link can read new messages" + (options.patches ? " and workspace diffs" : "") + " for one hour. Run multicode viewer-invite --stop to revoke it.");
    console.log(result.url);
  });
program.command("share").description("Save the room's conversation as a read-only HTML file, with reasoning and command output left out and secrets redacted")
  .option("--output <file>", "where to write it: an absolute path ending in .html, or a bare file name for ~/.multicode/shares/; by default a new file there")
  .option("--patches", "also include the latest workspace diff, which may contain private code")
  .option("--anonymize", "replace people's names with Host, Participant 1, Participant 2…")
  .option("--session <room-id>")
  .action(async (options: { output?: string; patches?: boolean; anonymize?: boolean; session?: string }) => {
    const result = await control(options).request({
      type: "share.export",
      ...(options.output ? { path: shareOutputPath(options.output) } : {}),
      ...(options.patches ? { patches: true } : {}),
      ...(options.anonymize ? { anonymize: true } : {}),
    });
    const [saved, ...notes] = shareExportLines(result);
    console.error(out.success(saved as string));
    for (const note of notes) console.error(err.warning(note));
    console.log(result.path);
  });
program.command("reviewer-invite").description("Print the running room's reviewer invite (it can approve commands)").option("--new", "replace it; people who joined with the old one stop being reviewers").option("--session <room-id>").action(async (options: { session?: string; new?: boolean }) => {
  const result = await control(options).request({ type: "reviewer-invite", rotate: Boolean(options.new) });
  if (options.new) console.log(out.warning("Replaced the reviewer invite. People who joined with the old one are no longer reviewers."));
  console.log(`${out.label("Reviewer invite")} ${out.muted("(can approve commands and undo turns; share it only with people you trust)")}`);
  for (const line of reviewerInviteLines(result)) console.log(`  ${line}`);
});
program.command("interrupt").description("Interrupt the active agent turn").option("--session <room-id>").action(async (options: { session?: string }) => { await control(options).request({ type: "interrupt" }); console.log(out.success("Interrupt requested")); });
program.command("undo").description("Undo the agent's most recent turn, restoring the files it changed").option("--turn <turn-id>", "Turn to undo (defaults to the most recent)").option("--session <room-id>").action(async (options: { turn?: string; session?: string }) => workspaceAction(options, { action: "undo-turn", ...(options.turn ? { turnId: options.turn } : {}) }));
program.command("revert").description("Discard all uncommitted changes to one file in the room workspace").argument("<path>", "Repository-relative file path").option("--session <room-id>").action(async (file: string, options: { session?: string }) => workspaceAction(options, { action: "revert-file", path: file }));
program.command("accept").description("Accept one changed file by staging it in the host's Git index").argument("<path>", "Repository-relative file path").option("--session <room-id>").action(async (file: string, options: { session?: string }) => workspaceAction(options, { action: "accept-file", path: file }));
program.command("approve").description("Resolve a pending agent approval on the host").argument("<request-id>").argument("<decision>", "accept, accept-session (allow this exact command for the session), decline, or cancel").option("--partial", "allow a request even though part of it can't be shown, or it holds hidden characters").option("--session <room-id>").action(async (requestId: string, decision: string, options: { partial?: true; session?: string }) => {
  const session = decision === "accept-session";
  const resolved = session ? "accept" : decision;
  if (!isApprovalDecision(resolved)) throw new Error("Approval decision must be accept, accept-session, decline, or cancel");
  await control(options).request({ type: "approval.resolve", requestId: parseApprovalRequestId(requestId), decision: resolved, ...(session ? { scope: "session" as const } : {}), ...(options.partial && resolved === "accept" ? { acknowledgeTruncated: true as const } : {}) });
  console.log(out.success(`${out.label("Approval resolved")} ${out.muted(`request ${requestId}: ${decision}`)}`));
});
program.command("revoke-grants").description("Drop every command allowed for the session").option("--session <room-id>").action(async (options: { session?: string }) => {
  const result = await control(options).request({ type: "revoke-grants" });
  console.log(result.revoked ? out.success(`${out.label("Session grants revoked")} ${out.muted(String(result.revoked))}`) : out.muted("There are no session grants to revoke."));
});
program.command("resume-queue").description("Start queued prompts again after the queue paused for the agent's usage limit").option("--session <room-id>").action(async (options: { session?: string }) => {
  const result = await control(options).request({ type: "resume-queue" });
  console.log(result.resumed ? out.success("Queue resumed") : out.muted(result.reason ?? "The queue isn't paused."));
});
program.command("allow-newcomers").description("Let newcomers prompt again after you took someone's prompter role away").option("--session <room-id>").action(async (options: { session?: string }) => {
  console.log(newcomersText(await control(options).request({ type: "allow-newcomers" })));
});
program.command("handoff").description("Hand the room to a participant, who hosts it from their machine and agent account from then on")
  .argument("[participant]", "the participant's id, or its first eight characters (from multicode participants)")
  .option("--conversation <choice>", "full or summary: what the new host's agent gets (required; there is no default)")
  .option("--cancel", "stop the handoff under way, until the new host has the room")
  .option("--session <room-id>")
  .action(async (participant: string | undefined, options: { conversation?: string; cancel?: boolean; session?: string }) => {
    if (options.cancel) {
      const result = await control(options).request({ type: "transfer-cancel" });
      console.log(result.cancelled ? out.success("Handoff cancelled") : out.muted("No handoff to cancel (or the new host already has the room)."));
      return;
    }
    if (!participant) throw new Error("Say whom to hand the room to by id, from multicode participants: multicode handoff <id> --conversation full|summary");
    if (options.conversation !== "full" && options.conversation !== "summary") throw new Error(`Pass --conversation full or --conversation summary. ${handoffConversationChoice}`);
    const result = await control(options).request({ type: "transfer", participant, conversation: options.conversation === "full" ? "transcript" : "summary" });
    console.log(out.success(`${out.label("Offered the room to")} ${out.value(sanitizeTerminalText(offeredTo(result)))}`));
    console.log(out.muted("They accept or decline in their terminal; the room says how it goes. multicode handoff --cancel stops it until they have the room."));
  });
program.command("answer").description("Answer a pending structured agent question").argument("<request-id>").argument("<answers>", "JSON object keyed by question ID, or cancel").option("--session <room-id>").action(async (requestId: string, answers: string, options: { session?: string }) => {
  const parsed = parseSlashCommand(`/answer ${requestId} ${answers}`);
  if (!("command" in parsed)) throw new Error("error" in parsed ? parsed.error : "Answers must be a JSON object or cancel");
  await control(options).request(parsed.command);
  console.log(out.success(`${out.label("Input resolved")} ${out.muted(`request ${requestId}`)}`));
});
program.command("participants").description("List participants and capabilities").option("--session <room-id>").action(async (options: { session?: string }) => { const { participants, away = [] } = await control(options).request({ type: "status" }); for (const [people, note] of [[participants, ""], [away, "\taway"]] as const) for (const { id, name, capabilities } of people) console.log(`${id}\t${sanitizeTerminalText(name)}\t${capabilities.join(",")}${note}`); });
for (const grant of [true, false]) program.command(grant ? "grant" : "revoke").description(`${grant ? "Grant" : "Revoke"} a participant capability`).argument("<participant>", `participant ID, or its first characters, from multicode participants${grant ? "" : " (or a name only one person uses)"}`).argument("<capability>").option("--session <room-id>").action(async (query: string, capability: string, options: { session?: string }) => {
  if (!["viewer", "prompter", "reviewer"].includes(capability)) throw new Error("Invalid capability");
  const { participant, warning } = await control(options).setRole(query, capability as GrantableCapability, grant);
  console.log(out.success(`${grant ? "Granted" : "Revoked"} ${capability} ${grant ? "to" : "from"} ${sanitizeTerminalText(participant.name)} (${shortParticipantId(participant.id)})`));
  // The warning names the participant, whose name comes from them.
  if (warning) console.error(err.warning(sanitizeTerminalText(warning)));
});
program.command("export").description("Export a preserved room as a patch, branch, or commit").argument("<room-id>").option("--format <format>", "patch, branch, or commit", "patch").option("--output <path>").option("--branch <name>").action(async (roomId: string, options: { format: string; output?: string; branch?: string }) => { if (!["patch", "branch", "commit"].includes(options.format)) throw new Error("Invalid export format"); await exportRoom(roomId, options as { format: "patch" | "branch" | "commit"; output?: string; branch?: string }); });
program.command("leave").description("Remove a preserved room workspace").argument("<room-id>").option("--force").action(cleanupRoomWorkspace);

const relay = program.command("relay", { hidden: true }).description("Run central relay infrastructure");
relay
  .command("serve")
  .description("Serve authenticated rooms for remote hosts and participants")
  .option("--viewer-dir <directory>", "serve the read-only browser app from the website/watch directory")
  .option("--host <address>", "address to listen on", process.env.MULTICODE_RELAY_HOST ?? "127.0.0.1")
  .option("--port <port>", "port to listen on", process.env.MULTICODE_RELAY_PORT ?? "7337")
  .option("--max-rooms <count>", "maximum concurrent rooms", process.env.MULTICODE_MAX_ROOMS ?? String(relayDefaults.maxRooms))
  .option("--rooms-per-ip <count>", "maximum active rooms per originating IP", process.env.MULTICODE_ROOMS_PER_IP ?? String(relayDefaults.maxRoomsPerIp))
  .option("--max-participants-per-room <count>", "maximum participants per room, not counting the host", process.env.MULTICODE_MAX_PARTICIPANTS_PER_ROOM ?? String(relayDefaults.maxParticipantsPerRoom))
  // No default: serveRelay resolves `flag ?? MULTICODE_TRUST_PROXY` so it can tell an explicit choice from none.
  .option("--trust-proxy <mode>", "how to find a client's address behind a proxy: none (the default), cloudflare, legacy, or the number of proxies")
  .action(serveRelay);

const shouldLaunchInteractiveUi = process.argv.length === 2
  && process.env.MULTICODE_TUI_CHILD !== "1"
  && process.stdin.isTTY
  && process.stdout.isTTY;

// The TUI (Ink, React) is loaded only when it runs: importing it is most of a cold start, which every
// scripted `multicode` command (the extension's approve/host/join, the tests' spawns) would pay.
const execution = shouldLaunchInteractiveUi
  ? import("./tui/app.js").then(({ runInteractiveCli }) => runInteractiveCli({ entryPath: process.argv[1] as string, cwd: process.cwd(), name: defaultName }))
  : program.parseAsync();

execution.catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  // It may repeat what a file or another program said.
  console.error(err.error(`${err.label("Error")} ${sanitizeTerminalText(message)}`));
  // For the program that started this one (VS Code), which shows it instead of "ended unexpectedly".
  if (message.trim()) emitSessionStatus({ kind: "error", message: message.trim().slice(0, sessionErrorMaxLength) });
  process.exitCode = 1;
});
