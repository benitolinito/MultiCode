import { randomUUID } from "node:crypto";
import { type Interface } from "node:readline";
import {
  ParticipantSession,
  SessionKeyError,
  keepAlive,
  maxPipeFrameBytes,
  parseApprovalRequestId,
  parseInvite,
  sessionKey,
  type ParticipantControl,
  type RoomClientMessage,
} from "@multicode/protocol";
import WebSocket from "ws";
import { structuredAnswerCommand } from "./agent.js";
import { err, out, printRoomMessage, setActiveAgentDisplayName } from "./output.js";
import { defaultRelayUrl, installStopHandlers, promptInput, remoteUrl } from "./room-common.js";
import { uiEventsEnabled } from "./ui-events.js";
import { readGitAuthor } from "./pull-request.js";

async function openRoomSocket(url: URL): Promise<WebSocket> {
  let announced = false;
  for (;;) {
    const socket = new WebSocket(url, { maxPayload: maxPipeFrameBytes });
    try {
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
      return socket;
    } catch {
      socket.terminate();
      if (!announced) { console.error(err.warning("Room unavailable; waiting for it to come back…")); announced = true; }
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
}

/** Join a room from the terminal: follow the shared agent session and add prompts to its queue. */
export async function joinRoom(inviteOrCode: string, options: { name: string; relay?: string; viewer?: boolean; bootstrapOnly?: boolean; credit?: boolean }): Promise<void> {
  const invite = parseInvite(inviteOrCode, options.relay ?? defaultRelayUrl);
  // Room content is end-to-end encrypted either way; TLS still hides the room code and traffic from the network.
  if (!/^wss?:\/\//i.test(inviteOrCode)) remoteUrl(invite.baseUrl, "");
  // Only the host sees the git identity; it credits this participant as a co-author in pull requests.
  const author = options.credit === false ? undefined : await readGitAuthor(process.cwd());
  const session = new ParticipantSession(sessionKey(invite.secret, invite.code), {
    name: options.name,
    ...(author ? { author } : {}),
    ...(options.viewer ? { requestedRole: "viewer" as const } : {}),
    protocolCapabilities: ["agent-config-v1", "generic-tools-v1", "structured-input-v1"],
  });
  const socket = await openRoomSocket(invite.joinUrl);
  keepAlive(socket);
  let joined = false;
  let lastNotice = "";
  let input: Interface | undefined;
  const send = (message: RoomClientMessage): void => {
    if (socket.readyState !== WebSocket.OPEN || !session.accepted) { console.error(err.warning("Not connected; that was not sent.")); return; }
    socket.send(session.seal(message));
  };

  const startPromptInput = (): void => {
    if (options.viewer || input) return;
    input = promptInput((text) => {
      const approval = /^\/approve\s+(\S+)\s+(accept|decline|cancel)$/.exec(text);
      if (approval) { send({ type: "approval.resolve", requestId: parseApprovalRequestId(approval[1] as string), decision: approval[2] as "accept" | "decline" | "cancel" }); return; }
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

  const closed = new Promise<void>((resolve) => {
    socket.on("message", (data, isBinary) => {
      if (!isBinary) {
        let notice: ParticipantControl;
        try { notice = JSON.parse(data.toString()) as ParticipantControl; } catch { return; }
        if (notice.t === "host") console.error(notice.status === "away" ? err.warning("The host's connection dropped; waiting for it to resume…") : err.success("The host is back."));
        else { lastNotice = notice.message; console.error(err.error(notice.message)); }
        return;
      }
      let result: ReturnType<ParticipantSession["receive"]>;
      try {
        result = session.receive(new Uint8Array(data as Buffer));
      } catch (error) {
        if (error instanceof SessionKeyError && !session.accepted) {
          console.error(err.error("This invite's secret doesn't match the room. Ask the host for a new invite."));
          socket.close(1000, "Wrong room key");
        }
        return;
      }
      if (result.reply) socket.send(result.reply);
      for (const message of result.messages) {
        if (message.type === "room.welcome" && message.agentConfig) setActiveAgentDisplayName(message.agentConfig.displayName);
        if (message.type === "agent.config") setActiveAgentDisplayName(message.config.displayName);
        printRoomMessage(message);
        if (message.type === "room.welcome" && !joined) {
          joined = true;
          if (options.bootstrapOnly) { socket.close(1000, "Room connection handed off"); return; }
          if (!uiEventsEnabled()) console.log(out.muted(options.viewer ? "Following the shared agent session." : "Type a prompt and press Enter to add it to the shared queue. /stop stops the current turn."));
          startPromptInput();
        }
        if (message.type === "room.error" && message.fatal) socket.close(1000, "Room ended");
      }
    });
    socket.once("close", (code, reason) => {
      input?.close();
      if (!(options.bootstrapOnly && joined) && reason.toString() !== lastNotice) console.error(`\n${err.warning(`Disconnected from room${reason.length ? `: ${reason.toString()}` : ` (code ${code})`}`)}`);
      resolve();
    });
  });

  const cleanupSignals = installStopHandlers(async () => socket.close(1000, "Participant left"));
  try {
    await closed;
    if (options.bootstrapOnly && !joined) throw new Error("Could not join the room");
  } finally {
    cleanupSignals();
  }
}
