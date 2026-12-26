/**
 * Captures saved-room fixtures: what a host leaves on disk for a restarted
 * host to carry its room on (room state, the checkout's pointer, the session
 * marker and the checkout lease), templated so any later build can rebuild it
 * (packages/cli/src/room/compat-fixtures.ts) and must resume it
 * (room-state.compat.test.ts, saved-room-resume.test.ts). See
 * compat-fixtures/README.md.
 *
 *   npm run compat:capture -- room-state                      # every scenario
 *   npm run compat:capture -- room-state --scenario pause-rich
 *
 * `npm run compat:capture` runs this file; without `room-state` first it
 * hands its arguments to the wire capture (capture-wire.js). Build this tree
 * first (scripts/build-locked.sh or `npm run build`).
 *
 * Process scenarios run the real host binary with a fake Codex against an
 * in-process relay (or `--local`) and stop it with SIGTERM (a pause) or
 * SIGKILL (a crash). The in-process `maximal` scenario drives this tree's
 * RoomHost, TurnHistory and RoomTranscript directly, so it has the fields the
 * fake Codex never produces (Claude's agent mode and sandbox, turn costs,
 * questions).
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  ParticipantSession,
  decisionDigest,
  delegatedHostIdentity,
  generateRoomCode,
  HostIdentity,
  newRejoinIdentity,
  newHostIdentity,
  newReviewerSecret,
  rejoinPublicKey,
  parseInvite,
  roomJoinUrl,
  sessionKey,
  type AgentConfig,
  type AgentEvent,
  type ParticipantHelloFields,
  type RejoinIdentity,
  type RoomClientMessage,
  type RoomServerMessage,
} from "@multicode/protocol";
import { RoomClient } from "@multicode/room-client";
import { hostFreshWorkspace, materializeRoomStateFixture, sanitizeSessionId, readRoomStateFixtures, roomStateFixturesRoot, type RoomStateFixtureFiles, type RoomStateFixtureMeta } from "@multicode/cli/dist/room/compat-fixtures.js";
import { RoomHost, type RoomTransport, type RoomTransportEvents } from "@multicode/cli/dist/room/room-host.js";
import { RoomStateStore, savedAgentModeFields, savedClaudeSandbox, savedConversation, type SavedRoom } from "@multicode/cli/dist/room/room-state.js";
import { currentRoomStateVersion } from "@multicode/cli/dist/room/room-state-schema.js";
import { TurnHistory } from "@multicode/cli/dist/workspace-actions.js";
import { EventLog, cleanup, makeMachine, makeRepo, savedRoomFiles, spawnHost, startRelay, temporaryDirectory, vscodeHostArgs, type HostProcess, type Machine } from "../harness/harness.js";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(import.meta.dirname, "../../../..");

// ---------------------------------------------------------------------------
// What a capture collects

interface Captured {
  scenario: string;
  mode: RoomStateFixtureMeta["mode"];
  machine: Machine;
  repo: string;
  identities: Array<{ participant: string; identity: RejoinIdentity }>;
}

const pkcs8Of = (identity: RejoinIdentity) => identity.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");

// ---------------------------------------------------------------------------
// Participants of a process host: real RoomClients with fixed rejoin identities

interface Joined {
  name: string;
  client: RoomClient;
  messages: EventLog<RoomServerMessage>;
  selfId(): string | undefined;
  send(message: RoomClientMessage): void;
}

const clients = new Set<RoomClient>();

function join(invite: string, name: string, options: { relayUrl: string; identity: RejoinIdentity; author?: { name: string; email: string } }): Joined {
  const messages = new EventLog<RoomServerMessage>();
  let selfId: string | undefined;
  const client = new RoomClient({
    invite: parseInvite(invite, options.relayUrl),
    hello: { name, rejoin: options.identity, protocolCapabilities: ["agent-config-v1", "generic-tools-v1", "structured-input-v1"], ...(options.author ? { author: options.author } : {}) },
    reconnectDelayMs: 100,
    onMessage: (message) => {
      if (message.type === "room.welcome") selfId = message.selfId;
      messages.push(message);
    },
  });
  clients.add(client);
  client.start();
  return {
    name,
    client,
    messages,
    selfId: () => selfId,
    send: (message) => { if (!client.send(message)) throw new Error(`${name} could not send ${message.type}`); },
  };
}

const agentEventOf = (message: RoomServerMessage) => (message.type === "agent.event" ? message.event : undefined);

async function welcomed(who: Joined): Promise<void> {
  await who.messages.waitFor((message) => message.type === "room.welcome", { what: `${who.name}'s welcome` });
}

async function agentEvent<T extends AgentEvent["type"]>(who: Joined, type: T, from = 0): Promise<Extract<AgentEvent, { type: T }>> {
  const message = await who.messages.waitFor((candidate) => agentEventOf(candidate)?.type === type, { from, what: `${who.name} to see ${type}` });
  return agentEventOf(message) as Extract<AgentEvent, { type: T }>;
}

function submit(who: Joined, text: string, settings: { model?: string; effort?: string } = {}): string {
  const promptId = `prompt-${who.name.toLowerCase()}-${Math.random().toString(36).slice(2, 10)}`;
  who.send({ type: "prompt.submit", promptId, text, ...settings });
  return promptId;
}

/** Wait until the host has saved a room state that satisfies `predicate`. */
async function savedState(machine: Machine, host: HostProcess, predicate: (state: SavedRoom) => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const [file] = (await savedRoomFiles(machine)).states;
    if (file) {
      const state = await readFile(file, "utf8").then((text) => JSON.parse(text) as SavedRoom, () => undefined);
      if (state && predicate(state)) return;
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for the host to save ${what} (stderr: ${host.stderr().slice(-800)})`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function stopHost(host: HostProcess, signal: "SIGTERM" | "SIGKILL"): Promise<void> {
  host.signal(signal);
  const exited = await host.exited;
  if (signal === "SIGTERM" && exited.code !== 0) throw new Error(`The host did not pause cleanly (${JSON.stringify(exited)}): ${host.stderr().slice(-800)}`);
  for (const client of clients) client.close();
  clients.clear();
}

function identities(...names: string[]): Map<string, RejoinIdentity> {
  return new Map(names.map((name) => [name, newRejoinIdentity()]));
}

const listed = (map: Map<string, RejoinIdentity>) => [...map].map(([participant, identity]) => ({ participant, identity }));

// ---------------------------------------------------------------------------
// Process scenarios

async function relayHost(machine: Machine, repo: string) {
  const relay = await startRelay();
  const host = spawnHost(vscodeHostArgs("codex", "Hana", relay.url), { machine, cwd: repo });
  const invite = await host.invite();
  return { relay, host, invite };
}

/** The smallest paused relay room: one participant, nothing run. */
async function minimalRelay(): Promise<Captured> {
  const machine = await makeMachine();
  const repo = await makeRepo(machine);
  const people = identities("Alice");
  const { relay, host, invite } = await relayHost(machine, repo);
  const alice = join(invite.token, "Alice", { relayUrl: relay.url, identity: people.get("Alice") as RejoinIdentity });
  await welcomed(alice);
  await savedState(machine, host, (state) => state.room.returning.length === 1, "Alice");
  await stopHost(host, "SIGTERM");
  return { scenario: "minimal-relay", mode: "process", machine, repo, identities: listed(people) };
}

/** A `--local` room with a public URL for invitations. */
async function localPublicUrl(): Promise<Captured> {
  const machine = await makeMachine();
  const repo = await makeRepo(machine);
  const people = identities("Alice");
  const host = spawnHost(["room", "host", "--agent", "codex", "--name", "Hana", "--local", "--port", "0", "--public-url", "wss://tunnel.fixtures.invalid"], { machine, cwd: repo });
  let state: SavedRoom | undefined;
  await savedState(machine, host, (saved) => { state = saved; return saved.transport.kind === "local" && saved.transport.port > 0; }, "the local room");
  const saved = state as SavedRoom & { transport: { kind: "local"; port: number } };
  const invite = `${roomJoinUrl(`ws://127.0.0.1:${saved.transport.port}`, saved.code).toString()}#token=${saved.code}.${saved.secret}`;
  const alice = join(invite, "Alice", { relayUrl: "ws://127.0.0.1:9", identity: people.get("Alice") as RejoinIdentity });
  await welcomed(alice);
  await savedState(machine, host, (candidate) => candidate.room.returning.length === 1, "Alice");
  await stopHost(host, "SIGTERM");
  return { scenario: "local-public-url", mode: "process", machine, repo, identities: listed(people) };
}

/**
 * Everything a pause can hold: a reviewer by invite, a revoked reviewer, a
 * queued prompt with a model and effort, prompt records with an author, a
 * prompt limit, an undone turn, a turn still running with an open approval,
 * and a diff.
 */
async function pauseRich(): Promise<Captured> {
  const machine = await makeMachine();
  const repo = await makeRepo(machine);
  const people = identities("Alice", "Bob", "Grace", "Rita");
  const { relay, host, invite } = await relayHost(machine, repo);
  const reviewerToken = invite.reviewerToken as string;
  const as = (name: string) => people.get(name) as RejoinIdentity;
  const alice = join(invite.token, "Alice", { relayUrl: relay.url, identity: as("Alice") });
  const bob = join(invite.token, "Bob", { relayUrl: relay.url, identity: as("Bob"), author: { name: "Bob Builder", email: "bob@fixtures.invalid" } });
  const grace = join(reviewerToken, "Grace", { relayUrl: relay.url, identity: as("Grace") });
  const rita = join(reviewerToken, "Rita", { relayUrl: relay.url, identity: as("Rita") });
  for (const who of [alice, bob, grace, rita]) await welcomed(who);
  const command = (text: string) => { host.stdin.write(`${text}\n`); };

  // Bob's turn changes a file and is interrupted; Grace undoes it.
  submit(bob, "hang while Bob edits");
  const editTurn = (await agentEvent(bob, "turn.started")).turnId;
  await writeFile(path.join(repo, "notes.txt"), "Bob's notes\n");
  bob.send({ type: "agent.interrupt.request" });
  await agentEvent(bob, "turn.completed");
  // The host publishes the turn's diff as it ends.
  await bob.messages.waitFor((message) => message.type === "workspace.diff" && message.diff.text.includes("notes.txt"), { what: "the diff of Bob's turn" });
  await bob.messages.waitFor((message) => agentEventOf(message)?.type === "workspace.undoable" && (agentEventOf(message) as { turnId: string | null }).turnId === editTurn, { what: "Bob's turn to be undoable" });
  grace.send({ type: "workspace.action", action: { action: "undo-turn", turnId: editTurn } });
  await agentEvent(grace, "workspace.action.applied");

  // A prompt limit, and Rita loses the reviewer role she had from the invite.
  command("/limit 5");
  await alice.messages.waitFor((message) => message.type === "room.usage" && message.promptLimit === 5, { what: "the prompt limit" });
  // A spending cap far above what the fake agent costs, so the room keeps running.
  command("/spend 100");
  await alice.messages.waitFor((message) => message.type === "room.usage" && message.spendLimitUsd === 100, { what: "the spending cap" });
  command("/revoke Rita reviewer");
  await rita.messages.waitFor((message) => message.type === "participant.capabilities" && message.participantId === rita.selfId() && !message.capabilities.includes("reviewer"), { what: "Rita's reviewer role to be revoked" });

  // Alice's turn asks for approval and is still running at the pause, with a change it made so far.
  const before = alice.messages.items.length;
  submit(alice, "approve the command");
  await agentEvent(alice, "approval.requested", before);
  await writeFile(path.join(repo, "draft.txt"), "Alice's draft\n");

  // Bob queues a prompt with a model and effort behind it.
  const queued = submit(bob, "say queued by Bob", { model: "fake-model", effort: "medium" });
  await bob.messages.waitFor((message) => message.type === "prompt.queued" && message.prompt.promptId === queued, { what: "Bob's prompt to be queued" });
  await stopHost(host, "SIGTERM");
  return { scenario: "pause-rich", mode: "process", machine, repo, identities: listed(people) };
}

/** A host killed mid-turn: the last periodic save, and the lease it never released. */
async function crashMidTurn(): Promise<Captured> {
  const machine = await makeMachine();
  const repo = await makeRepo(machine);
  const people = identities("Alice");
  const { relay, host, invite } = await relayHost(machine, repo);
  const alice = join(invite.token, "Alice", { relayUrl: relay.url, identity: people.get("Alice") as RejoinIdentity });
  await welcomed(alice);
  submit(alice, "hang until the host is killed");
  await agentEvent(alice, "turn.started");
  await savedState(machine, host, (state) => (state.turns.active?.length ?? 0) > 0, "the running turn");
  await stopHost(host, "SIGKILL");
  return { scenario: "crash-mid-turn", mode: "process", machine, repo, identities: listed(people) };
}

// ---------------------------------------------------------------------------
// In-process: every optional field

/** Frames between a RoomHost and in-process participants. */
class MemoryTransport implements RoomTransport {
  private events: RoomTransportEvents | undefined;
  private readonly peers = new Map<number, (frame: Uint8Array) => void>();
  private next = 0;
  attach(events: RoomTransportEvents): void { this.events = events; }
  connect(deliver: (frame: Uint8Array) => void): number {
    const conn = ++this.next;
    this.peers.set(conn, deliver);
    this.events?.open(conn);
    return conn;
  }
  fromPeer(conn: number, frame: Uint8Array): void { this.events?.data(conn, frame); }
  send(conn: number, frame: Uint8Array): void { this.peers.get(conn)?.(frame); }
  broadcast(frame: Uint8Array): void { for (const deliver of [...this.peers.values()]) deliver(frame); }
  kick(conn: number): void { if (this.peers.delete(conn)) queueMicrotask(() => this.events?.close(conn)); }
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

async function memoryParticipant(transport: MemoryTransport, key: Buffer, hello: ParticipantHelloFields) {
  const session = new ParticipantSession(key, hello);
  const messages: RoomServerMessage[] = [];
  let conn = 0;
  conn = transport.connect((frame) => {
    const { reply, messages: received } = session.receive(frame);
    if (reply) queueMicrotask(() => transport.fromPeer(conn, reply));
    messages.push(...received);
  });
  await tick();
  await tick();
  const welcome = messages.find((message) => message.type === "room.welcome");
  if (welcome?.type !== "room.welcome") throw new Error(`${hello.name} was not admitted`);
  return {
    id: welcome.selfId,
    messages,
    send: async (message: RoomClientMessage) => { transport.fromPeer(conn, session.seal(message)); await tick(); await tick(); },
    leave: async () => { transport.kick(conn); await tick(); },
  };
}

const claudeConfig: AgentConfig = {
  provider: "claude",
  displayName: "Claude",
  capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true },
  model: "m1",
  effort: "high",
  permissionMode: "auto-edit",
  models: [{ id: "m1", model: "m1", displayName: "M1", description: "", isDefault: true, defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }] }],
};

