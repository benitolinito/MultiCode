/**
 * The canonical compatibility scenario, gated on what each version supports
 * (see WireFeature in old-client.ts). Two ways to run it:
 *
 * - `runProcessScenario`: a host CLI binary (any built checkout) with a fake
 *   Codex, and participants run by some checkout's RoomClient, through a
 *   recording proxy in front of an in-process relay.
 * - `runInProcessScenario`: this tree's RoomHost and ParticipantSession over
 *   an in-memory transport, publishing every AgentEvent variant (Claude-only
 *   ones included), so the fixtures cover shapes the fake Codex never makes.
 *
 * Both produce the proxy's event record, which capture-wire.ts decrypts and
 * writes as fixtures. The texts below are part of the fixtures' contract: the
 * L3 tests (session-model, ChatModel) look for the replies they produce.
 */
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ParticipantSession,
  decisionDigest,
  decisionKey,
  delegatedHostIdentity,
  generateRoomCode,
  HostIdentity,
  kickControl,
  kickDisposition,
  newRejoinIdentity,
  newHostIdentity,
  newReviewerSecret,
  rejoinPublicKey,
  sessionKey,
  type AgentConfig,
  type AgentEvent,
  type DecisionKey,
  type KickKind,
  type ParticipantHelloFields,
  type ProtocolCapability,
  type RejoinIdentity,
  type RoomClientMessage,
  type RoomServerMessage,
} from "@multicode/protocol";
// The CLI package has no exports map; the room host is imported from its build like any other module.
import { RoomHost, type RoomTransport, type RoomTransportEvents } from "@multicode/cli/dist/room/room-host.js";
import { spawnHost, vscodeHostArgs, type HostProcess, type Machine } from "../harness/harness.js";
import type { ClientRoot, CloseOutcome, CompatParticipant, WireFeature } from "./old-client.js";
import type { ProxyEvent } from "./recording-proxy.js";

/** Prompts the scenario runs. The fake Codex answers `say …` with `fake reply: say …`. */
export const scenarioText = {
  say: "say hello from Bob",
  edit: "say after an edit",
  approve: "approve the command",
  hang: "hang until interrupted",
  overLimit: "say over the limit",
  afterResume: "say after the resume",
} as const;

export const fakeReply = (text: string) => `fake reply: ${text}`;

/** The room's throwaway credentials, as saved in room.json. */
export interface CaptureRoom {
  code: string;
  secret: string;
  reviewerSecret?: string;
}

export interface ScenarioResult {
  room: CaptureRoom;
  events: ProxyEvent[];
  /** Per participant name: how its client reacted to each connection ending, in order. */
  outcomes: Record<string, Array<{ outcome: CloseOutcome; code?: number; reason?: string }>>;
  /** Status lines from the host's fd 3 (process mode). */
  status: unknown[];
}

type Welcome = Extract<RoomServerMessage, { type: "room.welcome" }>;

function agentEvent(message: RoomServerMessage): AgentEvent | undefined {
  return message.type === "agent.event" ? message.event : undefined;
}

// ---------------------------------------------------------------------------
// Process mode

interface ProcessScenarioOptions {
  host: ClientRoot;
  client: ClientRoot;
  /** The intersection of the host's and the client's features. */
  features: WireFeature[];
  /** The recording proxy in front of the relay. */
  proxyUrl: string;
  proxyEvents: ProxyEvent[];
  machine: Machine;
  repo: string;
}

/**
 * Run the scenario against host and client binaries. Each participant joins
 * through `<proxy>/p/<name>`, so the proxy can tell connections apart.
 */
