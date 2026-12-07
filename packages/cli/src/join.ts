import { randomUUID } from "node:crypto";
import { type Interface } from "node:readline";
import chalk from "chalk";
import { parseApprovalRequestId, type AgentEvent, type RoomServerMessage } from "@multicode/protocol";
import WebSocket from "ws";
import { structuredAnswerCommand } from "./agent.js";
import { openWebSocket } from "./host-remote.js";
import { err, out, printAgentEvent, printRoomMessage } from "./output.js";
import { defaultRelayUrl, installStopHandlers, promptInput, remoteUrl } from "./room-common.js";
import { decryptPromptMessage, openTransport, sealInputAnswers, sealPrompt, transportKey } from "./transport.js";

export async function joinRoom(inviteOrCode: string, options: { name: string; relay?: string; viewer?: boolean; bootstrapOnly?: boolean }): Promise<void> {
  let url: URL;
  let token: string;
  let relayTransportKey: Buffer | undefined;
  if (/^wss?:\/\//i.test(inviteOrCode)) {
    url = new URL(inviteOrCode);
    if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new Error("Invite must use ws:// or wss://");
    const fragment = new URLSearchParams(url.hash.replace(/^#/, ""));
    token = fragment.get("token") ?? url.searchParams.get("token") ?? "";
    if (!token) throw new Error("Invite URL is missing its room token");
    const [urlCode, urlSecret] = token.split(".", 2);
    if (!urlSecret || !/^[A-Za-z0-9_-]{40,}$/.test(urlSecret)) throw new Error("Invalid room token");
    const canonicalCode = (urlCode ?? "").replace(/-/g, "").toUpperCase();
    if (!/^[A-HJ-NP-Z2-9]{10}$/.test(canonicalCode)) throw new Error("Invalid room code");
    const roomCode = `${canonicalCode.slice(0, 5)}-${canonicalCode.slice(5)}`;
    token = roomCode;
    relayTransportKey = transportKey(urlSecret, roomCode);
    url.hash = "";
    url.searchParams.delete("token");
  } else {
    const relayUrl = options.relay ?? defaultRelayUrl;
    const [roomCode, roomKey] = inviteOrCode.split(".", 2);
    if (!roomKey || !/^[A-Za-z0-9_-]{40,}$/.test(roomKey)) throw new Error("Invalid room token");
    const canonical = (roomCode ?? "").replace(/-/g, "").toUpperCase();
    if (!/^[A-HJ-NP-Z2-9]{10}$/.test(canonical)) throw new Error("Invalid room code");
    token = `${canonical.slice(0, 5)}-${canonical.slice(5)}`;
    relayTransportKey = transportKey(roomKey, token);
    url = remoteUrl(relayUrl, `/rooms/${token}`);
  }

  const socket = await openWebSocket(url);
  let joined = false;
  let input: Interface | undefined;

  const startPromptInput = (): void => {
    if (options.viewer || input) return;
    input = promptInput((text) => {
      if (socket.readyState !== WebSocket.OPEN) {
        console.error(err.warning("Not connected; prompt was not sent."));
        return;
      }
      const approval = /^\/approve\s+(\S+)\s+(accept|decline|cancel)$/.exec(text);
      if (approval) socket.send(JSON.stringify({ type: "approval.resolve", requestId: parseApprovalRequestId(approval[1] as string), decision: approval[2] }));
      else if (text.startsWith("/answer ")) {
        try {
          const answer = structuredAnswerCommand(text);
          if (answer) socket.send(JSON.stringify({ type: "input.resolve", requestId: answer.requestId, ...(relayTransportKey ? { payload: sealInputAnswers(relayTransportKey, answer.requestId, answer.answers) } : { answers: answer.answers }) }));
        } catch (error) {
          console.error(err.error(error instanceof Error ? error.message : String(error)));
        }
      } else {
        const promptId = randomUUID();
        socket.send(JSON.stringify({ type: "prompt.submit", promptId, text: relayTransportKey ? sealPrompt(relayTransportKey, promptId, text) : text }));
      }
    });
  };

  const closed = new Promise<void>((resolve, reject) => {
    socket.send(JSON.stringify({ type: "room.join", token, name: options.name, ...(options.viewer ? { requestedRole: "viewer" } : {}), protocolCapabilities: ["agent-config-v1", "generic-tools-v1", "structured-input-v1"] }));
    socket.on("message", (data) => {
      let message: RoomServerMessage;
      try {
        message = JSON.parse(data.toString()) as RoomServerMessage;
      } catch {
        console.error(err.error("Received an invalid message from the room"));
        return;
      }
      if (message.type === "agent.encrypted") {
        if (!relayTransportKey) { console.error(err.error("Received encrypted agent output without a room key")); return; }
        try { printAgentEvent(JSON.parse(new TextDecoder().decode(openTransport(relayTransportKey, message.payload))) as AgentEvent); }
        catch { console.error(err.error("Could not decrypt agent output")); }
      } else {
        printRoomMessage(relayTransportKey ? decryptPromptMessage(message, relayTransportKey) : message);
      }
      if (message.type === "room.welcome" && !joined) {
        joined = true;
        console.log(`${chalk.green("●")} ${out.label("Joined room")} ${out.value(message.roomId)}`);
        if (options.bootstrapOnly) {
          socket.close(1000, "Room connection handed off");
          return;
        }
        console.log(out.muted(options.viewer ? "Following the shared agent session." : "Type a prompt and press Enter to add it to the shared queue."));
        startPromptInput();
      }
      if (message.type === "room.error" && message.fatal) socket.close();
    });
    socket.once("error", reject);
    socket.once("close", (code, reason) => {
      input?.close();
      console.error(`\n${err.warning(`Disconnected from room${reason.length ? `: ${reason.toString()}` : ` (code ${code})`}`)}`);
      resolve();
    });
  });

  const cleanupSignals = installStopHandlers(async () => socket.close(1000, "Participant left"));
  try {
    await closed;
  } finally {
    cleanupSignals();
  }
}
