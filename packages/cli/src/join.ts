import { randomUUID } from "node:crypto";
import { type Interface } from "node:readline";
import { parseApprovalRequestId, parseInvite, productVersion, type RoomClientMessage } from "@multicode/protocol";
import { RoomClient } from "@multicode/room-client";
import { structuredAnswerCommand } from "./agent.js";
import { err, out, printRoomMessage, setActiveAgentDisplayName } from "./output.js";
import { defaultRelayUrl, installStopHandlers, promptInput, remoteUrl } from "./room-common.js";
import { emitSessionStatus, uiEventsEnabled } from "./ui-events.js";
import { readGitAuthor } from "./pull-request.js";

export const outdatedHint = "Update with `git pull && npm run setup:cli`, or update the VS Code extension.";

/**
 * `/approve <id> accept|decline|cancel [--partial]`. `--partial` says the user was told part of the request wasn't
 * shown and allowed it anyway; the host needs that to accept a truncated approval.
 */
export function approveCommand(text: string): Extract<RoomClientMessage, { type: "approval.resolve" }> | undefined {
  const approval = /^\/approve\s+(\S+)\s+(accept|decline|cancel)(\s+--partial)?$/.exec(text);
  if (!approval) return undefined;
  const decision = approval[2] as "accept" | "decline" | "cancel";
  return { type: "approval.resolve", requestId: parseApprovalRequestId(approval[1] as string), decision, ...(approval[3] && decision === "accept" ? { acknowledgeTruncated: true as const } : {}) };
}

/** Join a room from the terminal: follow the shared agent session and add prompts to its queue. */
export async function joinRoom(inviteOrCode: string, options: { name: string; relay?: string; viewer?: boolean; bootstrapOnly?: boolean; credit?: boolean }): Promise<void> {
  const invite = parseInvite(inviteOrCode, options.relay ?? defaultRelayUrl);
  // Room content is end-to-end encrypted either way; TLS still hides the room code and traffic from the network.
  if (!/^wss?:\/\//i.test(inviteOrCode)) remoteUrl(invite.baseUrl, "");
  // Only the host sees the git identity; it credits this participant as a co-author in pull requests.
  const author = options.credit === false ? undefined : await readGitAuthor(process.cwd());
  let joined = false;
  let connectedOnce = false;
  let warnedUnavailable = false;
  let input: Interface | undefined;
  let finish: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => { finish = resolve; });

  const room: RoomClient = new RoomClient({
    invite,
    hello: {
      name: options.name,
      ...(author ? { author } : {}),
      ...(options.viewer ? { requestedRole: "viewer" as const } : {}),
      protocolCapabilities: ["agent-config-v1", "generic-tools-v1", "structured-input-v1"],
    },
    clientVersion: productVersion,
    onMessage: (message) => {
      if (message.type === "room.welcome" && message.agentConfig) setActiveAgentDisplayName(message.agentConfig.displayName);
      if (message.type === "agent.config") setActiveAgentDisplayName(message.config.displayName);
      printRoomMessage(message);
      // The host refuses a plain accept of a request it had to cut; say how to allow it knowingly.
      if (!uiEventsEnabled() && message.type === "agent.event" && message.event.type === "approval.requested" && message.event.truncated) {
        console.error(err.warning(`  Part of this request was too large to show. To allow it without seeing all of it: /approve ${String(message.event.requestId)} accept --partial`));
      }
      if (message.type === "room.welcome" && !joined) {
        joined = true;
        emitSessionStatus({ kind: "joined", roomCode: invite.code });
        if (options.bootstrapOnly) { room.close("Room connection handed off"); finish(); return; }
        if (!uiEventsEnabled()) console.log(out.muted(options.viewer ? "Following the shared agent session." : "Type a prompt and press Enter to add it to the shared queue. /stop stops the current turn."));
        startPromptInput();
      }
    },
    onStatus: (status) => {
      if (status === "connected") {
        if (connectedOnce && !options.bootstrapOnly) console.error(err.success("Reconnected to the room."));
        connectedOnce = true;
      } else if (status === "reconnecting") {
        if (connectedOnce) console.error(err.warning("Connection to the room lost; reconnecting…"));
        else if (!warnedUnavailable) { console.error(err.warning("Room unavailable; waiting for it to come back…")); warnedUnavailable = true; }
      }
    },
    onNotice: (notice) => {
      if (notice.kind === "host-away") console.error(err.warning(`The host's connection dropped; the room waits${notice.waitMs ? ` up to ${Math.max(1, Math.round(notice.waitMs / 60_000))} min` : ""} for them to come back…`));
      else if (notice.kind === "host-back") console.error(err.success("The host is back."));
      else console.error(err.error(notice.message));
    },
    onFatal: (message, info) => {
      printRoomMessage({ type: "room.error", message, fatal: true });
      if (info?.outdated) console.error(err.warning(outdatedHint));
      finish();
    },
    onError: (error) => console.error(err.error(error.message)),
  });

  const send = (message: RoomClientMessage): void => {
    // An admitted client refuses only an oversized message, and its notice already said so.
    if (!room.send(message) && !room.admitted) console.error(err.warning("Not connected; that was not sent."));
  };

  const startPromptInput = (): void => {
    if (options.viewer || input) return;
    input = promptInput((text) => {
      const approval = approveCommand(text);
      if (approval) { send(approval); return; }
      if (text === "/stop" || text === "/interrupt") { send({ type: "agent.interrupt.request" }); return; }
      if (text.startsWith("/answer ")) {
        try {
          const answer = structuredAnswerCommand(text);
          if (answer) send({ type: "input.resolve", requestId: answer.requestId, answers: answer.answers });
        } catch (error) {
          console.error(err.error(error instanceof Error ? error.message : String(error)));
        }
        return;
      }
      send({ type: "prompt.submit", promptId: randomUUID(), text });
    });
  };

  const cleanupSignals = installStopHandlers(async () => { room.close("Participant left"); finish(); });
  try {
    room.start();
    await finished;
    if (options.bootstrapOnly && !joined) throw new Error("Could not join the room");
  } finally {
    input?.close();
    cleanupSignals();
  }
}