export async function runProcessScenario(options: ProcessScenarioOptions): Promise<ScenarioResult> {
  const { client, features, proxyUrl, machine, repo } = options;
  const has = (feature: WireFeature) => features.includes(feature);
  // A host that makes v2 reviewer invites is asked for the v1 kind: older clients are refused with a v2 invite, and capture-wire can only open v1 reviewer channels.
  const hostArgs = [...vscodeHostArgs("codex", "Hana", proxyUrl), ...(options.host.legacyReviewerInviteFlag ? ["--legacy-reviewer-invite"] : [])];
  const hosts: HostProcess[] = [];
  const startHost = (args: string[]) => {
    const started = spawnHost(args, { machine, cwd: repo, cli: options.host.cliPath });
    hosts.push(started);
    return started;
  };
  let host = startHost(hostArgs);
  const invite = await host.invite();
  const parts = invite.token.split(".");
  const room: CaptureRoom = { code: parts[0] as string, secret: parts[1] as string };
  if (has("reviewer-invite") && invite.reviewerToken) room.reviewerSecret = invite.reviewerToken.split(".")[2] as string;
  const command = (text: string) => { host.stdin.write(`${text}\n`); };
  const join = (token: string, name: string, requestedRole?: "viewer") =>
    client.join(token, name, { relayUrl: `${proxyUrl}/p/${encodeURIComponent(name)}`, ...(requestedRole ? { requestedRole } : {}) });
  const capabilitiesOf = (who: CompatParticipant, welcome: Welcome) => welcome.participants.find((entry) => entry.id === who.selfId())?.capabilities ?? [];
  const granted = async (who: CompatParticipant, capability: string) => {
    await who.messages.waitFor((message) => message.type === "participant.capabilities" && message.participantId === who.selfId() && message.capabilities.includes(capability as never), { what: `${who.name} to be granted ${capability}` });
  };
  const submit = (who: CompatParticipant, text: string) => {
    const promptId = randomUUID();
    if (!who.send({ type: "prompt.submit", promptId, text })) throw new Error(`${who.name} could not send a prompt`);
    return promptId;
  };
  const replied = async (who: CompatParticipant, text: string, from = 0) => {
    await who.messages.waitFor((message) => { const event = agentEvent(message); return event?.type === "agent.message.completed" && event.text === fakeReply(text); }, { from, what: `${who.name} to see the reply to "${text}"` });
  };
  const turnEnded = async (who: CompatParticipant, from: number) => {
    await who.messages.waitFor((message) => agentEvent(message)?.type === "turn.completed", { from, what: `${who.name} to see the turn end` });
  };

  // Bob joins as a viewer and is granted prompter.
  const bob = join(invite.token, "Bob", "viewer");
  const bobWelcome = await bob.welcome();
  if (capabilitiesOf(bob, bobWelcome).includes("prompter")) throw new Error("Bob joined as a viewer but can prompt");
  command(`/grant ${bobWelcome.selfId} prompter`);
  await granted(bob, "prompter");

  // Grace becomes a reviewer: by the reviewer invite where both sides have it, else by /grant.
  let grace: CompatParticipant;
  if (has("reviewer-invite") && invite.reviewerToken) {
    grace = join(invite.reviewerToken, "Grace");
    const welcome = await grace.welcome();
    if (!capabilitiesOf(grace, welcome).includes("reviewer")) throw new Error("The reviewer invite did not make Grace a reviewer");
  } else {
    grace = join(invite.token, "Grace");
    const { selfId } = await grace.welcome();
    command(`/grant ${selfId} reviewer`);
    await granted(grace, "reviewer");
  }
  const everyone = [bob, grace];

  // A turn that says something.
  let from = bob.messages.items.length;
  submit(bob, scenarioText.say);
  for (const who of everyone) { await replied(who, scenarioText.say); await turnEnded(who, 0); }

  // A turn after a file changed: a diff and a checkpoint, which Bob downloads and acknowledges.
  await writeFile(path.join(repo, "notes.md"), "# Notes\n\nWritten by the compatibility scenario.\n");
  from = bob.messages.items.length;
  submit(bob, scenarioText.edit);
  await replied(bob, scenarioText.edit, from);
  await bob.messages.waitFor((message) => message.type === "workspace.diff", { from, what: "the diff after the edit" });
  await bob.messages.waitFor((message) => message.type === "workspace.checkpoint.available", { what: "a checkpoint" });
  const latest = [...bob.messages.items].reverse().find((message) => message.type === "workspace.checkpoint.available");
  const descriptor = latest?.type === "workspace.checkpoint.available" ? latest.checkpoint : undefined;
  if (descriptor) {
    from = bob.messages.items.length;
    bob.send({ type: "workspace.checkpoint.request", sequence: descriptor.sequence });
    await bob.messages.waitFor((message) => message.type === "workspace.checkpoint.complete", { from, what: "Bob's checkpoint download" });
    bob.send({ type: "workspace.ack", sequence: descriptor.sequence, commit: descriptor.commit });
    await bob.messages.waitFor((message) => message.type === "participant.synced" && message.participantId === bob.selfId(), { from, what: "Bob to be synced" });
  }

  // An approval: Bob (no reviewer role) is refused, Grace approves.
  from = bob.messages.items.length;
  const graceFrom = grace.messages.items.length;
  submit(bob, scenarioText.approve);
  const requested = await grace.messages.waitFor((message) => agentEvent(message)?.type === "approval.requested", { from: graceFrom, what: "the approval request" });
  const request = agentEvent(requested) as Extract<AgentEvent, { type: "approval.requested" }>;
  // What its UI does from 0.7.13: clients before it add the digest themselves, or predate digests.
  const answer = { type: "approval.resolve" as const, requestId: request.requestId, decision: "accept" as const, ...(has("digest") ? { digest: decisionDigest(request) } : {}) };
  bob.send(answer);
  await bob.messages.waitFor((message) => message.type === "room.error" && /reviewer/.test(message.message), { from, what: "Bob's approval to be refused" });
  grace.send(answer);
  if (options.host.hostFeatures.includes("digest") && !has("digest")) {
    // The security floor: a host that checks digests refuses an answer from a client that can't send one.
    await grace.messages.waitFor((message) => message.type === "room.error" && /Update MultiCode/.test(message.message), { from: graceFrom, what: "Grace's digest-less approval to be refused" });
    bob.send({ type: "agent.interrupt.request" });
    for (const who of everyone) await turnEnded(who, who === bob ? from : graceFrom);
  } else for (const who of everyone) {
    await who.messages.waitFor((message) => agentEvent(message)?.type === "approval.resolved", { from: who === bob ? from : graceFrom, what: `${who.name} to see the approval resolved` });
    await turnEnded(who, who === bob ? from : graceFrom);
  }

  // Bob interrupts a turn that would never end.
  from = bob.messages.items.length;
  submit(bob, scenarioText.hang);
  await bob.messages.waitFor((message) => agentEvent(message)?.type === "turn.started", { from, what: "the hanging turn to start" });
  bob.send({ type: "agent.interrupt.request" });
  await bob.messages.waitFor((message) => message.type === "agent.interrupt.requested", { from, what: "the interrupt" });
  await turnEnded(bob, from);

  // A prompt limit, which Bob has already used up.
  from = bob.messages.items.length;
  command("/limit 1");
  await bob.messages.waitFor((message) => message.type === "room.usage" && message.promptLimit === 1, { from, what: "the prompt limit" });
  submit(bob, scenarioText.overLimit);
  await bob.messages.waitFor((message) => message.type === "room.error" && /limit/.test(message.message), { from, what: "Bob's prompt to be refused by the limit" });

  // The host pauses (a VS Code reload) and resumes; everyone keeps their ID.
  if (has("pause-resume")) {
    const pausedAt = everyone.map((who) => who.messages.items.length);
    const paused = host;
    // On Windows a signal kills the host outright, so give the save that follows the last change time to reach the disk.
    if (process.platform === "win32") await new Promise((resolve) => setTimeout(resolve, 1_000));
    paused.signal("SIGTERM");
    host = startHost([...hostArgs, "--resume", "--resume-room-only"]);
    await paused.exited;
    await host.invite();
    for (const [index, who] of everyone.entries()) {
      const again = await who.welcome(pausedAt[index]);
      if (again.selfId !== who.selfId()) throw new Error(`${who.name} lost their participant ID across the resume`);
    }
    from = bob.messages.items.length;
    command(scenarioText.afterResume);
    await replied(bob, scenarioText.afterResume, from);
    await turnEnded(bob, from);
  }

  // A late joiner sees the conversation so far.
  const carol = join(invite.token, "Carol");
  const carolWelcome = await carol.welcome();
  if (carolWelcome.history) await carol.messages.waitFor((message) => message.type === "room.history" && message.done, { what: "Carol's history" });
  everyone.push(carol);

  // Ctrl+C ends the room.
  // On Windows a signal only kills the host, before it can end the room.
  if (process.platform === "win32") host.stdin.write("/end\n");
  else host.signal("SIGINT");
  for (const who of everyone) await who.fatal.waitFor(() => true, { what: `${who.name} to be told the room ended` });
  await host.exited;

  return {
    room,
    events: options.proxyEvents,
    outcomes: Object.fromEntries(everyone.map((who) => [who.name, [...who.outcomes]])),
    status: hosts.flatMap((started) => started.status.items),
  };
}