/** This tree's RoomHost, TurnHistory and RoomTranscript, with Claude-only events and every optional field. */
async function maximal(): Promise<Captured> {
  const machine = await makeMachine();
  const repo = await makeRepo(machine);
  // The workspace functions run in this process: keep the developer's git settings out of them.
  for (const name of ["GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) process.env[name] = machine.env[name];
  const people = identities("Bob", "Grace", "Rita", "Nora", "Vic");
  const as = (name: string) => people.get(name) as RejoinIdentity;
  const code = generateRoomCode();
  const roomId = code.replace("-", "");
  const { hosted } = await hostFreshWorkspace({ repo, home: machine.home, roomId });
  const workspace = hosted.workspacePath;

  // Turns: one that changed a file, one undone, and one still running.
  const turns = new TurnHistory(workspace);
  await turns.beforePrompt("Bob");
  turns.turnStarted("turn-1");
  await writeFile(path.join(workspace, "notes.md"), "# Notes\n");
  await turns.turnCompleted("turn-1");
  await turns.beforePrompt("Grace");
  turns.turnStarted("turn-2");
  await writeFile(path.join(workspace, "draft.md"), "draft\n");
  await turns.turnCompleted("turn-2");
  await turns.apply({ action: "undo-turn", turnId: "turn-2" }, "Grace");
  await turns.beforePrompt("Bob");
  turns.turnStarted("turn-3");
  await writeFile(path.join(workspace, "notes.md"), "# Notes\n\nIn progress.\n");

  const { secret, saved: firstIdentity } = newHostIdentity();
  // Handed over once, so the saved identity holds a handoff.
  const heir = newRejoinIdentity();
  const hostIdentity = delegatedHostIdentity(code, secret, new HostIdentity(code, secret, firstIdentity).delegate(rejoinPublicKey(heir)), heir);
  const reviewerSecret = newReviewerSecret();
  const key = sessionKey(secret, code);
  const transport = new MemoryTransport();
  const host = new RoomHost({
    roomId,
    hostName: "Hana",
    key,
    identity: new HostIdentity(code, secret, hostIdentity),
    transport,
    reviewer: { secret: reviewerSecret, code },
    onPrompt: async () => undefined,
    onSteer: async () => undefined,
    onInterrupt: async () => undefined,
    onWorkspaceAction: async () => undefined,
    onApproval: async () => undefined,
    onInput: async (_participant, requestId, answers) => { host.publishAgentEvent(answers ? { type: "input.answered", requestId, answers } : { type: "input.cancelled", requestId, reason: "Skipped" }); },
    onCheckpointRequest: () => undefined,
  });
  host.publishAgentConfig(claudeConfig);
  const capabilities = ["agent-config-v1", "generic-tools-v1", "structured-input-v1"] as const;
  const bob = await memoryParticipant(transport, key, { name: "Bob", rejoin: as("Bob"), history: {}, author: { name: "Bob Builder", email: "bob@fixtures.invalid" }, protocolCapabilities: [...capabilities] });
  const grace = await memoryParticipant(transport, key, { name: "Grace", rejoin: as("Grace"), history: {}, reviewer: { secret: reviewerSecret, code }, protocolCapabilities: [...capabilities] });
  const rita = await memoryParticipant(transport, key, { name: "Rita", rejoin: as("Rita"), history: {}, author: { name: "Rita Reviewer", email: "rita@fixtures.invalid" }, reviewer: { secret: reviewerSecret, code }, protocolCapabilities: [...capabilities] });
  host.setParticipantCapabilities(rita.id, ["viewer", "prompter"]);
  // Nora is away when Vic loses the prompter role, so she comes back as a viewer.
  const nora = await memoryParticipant(transport, key, { name: "Nora", rejoin: as("Nora"), history: {}, protocolCapabilities: [...capabilities] });
  await nora.leave();
  const vic = await memoryParticipant(transport, key, { name: "Vic", rejoin: as("Vic"), history: {}, protocolCapabilities: [...capabilities] });
  host.setParticipantCapabilities(vic.id, ["viewer"]);
  const publish = async (...events: AgentEvent[]) => { for (const event of events) host.publishAgentEvent(event); await tick(); };
  const thread = { threadId: "session-1" };
  await publish({ type: "agent.started", ...thread });

  // Bob's turn: a question Grace answers, and its cost.
  await bob.send({ type: "prompt.submit", promptId: "prompt-1", text: "Read the notes" });
  const first = { ...thread, turnId: "turn-1" };
  const question: AgentEvent = { type: "input.requested", requestId: "question-1", toolUseId: "tool-question-1", questions: [{ id: "q1", header: "Pick", question: "Which file?", options: [{ label: "notes.md", description: "The notes", preview: "# Notes" }], multiSelect: false, allowFreeform: true }] };
  await publish({ type: "turn.started", ...first }, question);
  await grace.send({ type: "input.resolve", requestId: "question-1", answers: { q1: "notes.md" }, digest: decisionDigest(question as Extract<AgentEvent, { type: "input.requested" }>) });
  // Bob's next prompt waits, and Rita changes it before it runs.
  await bob.send({ type: "prompt.submit", promptId: "prompt-2", text: "Edit the notes" });
  await rita.send({ type: "prompt.update", promptId: "prompt-2", text: "Edit the notes, briefly" });
  await publish(
    { type: "agent.message.completed", ...first, itemId: "msg-1", text: "The notes say hello." },
    { type: "turn.usage", ...first, tokens: 1_234, costUsd: 0.0125 },
    { type: "turn.completed", ...first, status: "completed" },
    { type: "workspace.undoable", turnId: "turn-1", author: "Bob" },
  );

  // A turn still running, waiting on an approval, with a prompt queued behind it.
  const running = { ...thread, turnId: "turn-3" };
  await publish({ type: "turn.started", ...running }, { type: "approval.requested", requestId: "approval-1", approvalKind: "commandExecution", details: { command: "echo approved", cwd: workspace, reason: "fixture approval" } });
  // A one-pixel GIF: the queue keeps what is attached, never its bytes.
  // The host's own changes to a plan count as a prompt of theirs.
  host.recordPlanFeedback(undefined, "Keep the notes short");
  await bob.send({ type: "prompt.submit", promptId: "prompt-3", text: "Then summarize", model: "m1", effort: "high", images: [{ mediaType: "image/gif", data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" }] });
  await rita.send({ type: "prompt.update", promptId: "prompt-3", text: "Then summarize them" });
  host.setPromptLimit(5);
  host.setSpendLimit(25);
  host.publishWorkspaceDiff({ revision: "rev-1", text: "diff --git a/notes.md b/notes.md\n+In progress.\n", truncated: false, createdAt: new Date().toISOString(), additions: 1, deletions: 0, files: [{ path: "notes.md", additions: 1, deletions: 0 }] });
  await tick();

  const settings = host.agentSettings();
  const saved: SavedRoom = {
    version: currentRoomStateVersion,
    roomId,
    code,
    secret,
    reviewerSecret,
    hostIdentity,
    transport: { kind: "relay", url: "wss://relay.fixtures.invalid", resumeToken: newReviewerSecret() },
    workspace,
    baseCommit: hosted.baseCommit,
    agent: { provider: "claude", threadId: thread.threadId, ...settings, ...savedAgentModeFields("claude", claudeConfig.permissionMode), ...savedClaudeSandbox("claude", { claudeSandbox: true, claudeSandboxAllowDomain: ["registry.npmjs.org"] }), ...savedConversation({ conversationTurns: () => [
      { turnId: "turn-1", start: "00000000-0000-4000-8000-000000000001", end: "00000000-0000-4000-8000-000000000002", first: true },
      { turnId: "turn-3", start: "00000000-0000-4000-8000-000000000003", steered: true },
    ] }) },
    hostName: "Hana",
    // Offered away once, over a relay that kept the old access working.
    handedTo: "Grace",
    pid: process.pid,
    checkpoint: { sequence: 1, parent: hosted.checkpointCommit },
    room: host.snapshot(),
    turns: turns.snapshot(),
  };
  host.close();
  await new RoomStateStore(path.join(machine.home, ".multicode")).save(saved);
  return { scenario: "maximal", mode: "in-process", machine, repo, identities: listed(people) };
}

const scenarios: Record<string, () => Promise<Captured>> = {
  "minimal-relay": minimalRelay,
  "local-public-url": localPublicUrl,
  "pause-rich": pauseRich,
  "crash-mid-turn": crashMidTurn,
  maximal,
};

// ---------------------------------------------------------------------------
// Templating

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return (await execFileAsync("git", ["-C", cwd, ...args], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })).stdout;
}

async function blobText(cwd: string, hash: string, env: NodeJS.ProcessEnv): Promise<string> {
  const bytes = (await execFileAsync("git", ["-C", cwd, "cat-file", "blob", hash], { env, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 })).stdout;
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error(`Blob ${hash} is not UTF-8 text; fixtures only hold text files`);
  return text;
}

const escapeForJson = (value: string) => JSON.stringify(value).slice(1, -1);

function replaceAll(texts: Record<string, string>, actual: string, placeholder: string): void {
  if (!actual) return;
  const needle = escapeForJson(actual);
  for (const name of Object.keys(texts)) texts[name] = (texts[name] as string).split(needle).join(`{{${placeholder}}}`);
}

/** Turn what the host left on disk into a fixture's templates and files.json. */
async function template(captured: Captured): Promise<{ templates: Record<string, string>; files: RoomStateFixtureFiles }> {
  const { machine, repo } = captured;
  const env = machine.env;
  const [statePath, ...extraStates] = (await savedRoomFiles(machine)).states;
  const [pointerPath, ...extraPointers] = (await savedRoomFiles(machine)).pointers;
  if (!statePath || !pointerPath || extraStates.length || extraPointers.length) throw new Error("Expected exactly one saved room and one pointer");
  const state = JSON.parse(await readFile(statePath, "utf8")) as Record<string, any>;
  const pointer = JSON.parse(await readFile(pointerPath, "utf8")) as Record<string, any>;
  // The marker sits in the workspace package's session directory, named by the lower-case room ID.
  const sessionId = sanitizeSessionId(String(state.roomId));
  const sessionDirectory = path.join(machine.home, ".multicode", "sessions", sessionId);
  const marker = JSON.parse(await readFile(path.join(sessionDirectory, ".multicode-session.json"), "utf8")) as Record<string, any>;
  const gitDirectory = path.resolve(repo, (await git(repo, ["rev-parse", "--git-common-dir"], env)).trim());
  const leasePath = path.join(gitDirectory, "multicode", "checkout-lease.json");
  const lease = existsSync(leasePath) ? JSON.parse(await readFile(leasePath, "utf8")) as Record<string, any> : undefined;

  // Values that are numbers, or that the room generated, by field.
  state.pid = "{{PID}}";
  if (state.transport.kind === "local") state.transport.port = "{{PORT}}";
  pointer.aliveAt = "{{ALIVE_AT}}";
  Object.assign(marker, { roomId: "{{SESSION_ID}}", ...(typeof marker.creationNonce === "string" ? { creationNonce: "{{NONCE}}" } : {}) });
  if (lease) Object.assign(lease, { roomId: "{{SESSION_ID}}", pid: "{{PID}}", nonce: "{{NONCE}}", createdAt: "{{CREATED_AT}}" });
  const texts: Record<string, string> = {
    state: `${JSON.stringify(state, null, 2)}\n`,
    pointer: `${JSON.stringify(pointer, null, 2)}\n`,
    marker: `${JSON.stringify(marker, null, 2)}\n`,
    ...(lease ? { lease: `${JSON.stringify(lease, null, 2)}\n` } : {}),
  };

  // Machine-specific strings, longest first so a path is replaced before the directory it is in.
  const strings: Array<[string, string]> = [
    [leasePath, "LEASE_PATH"],
    [sessionDirectory, "SESSION_DIR"],
    [String(state.workspace), "WORKSPACE"],
    [machine.home, "HOME"],
    [String(state.secret), "SECRET"],
    ...(state.reviewerSecret ? [[String(state.reviewerSecret), "REVIEWER_SECRET"] as [string, string]] : []),
    ...(state.transport.kind === "relay" ? [[String(state.transport.resumeToken), "RESUME_TOKEN"], [String(state.transport.url), "RELAY_URL"]] as Array<[string, string]> : []),
    [String(state.code), "CODE"],
    [String(state.roomId), "ROOM_ID"],
  ];
  for (const [actual, placeholder] of strings.sort((a, b) => b[0].length - a[0].length)) replaceAll(texts, actual, placeholder);

  // Git objects: name each one, then record what it holds.
  const names = new Map<string, string>();
  const counters = { commit: 0, tree: 0 };
  const kinds = new Map<string, "commit" | "tree">();
  const nameOf = async (hash: string): Promise<string> => {
    const known = names.get(hash);
    if (known) return known;
    const kind = (await git(repo, ["cat-file", "-t", hash], env).catch(() => "")).trim();
    if (kind !== "commit" && kind !== "tree") throw new Error(`${hash} in the saved room is not a commit or tree in the room's repository`);
    kinds.set(hash, kind);
    const name = hash === state.baseCommit ? "BASE_COMMIT" : kind === "commit" ? `COMMIT_${++counters.commit}` : `TREE_${++counters.tree}`;
    names.set(hash, name);
    return name;
  };
  const objectId = /\b[0-9a-f]{40}(?:[0-9a-f]{24})?\b/g;
  for (const text of Object.values(texts)) for (const hash of text.match(objectId) ?? []) await nameOf(hash);
  const refs: Record<string, string> = {};
  for (const line of (await git(repo, ["for-each-ref", "--format=%(refname) %(objectname)"], env)).split("\n").filter(Boolean)) {
    const [ref, hash] = line.split(" ") as [string, string];
    refs[ref.split(String(state.roomId)).join("{{ROOM_ID}}").split(sessionId).join("{{SESSION_ID}}")] = await nameOf(hash);
  }
  const commits: RoomStateFixtureFiles["commits"] = [];
  const visited = new Set<string>();
  const visit = async (hash: string): Promise<void> => {
    if (visited.has(hash)) return;
    visited.add(hash);
    const body = await git(repo, ["cat-file", "commit", hash], env);
    const split = body.indexOf("\n\n");
    const headers = body.slice(0, split).split("\n");
    const tree = headers.find((line) => line.startsWith("tree "))?.slice(5) as string;
    const parents = headers.filter((line) => line.startsWith("parent ")).map((line) => line.slice(7));
    for (const parent of parents) { await nameOf(parent); await visit(parent); }
    commits.push({ id: await nameOf(hash), tree: await nameOf(tree), parents: await Promise.all(parents.map(nameOf)), message: body.slice(split + 2) });
  };
  for (const [hash, kind] of [...kinds]) if (kind === "commit") await visit(hash);
  const trees: RoomStateFixtureFiles["trees"] = {};
  for (const [hash, kind] of kinds) {
    if (kind !== "tree") continue;
    const entries: Record<string, string> = {};
    for (const entry of (await git(repo, ["ls-tree", "-r", "-z", "--full-tree", hash], env)).split("\0").filter(Boolean)) {
      const [info, file] = entry.split("\t") as [string, string];
      const [mode, type, blob] = info.split(" ") as [string, string, string];
      if (mode !== "100644" || type !== "blob") throw new Error(`${file} in tree ${hash} is ${mode} ${type}; fixtures only hold regular files`);
      entries[file] = await blobText(repo, blob, env);
    }
    trees[names.get(hash) as string] = entries;
  }
  for (const [hash, name] of names) replaceAll(texts, hash, name);
  const leftovers = [machine.home, repo, String(state.secret), String(state.roomId), sessionId, ...(state.reviewerSecret ? [String(state.reviewerSecret)] : [])];
  for (const [name, text] of Object.entries(texts)) {
    const leftover = leftovers.find((value) => text.toLowerCase().includes(value.toLowerCase()));
    if (leftover) throw new Error(`The ${name} template still holds ${leftover}`);
  }

  const worktree: Record<string, string> = {};
  for (const file of (await git(repo, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], env)).split("\0").filter(Boolean).sort()) {
    const full = path.join(repo, file);
    if (existsSync(full)) worktree[file] = await readFile(full, "utf8");
  }
  const head = (await git(repo, ["symbolic-ref", "HEAD"], env)).trim();
  return { templates: texts, files: { trees, commits, refs, head, worktree } };
}

// ---------------------------------------------------------------------------
// Writing a fixture

async function writer(): Promise<{ appVersion: string; writerSha: string; dirty: boolean }> {
  const appVersion = (JSON.parse(await readFile(path.join(repositoryRoot, "apps/vscode/package.json"), "utf8")) as { version: string }).version;
  const writerSha = (await execFileAsync("git", ["-C", repositoryRoot, "rev-parse", "HEAD"])).stdout.trim();
  const dirty = (await execFileAsync("git", ["-C", repositoryRoot, "status", "--porcelain", "--untracked-files=no"])).stdout.trim() !== "";
  return { appVersion, writerSha, dirty };
}

async function capture(name: string): Promise<string> {
  const captured = await (scenarios[name] as () => Promise<Captured>)();
  const { templates, files } = await template(captured);
  const build = await writer();
  // The version the store wrote, which is the lowest that holds the room (roomStateFileVersion), not always the current one.
  const written = (JSON.parse(templates.state as string) as { version: number }).version;
  const directory = path.join(roomStateFixturesRoot, `v${written}`, `${build.writerSha.slice(0, 12)}-${captured.scenario}`);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  const fileNames: Record<string, string> = { state: "room-state.json", pointer: "pointer.json", marker: "session-marker.json", lease: "lease.json" };
  for (const [kind, text] of Object.entries(templates)) await writeFile(path.join(directory, fileNames[kind] as string), text);
  await writeFile(path.join(directory, "files.json"), `${JSON.stringify(files, null, 2)}\n`);
  const meta: RoomStateFixtureMeta = {
    appVersion: build.appVersion,
    writerSha: build.writerSha,
    ...(build.dirty ? { dirty: true } : {}),
    scenario: captured.scenario,
    mode: captured.mode,
    rejoinIdentities: captured.identities.map(({ participant, identity }) => ({ participant, pkcs8: pkcs8Of(identity) })),
    expect: { undoTarget: null },
  };
  await writeFile(path.join(directory, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);

  // Rebuild it the way the tests will, and record what this build makes of it.
  const fixture = (await readRoomStateFixtures()).find((candidate) => candidate.directory === directory);
  if (!fixture) throw new Error(`Could not read back ${directory}`);
  const home = await temporaryDirectory("mc-home-");
  const materialized = await materializeRoomStateFixture(fixture, { home, repo: await temporaryDirectory("mc-repo-") });
  const loaded = await new RoomStateStore(materialized.dataDirectory).load(materialized.workspace);
  if (loaded.status !== "ok" || loaded.warnings.length) throw new Error(`The captured room does not load cleanly: ${JSON.stringify(loaded).slice(0, 500)}`);
  const turns = new TurnHistory(materialized.workspace);
  await turns.restore(loaded.room.turns);
  meta.expect = { undoTarget: turns.undoTarget() ?? null };
  await writeFile(path.join(directory, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
  return directory;
}

async function main(argv: string[]): Promise<void> {
  if (argv[0] !== "room-state") {
    // The wire capture, in its own process: it runs only as a script.
    const child = spawn(process.execPath, [path.join(import.meta.dirname, "capture-wire.js"), ...argv], { stdio: "inherit" });
    const [code] = await new Promise<[number | null]>((resolve) => child.once("exit", (exitCode) => resolve([exitCode])));
    if (code !== 0) throw new Error(`The wire capture failed (exit ${String(code)})`);
    return;
  }
  const chosen: string[] = [];
  for (let index = 1; index < argv.length; index += 1) {
    if (argv[index] !== "--scenario") throw new Error(`Unknown argument ${argv[index]}; use --scenario <${Object.keys(scenarios).join("|")}>`);
    const name = argv[++index];
    if (!name || !(name in scenarios)) throw new Error(`--scenario takes one of ${Object.keys(scenarios).join(", ")}`);
    chosen.push(name);
  }
  for (const name of chosen.length ? chosen : Object.keys(scenarios)) {
    try {
      console.log(`Captured ${path.relative(repositoryRoot, await capture(name))}`);
    } finally {
      await cleanup();
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(() => process.exit(0), (error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  });
}
