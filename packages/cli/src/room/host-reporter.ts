import chalk from "chalk";
import { canonicalRoomCode, describeAgentPolicy, sessionStatusFdEnv, type AgentConfig, type AgentEvent, type RoomServerMessage, type SessionStatusEvent } from "@multicode/protocol";
import { err, out, printAgentEvent, printRoomMessage, printingAsHost } from "../output.js";
import { joinInstructionText, type JoinInstructions } from "../room-common.js";
import { sanitizeTerminalText } from "../terminal-text.js";
import { emitSessionStatus, emitUiEvent, uiEventsEnabled, type ConnectionState } from "../ui-events.js";

/**
 * Prints the statement of what the agent may do without approval, which the
 * room also shows, and its warnings. Hosts whose adapter predates the
 * statement print nothing.
 */
export function printPolicyStatement(config: AgentConfig, log: (line: string) => void = console.log, warn: (line: string) => void = console.error): void {
  if (!config.policy) return;
  log(`\n${out.label("What the agent may do")}`);
  for (const line of describeAgentPolicy(config.policy, config.displayName)) log(`  ${out.muted(line)}`);
  for (const warning of config.policy.warnings ?? []) warn(err.warning(warning));
}

function printJoinInstructions(join: JoinInstructions): void {
  for (const line of joinInstructionText(join)) console.log(`  ${line}`);
}

/** Where a hosted room's output goes. Tests pass a quiet one. */
export interface HostReporter {
  /** Progress a terminal shows; a UI (`--ui-events`) has its own view of it. */
  info(line: string): void;
  warn(message: string): void;
  error(message: string): void;
  /** For the status fd (VS Code). */
  status(event: SessionStatusEvent): void;
  /** For the terminal UI's status line. */
  connection(state: ConnectionState): void;
  agentEvent(event: AgentEvent): void;
  roomEvent(message: RoomServerMessage): void;
  ready(details: Parameters<typeof reportReady>[0]): void;
}

/** The reporter for this process: the terminal's, or under `--ui-events` the UI's events (see `reportReady`). */
export const hostReporter: HostReporter = {
  info: (line) => { if (!uiEventsEnabled()) console.log(line); },
  // Warnings and errors can name participants, whose names come from other people.
  warn: (message) => console.error(err.warning(sanitizeTerminalText(message))),
  error: (message) => console.error(err.error(sanitizeTerminalText(message))),
  status: emitSessionStatus,
  connection: (state) => emitUiEvent({ kind: "connection", state }),
  agentEvent: printAgentEvent,
  roomEvent: (message) => printRoomMessage(message, false),
  ready: reportReady,
};

/**
 * Announce a room that is up: the hosting and invite events for a UI, the
 * invite status for VS Code, or the invite banner on a terminal. `transport`
 * says how participants reach it; `resumed` is set for a resumed room.
 */
function reportReady(ready: {
  hostName: string; code: string; token: string; reviewerToken: () => string; join: (token: string) => JoinInstructions; agentConfig: AgentConfig;
  transport: { relayUrl: string } | { listenHost: string; port: number; publicUrl?: string }; resumed?: { reconnecting: number };
}): void {
  const { code, token, transport, resumed } = ready;
  const relayUrl = "relayUrl" in transport ? transport.relayUrl : undefined;
  const localOnly = !("relayUrl" in transport) && !transport.publicUrl && transport.listenHost === "127.0.0.1";
  const join = ready.join(token);
  if (uiEventsEnabled()) {
    emitUiEvent({
      kind: "hosting",
      self: { id: "host", name: ready.hostName, joinedAt: new Date().toISOString(), host: true, synced: true, capabilities: ["viewer", "prompter", "reviewer", "host"] },
      roomCode: canonicalRoomCode(code) ?? code,
      agentConfig: ready.agentConfig,
    });
  }
  // Asked for only where it is shown: a resumed room mints a reviewer invite to show (its earlier ones' seeds were never saved).
  // The program that reads the status has the invite to offer, and keeps this process's output as a log, which people share.
  const invitesElsewhere = Boolean(relayUrl && process.env[sessionStatusFdEnv]);
  if (relayUrl) emitSessionStatus({ kind: "invite", token, relayUrl, ...(invitesElsewhere ? { reviewerToken: ready.reviewerToken() } : {}), ...(resumed ? { resumed: true } : {}) });
  if (uiEventsEnabled()) { emitUiEvent({ kind: "invite", token, ...join, ...(relayUrl ? { relayUrl } : { localOnly }) }); return; }
  printingAsHost(ready.hostName);
  if (resumed) console.log(`\n${out.success(`${out.label("Resumed room")} ${out.value(canonicalRoomCode(code) ?? code)}`)} ${out.muted(resumed.reconnecting ? `${resumed.reconnecting} ${resumed.reconnecting === 1 ? "person is" : "people are"} reconnecting` : "Invites still work.")}`);
  console.log(invitesElsewhere ? `\n${out.label("Hosting room")} ${out.value(canonicalRoomCode(code) ?? code)}` : `\n${out.label("Invite someone with")}`);
  if (relayUrl) console.log(out.success(`${out.label("Relay")} ${out.value(relayUrl)}`));
  else if ("listenHost" in transport) console.log(out.success(`${out.label("Room")} ${out.value(code)} ${out.muted("listening on")} ${out.value(`${transport.listenHost}:${transport.port}`)}`));
  if (!invitesElsewhere) printJoinInstructions(join);
  // On a terminal only: a host run by systemd would otherwise write the reviewer invite into its logs.
  if (invitesElsewhere) { /* Its program offers this one too. */ } else if (process.stdout.isTTY) {
    console.log(`\n${out.label("Reviewer invite")} ${out.muted("can also approve commands and undo turns; share it only with people you trust")}`);
    printJoinInstructions(ready.join(ready.reviewerToken()));
  } else console.log(`\n${out.muted("For a reviewer invite (can approve commands), run")} ${out.command("multicode reviewer-invite")} ${out.muted("on this machine.")}`);
  if (localOnly) {
    console.log(`\n${out.warning("Local-only listener.")} ${out.muted("Use")} ${out.command("--listen 0.0.0.0")} ${out.muted("for your local network or")} ${out.command("--public-url")} ${out.muted("with a tunnel.")}`);
  }
  console.log(`  ${out.muted("VS Code:")} ${out.value("https://marketplace.visualstudio.com/items?itemName=benitolinito.multicode")}`);
  console.log(`  ${out.muted("Joining guide:")} ${out.value("https://multicode.party/join/")}`);
  // The terminal UI shows the same statement from the hosting event's config.
  printPolicyStatement(ready.agentConfig);
  console.log(`\n${chalk.green("●")} ${out.label("Ready for prompts")} ${out.muted("Type a prompt and press Enter. Shared prompts run in queue order.")}`);
}