// ---------------------------------------------------------------------------
// In-process mode

/** One sample of every AgentEvent variant; a new variant does not compile until it has one. */
type EverySample = { [K in AgentEvent["type"]]: (base: { threadId: string; turnId: string }) => Extract<AgentEvent, { type: K }> };

const sampleEvents: EverySample = {
  "agent.started": ({ threadId }) => ({ type: "agent.started", threadId }),
  "turn.started": (base) => ({ type: "turn.started", ...base }),
  "turn.completed": (base) => ({ type: "turn.completed", ...base, status: "completed" }),
  "turn.usage": (base) => ({ type: "turn.usage", ...base, tokens: 1_234, costUsd: 0.01 }),
  "agent.message.delta": (base) => ({ type: "agent.message.delta", ...base, itemId: `msg-${base.turnId}`, text: "fake " }),
  "agent.message.completed": (base) => ({ type: "agent.message.completed", ...base, itemId: `msg-${base.turnId}`, text: fakeReply(scenarioText.say) }),
  "agent.reasoning.delta": (base) => ({ type: "agent.reasoning.delta", ...base, itemId: `think-${base.turnId}`, text: "Reading " }),
  "agent.reasoning.completed": (base) => ({ type: "agent.reasoning.completed", ...base, itemId: `think-${base.turnId}`, text: "Reading the notes" }),
  "command.started": (base) => ({ type: "command.started", ...base, itemId: `cmd-${base.turnId}`, command: "ls", cwd: "/workspace" }),
  "command.output": (base) => ({ type: "command.output", ...base, itemId: `cmd-${base.turnId}`, text: "notes.md\n" }),
  "command.exited": (base) => ({ type: "command.exited", ...base, itemId: `cmd-${base.turnId}`, exitCode: 0, output: "notes.md\n" }),
  "tool.started": (base) => ({ type: "tool.started", ...base, itemId: `tool-${base.turnId}`, toolName: "Read", displayName: "Read", summary: "notes.md", preview: { path: "notes.md" } }),
  "tool.output": (base) => ({ type: "tool.output", ...base, itemId: `tool-${base.turnId}`, text: "# Notes" }),
  "tool.completed": (base) => ({ type: "tool.completed", ...base, itemId: `tool-${base.turnId}`, toolName: "Read", displayName: "Read", status: "completed", durationMs: 12, output: "# Notes", preview: { path: "notes.md" } }),
  "context.usage": ({ threadId }) => ({ type: "context.usage", threadId, usedTokens: 50_000, windowTokens: 200_000 }),
  "plan.updated": (base) => ({ type: "plan.updated", ...base, items: [{ text: "Read the notes", status: "completed" }, { text: "Reply", status: "in_progress", activeText: "Replying" }], explanation: "Two steps" }),
  "approval.requested": () => ({ type: "approval.requested", requestId: "approval-1", approvalKind: "commandExecution", details: { command: "echo approved", cwd: "/workspace", reason: "e2e approval" } }),
  "approval.resolved": () => ({ type: "approval.resolved", requestId: "approval-1", decision: "accept" }),
  "input.requested": () => ({ type: "input.requested", requestId: "question-1", toolUseId: "tool-question-1", questions: [{ id: "q1", header: "Pick", question: "Which file?", options: [{ label: "notes.md", description: "The notes", preview: "# Notes" }], multiSelect: false, allowFreeform: true }] }),
  "input.answered": () => ({ type: "input.answered", requestId: "question-1", answers: { q1: "notes.md" } }),
  "input.cancelled": () => ({ type: "input.cancelled", requestId: "question-2", reason: "Skipped" }),
  "agent.status": (base) => ({ type: "agent.status", ...base, kind: "retrying", text: "API error, retrying", transient: true, tone: "warning", until: Date.now() + 30_000 }),
  "agent.error": () => ({ type: "agent.error", message: "A sample agent error" }),
  "agent.exited": () => ({ type: "agent.exited", exitCode: 0, signal: null }),
  "workspace.undoable": (base) => ({ type: "workspace.undoable", turnId: base.turnId, author: "Bob" }),
  "workspace.action.applied": (base) => ({ type: "workspace.action.applied", action: "revert-file", actorName: "Grace", turnId: base.turnId, paths: ["notes.md"], skipped: [] }),
};

