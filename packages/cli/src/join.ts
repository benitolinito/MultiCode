import { randomUUID } from "node:crypto";
import { createInterface, type Interface } from "node:readline";
import { Writable } from "node:stream";
import { canRun, handoffOfferText, decisionDigest, decisionKey, hostingClientFeatures, newRejoinIdentity, type TransferOffer, displayNameRule, extractInvite, hostFeature, joinInviteEnv, parseApprovalRequestId, parseInvite, productVersion, roleRefusal, roomCommands, validDisplayName, type ApprovalDecision, type DecisionKey, type DecisionRequest, type PromptImage, type RoomClientMessage, type RoomCommandId } from "@multicode/protocol";
import { canRewindConversation, createRoomView, reduceRoom, self, undoableTurnId, type RoomView } from "@multicode/protocol/room-reducer";
import { RoomClient } from "@multicode/room-client";
import { structuredAnswerCommand } from "./agent.js";
import { discardPattern, discardUsage, planFeedbackArgument, planFeedbackPattern, rewindPattern, rewindUsage, shownRequest } from "./host-commands.js";
import { err, out, printRoomMessage, setActiveAgentDisplayName } from "./output.js";
import { defaultRelayUrl, installStopHandlers, promptInput, remoteUrl } from "./room-common.js";
import { emitSessionStatus, emitUiEvent, uiEventsEnabled } from "./ui-events.js";
import { readGitAuthor } from "./pull-request.js";
import { hostRoom } from "./host.js";
import { RoomStateStore } from "./room/room-state.js";
import { conversationLine, HandoffTarget } from "./room/transfer-package.js";
import { ShownOffers, TransferReceiver, isTransferServerMessage } from "./room/transfer-receiver.js";
import { updateHint } from "./distribution.js";
import { sanitizeTerminalText } from "./terminal-text.js";

export const outdatedHint = updateHint();

type AnswerCommand = Extract<RoomClientMessage, { type: "approval.resolve" | "input.resolve" }>;
const isAnswer = (message: RoomClientMessage): message is AnswerCommand => message.type === "approval.resolve" || message.type === "input.resolve";

/** How long after a request closed an answer to it may still be on its way from someone's fingers. */
const answeringMs = 60_000;

/**
 * The open requests as a plain terminal printed them. Someone there answers by ID, so what they are answering is the
 * request last printed under it, unless another took its place: that one is printed again before an answer to it counts.
 * An agent that starts again, with its host or on its own, may count its IDs from the start, so a request that closed a
 * moment ago counts as well.
 */
export class PrintedRequests {
  private open = new Map<DecisionKey, { event: DecisionRequest; digest: string; replaced: boolean }>();
  private readonly closed = new Map<DecisionKey, { digest: string; at: number }>();

  /** After each message has been printed. */
  update(view: RoomView): void {
    const events: DecisionRequest[] = [...view.approvals.map((item) => item.event), ...view.questions.map((item) => item.event)];
    const previous = this.open, now = Date.now();
    for (const [key, { at }] of this.closed) if (now - at > answeringMs) this.closed.delete(key);
    this.open = new Map(events.map((event) => {
      const key = decisionKey(event), before = previous.get(key);
      if (before?.event === event) return [key, before];
      const digest = decisionDigest(event), printed = before?.digest ?? this.closed.get(key)?.digest;
      return [key, { event, digest, replaced: Boolean(before?.replaced) || (printed !== undefined && printed !== digest) }];
    }));
    for (const key of this.open.keys()) this.closed.delete(key);
    for (const [key, { digest }] of previous) if (!this.open.has(key)) this.closed.set(key, { digest, at: now });
  }

  /** The answer with the digest of what it answers, or the request to print again when it isn't the one first printed. */
  answer(command: AnswerCommand): AnswerCommand | { again: DecisionRequest } | { error: string } {
    if (command.digest !== undefined) return command;
    const request = this.open.get(decisionKey(command));
    if (!request) return { error: `Request ${String(command.requestId)} isn't open.` };
    if (!request.replaced) return { ...command, digest: request.digest };
    request.replaced = false;
    return { again: request.event };
  }
}