const inProcessConfig: AgentConfig = {
  provider: "claude",
  displayName: "Claude",
  capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true, compaction: true },
  model: "m1",
  effort: "high",
  permissionMode: "ask",
  models: [
    { id: "m1", model: "m1", displayName: "M1", description: "", isDefault: true, defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }, { reasoningEffort: "low", description: "" }] },
  ],
};

const allProtocolCapabilities: ProtocolCapability[] = ["agent-config-v1", "generic-tools-v1", "structured-input-v1", "workspace-mirror-v1"];

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A participant on the in-memory transport, speaking the real session protocol. */
class InProcessParticipant {
  readonly messages: RoomServerMessage[] = [];
  conn = 0;
  private session: ParticipantSession | undefined;
  private readonly digests = new Map<DecisionKey, string>();

  constructor(
    readonly name: string,
    private readonly transport: InMemoryTransport,
    private readonly key: Buffer,
    private readonly hello: Omit<ParticipantHelloFields, "name" | "rejoin">,
    readonly rejoin: RejoinIdentity = newRejoinIdentity(),
  ) {}

  get selfId(): string | undefined {
    const welcome = [...this.messages].reverse().find((message) => message.type === "room.welcome");
    return welcome?.type === "room.welcome" ? welcome.selfId : undefined;
  }

  async connect(): Promise<void> {
    this.session = new ParticipantSession(this.key, { name: this.name, rejoin: this.rejoin, history: {}, ...this.hello });
    this.conn = this.transport.connect(this.name, (frame) => this.receive(frame));
    await tick();
    await tick();
  }

  private receive(frame: Uint8Array): void {
    const session = this.session;
    if (!session) return;
    const { reply, messages } = session.receive(frame);
    // The challenge arrives while `connect` is still assigning `conn`; answer once it has.
    if (reply) queueMicrotask(() => this.transport.fromParticipant(this.conn, reply));
    for (const message of messages) {
      this.messages.push(message);
      const events = message.type === "agent.event" ? [message.event] : message.type === "room.history" ? message.entries.flatMap((entry) => entry.message.type === "agent.event" ? [entry.message.event] : []) : [];
      for (const event of events) {
        if (event.type === "approval.requested" || event.type === "input.requested") this.digests.set(decisionKey(event), decisionDigest(event));
      }
    }
  }

  /** Send like RoomClient does: answers carry the digest of the request as this participant saw it. */
  async send(message: RoomClientMessage): Promise<void> {
    if (!this.session?.accepted) throw new Error(`${this.name} is not admitted`);
    let sent = message;
    if ((message.type === "approval.resolve" || message.type === "input.resolve") && !message.digest) {
      const digest = this.digests.get(decisionKey(message));
      if (digest) sent = { ...message, digest };
    }
    this.transport.fromParticipant(this.conn, this.session.seal(sent));
    await tick();
    await tick();
  }

  leave(): void { this.transport.leave(this.conn); }
}