/**
 * A line a participant typed: a message for the host, an error to show, or a prompt. `/approve <id> accept|accept-session|decline|cancel
 * [--partial]`, or `/approve <id> decline "<feedback as a JSON string>"` for a plan sent back with changes, always needs an id; `accept-session` is an accept that also allows the command for the session (approving whatever is first is a review risk); `--partial` says the user was told part
 * of the request wasn't shown and allowed it anyway. `/undo` without an id undoes the turn `view` names. Once the room has
 * said who this is, what their roles don't allow (protocol's roomCommands) is refused here, in the host's words.
 * `/rewind <turn-id>` and `/discard <hunk-id> <path>` (the terminal UI's) go only to a host that lists their feature.
 */
export function participantCommand(line: string, view: RoomView): RoomClientMessage | { error: string } | { prompt: string } {
  const { text, digest } = shownRequest(line);
  if (digest !== undefined) {
    const command = participantCommand(text, view);
    return "type" in command && isAnswer(command) ? { ...command, digest } : command;
  }
  const refused = (id: RoomCommandId): { error: string } | undefined => self(view) && !canRun(view, id) ? { error: roleRefusal(roomCommands[id].role) } : undefined;
  const older = (feature: string, what: string): { error: string } | undefined => view.hostFeatures?.includes(feature) ? undefined : { error: `The host runs an older MultiCode that can't ${what}.` };
  // `/approve <id> decline "<feedback>"` sends a plan back with changes; an older host would drop them and only decline.
  let match = planFeedbackPattern.exec(text);
  if (match) {
    const feedback = planFeedbackArgument(match[2] as string);
    return refused("approve") ?? refused("prompt") ?? older(hostFeature.planFeedback, "take changes to a plan") ?? ("error" in feedback ? feedback : { type: "approval.resolve", requestId: parseApprovalRequestId(match[1] as string), decision: "decline", feedback: feedback.feedback });
  }
  match = /^\/approve\s+(\S+)\s+(accept|accept-session|decline|cancel)(\s+--partial)?$/.exec(text);
  if (match) {
    const session = match[2] === "accept-session", decision = session ? "accept" : match[2] as ApprovalDecision;
    return refused("approve") ?? { type: "approval.resolve", requestId: parseApprovalRequestId(match[1] as string), decision, ...(match[3] && decision === "accept" ? { acknowledgeTruncated: true as const } : {}), ...(session ? { scope: "session" as const } : {}) };
  }
  if (text === "/stop" || text === "/interrupt") return refused("stop") ?? { type: "agent.interrupt.request" };
  if ((match = /^\/undo(?:\s+(\S+))?$/.exec(text))) {
    const turnId = match[1] ?? undoableTurnId(view);
    return refused("undo") ?? (turnId ? { type: "workspace.action", action: { action: "undo-turn", turnId } } : { error: "No turn to undo" });
  }
  if ((match = rewindPattern.exec(text))) {
    const conversation = Boolean(match[2]);
    return refused("undo") ?? older(hostFeature.rewind, "rewind")
      ?? (conversation && !canRewindConversation(view) ? { error: "This room's host or agent can't rewind the conversation; /rewind without --conversation rewinds the files." } : undefined)
      ?? { type: "workspace.action", action: { action: "rewind", turnId: match[1] as string, ...(conversation ? { conversation: true as const } : {}) } };
  }
  if (/^\/rewind(?:\s|$)/.test(text)) return { error: rewindUsage };
  if ((match = discardPattern.exec(text))) return refused("revert") ?? older(hostFeature.revertHunk, "discard one change") ?? { type: "workspace.action", action: { action: "revert-hunk", hunk: match[1] as string, path: match[2] as string } };
  if (/^\/discard(?:\s|$)/.test(text)) return { error: discardUsage };
  if (!text.startsWith("/answer ")) return refused("prompt") ?? { prompt: text };
  const denied = refused("answer");
  if (denied) return denied;
  try {
    const answer = structuredAnswerCommand(text);
    return answer ? { type: "input.resolve", ...answer } : { error: "Usage: /answer <request-id> <JSON answers or cancel>" };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * A prompt to send, with the images the terminal UI attached. An older host would drop them and run the prompt
 * without them, so a prompt with images goes only to a host that lists `hostFeature.promptImages`.
 */
export function promptSubmit(text: string, images: readonly PromptImage[] | undefined, view: RoomView): Extract<RoomClientMessage, { type: "prompt.submit" }> | { error: string } {
  if (images?.length && !view.hostFeatures?.includes(hostFeature.promptImages)) return { error: "The host runs an older MultiCode that can't take images, so the prompt was not sent. Send it without them." };
  return { type: "prompt.submit", promptId: randomUUID(), text, ...(images?.length ? { images: [...images] } : {}) };
}

/**
 * The invite a program that starts `multicode join` passed in `joinInviteEnv`,
 * taken out of `env` so nothing this process starts inherits it.
 */
export function takeEnvironmentInvite(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const invite = env[joinInviteEnv];
  delete env[joinInviteEnv];
  return invite?.trim() || undefined;
}

/**
 * Ask for the invite at a hidden prompt, so the token stays out of shell
 * history and off the screen. The whole invite message may be pasted: its
 * lines are gathered until a pause (`pauseMs`) with no unfinished line, and
 * then the invite in them is used, or the reason there is none reported.
 */
export function promptForInvite(options: { input?: NodeJS.ReadableStream & { isTTY?: boolean }; output?: NodeJS.WritableStream; pauseMs?: number } = {}): Promise<string> {
  const { input = process.stdin, output = process.stderr, pauseMs = 150 } = options;
  output.write("Paste the invite message or room token, then press Enter (it stays hidden): ");
  // Nothing typed or pasted is echoed.
  const hidden = new Writable({ write: (_chunk, _encoding, callback) => callback() });
  const reader = createInterface({ input, output: hidden, terminal: input.isTTY === true });
  return new Promise<string>((resolve, reject) => {
    let pasted = "";
    let settled = false;
    let pause: NodeJS.Timeout | undefined;
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(pause);
      output.write("\n");
      reader.close();
      finish();
    };
    const judge = (final = false): void => {
      // Only blank lines so far, or the rest of a paste still on its way.
      if (!final && (!pasted.trim() || reader.line)) return;
      try {
        const invite = extractInvite(pasted);
        parseInvite(invite, defaultRelayUrl);
        settle(() => resolve(invite));
      } catch (error) {
        settle(() => reject(error instanceof Error ? error : new Error(String(error))));
      }
    };
    reader.on("line", (line) => {
      pasted += `${line}\n`;
      clearTimeout(pause);
      pause = setTimeout(() => judge(), pauseMs);
    });
    reader.on("SIGINT", () => settle(() => reject(new Error("Cancelled"))));
    reader.on("close", () => {
      if (settled) return;
      // Input ended (Ctrl+D) partway through a line: that line counts too.
      pasted += reader.line;
      if (pasted.trim()) judge(true);
      settle(() => reject(new Error("No room token was entered")));
    });
  });
}

/**
 * Join a room from the terminal: follow the shared agent session and add prompts to its queue.
 * The invite comes from `inviteArgument`, else from `joinInviteEnv` (how a program that starts join keeps it
 * off the command line), else from a hidden prompt.
 */
export async function joinRoom(inviteArgument: string | undefined, options: { name: string; relay?: string; viewer?: boolean; bootstrapOnly?: boolean; credit?: boolean }): Promise<void> {
  // Taken out of the environment either way; an invite typed on the command line wins.
  const fromEnvironment = takeEnvironmentInvite();
  const given = inviteArgument ?? fromEnvironment;
  // The host would refuse the hello; say why before connecting or asking for the invite.
  if (!validDisplayName(options.name.trim())) throw new Error(`Invalid --name: ${displayNameRule}.`);
  if (given === undefined && !process.stdin.isTTY) throw new Error("Pass the room token: multicode join <token>. Or run multicode join in a terminal to paste it at a hidden prompt.");
  const inviteOrCode = given === undefined ? await promptForInvite() : extractInvite(given);
  const invite = parseInvite(inviteOrCode, options.relay ?? defaultRelayUrl);
  // Room content is end-to-end encrypted either way; TLS still hides the room code and traffic from the network.
  if (!/^wss?:\/\//i.test(inviteOrCode)) remoteUrl(invite.baseUrl, "");
  // Only the host sees the git identity; it credits this participant as a co-author in pull requests.
  // A bootstrap connection hands off before it could prompt, so it never sends one: the client it
  // hands off to (the VS Code extension) shares the identity itself, if the person allows it.
  const author = options.credit === false || options.bootstrapOnly ? undefined : await readGitAuthor(process.cwd());
  let joined = false;
  let connectedOnce = false;
  let warnedUnavailable = false;
  let input: Interface | undefined;
  let view = createRoomView();
  const printed = new PrintedRequests();
  let finish: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  // Kept for the whole run, so a handoff's answer can be signed with the key the host admitted this client under.
  const identity = newRejoinIdentity();
  // Only an interactive participant in a terminal can take the room over: it has a checkout and an agent account here.
  const canHost = !options.viewer && !options.bootstrapOnly;
  let handedOver: { provider: TransferOffer["agent"]["provider"] } | undefined;

  const room: RoomClient = new RoomClient({
    invite,
    hello: {
      name: options.name,
      ...(author ? { author } : {}),
      ...(options.viewer ? { requestedRole: "viewer" as const } : {}),
      protocolCapabilities: ["agent-config-v1", "generic-tools-v1", "structured-input-v1"],
      rejoin: identity,
      ...(canHost ? { client: { features: [...hostingClientFeatures] } } : {}),
    },
    clientVersion: productVersion,
    onMessage: (message) => {
      if (isTransferServerMessage(message)) { if (canHost) receiver.receive(message); return; }
      view = reduceRoom(view, message, Date.now()).view;
      if (view.agentConfig) setActiveAgentDisplayName(view.agentConfig.displayName);
      printRoomMessage(message);
      printed.update(view);
      // The host refuses a plain accept of a request it had to cut; say how to allow it knowingly.
      if (!uiEventsEnabled() && message.type === "agent.event" && message.event.type === "approval.requested" && message.event.truncated) {
        console.error(err.warning(`  Part of this request was too large to show. To allow it without seeing all of it: /approve ${sanitizeTerminalText(String(message.event.requestId))} accept --partial`));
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
        emitUiEvent({ kind: "connection", state: "connected" });
        if (connectedOnce && !options.bootstrapOnly) console.error(err.success("Reconnected to the room."));
        connectedOnce = true;
      } else if (status === "reconnecting") {
        emitUiEvent({ kind: "connection", state: "reconnecting" });
        if (connectedOnce) console.error(err.warning("Connection to the room lost; reconnecting…"));
        else if (!warnedUnavailable) { console.error(err.warning("Room unavailable; waiting for it to come back…")); warnedUnavailable = true; }
      }
    },
    onNotice: (notice) => {
      // While the host is away nothing reaches the agent, so the room reads as reconnecting until it is back.
      if (notice.kind === "host-away") {
        emitUiEvent({ kind: "connection", state: "reconnecting" });
        console.error(err.warning(`The host's connection dropped; the room waits${notice.waitMs ? ` up to ${Math.max(1, Math.round(notice.waitMs / 60_000))} min` : ""} for them to come back…`));
      } else if (notice.kind === "host-back") {
        emitUiEvent({ kind: "connection", state: "connected" });
        console.error(err.success("The host is back."));
      } else if (notice.kind === "error") {
        // A relay error or close reason: text from the relay or host, sanitized like room messages. `unreachable` needs
        // no line: the wait for the room is already announced.
        console.error(err.error(sanitizeTerminalText(notice.message)));
      }
    },
    onFatal: (message, info) => {
      printRoomMessage({ type: "room.error", message, fatal: true });
      if (info?.outdated) console.error(err.warning(outdatedHint));
      // Never let in (no such room, full, outdated): a failure for scripts and the TUI. A room that ends after joining is not one.
      if (!joined) process.exitCode = 1;
      finish();
    },
    onError: (error) => console.error(err.error(sanitizeTerminalText(error.message))),
  });

  const send = (message: RoomClientMessage): void => {
    if (isAnswer(message)) {
      const answer = printed.answer(message);
      if ("error" in answer) { console.error(err.error(sanitizeTerminalText(answer.error))); return; }
      if ("again" in answer) {
        console.error(err.warning(`Request ${sanitizeTerminalText(String(message.requestId))} changed after it was first shown, so nothing was answered. Here it is again; answer it if you still want to.`));
        printRoomMessage({ type: "agent.event", event: answer.again });
        return;
      }
      message = answer;
    }
    // An admitted client refuses only an oversized message, and its notice already said so.
    if (!room.send(message) && !room.admitted) console.error(err.warning("Not connected; that was not sent."));
  };

  const target = new HandoffTarget({ code: invite.code, identity, cwd: process.cwd(), name: options.name, relay: invite.baseUrl, store: new RoomStateStore() });
  /** A line about the handoff: a notice in the terminal UI, a warning or success line in a plain terminal. Plain text in, sanitized here. */
  const say = (text: string, good = false): void => {
    const clean = sanitizeTerminalText(text);
    if (uiEventsEnabled()) emitUiEvent({ kind: "transfer", state: "notice", text: clean }); else console.error(good ? err.success(clean) : err.warning(clean));
  };
  const offers = new ShownOffers((offer) => handoffOfferText(offer, "terminal").join("\n"));
  const showOffer = (offer: TransferOffer): void => {
    offers.shown(offer);
    emitUiEvent({ kind: "transfer", state: "offered", offer });
    if (!uiEventsEnabled()) handoffOfferText(offer, "terminal").forEach((line, index) => console.error(index ? `  ${line}` : err.info("◆", line)));
  };
  const receiver = new TransferReceiver({
    code: invite.code,
    identity,
    send: (message) => room.send(message),
    onOffer: (offer) => void target.refusal(offer).then((refusal) => {
      // Withdrawn while the checkout was looked at, and maybe replaced: what was found is about this offer only.
      if (receiver.pending !== offer) return;
      if (refusal) { receiver.decline(refusal, offer); say(`${offer.from.name} offered you the room, but it can't move here: ${refusal}`); return; }
      showOffer(offer);
    }),
    onUnusable: (from, reason) => say(`${from} offered you the room, but it can't be taken over here: ${reason}`),
    applyPackage: (offer, plaintext) => target.applyPackage(offer, plaintext),
    applyCommit: (offer, plaintext) => target.applyCommit(offer, plaintext),
    onEnd: (outcome, offer) => {
      if (outcome.outcome === "hosting") {
        handedOver = { provider: offer.agent.provider };
        const adopted = target.adopted;
        say(`The room is yours. Its changes are uncommitted on branch ${adopted?.branch ?? ""}. ${adopted ? conversationLine(adopted.conversation, adopted.transcript) : ""} Starting to host it…`, true);
        emitUiEvent({ kind: "transfer", state: "hosting" });
        room.close("Taking the room over");
        finish();
        return;
      }
      emitUiEvent({ kind: "transfer", state: "cleared" });
      if (outcome.outcome !== "declined") say(`The handoff ${outcome.outcome === "cancelled" ? "was cancelled" : "failed"}: ${outcome.reason}`);
    },
  });

  const startPromptInput = (): void => {
    if (options.viewer || input) return;
    input = promptInput((text, images) => {
      if (text === "/accept-handoff" || text === "/decline-handoff") {
        const offered = receiver.pending;
        if (!offered) { console.error(err.error("No one has offered you the room.")); return; }
        if (text === "/decline-handoff") { offers.answered(); receiver.decline(); emitUiEvent({ kind: "transfer", state: "cleared" }); return; }
        const answer = offers.accept(offered);
        if (answer === "unseen") { console.error(err.warning("Still looking at the offer; it's shown here in a moment.")); return; }
        if (answer === "again") {
          console.error(err.warning("This offer took the place of an earlier one, so nothing was accepted. Here it is again; /accept-handoff takes it."));
          showOffer(offered);
          return;
        }
        if (!receiver.accept(offered)) console.error(err.error("Not connected; the handoff wasn't accepted."));
        else { offers.answered(); say("Receiving the room…", true); }
        return;
      }
      const command = participantCommand(text, view);
      if ("error" in command) console.error(err.error(command.error));
      else if (!("prompt" in command)) send(command);
      else {
        const submit = promptSubmit(command.prompt, images, view);
        if ("error" in submit) console.error(err.error(submit.error)); else send(submit);
      }
    });
  };

  const cleanupSignals = installStopHandlers(async () => { room.close("Participant left"); finish(); });
  // The TUI leaves by ending this process's input: a signal would kill it outright on Windows, before it left the room.
  // stdin is read from the start for this, so it ends even before a prompt can be typed; nothing is sent before then.
  const leaveOnInputEnd = (): void => { room.close("Participant left"); finish(); };
  if (uiEventsEnabled()) process.stdin.once("end", leaveOnInputEnd).resume();
  try {
    room.start();
    await finished;
    if (options.bootstrapOnly && !joined) throw new Error("Could not join the room");
  } finally {
    input?.close();
    cleanupSignals();
    if (uiEventsEnabled()) process.stdin.off("end", leaveOnInputEnd).pause();
  }
  // The terminal UI starts the host itself (it shows the room as a host); a plain terminal carries on here.
  if (handedOver && !uiEventsEnabled()) await hostRoom({ name: options.name, agent: handedOver.provider, resume: true, resumeRoomOnly: true, listen: "127.0.0.1", port: "7337" });
}