/** Frames between RoomHost and in-process participants, recorded as the proxy would record them. */
class InMemoryTransport implements RoomTransport {
  readonly events: ProxyEvent[] = [];
  private host: RoomTransportEvents | undefined;
  private readonly endpoints = new Map<number, { name: string; deliver: (frame: Uint8Array) => void }>();
  private nextConn = 0;

  attach(events: RoomTransportEvents): void { this.host = events; }

  connect(name: string, deliver: (frame: Uint8Array) => void): number {
    const conn = ++this.nextConn;
    this.endpoints.set(conn, { name, deliver });
    this.events.push({ kind: "open", side: "client", conn, path: "/v3/rooms/in-process", who: name });
    this.host?.open(conn);
    return conn;
  }

  fromParticipant(conn: number, frame: Uint8Array): void {
    if (!this.endpoints.has(conn)) return;
    this.events.push({ kind: "binary", side: "client", conn, dir: "up", bytes: Buffer.from(frame) });
    this.host?.data(conn, frame);
  }

  send(conn: number, frame: Uint8Array): void {
    const endpoint = this.endpoints.get(conn);
    if (!endpoint) return;
    this.events.push({ kind: "binary", side: "client", conn, dir: "down", bytes: Buffer.from(frame) });
    endpoint.deliver(frame);
  }

  broadcast(frame: Uint8Array): void {
    for (const conn of [...this.endpoints.keys()]) this.send(conn, frame);
  }

  /** As the relay does: a fatal kick sends a coded fatal notice first; each kind closes with its close code. */
  kick(conn: number, reason: string, kind: KickKind = "removed"): void {
    if (!this.endpoints.has(conn)) return;
    const control = kickControl(conn, reason, kind);
    if (control.t !== "kick") return;
    const { code, fatal } = kickDisposition(control);
    if (fatal) this.events.push({ kind: "text", side: "client", conn, dir: "down", text: JSON.stringify({ t: "error", message: reason, fatal: true, code }) });
    this.events.push({ kind: "close", side: "client", conn, by: "relay", code, reason });
    this.endpoints.delete(conn);
    queueMicrotask(() => this.host?.close(conn));
  }

  leave(conn: number): void {
    if (!this.endpoints.delete(conn)) return;
    this.events.push({ kind: "close", side: "client", conn, by: "peer", code: 1000, reason: "Participant left" });
    this.host?.close(conn);
  }
}

/** The in-process features: everything but a process pause, which needs the host binary. */
export const inProcessFeatures: WireFeature[] = ["reviewer-invite", "digest"];

/**
 * This tree's RoomHost and ParticipantSession, with every AgentEvent variant
 * and every client message. Runs in well under a second.
 */
export async function runInProcessScenario(): Promise<ScenarioResult> {
  const code = generateRoomCode();
  const { secret, saved } = newHostIdentity();
  // A room that was handed over once, so its challenges carry the handoff.
  const heir = newRejoinIdentity();
  const identity = new HostIdentity(code, secret, delegatedHostIdentity(code, secret, new HostIdentity(code, secret, saved).delegate(rejoinPublicKey(heir)), heir));
  const room: CaptureRoom = { code, secret, reviewerSecret: newReviewerSecret() };
  const key = sessionKey(room.secret, code);
  const transport = new InMemoryTransport();
  const base = { threadId: "thread-1", turnId: "turn-1" };
  let turn = 0;
  const nextTurn = () => { turn += 1; return { threadId: base.threadId, turnId: `turn-${turn}` }; };
  const host: RoomHost = new RoomHost({
    roomId: code,
    hostName: "Hana",
    key,
    identity,
    transport,
    reviewer: { secret: room.reviewerSecret as string, code },
    onPrompt: async () => undefined,
    onSteer: async () => undefined,
    onInterrupt: async () => { host.publishAgentEvent({ type: "turn.completed", threadId: base.threadId, turnId: `turn-${turn}`, status: "interrupted" }); },
    onWorkspaceAction: async (participant, action) => {
      // As TurnHistory reports them: a rewind as an undo, a discarded hunk as a revert with `hunk`.
      const applied = action.action === "rewind" ? "undo-turn" : action.action === "revert-hunk" ? "revert-file" : action.action;
      host.publishAgentEvent({ type: "workspace.action.applied", action: applied, actorName: participant.name, ...(action.action === "revert-hunk" ? { hunk: true as const } : {}), ...("turnId" in action ? { turnId: action.turnId } : {}), paths: "path" in action ? [action.path] : ["notes.md"], skipped: [] });
    },
    onApproval: async (participant, requestId, decision, { feedback }) => { host.publishAgentEvent({ type: "approval.resolved", requestId, decision, ...(feedback ? { actorName: participant.name, feedback } : {}) }); },
    onInput: async (_participant, requestId, answers) => {
      host.publishAgentEvent(answers ? { type: "input.answered", requestId, answers } : { type: "input.cancelled", requestId, reason: "Skipped" });
    },
    onCheckpointRequest: (participantId) => { host.publishWorkspaceCheckpoint(checkpoint, participantId); },
  });
  const checkpoint = { sequence: 1, baseCommit: "a".repeat(40), commit: "b".repeat(40), ref: "refs/multicode/checkpoints/1", bundle: Buffer.from("a sample bundle, sealed in a real room").toString("base64"), createdAt: new Date().toISOString() };
  host.publishAgentConfig(inProcessConfig);
  const join = async (name: string, hello: Omit<ParticipantHelloFields, "name" | "rejoin">) => {
    const who = new InProcessParticipant(name, transport, key, { protocolCapabilities: allProtocolCapabilities, ...hello });
    await who.connect();
    if (!who.selfId) throw new Error(`${name} was not admitted`);
    return who;
  };
  const publish = async (...events: AgentEvent[]) => { for (const event of events) host.publishAgentEvent(event); await tick(); };

  const bob = await join("Bob", { requestedRole: "viewer", author: { name: "Bob", email: "bob@e2e.invalid" } });
  host.setParticipantCapabilities(bob.selfId as string, ["viewer", "prompter"]);
  const grace = await join("Grace", { reviewer: { secret: room.reviewerSecret as string, code } });
  await publish(sampleEvents["agent.started"](base));

  // A full turn: every streaming and tool event.
  await bob.send({ type: "prompt.submit", promptId: randomUUID(), text: scenarioText.say, model: "m1", effort: "high" });
  const say = nextTurn();
  await publish(
    sampleEvents["turn.started"](say),
    // A transient status (the working line only) and a persistent one (kept in history for Carol).
    sampleEvents["agent.status"](say),
    { type: "agent.status", threadId: say.threadId, turnId: say.turnId, kind: "model-rerouted", text: "Switched to M1", tone: "muted" },
    sampleEvents["agent.reasoning.delta"](say),
    sampleEvents["agent.reasoning.completed"](say),
    sampleEvents["plan.updated"](say),
    sampleEvents["command.started"](say),
    sampleEvents["command.output"](say),
    sampleEvents["command.exited"](say),
    sampleEvents["tool.started"](say),
    sampleEvents["tool.output"](say),
    sampleEvents["tool.completed"](say),
    sampleEvents["agent.message.delta"](say),
    sampleEvents["agent.message.completed"](say),
    sampleEvents["turn.usage"](say),
    sampleEvents["context.usage"](say),
    sampleEvents["turn.completed"](say),
    sampleEvents["workspace.undoable"](say),
  );

  // A diff, a preview, and a checkpoint Bob downloads and acknowledges.
  host.publishWorkspaceDiff({ revision: "rev-1", text: "diff --git a/notes.md b/notes.md\n+# Notes\n", truncated: false, createdAt: new Date().toISOString(), additions: 1, deletions: 0, files: [{ path: "notes.md", additions: 1, deletions: 0 }] });
  host.publishCollaborationEvent({ id: "preview-1", kind: "agent.preview", payload: "c2VhbGVk", sequence: 1, committedAt: new Date().toISOString(), actorId: "host" });
  host.publishWorkspaceCheckpoint(checkpoint);
  await tick();
  await bob.send({ type: "workspace.checkpoint.request", sequence: checkpoint.sequence });
  await bob.send({ type: "workspace.ack", sequence: checkpoint.sequence, commit: checkpoint.commit });

  // An approval (Bob is refused, Grace answers with a digest) and two questions.
  await bob.send({ type: "prompt.submit", promptId: randomUUID(), text: scenarioText.approve });
  const approve = nextTurn();
  await publish(sampleEvents["turn.started"](approve), sampleEvents["approval.requested"](approve));
  await bob.send({ type: "approval.resolve", requestId: "approval-1", decision: "accept" });
  await grace.send({ type: "approval.resolve", requestId: "approval-1", decision: "accept" });
  // A plan Grace sends back with changes (hostFeature.planFeedback).
  await publish({ type: "approval.requested", requestId: "plan-1", approvalKind: "claude.tool.ExitPlanMode", details: { toolName: "ExitPlanMode", input: { plan: "1. Read the notes" } }, request: { kind: "plan", title: "Approve this plan?", toolName: "ExitPlanMode", plan: "1. Read the notes" } });
  await grace.send({ type: "approval.resolve", requestId: "plan-1", decision: "decline", feedback: "Reply in one line" });
  await publish(sampleEvents["input.requested"](approve));
  await grace.send({ type: "input.resolve", requestId: "question-1", answers: { q1: "notes.md" } });
  await publish({ ...sampleEvents["input.requested"](approve), requestId: "question-2", toolUseId: "tool-question-2" } as AgentEvent);
  await grace.send({ type: "input.resolve", requestId: "question-2", answers: null });
  await publish({ ...sampleEvents["agent.message.completed"](approve), text: "approval answered" } as AgentEvent, sampleEvents["turn.completed"](approve));

  // The queue while a turn runs: update, remove, steer, settings, then an interrupt.
  await bob.send({ type: "prompt.submit", promptId: "hang", text: scenarioText.hang });
  const hang = nextTurn();
  await publish(sampleEvents["turn.started"](hang));
  await bob.send({ type: "prompt.submit", promptId: "queued-1", text: "say queued one" });
  await bob.send({ type: "prompt.submit", promptId: "queued-2", text: "say queued two" });
  await bob.send({ type: "prompt.update", promptId: "queued-1", text: "say queued one, edited", model: "m1", effort: "low" });
  await bob.send({ type: "prompt.remove", promptId: "queued-2" });
  await bob.send({ type: "prompt.steer", promptId: "queued-1" });
  await bob.send({ type: "agent.settings.update", model: "m1", effort: "low" });
  await bob.send({ type: "agent.interrupt.request" });

  // Grace undoes and reverts.
  await grace.send({ type: "workspace.action", action: { action: "revert-file", path: "notes.md" } });
  await grace.send({ type: "workspace.action", action: { action: "undo-turn", turnId: say.turnId } });

  // A prompt limit Bob has used up.
  host.setPromptLimit(1);
  await bob.send({ type: "prompt.submit", promptId: randomUUID(), text: scenarioText.overLimit });

  // The agent fails and exits.
  await publish(sampleEvents["agent.error"](base), sampleEvents["agent.exited"](base));

  // Bob reconnects while his old connection looks alive, then leaves; Carol joins late.
  // Like RoomClient, the reconnect names the room run and the last seq it saw, so it gets only the gap.
  const bobWelcome = bob.messages.find((message) => message.type === "room.welcome");
  const bobSeen = Math.max(0, ...bob.messages.flatMap((message) => message.type === "room.history" ? message.entries.map((entry) => entry.seq) : [message.seq ?? 0]));
  const history = bobWelcome?.type === "room.welcome" && bobWelcome.epoch ? { epoch: bobWelcome.epoch, after: bobSeen } : {};
  const bobAgain = new InProcessParticipant("Bob", transport, key, { protocolCapabilities: allProtocolCapabilities, history }, bob.rejoin);
  await bobAgain.connect();
  bobAgain.leave();
  await tick();
  await join("Carol", {});

  host.close();
  await tick();
  return { room, events: transport.events, outcomes: {}, status: [] };
}
