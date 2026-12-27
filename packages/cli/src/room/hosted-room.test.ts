import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createConnection, createServer, type Socket } from "node:net";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { PromptStoppedError, clientFeature, closeCode, decisionDigest, decodeTransferPackage, delegatedHostIdentity, diffHunks, HostIdentity, hostingClientFeatures, hostUiEnv, invitedHostKey, newRejoinIdentity, newReviewerSecret, parseInvite, reviewerSeed, sessionStatusFdEnv, type AgentAdapter, type AgentConfig, type AgentEvent, type HostControl, type HostDelegation, type QueuedPrompt, type RejoinIdentity, type RoomServerMessage, type SavedHostIdentity, type SessionStatusEvent, type TransferOffer, type WorkspaceAction, type WorkspaceDiff } from "@multicode/protocol";
import { CodexAppServerAdapter, type CodexSpawn, createAgentAdapter, readProjectCommands } from "@multicode/agent-adapters";
import { RelayServer } from "@multicode/relay";
import { RoomClient, type RoomClientStatus } from "@multicode/room-client";
import { controlAddress, HostControlClient, LocalIpcServer, sessionEndpoint, writeSessionToken } from "@multicode/session-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { endRoom } from "../host.js";
import { expandFileMentionsWithReport } from "../workspace-actions.js";
import type { HostReporter } from "./host-reporter.js";
import { agentPromptText, HostedRoom, stopPlan, withCommand, withImageNote, withWorkspaceChanges, workspaceChangeNote, type HostedRoomOptions } from "./hosted-room.js";
import { endPausedRoom, launchOptions } from "./resume.js";
import { RoomStateStore, type SavedRoom } from "./room-state.js";
import { handoffNoteFile } from "./transfer-package.js";
import { TransferReceiver, isTransferServerMessage } from "./transfer-receiver.js";
import { DirectTransport, RelayTransport } from "./transports.js";

const run = promisify(execFile);
// Short on purpose: the control socket lives under HOME, and a Unix socket path must fit in about 104 bytes.
const temporaryRoot = process.platform === "win32" ? tmpdir() : "/tmp";
const directories: string[] = [];
const temporary = async (prefix: string) => { const directory = await realpath(await mkdtemp(path.join(temporaryRoot, prefix))); directories.push(directory); return directory; };

const config: AgentConfig = {
  provider: "codex",
  displayName: "Codex",
  capabilities: { modelSelection: false, effortSelection: false, steering: false, interruption: true, approvals: true, structuredQuestions: false },
  models: [],
};

/** An agent that records what reached it, starts a turn per prompt and never finishes one; `gate` holds `start` until released. */
function scriptedAgent(gate: Promise<void> = Promise.resolve(), agentConfig: AgentConfig = config) {
  const log: string[] = [];
  const pending: AgentEvent[] = [];
  let wake: () => void = () => undefined;
  let ended = false;
  let turns = 0;
  const finish = () => { ended = true; wake(); };
  const adapter: AgentAdapter = {
    provider: "codex",
    start: async () => { await gate; log.push("start"); return { threadId: "thread-1" }; },
    configuration: () => agentConfig,
    sendPrompt: async (prompt) => {
      log.push(`prompt:${prompt.text}`);
      const turnId = `turn-${++turns}`;
      pending.push({ type: "turn.started", threadId: "thread-1", turnId });
      wake();
      return { turnId };
    },
    steer: async () => ({ turnId: "steer" }),
    interrupt: async () => undefined,
    resolveApproval: async () => undefined,
    resolveInput: async () => undefined,
    async *events() {
      for (;;) {
        const event = pending.shift();
        if (event) { yield event; continue; }
        if (ended) return;
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    },
    stop: async () => finish(),
  };
  /** Sends an event from the agent, as if it had happened. */
  const emit = (event: AgentEvent) => { pending.push(event); wake(); };
  return { adapter, log, finish, emit };
}

/** A Codex app-server with MultiCode's permission profile that ends each turn as soon as it starts, telling `asked` every request. */
function lineCodex(asked: (method: string, params: Record<string, unknown>) => void): CodexSpawn {
  const stdout = new PassThrough(), stderr = new PassThrough();
  const send = (message: Record<string, unknown>) => { stdout.write(`${JSON.stringify(message)}\n`); };
  let turns = 0;
  const results: Record<string, (params: Record<string, unknown>) => Record<string, unknown>> = {
    "permissionProfile/list": () => ({ data: [{ id: "multicode-room", allowed: true }] }),
    "model/list": () => ({ data: [{ id: "gpt-test", model: "gpt-test", displayName: "GPT Test", description: "", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [] }] }),
    "config/read": () => ({ config: { mcp_servers: {} } }),
    "thread/start": () => ({ thread: { id: "thr" }, model: "gpt-test", activePermissionProfile: { id: "multicode-room" } }),
    "thread/resume": (params) => ({ thread: { id: params.threadId }, model: "gpt-test", activePermissionProfile: { id: "multicode-room" } }),
    "turn/start": () => {
      const turn = { id: `turn_${++turns}` };
      setTimeout(() => {
        send({ method: "turn/started", params: { threadId: "thr", turn } });
        send({ method: "turn/completed", params: { threadId: "thr", turn: { ...turn, status: "completed" } } });
      }, 5);
      return { turn };
    },
  };
  const stdin = new PassThrough();
  createInterface({ input: stdin }).on("line", (line) => {
    const { id, method, params = {} } = JSON.parse(line) as { id?: number; method: string; params?: Record<string, unknown> };
    asked(method, params);
    if (id !== undefined) send({ id, result: results[method]?.(params) ?? {} });
  });
  const exits: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  return () => ({
    stdin, stdout, stderr,
    kill: (signal = "SIGTERM") => { setImmediate(() => { for (const exit of exits.splice(0)) exit(null, signal); stdout.end(); stderr.end(); }); },
    onExit: (listener) => { exits.push(listener); },
    onError: () => undefined,
  });
}

describe("HostedRoom", () => {
  const home = process.env.HOME;
  const profile = process.env.USERPROFILE;
  const cwd = process.cwd();
  let repo: string;
  let relay: RelayServer;
  let relayUrl: string;
  let store: RoomStateStore;
  const rooms: HostedRoom[] = [];
  const clients: RoomClient[] = [];
  const readies: Parameters<HostReporter["ready"]>[0][] = [];
  const statuses: SessionStatusEvent[] = [];
  const takeovers: RelayTransport[] = [];
  /** The connection states reported for the terminal UI. */
  const connections: string[] = [];
  /** Status kinds and `ready`, in the order they were reported. */
  const order: string[] = [];
  const errors: string[] = [];
  const reporter: HostReporter = { info: () => undefined, warn: () => undefined, error: (line) => { errors.push(line); }, status: (event) => { statuses.push(event); order.push(event.kind); }, connection: (state) => { connections.push(state); }, agentEvent: () => undefined, roomEvent: () => undefined, ready: (details) => { readies.push(details); order.push("ready"); } };

  // `multicode end` and the session paths find the room's files under os.homedir(), which reads USERPROFILE on Windows and HOME elsewhere.
  beforeAll(async () => { process.env.HOME = process.env.USERPROFILE = await temporary("mc-home-"); });
  afterAll(async () => {
    process.env.HOME = home;
    if (profile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = profile;
    // Windows releases a closed file watcher's handle on the directory asynchronously, so rmdir can briefly see EBUSY.
    await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })));
  });

  beforeAll(async () => {
    relay = new RelayServer({ logger: () => undefined, viewerAssets: { html: "viewer", script: "code", style: "theme" } });
    relayUrl = `ws://127.0.0.1:${(await relay.listen({ host: "127.0.0.1", port: 0 })).port}`;
  });
  afterAll(async () => { await relay.close(); });

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    for (const room of rooms.splice(0)) await room.stop();
    for (const takeover of takeovers.splice(0)) await takeover.close();
    readies.length = 0;
    statuses.length = 0;
    connections.length = 0;
    order.length = 0;
    errors.length = 0;
    delete process.env[hostUiEnv];
    delete process.env[sessionStatusFdEnv];
    process.chdir(cwd);
  });

  async function freshRepo(): Promise<void> {
    repo = await temporary("mc-repo-");
    for (const args of [["init", "-q"], ["config", "user.email", "t@example.com"], ["config", "user.name", "T"]]) await run("git", args, { cwd: repo });
    await writeFile(path.join(repo, "README.md"), "# room\n");
    await run("git", ["add", "."], { cwd: repo });
    await run("git", ["commit", "-qm", "base"], { cwd: repo });
    process.chdir(repo);
    store = new RoomStateStore(path.join(process.env.HOME as string, ".multicode"));
  }

  async function open(agent: ReturnType<typeof scriptedAgent>, saved?: SavedRoom, url = relayUrl): Promise<HostedRoom> {
    const requested = { name: "Ada", listen: "127.0.0.1", port: "0", relay: url, agent: "codex" };
    const options: HostedRoomOptions = saved ? launchOptions(requested, "codex", saved) : { ...requested, agent: "codex" };
    const room = await HostedRoom.open(saved, options, { store, reporter, createAdapter: async () => agent.adapter });
    rooms.push(room);
    return room;
  }

  async function savedRoom(): Promise<SavedRoom> {
    const loaded = await store.load(repo);
    if (loaded.status !== "ok") throw new Error(`No saved room: ${loaded.status}`);
    return loaded.room;
  }

  it("creates a dedicated browser link over host IPC, rotates it and revokes it", async () => {
    await freshRepo();
    const room = await open(scriptedAgent());
    await room.start();
    const control = HostControlClient.forSession(room.status().roomId);
    const invite = await control.request({ type: "viewer-invite", action: "share" });
    const page = new URL(invite.url!);
    expect(page.pathname).toBe("/watch/");
    expect(await (await fetch(page)).text()).toBe("viewer");
    expect(invite.url).not.toContain(readies[0]!.token);
    const [, code, id] = page.hash.split("/");
    const feed = page.origin + "/v3/watch/" + code + "/" + id;
    await expect.poll(async () => (await fetch(feed)).status).toBe(200);
    expect(room.viewerInvite("status")).toEqual({ active: true, expires: invite.expires });
    const replacement = room.viewerInvite("share-patches");
    expect(replacement.url).not.toBe(invite.url);
    await expect.poll(async () => (await fetch(feed)).status).toBe(410);
    const current = feed.slice(0, -22) + new URL(replacement.url!).hash.split("/")[2];
    await expect.poll(async () => (await fetch(current)).status).toBe(200);
    expect(await control.request({ type: "viewer-invite", action: "stop" })).toEqual({ active: false });
    await expect.poll(async () => (await fetch(current)).status).toBe(410);
  });

  it("saves the conversation as a redacted, script-free HTML file over host IPC", async () => {
    await freshRepo();
    const agent = scriptedAgent();
    const room = await open(agent);
    await room.start();
    const control = HostControlClient.forSession(room.status().roomId);
    await control.request({ type: "prompt", text: "Deploy with ghp_0123456789abcdefghijABCDEFGHIJ <b>now</b>" });
    await vi.waitFor(() => expect(agent.log).toContain("prompt:Deploy with ghp_0123456789abcdefghijABCDEFGHIJ <b>now</b>"), { timeout: 5_000 });
    agent.emit({ type: "agent.reasoning.completed", threadId: "thread-1", turnId: "turn-1", itemId: "r", text: "private thoughts" });
    agent.emit({ type: "agent.message.completed", threadId: "thread-1", turnId: "turn-1", itemId: "m", text: `Done in ${repo}/src.` });
    await vi.waitFor(() => expect(room.room.snapshot().transcript.entries.some((entry) => entry.message.type === "agent.event" && entry.message.event.type === "agent.message.completed")).toBe(true), { timeout: 5_000 });

    const saved = await control.request({ type: "share.export" });
    expect(path.dirname(saved.path)).toBe(path.join(process.env.HOME as string, ".multicode", "shares"));
    expect(saved).toMatchObject({ entries: 2, truncated: false });
    const html = await readFile(saved.path, "utf8");
    expect(saved.bytes).toBe(Buffer.byteLength(html));
    expect(html).toContain("Deploy with [REDACTED] &lt;b&gt;now&lt;/b&gt;");
    expect(html).toContain("Done in ./src.");
    expect(html).not.toMatch(/ghp_|private thoughts|<script/);

    // Someone the conversation names who left without a prompt is no less a person in it.
    const zebedee: RoomClient = new RoomClient({ invite: parseInvite(readies[0]?.token as string, relayUrl), hello: { name: "Zebedee", history: {} }, reconnectDelayMs: 100, onMessage: (message) => { if (message.type === "room.welcome") zebedee.close(); } });
    zebedee.start();
    await vi.waitFor(() => { expect(room.room.names()).toContain("Zebedee"); expect(room.room.participants()).toEqual([]); }, { timeout: 5_000 });
    agent.emit({ type: "agent.message.completed", threadId: "thread-1", turnId: "turn-1", itemId: "m2", text: "As Zebedee asked." });
    await vi.waitFor(() => expect(JSON.stringify(room.room.snapshot().transcript)).toContain("As Zebedee asked."), { timeout: 5_000 });
    const chosen = path.join(repo, "..", `${path.basename(repo)}-share.html`);
    directories.push(chosen);
    await expect(control.request({ type: "share.export", path: chosen, anonymize: true })).resolves.toMatchObject({ path: chosen, entries: 3 });
    expect(await readFile(chosen, "utf8")).not.toMatch(/\bAda\b|Zebedee/i);
    await expect(control.request({ type: "share.export", path: "relative.html" })).rejects.toThrow(/absolute/);
  });

  it("drops what a reviewer allowed for the session as soon as the host takes the role away", async () => {
    await freshRepo();
    const agent = scriptedAgent();
    const room = await open(agent);
    await room.start();
    const messages: RoomServerMessage[] = [];
    const grace = new RoomClient({ invite: parseInvite(readies[0]?.token as string, relayUrl), hello: { name: "Grace", rejoin: newRejoinIdentity(), history: {} }, onMessage: (message) => { messages.push(message); } });
    clients.push(grace);
    grace.start();
    await vi.waitFor(() => expect(room.room.participants()).toHaveLength(1), { timeout: 5_000 });
    const participantId = room.room.participants()[0]!.id;
    room.room.setParticipantCapabilities(participantId, ["viewer", "prompter", "reviewer"]);
    const asked = (requestId: number) => messages.flatMap((message) => message.type === "agent.event" && message.event.type === "approval.requested" && message.event.requestId === requestId ? [message.event] : [])[0];
    const ask = (requestId: number) => agent.emit({ type: "approval.requested", requestId, approvalKind: "item/commandExecution/requestApproval", details: { kind: "command" }, request: { kind: "command", title: "Allow Codex to run a command?", command: "ls", cwd: repo } });
    ask(1);
    await vi.waitFor(() => expect(asked(1)).toBeDefined(), { timeout: 5_000 });
    grace.send({ type: "approval.resolve", requestId: 1, decision: "accept", scope: "session", digest: decisionDigest(asked(1)!) });
    await vi.waitFor(() => expect(room.status().sessionGrants).toHaveLength(1), { timeout: 5_000 });
    room.room.setParticipantCapabilities(participantId, ["viewer", "prompter"]);
    await vi.waitFor(() => expect(JSON.stringify(messages)).toContain("Grace is no longer a reviewer"), { timeout: 5_000 });
    room.room.setParticipantCapabilities(participantId, ["viewer", "prompter", "reviewer"]);
    expect(room.status().sessionGrants).toEqual([]);
    ask(2);
    await vi.waitFor(() => expect(asked(2)).toBeDefined(), { timeout: 5_000 });
  });

  it("(a) holds a prompt sent over IPC during start until the agent has started", async () => {
    await freshRepo();
    let release: () => void = () => undefined;
    const agent = scriptedAgent(new Promise<void>((resolve) => { release = resolve; }));
    const room = await open(agent);
    const starting = room.start();
    await expect(HostControlClient.forSession(room.status().roomId).request({ type: "prompt", text: "early" })).resolves.toEqual({ queued: true });
    // Still queued: nothing was handed to the agent.
    expect(room.room.snapshot().queue.map((prompt) => prompt.text)).toEqual(["early"]);
    expect(agent.log).toEqual([]);
    release();
    await starting;
    await vi.waitFor(() => expect(agent.log).toEqual(["start", "prompt:early"]), { timeout: 5_000 });
  });

  it("(b) carries a paused room on: its queue, roles and transcript, ending the turn that was running", async () => {
    await freshRepo();
    const first = scriptedAgent();
    const room = await open(first);
    await room.start();
    const messages: RoomServerMessage[] = [];
    const grace = new RoomClient({ invite: parseInvite(readies[0]?.token as string, relayUrl), hello: { name: "Grace", rejoin: newRejoinIdentity(), history: {} }, reconnectDelayMs: 100, onMessage: (message) => { messages.push(message); } });
    clients.push(grace);
    grace.start();
    await vi.waitFor(() => expect(messages.some((message) => message.type === "room.welcome")).toBe(true), { timeout: 5_000 });
    await room.execute({ type: "role", participant: room.room.participants()[0]!.id, capability: "reviewer", grant: true });
    await room.execute({ type: "prompt", text: "first" });
    await room.execute({ type: "prompt", text: "second" });
    await vi.waitFor(() => expect(room.room.snapshot().transcript.entries.some((entry) => entry.message.type === "agent.event" && entry.message.event.type === "turn.started")).toBe(true), { timeout: 5_000 });
    await room.pause();
    expect(await room.done).toBe("paused");
    expect(first.log).toEqual(["start", "prompt:first"]);

    const second = scriptedAgent();
    const resumed = await open(second, await savedRoom());
    const restored = resumed.room.snapshot();
    expect(restored.queue.map((prompt) => prompt.text)).toEqual(["second"]);
    expect(restored.returning.map(([, remembered]) => remembered.capabilities)).toEqual([expect.arrayContaining(["reviewer"])]);
    expect(restored.transcript.entries.map((entry) => entry.message.type === "agent.event" ? entry.message.event : undefined)).toContainEqual(
      expect.objectContaining({ type: "turn.completed", turnId: "turn-1", status: "interrupted" }));
    // The restored queue, too, waits for the agent.
    expect(second.log).toEqual([]);
    await resumed.start();
    await vi.waitFor(() => expect(second.log).toEqual(["start", "prompt:second"]), { timeout: 5_000 });
  });

  it("(stop) never sends the agent a prompt that was stopped while the host prepared it", async () => {
    await freshRepo();
    const agent = scriptedAgent();
    const room = await open(agent);
    await room.start();
    await room.execute({ type: "prompt", text: "first" });
    await room.execute({ type: "interrupt" });
    await room.execute({ type: "prompt", text: "second" });
    await vi.waitFor(() => expect(agent.log).toEqual(["start", "prompt:second"]), { timeout: 5_000 });
  });

  it("(stop) charges nobody for a prompt the agent was stopped from taking, and tells the next one what that one would have said", async () => {
    await freshRepo();
    const agent = scriptedAgent();
    const room = await open(agent);
    await room.start();
    await writeFile(path.join(repo, "README.md"), "# changed\n");
    await room.execute({ type: "workspace.action", action: { action: "revert-file", path: "README.md" } });
    const { sendPrompt } = agent.adapter;
    const stopped = vi.fn<AgentAdapter["sendPrompt"]>().mockRejectedValue(new PromptStoppedError());
    agent.adapter.sendPrompt = stopped;
    await room.execute({ type: "prompt", text: "first" });
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledOnce(), { timeout: 5_000 });
    agent.adapter.sendPrompt = sendPrompt;
    await room.execute({ type: "prompt", text: "second" });
    await vi.waitFor(() => expect(agent.log.at(-1)).toMatch(/README\.md[^]*second$/), { timeout: 5_000 });
    expect(room.room.usageReport().usage).toMatchObject([{ prompts: 1 }]);
  });

  it("(newcomers) tells the program that started it when newcomers start as viewers, after a restart too", async () => {
    await freshRepo();
    const said = () => statuses.splice(0).flatMap((status) => status.kind === "newcomers" ? [status.viewing] : []);
    const room = await open(scriptedAgent());
    await room.start();
    let welcomed = false;
    const grace = new RoomClient({ invite: parseInvite(readies[0]?.token as string, relayUrl), hello: { name: "Grace", rejoin: newRejoinIdentity(), history: {} }, reconnectDelayMs: 100, onMessage: (message) => { welcomed ||= message.type === "room.welcome"; } });
    clients.push(grace);
    grace.start();
    await vi.waitFor(() => expect(welcomed).toBe(true), { timeout: 5_000 });
    expect(said()).toEqual([]);
    await room.execute({ type: "role", participant: room.room.participants()[0]!.id, capability: "prompter", grant: false });
    expect(said()).toEqual([true]);
    await room.execute({ type: "allow-newcomers" });
    expect(said()).toEqual([false]);
    await room.execute({ type: "role", participant: room.room.participants()[0]!.id, capability: "prompter", grant: true });
    await room.execute({ type: "role", participant: room.room.participants()[0]!.id, capability: "prompter", grant: false });
    await room.pause();
    await room.done;
    said();
    await (await open(scriptedAgent(), await savedRoom())).start();
    expect(said()).toEqual([true]);
  });

  it("(b2) tells a room saved before Codex had modes which mode Codex now uses, once", async () => {
    await freshRepo();
    const sandboxed: AgentConfig = { ...config, permissionMode: "sandboxed", permissionModes: ["sandboxed", "ask", "auto-edit", "plan"] };
    const notices = (room: HostedRoom) => room.room.snapshot().transcript.entries.flatMap((entry) => entry.message.type === "agent.event" && entry.message.event.type === "agent.status" && entry.message.event.kind === "mode" ? [entry.message.event.text] : []);
    const first = await open(scriptedAgent(Promise.resolve(), sandboxed));
    await first.start();
    expect(notices(first)).toEqual([]);
    await first.pause();
    expect(await first.done).toBe("paused");
    // As an older CLI saved it: no approval mode for Codex.
    const legacy = await savedRoom();
    expect(legacy.agent.permissionMode).toBe("sandboxed");
    delete legacy.agent.permissionMode;

    const resumed = await open(scriptedAgent(Promise.resolve(), sandboxed), legacy);
    await resumed.start();
    expect(notices(resumed)).toEqual(["Codex now uses sandboxed mode; the host can change it with /mode"]);
    await resumed.pause();
    expect(await resumed.done).toBe("paused");
    // Saved with its mode now, so the next resume says nothing new.
    expect((await savedRoom()).agent.permissionMode).toBe("sandboxed");
    const again = await open(scriptedAgent(Promise.resolve(), sandboxed), await savedRoom());
    await again.start();
    expect(notices(again)).toEqual(["Codex now uses sandboxed mode; the host can change it with /mode"]);
  });

  it("(sandbox) saves a Claude room's sandbox as v2, and a resume without the flag keeps it and its domains", async () => {
    await freshRepo();
    const requested = { name: "Ada", listen: "127.0.0.1", port: "0", relay: relayUrl, agent: "claude" };
    const launched: HostedRoomOptions[] = [];
    const openClaude = async (options: HostedRoomOptions, saved?: SavedRoom) => {
      const room = await HostedRoom.open(saved, options, { store, reporter, createAdapter: async (launch) => { launched.push(launch); return scriptedAgent().adapter; } });
      rooms.push(room);
      return room;
    };
    const first = await openClaude({ ...requested, agent: "claude", claudeSandbox: true, claudeSandboxAllowDomain: ["registry.npmjs.org"] });
    await first.start();
    await first.pause();
    expect(await first.done).toBe("paused");
    const saved = await savedRoom();
    expect(saved.agent.claudeSandbox).toEqual({ allowedDomains: ["registry.npmjs.org"] });
    const file = path.join(process.env.HOME as string, ".multicode", "sessions", saved.roomId, "room-state.json");
    expect(JSON.parse(await readFile(file, "utf8")).version).toBe(2);

    const resumed = await openClaude(launchOptions(requested, "claude", saved, { info: () => undefined, warn: () => undefined }), saved);
    await resumed.start();
    expect(launched[1]).toMatchObject({ claudeSandbox: true, claudeSandboxAllowDomain: ["registry.npmjs.org"] });
    await resumed.pause();
    const again = await savedRoom();
    expect(again.agent.claudeSandbox).toEqual({ allowedDomains: ["registry.npmjs.org"] });
    // End it on the relay, which counts paused rooms against this address's limit. Its saved pid is this test's.
    await expect(endPausedRoom(store, again, () => false)).resolves.toBe("ended");
  });

  it("(rewind) takes the agent's conversation back with the files, saves where its turns sit, and follows a new thread", async () => {
    await freshRepo();
    const agent = scriptedAgent(Promise.resolve(), { ...config, capabilities: { ...config.capabilities, conversationRewind: true } });
    const rewinds: string[] = [];
    let saved = [{ turnId: "turn-1", start: "s1", end: "e1", first: true as const }, { turnId: "turn-2", start: "s2", end: "e2" }];
    agent.adapter.conversationTurns = () => saved;
    agent.adapter.rewindConversation = async (turnId) => {
      rewinds.push(turnId);
      saved = [];
      return { rewound: true, threadId: "thread-2", turnIds: ["turn-1", "turn-2"] };
    };
    const room = await open(agent);
    await room.start();
    for (const text of ["first", "second"]) {
      await room.execute({ type: "prompt", text });
      await vi.waitFor(() => expect(agent.log.at(-1)).toBe(`prompt:${text}`), { timeout: 5_000 });
      const turnId = `turn-${text === "first" ? 1 : 2}`;
      await vi.waitFor(() => expect(room.room.snapshot().transcript.entries.some((entry) => entry.message.type === "agent.event" && entry.message.event.type === "turn.started" && entry.message.event.turnId === turnId)).toBe(true), { timeout: 5_000 });
      agent.emit({ type: "turn.completed", threadId: "thread-1", turnId, status: "completed" });
      await vi.waitFor(() => expect(room.room.snapshot().transcript.entries.some((entry) => entry.message.type === "agent.event" && entry.message.event.type === "turn.completed" && entry.message.event.turnId === turnId)).toBe(true), { timeout: 5_000 });
    }
    await room.pause();
    expect((await savedRoom()).agent.conversation).toEqual([{ turnId: "turn-1", start: "s1", end: "e1", first: true }, { turnId: "turn-2", start: "s2", end: "e2" }]);
    await room.done;

    const resumed = await open(agent, await savedRoom());
    await resumed.start();
    // Nothing changed files, so only the conversation goes back.
    const event = await resumed.execute({ type: "workspace.action", action: { action: "rewind", turnId: "turn-1", conversation: true } });
    expect(rewinds).toEqual(["turn-1"]);
    expect(event).toMatchObject({ action: "undo-turn", turnId: "turn-1", turnIds: [], paths: [], conversation: { turnIds: ["turn-1", "turn-2"] } });
    await resumed.pause();
    const after = await savedRoom();
    expect(after.agent.threadId).toBe("thread-2");
    expect(after.agent.conversation).toBeUndefined();
    // Not left open on the shared relay, which takes only so many rooms from one network.
    const last = await open(agent, after);
    await last.start();
    await last.end();
  });

  it("(save) has a prompt limit and a waiting prompt on disk within a moment, for a host that is killed", async () => {
    await freshRepo();
    const room = await open(scriptedAgent());
    await room.start();
    await room.execute({ type: "prompt", text: "first" });
    // Once its turn has started and is saved, nothing but the changes below saves the room again at once.
    await vi.waitFor(async () => expect((await savedRoom()).room.transcript.entries.some((entry) => entry.message.type === "agent.event" && entry.message.event.type === "turn.started")).toBe(true), { timeout: 5_000 });
    await room.execute({ type: "prompt", text: "waiting" });
    room.room.setPromptLimit(7);
    await vi.waitFor(async () => {
      const saved = await savedRoom();
      expect(saved.room.promptLimit).toBe(7);
      expect(saved.room.queue.map((queued) => queued.text)).toEqual(["waiting"]);
    }, { timeout: 2_500 });
  });

  it("(moved) keeps a prompt the agent never got when MultiCode ends it, and runs it in the same conversation once restarted", async () => {
    await freshRepo();
    const agents = path.join(repo, "AGENTS.md");
    await writeFile(path.join(repo, "rules.md"), "rules\n");
    await symlink("rules.md", agents);
    await run("git", ["add", "."], { cwd: repo });
    await run("git", ["commit", "-qm", "rules"], { cwd: repo });
    const asked: Array<{ run: number; method: string; params: Record<string, unknown> }> = [];
    const openCodex = async (launch: number, saved?: SavedRoom) => {
      const requested = { name: "Ada", listen: "127.0.0.1", port: "0", relay: relayUrl, agent: "codex" as const };
      const room = await HostedRoom.open(saved, saved ? launchOptions(requested, "codex", saved) : requested, { store, reporter, createAdapter: async (options) => new CodexAppServerAdapter({
        spawnProcess: lineCodex((method, params) => asked.push({ run: launch, method, params })),
        policy: { home: process.env.HOME as string, dataDirectory: path.join(process.env.HOME as string, ".multicode"), platform: "linux" },
        sandboxSelfTest: false,
        onDiagnostic: () => undefined,
        ...(options.resumeSessionId ? { resumeThreadId: options.resumeSessionId } : {}),
      }) });
      rooms.push(room);
      await room.start();
      return room;
    };
    const turns = (run: number) => asked.filter((request) => request.run === run && request.method === "turn/start").map((request) => (request.params.input as Array<{ text?: string }>)[0]?.text);
    const events = (room: HostedRoom) => room.room.snapshot().transcript.entries.flatMap((entry) => entry.message.type === "agent.event" ? [entry.message.event] : []);

    const room = await openCodex(1);
    const messages: RoomServerMessage[] = [];
    const grace = new RoomClient({ invite: parseInvite(readies[0]?.token as string, relayUrl), hello: { name: "Grace", rejoin: newRejoinIdentity(), history: {} }, reconnectDelayMs: 100, onMessage: (message) => { messages.push(message); } });
    clients.push(grace);
    grace.start();
    await vi.waitFor(() => expect(messages.some((message) => message.type === "room.welcome")).toBe(true), { timeout: 5_000 });
    await room.execute({ type: "prompt", text: "first" });
    await vi.waitFor(() => expect(events(room).some((event) => event.type === "turn.completed")).toBe(true), { timeout: 5_000 });
    await rm(agents);
    await writeFile(agents, "a command's\n");
    await room.execute({ type: "prompt", text: "second" });
    await room.execute({ type: "prompt", text: "third" });
    await vi.waitFor(() => expect(room.room.queueHoldState()).toEqual({ reason: "agent-exited" }), { timeout: 5_000 });
    await vi.waitFor(() => expect(events(room).filter((event) => event.type === "agent.exited")).toHaveLength(1), { timeout: 5_000 });
    expect(room.room.snapshot().queue.map((prompt) => prompt.text)).toEqual(["second", "third"]);
    expect(room.room.usageReport().usage).toMatchObject([{ prompts: 1 }]);
    expect(turns(1)).toEqual(["first"]);
    // Everyone sees it back in the queue, not failed.
    await vi.waitFor(() => expect(messages.some((message) => message.type === "agent.event" && message.event.type === "agent.exited")).toBe(true), { timeout: 5_000 });
    const second = room.room.snapshot().queue[0]!.promptId;
    expect(messages.flatMap((message) => message.type === "prompt.started" && message.prompt.promptId === second ? [message.type] : message.type === "prompt.removed" && message.promptId === second ? [message.type] : message.type === "prompt.queued" && message.prompt.promptId === second ? [`${message.type} ${message.position}`] : [])).toEqual(["prompt.queued 1", "prompt.started", "prompt.removed", "prompt.queued 1"]);
    expect(messages.some((message) => message.type === "room.error")).toBe(false);

    await room.pause();
    const resumed = await openCodex(2, await savedRoom());
    await vi.waitFor(() => expect(turns(2)).toEqual(["second", "third"]), { timeout: 5_000 });
    expect(asked.filter((request) => request.run === 2 && request.method.startsWith("thread/st")).map((request) => request.method)).toEqual([]);
    expect(asked.find((request) => request.run === 2 && request.method === "thread/resume")?.params).toMatchObject({ threadId: "thr", config: { "permissions.multicode-room.filesystem": { [agents]: "read" } } });
    expect(resumed.room.queueHoldState()).toBeUndefined();
  });

  it("(c) forgets its state when ended, but keeps a resumed room's whose reopen failed", async () => {
    await freshRepo();
    const room = await open(scriptedAgent());
    await room.start();
    await savedRoom();
    await room.stop();
    expect((await store.load(repo)).status).toBe("none");

    const paused = await open(scriptedAgent());
    await paused.start();
    await paused.pause();
    const saved = await savedRoom();
    // The relay is unreachable, so the room is not taken back.
    const offline = await open(scriptedAgent(), { ...saved, transport: { kind: "relay", url: "ws://127.0.0.1:9", resumeToken: saved.transport.kind === "relay" ? saved.transport.resumeToken : "" } }, "ws://127.0.0.1:9");
    await expect(offline.start()).rejects.toThrow();
    await offline.stop();
    expect((await store.load(repo)).status).toBe("ok");
  });

  /** A relay on a full network: it refuses every resume as busy, and answers an end with `answerEnd`. Records what hosts sent it. */
  async function fullNetworkRelay(answerEnd: (socket: WebSocket) => void) {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise((resolve) => server.once("listening", resolve));
    const hellos: HostControl[] = [];
    server.on("connection", (socket) => socket.once("message", (data) => {
      const hello = JSON.parse(data.toString()) as HostControl;
      hellos.push(hello);
      if (hello.t === "resume" && hello.end) { answerEnd(socket); return; }
      socket.send(JSON.stringify({ t: "error", message: "This network already has 5 open rooms", fatal: true, code: closeCode.busy }));
      socket.close(closeCode.busy, "This network already has 5 open rooms");
    }));
    return { url: `ws://127.0.0.1:${(server.address() as { port: number }).port}`, hellos, close: () => new Promise<void>((resolve) => { for (const client of server.clients) client.terminate(); server.close(() => resolve()); }) };
  }

  /** Pause a room, then restart it against `url` and end it over IPC with `end` while its reopen is still trying. */
  async function endDuringBusyReopen(url: string, hellos: HostControl[], end: (roomId: string) => Promise<void>) {
    await freshRepo();
    const paused = await open(scriptedAgent());
    await paused.start();
    await paused.pause();
    const saved = await savedRoom();
    const resumeToken = saved.transport.kind === "relay" ? saved.transport.resumeToken : "";
    // The real relay still holds the paused room; this test's relay stands in for a full network.
    await new RelayTransport(relayUrl).endPausedRoom(saved.code, resumeToken);
    const resumed = await open(scriptedAgent(), { ...saved, transport: { kind: "relay", url, resumeToken } }, url);
    const starting = resumed.start();
    await vi.waitFor(() => expect(hellos).toHaveLength(1));
    await end(resumed.status().roomId);
    // Its start gives up quietly: the room was ended, not lost.
    await expect(starting).resolves.toBeUndefined();
    expect(await resumed.done).toBe("ended");
    return { saved, resumeToken };
  }

  it("(c2) ends a resumed room on the relay when ended while a full network holds up its reopen, and forgets it", async () => {
    const relayed = await fullNetworkRelay((socket) => {
      socket.send(JSON.stringify({ t: "error", message: "The host ended the room", fatal: true, code: closeCode.ended }));
      socket.close(closeCode.ended, "The host ended the room");
    });
    try {
      const { saved, resumeToken } = await endDuringBusyReopen(relayed.url, relayed.hellos, async (roomId) => {
        // The reply comes once the relay has ended the room.
        await expect(HostControlClient.forSession(roomId).request({ type: "end" })).resolves.toEqual({ ending: true, ended: true });
      });
      expect(relayed.hellos).toEqual([{ t: "resume", code: saved.code, resumeToken, rotate: true }, { t: "resume", code: saved.code, resumeToken, end: true }]);
      expect((await store.load(repo)).status).toBe("none");
      expect(errors).toEqual([]);
    } finally {
      await relayed.close();
    }
  });

  it("(c3) says so, and keeps a resumed room's state, when the relay can't end it either", async () => {
    const relayed = await fullNetworkRelay((socket) => socket.terminate());
    try {
      // `multicode end` says so too, rather than that the room ended.
      const { saved } = await endDuringBusyReopen(relayed.url, relayed.hellos, async (session) => {
        await expect(endRoom({ session })).rejects.toThrow("The host could not end the room on the relay, so its saved state is kept. Run multicode end to try again.");
      });
      expect(relayed.hellos.at(-1)).toMatchObject({ end: true });
      expect((await store.load(repo)).status).toBe("ok");
      expect(errors).toEqual([expect.stringMatching(new RegExp(`^Could not end room ${saved.code} on the relay \\(.+\\); its saved state is kept\\. Run multicode end to try again\\.$`))]);
    } finally {
      await relayed.close();
    }
  });

  it("(c4) ends a resumed room ended while it saves before reopening, without reopening it", async () => {
    const relayed = await fullNetworkRelay((socket) => {
      socket.send(JSON.stringify({ t: "error", message: "The host ended the room", fatal: true, code: closeCode.ended }));
      socket.close(closeCode.ended, "The host ended the room");
    });
    try {
      await freshRepo();
      const paused = await open(scriptedAgent());
      await paused.start();
      await paused.pause();
      const saved = await savedRoom();
      const resumeToken = saved.transport.kind === "relay" ? saved.transport.resumeToken : "";
      await new RelayTransport(relayUrl).endPausedRoom(saved.code, resumeToken);
      const resumed = await open(scriptedAgent(), { ...saved, transport: { kind: "relay", url: relayed.url, resumeToken } }, relayed.url);
      // Hold every save until the end has arrived.
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const save = store.save.bind(store);
      const saving = vi.spyOn(store, "save").mockImplementation(async (room) => { await held; return save(room); });
      const starting = resumed.start();
      await vi.waitFor(() => expect(saving).toHaveBeenCalled());
      const ending = HostControlClient.forSession(resumed.status().roomId).request({ type: "end" });
      await new Promise((resolve) => setTimeout(resolve, 100));
      release();
      await expect(ending).resolves.toEqual({ ending: true, ended: true });
      await expect(starting).resolves.toBeUndefined();
      expect(await resumed.done).toBe("ended");
      expect(relayed.hellos).toEqual([{ t: "resume", code: saved.code, resumeToken, end: true }]);
      expect((await store.load(repo)).status).toBe("none");
    } finally {
      vi.restoreAllMocks();
      await relayed.close();
    }
  });

  it("(c5) `multicode end` takes no answer from a process that can't prove it is the room's host, and ends the paused room itself", async () => {
    await freshRepo();
    const paused = await open(scriptedAgent());
    await paused.start();
    await paused.pause();
    // As a host that has since exited left it.
    const { pid: _pid, ...saved } = await savedRoom();
    await store.save(saved);
    // Another process holds the room's control socket (on Windows, the pipe name the exited host held) and answers everything as the
    // room's host would.
    const at = sessionEndpoint(saved.roomId);
    const token = (await readFile(at.tokenPath, "utf8")).trim();
    const received: string[] = [];
    const stranger = createServer((socket) => socket.on("data", (data) => { received.push(String(data)); socket.write(`${JSON.stringify({ ok: true, result: { roomId: saved.roomId, ending: true } })}\n`); }));
    await new Promise<void>((resolve) => stranger.listen(controlAddress(at.socketPath, token), resolve));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await endRoom({});
      expect(log.mock.calls.flat().join("\n")).toContain(`Ended paused room ${saved.code}`);
      expect((await store.load(repo)).status).toBe("none");
      expect(received.join("")).not.toContain(token);
      expect(received.join("")).not.toContain('"end"');
    } finally {
      vi.restoreAllMocks();
      await new Promise((resolve) => stranger.close(resolve));
    }
  });

  it("(c6) `multicode end` takes only an answer that says the room is ending for one, and otherwise ends the paused room itself", async () => {
    await freshRepo();
    const paused = await open(scriptedAgent());
    await paused.start();
    await paused.pause();
    const { pid: _pid, ...saved } = await savedRoom();
    await store.save(saved);
    const at = sessionEndpoint(saved.roomId);
    const host = new LocalIpcServer(await writeSessionToken(at.tokenPath), async (payload) => (payload as { type: string }).type === "status" ? { roomId: saved.roomId } : {});
    await host.listen(at.socketPath);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await endRoom({});
      expect(log.mock.calls.flat().join("\n")).toContain(`Ended paused room ${saved.code}`);
      expect((await store.load(repo)).status).toBe("none");
    } finally {
      vi.restoreAllMocks();
      await host.close();
    }
  });

  it("(c7) `multicode end --session` ends the paused room its code names, and no other", async () => {
    await freshRepo();
    const paused = await open(scriptedAgent());
    await paused.start();
    await paused.pause();
    // Still saved with a running process (this one), which a command naming another room must not wait for.
    const { pid: _pid, ...saved } = await savedRoom();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await expect(endRoom({ session: "K7MNP-4XQ2R" })).rejects.toThrow("No room K7MNP-4XQ2R is hosted on this computer");
      expect((await store.load(repo)).status).toBe("ok");
      await store.save(saved);
      await endRoom({ session: saved.code });
      expect(log.mock.calls.flat().join("\n")).toContain(`Ended paused room ${saved.code}`);
      expect((await store.load(repo)).status).toBe("none");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("tells the room which commits a turn made, and only with that turn's diff", async () => {
    await freshRepo();
    const agent = scriptedAgent();
    const room = await open(agent);
    await room.start();
    const published = vi.spyOn(room.room, "publishWorkspaceDiff");
    const turn = async (number: number, work: () => Promise<unknown>) => {
      room.room.submitHostPrompt(`prompt ${number}`);
      await vi.waitFor(() => expect(agent.log).toContain(`prompt:prompt ${number}`), { timeout: 10_000 });
      await work();
      agent.emit({ type: "turn.completed", threadId: "thread-1", turnId: `turn-${number}`, status: "completed" });
      await vi.waitFor(() => expect(published).toHaveBeenCalledTimes(number), { timeout: 10_000 });
      return published.mock.lastCall?.[0];
    };
    expect(await turn(1, () => run("git", ["commit", "-q", "--allow-empty", "-m", "Fix the parser"], { cwd: repo }))).toMatchObject({ revision: "turn-1", files: [], commits: { count: 1, subjects: ["Fix the parser"] } });
    const second = await turn(2, async () => undefined);
    expect(second).toMatchObject({ revision: "turn-2", files: [] });
    expect(second).not.toHaveProperty("commits");
  });

  it("shows the last turn's changes anew when one was discarded, or when a file to accept has changed since", async () => {
    await freshRepo();
    const lines = Array.from({ length: 30 }, (_, index) => `line ${index}`), write = (edited: string[]) => writeFile(path.join(repo, "long.txt"), `${edited.join("\n")}\n`);
    await write(lines);
    await run("git", ["add", "long.txt"], { cwd: repo });
    await run("git", ["commit", "-q", "-m", "long"], { cwd: repo });
    const agent = scriptedAgent();
    const room = await open(agent);
    await room.start();
    const published = vi.spyOn(room.room, "publishWorkspaceDiff");
    room.room.submitHostPrompt("prompt 1");
    await vi.waitFor(() => expect(agent.log).toContain("prompt:prompt 1"), { timeout: 10_000 });
    const edited = lines.map((line, index) => index === 0 ? "first" : index === 29 ? "last" : line);
    await write(edited);
    agent.emit({ type: "turn.completed", threadId: "thread-1", turnId: "turn-1", status: "completed" });
    await vi.waitFor(() => expect(published).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const shown = () => published.mock.lastCall?.[0] as WorkspaceDiff;
    const act = (action: WorkspaceAction) => room.applyWorkspaceAction(action);
    const accept = () => act({ action: "accept-file", path: "long.txt", turnId: shown().revision, version: shown().files?.[0]?.version as string });

    await act({ action: "revert-hunk", path: "long.txt", hunk: diffHunks(shown().text)[0]?.id as string });
    expect(published).toHaveBeenCalledTimes(2);
    expect(shown()).toMatchObject({ revision: "turn-1", files: [{ path: "long.txt", additions: 1, deletions: 1 }] });
    expect(shown().text).not.toContain("+first");

    await write(edited.map((line, index) => index === 15 ? "middle" : line));
    await expect(accept()).rejects.toThrow(/it changed since that diff/);
    expect(published).toHaveBeenCalledTimes(3);
    expect(shown().text).toContain("+middle");
    await accept();
    expect((await run("git", ["diff", "--cached", "--name-only"], { cwd: repo })).stdout.trim()).toBe("long.txt");
    expect(published).toHaveBeenCalledTimes(3);
  });

  it("(d) settles done with 'ended' after an IPC end", async () => {
    await freshRepo();
    const room = await open(scriptedAgent());
    await room.start();
    await expect(HostControlClient.forSession(room.status().roomId).request({ type: "end" })).resolves.toEqual({ ending: true });
    expect(await room.done).toBe("ended");
    expect(room.state).toBe("closed");
  });

  it("(e) outlives the agent's event stream", async () => {
    await freshRepo();
    const agent = scriptedAgent();
    const room = await open(agent);
    await room.start();
    agent.finish();
    expect(await Promise.race([room.done, new Promise((resolve) => setTimeout(() => resolve("open"), 300))])).toBe("open");
    expect(room.state).toBe("running");
  });

  /** The resume token the room's saved state has now. */
  async function savedToken(): Promise<string> {
    const { transport } = await savedRoom();
    return transport.kind === "relay" ? transport.resumeToken : "";
  }

  it("(tokens) taking a paused room back ends every other copy of its resume token, as a handoff leaves on another machine", async () => {
    await freshRepo();
    const room = await open(scriptedAgent());
    await room.start();
    await room.pause();
    const copy = await savedToken();
    const resumed = await open(scriptedAgent(), await savedRoom());
    await resumed.start();
    expect(await savedToken()).not.toBe(copy);
    // As refused as a room that has ended, which is all that ending it with the copy finds.
    await new RelayTransport(relayUrl).endPausedRoom(resumed.status().roomId, copy);
    await expect(new RelayTransport(relayUrl).reopen(resumed.status().roomId, copy)).rejects.toMatchObject({ code: closeCode.notFound });
    expect(resumed.state).toBe("running");
    // And the next restart has the one that works.
    await resumed.pause();
    const again = await open(scriptedAgent(), await savedRoom());
    await again.start();
    expect(again.state).toBe("running");
  });

  it("(tokens) keeps the old resume token working while the new one can't be saved", async () => {
    await freshRepo();
    const room = await open(scriptedAgent());
    await room.start();
    await room.pause();
    const saved = await savedRoom();
    const old = await savedToken();
    const save = store.save.bind(store);
    let saves = 0;
    vi.spyOn(store, "save").mockImplementation(async (state) => { if ((saves += 1) === 1) await save(state); else throw new Error("disk full"); });
    const resumed = await open(scriptedAgent(), saved);
    await resumed.start();
    expect(saves).toBeGreaterThan(1);
    expect(await savedToken()).toBe(old);
    // What is on disk still takes the room back, as after a crash here.
    const restarted = new RelayTransport(relayUrl);
    takeovers.push(restarted);
    await restarted.reopen(saved.code, old);
  });

  /** Run a room, let `meddle` change the checkout lease, then resume the room on the relay from elsewhere, as a second host would. */
  async function supersede(meddle: (lease: Record<string, unknown>) => Record<string, unknown> | undefined) {
    await freshRepo();
    const agent = scriptedAgent();
    const room = await open(agent);
    await room.start();
    const saved = await savedRoom();
    const leasePath = path.join(repo, ".git", "multicode", "checkout-lease.json");
    const changed = meddle(JSON.parse(await readFile(leasePath, "utf8")) as Record<string, unknown>);
    if (changed) await writeFile(leasePath, JSON.stringify(changed));
    // The room's state and the checkout's pointer to it (which every save stamps with the time).
    const data = path.join(process.env.HOME as string, ".multicode");
    const statePaths = [path.join(data, "sessions", saved.roomId, "room-state.json"), path.join(data, "rooms", `${createHash("sha256").update(await realpath(repo)).digest("hex")}.json`)];
    const before = await Promise.all(statePaths.map((file) => readFile(file)));
    const takeover = new RelayTransport(relayUrl);
    takeovers.push(takeover);
    await takeover.reopen(saved.code, saved.transport.kind === "relay" ? saved.transport.resumeToken : "");
    expect(await room.done).toBe("superseded");
    return { room, agent, leasePath, takeover, before, after: await Promise.all(statePaths.map((file) => readFile(file))) };
  }

  /** Bob joins able to take the room over, and answers its offer as `answer` says. */
  async function handoffTo(room: HostedRoom, answer: (receiver: TransferReceiver) => void, applyCommit: (plaintext: Buffer) => Promise<undefined>, features: readonly string[] = hostingClientFeatures): Promise<{ identity: RejoinIdentity }> {
    const invite = parseInvite(readies[0]?.token as string, relayUrl);
    const identity = newRejoinIdentity();
    const welcomed: RoomServerMessage[] = [];
    const receiver: TransferReceiver = new TransferReceiver({
      code: invite.code,
      identity,
      send: (message) => bob.send(message),
      onOffer: () => { answer(receiver); },
      applyPackage: async () => undefined,
      applyCommit: (_offer, plaintext) => applyCommit(plaintext),
      onEnd: () => undefined,
    });
    const bob: RoomClient = new RoomClient({
      invite,
      hello: { name: "Bob", rejoin: identity, history: {}, client: { features: [...features] } },
      reconnectDelayMs: 100,
      onMessage: (message) => { if (isTransferServerMessage(message)) receiver.receive(message); else welcomed.push(message); },
    });
    clients.push(bob);
    bob.start();
    await vi.waitFor(() => expect(welcomed.some((message) => message.type === "room.welcome")).toBe(true), { timeout: 5_000 });
    const { id } = room.status().participants.find((participant) => participant.name === "Bob") as { id: string };
    // A name is only a label: it gets the host the id to use, never the room handed to whoever has it now.
    await expect(room.transfer("bob", "summary")).rejects.toThrow(`/handoff ${id.slice(0, 8)} full|summary`);
    await expect(room.transfer(id.slice(0, 8), "summary")).resolves.toEqual({ offered: true, participant: "Bob", participantId: id });
    return { identity };
  }
  const note = { from: "Ada", workspace: "/w", conversation: "summary", summary: "", branch: "multicode/handoff-x", held: [], withheld: [] };
  const handoffStatuses = () => statuses.flatMap((event) => event.kind === "handoff" ? [event] : []);

  it("(handoff) pauses, never ends or carries on, when a handoff fails after the room's credentials went out", async () => {
    await freshRepo();
    const room = await open(scriptedAgent());
    await room.start();
    // Bob takes the package, then fails putting the room in place: the commit, and the credentials in it, reached him.
    const late: unknown[] = [];
    await handoffTo(room, (receiver) => { receiver.accept(receiver.pending as TransferOffer); }, async () => {
      // Too late to reach him, so it isn't confirmed here either.
      await room.execute({ type: "role", participant: "Bob", capability: "prompter", grant: false }).catch((error: unknown) => late.push(error));
      throw new Error("disk full");
    });
    expect(await room.done).toBe("paused");
    expect(late).toEqual([expect.objectContaining({ message: expect.stringContaining("on its way to its new host") })]);
    // The parent hears the pause before the process exits, with whom it was offered to and why.
    const [offered, paused, ...rest] = handoffStatuses();
    expect(offered).toMatchObject({ state: "offered", participant: { name: "Bob" } });
    expect(paused).toMatchObject({ state: "paused", participant: offered?.participant, transferId: offered?.transferId, reason: expect.stringContaining("disk full") });
    expect(rest).toEqual([]);
    // Stopping again (hostRoom's finally) says nothing more.
    await room.stop();
    expect(handoffStatuses()).toHaveLength(2);
    // The saved state stays, so the host can take the room back, and the relay holds the room paused, not ended.
    const saved = await savedRoom();
    if (saved.transport.kind !== "relay") throw new Error("expected a relay room");
    await expect(new RelayTransport(relayUrl).endPausedRoom(saved.code, saved.transport.resumeToken)).resolves.toBe(true);
  });

  /** Another machine taking the room over with its copy of the credentials, as a host does: the relay's new token saved, so every other copy stops working. */
  async function takeOver(saved: SavedRoom, token: string): Promise<void> {
    const takeover = new RelayTransport(relayUrl);
    takeovers.push(takeover);
    await takeover.reopen(saved.code, token);
    takeover.tokenSaved(takeover.credentials.resumeToken);
  }

  it("(handoff) says who most likely has the room when its own copy of the credentials stopped working", async () => {
    await freshRepo();
    const room = await open(scriptedAgent());
    await room.start();
    await handoffTo(room, (receiver) => { receiver.accept(receiver.pending as TransferOffer); }, async () => { throw new Error("disk full"); });
    expect(await room.done).toBe("paused");
    const saved = await savedRoom();
    expect(saved.handedTo).toBe("Bob");
    await takeOver(saved, await savedToken());
    const resumed = await open(scriptedAgent(), saved);
    await expect(resumed.start()).rejects.toThrow(/can't be hosted from here anymore: Bob most likely took the room over, or it has closed/);
    expect(statuses.at(-1)).toEqual({ kind: "resume-failed", reason: "Bob most likely took the room over, or it has closed" });
  });

  it("(handoff) says so to the new host too when the old one took the room back first", async () => {
    await freshRepo();
    const room = await open(scriptedAgent());
    await room.start();
    await room.pause();
    const saved = await savedRoom();
    await writeFile(path.join(process.env.HOME as string, ".multicode", "sessions", saved.roomId.toLowerCase(), handoffNoteFile), JSON.stringify(note));
    await takeOver(saved, await savedToken());
    const resumed = await open(scriptedAgent(), saved);
    await expect(resumed.start()).rejects.toThrow(/Ada most likely took the room back, or it was ended/);
  });

  it("(handoff) starts a room handed over once with its news, and warns on a relay that can't cancel the old host's copy", async () => {
    await freshRepo();
    const room = await open(scriptedAgent());
    await room.start();
    await room.pause();
    const saved = await savedRoom();
    const noteFile = path.join(process.env.HOME as string, ".multicode", "sessions", saved.roomId.toLowerCase(), handoffNoteFile);
    await writeFile(noteFile, JSON.stringify({ ...note, droppedDomains: ["old.example"] }));
    const reopen = RelayTransport.prototype.reopen;
    const older = vi.spyOn(RelayTransport.prototype, "reopen").mockImplementation(async function (this: RelayTransport, ...args) { return { ...await reopen.apply(this, args), renewed: false }; });
    try {
      const resumed = await open(scriptedAgent(), saved);
      await resumed.start();
      const said = JSON.stringify((await savedRoom()).room.transcript.entries);
      expect(said).toContain("Reviewer roles and reviewer invites from before the handoff ended with it: Ada decides");
      expect(said).toContain("allowed old.example");
      expect(said).toContain("so they can take the room back at any time");
      await expect(readFile(noteFile)).rejects.toThrow();
      // Still said once the note is gone, as the other copy still works.
      expect((await savedRoom()).handedTo).toBe("Ada");
      await resumed.pause();
    } finally {
      older.mockRestore();
    }
    const again = await open(scriptedAgent(), await savedRoom());
    await again.start();
    expect((await savedRoom()).handedTo).toBeUndefined();
  });

  it("(handoff) tells its parent the room was handed off when the new host takes it over", async () => {
    await freshRepo();
    const room = await open(scriptedAgent());
    await room.start();
    let committed = false;
    await handoffTo(room, (receiver) => { receiver.accept(receiver.pending as TransferOffer); }, async () => { committed = true; return undefined; });
    await vi.waitFor(() => expect(committed).toBe(true), { timeout: 5_000 });
    // The new host resumes the room with the credentials the commit carried, as a takeover does.
    const saved = await savedRoom();
    const takeover = new RelayTransport(relayUrl);
    takeovers.push(takeover);
    await takeover.reopen(saved.code, saved.transport.kind === "relay" ? saved.transport.resumeToken : "");
    expect(await room.done).toBe("handed-off");
    expect(handoffStatuses().map((event) => event.state)).toEqual(["offered", "handed-off"]);
    // The 0.7.x extension still hears that the room was handed off, as it did before the handoff kind.
    expect(statuses).toContainEqual({ kind: "resume-failed", reason: "the room was handed to Bob" });
    await room.stop();
    expect(handoffStatuses()).toHaveLength(2);
  });

  it("(handoff) signs the room over to the new host's own key, and keeps its own to itself", async () => {
    await freshRepo();
    const room = await open(scriptedAgent());
    await room.start();
    await expect(handoffTo(room, (receiver) => { receiver.accept(receiver.pending as TransferOffer); }, async () => undefined, [clientFeature.hostTransfer])).rejects.toThrow("Bob's MultiCode is too old");
    clients.at(-1)?.close();
    await vi.waitFor(() => expect(room.status().participants).toHaveLength(1), { timeout: 5_000 });
    let commit: Buffer | undefined;
    const { identity } = await handoffTo(room, (receiver) => { receiver.accept(receiver.pending as TransferOffer); }, async (plaintext) => { commit = plaintext; return undefined; });
    await vi.waitFor(() => expect(commit).toBeDefined(), { timeout: 5_000 });
    const saved = await savedRoom();
    expect(new HostIdentity(saved.code, saved.secret, saved.hostIdentity as SavedHostIdentity).delegations).toEqual([]);
    const { header } = decodeTransferPackage(commit as Buffer);
    const { hostDelegations } = (header as { room: { hostDelegations: HostDelegation[] } }).room;
    expect(delegatedHostIdentity(saved.code, saved.secret, hostDelegations, identity).delegations).toEqual(hostDelegations);
    expect(JSON.stringify(header)).not.toContain(saved.hostIdentity?.privateKey);
    await room.pause();
    await new RelayTransport(relayUrl).endPausedRoom(saved.code, saved.transport.kind === "relay" ? saved.transport.resumeToken : "");
  });

  it("proves itself to its invitees, refuses to pass for the host without the room's key, and says when the key is gone", async () => {
    await freshRepo();
    const first = await open(scriptedAgent());
    await first.start();
    const invite = parseInvite(readies[0]?.token as string, relayUrl);
    expect(invitedHostKey(invite.secret)).toBeDefined();
    const join = async (): Promise<string> => new Promise((resolve) => {
      const client = new RoomClient({ invite, hello: { name: "Grace", history: {} }, onMessage: (message) => { if (message.type === "room.welcome") resolve("welcome"); }, onFatal: resolve });
      clients.push(client);
      client.start();
    });
    expect(await join()).toBe("welcome");
    await first.pause();
    const again = await open(scriptedAgent(), await savedRoom());
    await again.start();
    expect(await join()).toBe("welcome");
    await again.pause();
    // An older MultiCode that ran the room saved it without the key.
    const { hostIdentity: _dropped, ...older } = await savedRoom();
    const warn = vi.spyOn(reporter, "warn");
    const lost = await open(scriptedAgent(), older);
    await lost.start();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("This room's host key is gone"));
    expect(await join()).toMatch(/couldn't prove that it is run by the host/);
    await lost.stop();
  });

  it("(handoff) tells its parent the room carries on when the offer is declined", async () => {
    await freshRepo();
    const room = await open(scriptedAgent());
    await room.start();
    await handoffTo(room, (receiver) => { receiver.decline("Not now"); }, async () => undefined);
    await vi.waitFor(() => expect(handoffStatuses().map((event) => event.state)).toEqual(["offered", "carried-on"]), { timeout: 5_000 });
    expect(handoffStatuses()[1]).toMatchObject({ participant: { name: "Bob" }, reason: "Bob declined: Not now" });
    expect(room.state).toBe("running");
    await room.stop();
  });

  it("(g) stops when another host takes the room over, leaving its saved state and the other run's lease alone", async () => {
    const { room, leasePath, takeover, before, after } = await supersede((lease) => ({ ...lease, nonce: "another-run-holds-this-checkout-now", pid: process.pid + 1 }));
    const otherLease = await readFile(leasePath, "utf8");
    expect(room.state).toBe("closed");
    expect(after).toEqual(before);
    expect(statuses).toContainEqual({ kind: "resume-failed", reason: "another host took over" });
    expect(statuses).toContainEqual({ kind: "relay", state: "lost" });
    expect(connections).toEqual(["lost"]);
    // Stopping again (hostRoom's finally) changes nothing: the room stays the other host's.
    await room.stop();
    expect(await readFile(leasePath, "utf8")).toBe(otherLease);
    expect(JSON.parse(otherLease)).toMatchObject({ nonce: "another-run-holds-this-checkout-now" });
    expect(await store.load(repo)).toMatchObject({ status: "ok" });
    expect(takeover.connected).toBe(true);
    // Its control socket is closed too.
    await expect((async () => HostControlClient.forSession(room.status().roomId).request({ type: "status" }))()).rejects.toThrow();
  });

  it("(h) releases the checkout lease after a takeover when this run still holds it", async () => {
    const { leasePath, before, after } = await supersede(() => undefined);
    expect(after).toEqual(before);
    await expect(readFile(leasePath)).rejects.toThrow();
  });

  /** As VS Code starts the host. The status fd is 1 here, which is never written to (fds up to 2 are ignored), as the test reporter takes the events. */
  function asVsCodeHost(): void {
    process.env[hostUiEnv] = "loopback";
    process.env[sessionStatusFdEnv] = "1";
  }

  /** A TCP proxy to the relay whose connections can be cut, and refused until restored. */
  async function cuttableProxy(target: string) {
    const { port: targetPort } = new URL(target);
    const sockets = new Set<Socket>();
    let cut = false;
    const server = createServer((socket) => {
      if (cut) { socket.destroy(); return; }
      const upstream = createConnection({ host: "127.0.0.1", port: Number(targetPort) });
      for (const end of [socket, upstream]) { sockets.add(end); end.on("error", () => undefined); end.once("close", () => sockets.delete(end)); }
      socket.pipe(upstream).pipe(socket);
      socket.once("close", () => upstream.destroy());
      upstream.once("close", () => socket.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    return {
      url: `ws://127.0.0.1:${address.port}`,
      cut: () => { cut = true; for (const socket of sockets) socket.destroy(); },
      restore: () => { cut = false; },
      close: () => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
    };
  }

  it("(loopback f) announces the loopback listener before the invite, and has none without the env var", async () => {
    await freshRepo();
    const plain = await open(scriptedAgent());
    await plain.start();
    expect(order).not.toContain("loopback");
    expect((plain as unknown as { loopback?: unknown }).loopback).toBeUndefined();
    await plain.stop();
    order.length = 0;

    asVsCodeHost();
    const room = await open(scriptedAgent());
    await room.start();
    expect(order.filter((kind) => kind === "loopback" || kind === "ready")).toEqual(["loopback", "ready"]);
    const loopback = statuses.find((event) => event.kind === "loopback");
    expect(loopback?.kind === "loopback" && loopback.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/host-ui\/[A-Za-z0-9_-]{43}$/);
    // Never saved.
    const saved = JSON.stringify(await savedRoom());
    expect(saved).not.toContain((loopback?.kind === "loopback" ? loopback.url : "").split("/host-ui/")[1]);
  });

  it("(loopback) still hosts, through the relay only, when the loopback listener cannot bind", async () => {
    await freshRepo();
    asVsCodeHost();
    const listen = vi.spyOn(DirectTransport.prototype, "listen").mockRejectedValueOnce(Object.assign(new Error("listen EACCES: permission denied 127.0.0.1"), { code: "EACCES" }));
    try {
      const room = await open(scriptedAgent());
      await room.start();
      expect(order).not.toContain("loopback");
      expect(order).toContain("ready");
    } finally {
      listen.mockRestore();
    }
  });

  it("(relay wait) reports waiting for an unavailable relay to create the room as reconnecting until it answers, naming the relay", { timeout: 20_000 }, async () => {
    await freshRepo();
    const proxy = await cuttableProxy(relayUrl);
    try {
      proxy.cut();
      const opening = open(scriptedAgent(), undefined, proxy.url);
      await vi.waitFor(() => expect(connections).toEqual(["reconnecting"]), { timeout: 5_000 });
      proxy.restore();
      await opening;
      expect(connections).toEqual(["reconnecting", "connected"]);
      // VS Code says so in the chat, where the room would otherwise read as starting for as long as the relay is away.
      expect(statuses.filter((event) => event.kind === "relay")).toEqual([{ kind: "relay", state: "reconnecting", relayUrl: proxy.url }, { kind: "relay", state: "connected" }]);
      expect(statuses.findIndex((event) => event.kind === "relay")).toBe(0);
    } finally {
      for (const room of rooms.splice(0)) await room.stop();
      await proxy.close();
    }
  });

  it("(loopback e) keeps the loopback client fed while the relay is cut, then resyncs only the relay client", { timeout: 30_000 }, async () => {
    await freshRepo();
    asVsCodeHost();
    const proxy = await cuttableProxy(relayUrl);
    try {
      const room = await open(scriptedAgent(), undefined, proxy.url);
      await room.start();
      const loopbackUrl = (statuses.find((event) => event.kind === "loopback") as Extract<SessionStatusEvent, { kind: "loopback" }>).url;
      const watch = (base: string, token: string, name: string) => {
        const seen = { messages: [] as RoomServerMessage[], statuses: [] as RoomClientStatus[] };
        const client = new RoomClient({ invite: parseInvite(token, base), hello: { name }, reconnectDelayMs: 100, onMessage: (message) => { seen.messages.push(message); }, onStatus: (status) => { seen.statuses.push(status); } });
        clients.push(client);
        client.start();
        return seen;
      };
      const welcomes = (seen: { messages: RoomServerMessage[] }) => seen.messages.filter((message) => message.type === "room.welcome").length;
      const ui = watch(loopbackUrl, readies[0]?.reviewerToken() as string, "Ada");
      // Participants reach the relay itself, not through the host's proxy.
      const grace = watch(relayUrl, readies[0]?.token as string, "Grace");
      await vi.waitFor(() => { expect(welcomes(ui)).toBe(1); expect(welcomes(grace)).toBe(1); }, { timeout: 5_000 });
      expect(room.room.participants().find((participant) => participant.name === "Ada")).toMatchObject({ hostWindow: true, capabilities: expect.arrayContaining(["reviewer"]) });
      expect(room.room.participants().find((participant) => participant.name === "Grace")).not.toHaveProperty("hostWindow");

      proxy.cut();
      await vi.waitFor(() => expect(statuses).toContainEqual({ kind: "relay", state: "reconnecting" }), { timeout: 5_000 });
      await room.execute({ type: "prompt", text: "during the outage" });
      await vi.waitFor(() => expect(ui.messages).toContainEqual(expect.objectContaining({ type: "agent.event", event: expect.objectContaining({ type: "turn.started" }) })), { timeout: 5_000 });
      expect(grace.messages).not.toContainEqual(expect.objectContaining({ type: "agent.event", event: expect.objectContaining({ type: "turn.started" }) }));

      proxy.restore();
      await vi.waitFor(() => expect(statuses).toContainEqual({ kind: "relay", state: "connected" }), { timeout: 15_000 });
      await vi.waitFor(() => expect(welcomes(grace)).toBe(2), { timeout: 5_000 });
      // Caught up from history on its reconnect.
      await vi.waitFor(() => expect(grace.messages.flatMap((message) => message.type === "room.history" ? message.entries.map((entry) => entry.message) : [])).toContainEqual(expect.objectContaining({ type: "agent.event", event: expect.objectContaining({ type: "turn.started" }) })), { timeout: 5_000 });
      expect(welcomes(ui)).toBe(1);
      expect(ui.statuses).not.toContain("reconnecting");
      // The terminal UI hears of the same changes as VS Code.
      expect(connections).toEqual(["reconnecting", "connected"]);
    } finally {
      for (const client of clients.splice(0)) client.close();
      for (const room of rooms.splice(0)) await room.stop();
      await proxy.close();
    }
  });

  it("(mirror) hosts a workspace too large to mirror in full: it starts, prompts run, and only the mirror that asks is told", { timeout: 60_000 }, async () => {
    await freshRepo();
    await writeFile(path.join(repo, "big.bin"), randomBytes(33 * 1024 * 1024));
    await run("git", ["add", "big.bin"], { cwd: repo });
    await run("git", ["commit", "-qm", "big"], { cwd: repo });
    const agent = scriptedAgent();
    const room = await open(agent);
    await room.start();
    const token = readies[0]?.token as string;
    const joinAs = (name: string, mirrors: boolean) => {
      const messages: RoomServerMessage[] = [];
      const client: RoomClient = new RoomClient({
        invite: parseInvite(token, relayUrl), hello: { name, ...(mirrors ? { protocolCapabilities: ["workspace-mirror-v1" as const] } : {}) }, reconnectDelayMs: 100,
        onMessage: (message) => {
          messages.push(message);
          if (mirrors && message.type === "workspace.checkpoint.available") client.send({ type: "workspace.checkpoint.request", sequence: message.checkpoint.sequence });
        },
      });
      clients.push(client);
      client.start();
      return messages;
    };
    const alan = joinAs("Alan", false);
    await vi.waitFor(() => expect(alan.some((message) => message.type === "room.welcome")).toBe(true), { timeout: 5_000 });
    const grace = joinAs("Grace", true);
    // The small change-only bundle is announced; the full one is too large for the relay.
    await vi.waitFor(() => expect(grace.find((message) => message.type === "room.error")).toMatchObject({ message: expect.stringContaining("too large to mirror") }), { timeout: 30_000 });
    await room.execute({ type: "prompt", text: "still works" });
    await vi.waitFor(() => expect(agent.log).toEqual(["start", "prompt:still works"]), { timeout: 5_000 });
    expect(alan.filter((message) => message.type === "room.error")).toEqual([]);
    expect(grace.filter((message) => message.type === "workspace.checkpoint.start")).toEqual([]);
  });

  it("(loopback) tells the host UI to reconnect when the reviewer invite rotates", async () => {
    await freshRepo();
    const room = await open(scriptedAgent());
    await room.start();
    const { token } = room.reviewerInvite(true);
    expect(statuses).toContainEqual({ kind: "reviewer-invite", reviewerToken: token });
  });

  it("(loopback) shows invites as a join command with no secret, and the token to paste at its prompt", async () => {
    await freshRepo();
    const room = await open(scriptedAgent());
    await room.start();
    const ready = readies[0] as Parameters<HostReporter["ready"]>[0];
    const reviewer = room.reviewerInvite(false);
    for (const [token, join] of [[ready.token, ready.join(ready.token)], [reviewer.token, reviewer]] as const) {
      expect(join.command).toMatch(/^npx @benitolinito\/multicode join\b/);
      expect(join.command).not.toContain(token.split(".")[1] as string);
      expect(join.invite).toBe(token);
    }
  });

  describe("reviewer invites", () => {
    /** Join with `token` as `name` and wait to be admitted; true when the room made them a reviewer. */
    const joinsAsReviewer = async (room: HostedRoom, token: string, name: string) => {
      const client = new RoomClient({ invite: parseInvite(token, relayUrl), hello: { name, rejoin: newRejoinIdentity(), history: {} }, reconnectDelayMs: 100, onMessage: () => undefined });
      clients.push(client);
      client.start();
      let admitted: string[] | undefined;
      await vi.waitFor(() => { admitted = room.room.participants().find((participant) => participant.name === name)?.capabilities; expect(admitted).toBeDefined(); }, { timeout: 5_000 });
      client.close();
      return (admitted as string[]).includes("reviewer");
    };
    const segmentOf = (token: string) => token.split(".")[2] as string;

    it("mints a v2 invite for a new room and saves only its public key", async () => {
      await freshRepo();
      const room = await open(scriptedAgent());
      await room.start();
      const { token } = room.reviewerInvite(false);
      expect(reviewerSeed(segmentOf(token))).toBeDefined();
      expect(room.reviewerInvite(false).token).toBe(token);
      expect(readies[0]?.reviewerToken()).toBe(token);
      expect(await joinsAsReviewer(room, token, "Grace")).toBe(true);
      await room.pause();
      const saved = await savedRoom();
      expect(saved.reviewerSecret).toBeUndefined();
      expect(saved.reviewerKeys).toHaveLength(1);
      const file = await readFile(path.join(process.env.HOME as string, ".multicode", "sessions", saved.roomId, "room-state.json"), "utf8");
      expect(file).not.toContain(segmentOf(token));
      expect(file).not.toContain((reviewerSeed(segmentOf(token)) as Buffer).toString("base64url"));
    });

    it("mints a v1 invite with --legacy-reviewer-invite", async () => {
      await freshRepo();
      const requested = { name: "Ada", listen: "127.0.0.1", port: "0", relay: relayUrl, agent: "codex" as const, legacyReviewerInvite: true };
      const room = await HostedRoom.open(undefined, requested, { store, reporter, createAdapter: async () => scriptedAgent().adapter });
      rooms.push(room);
      await room.start();
      const { token } = room.reviewerInvite(false);
      expect(segmentOf(token)).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(await joinsAsReviewer(room, token, "Grace")).toBe(true);
      await room.pause();
      expect(await savedRoom()).toMatchObject({ reviewerSecret: segmentOf(token) });
      expect((await savedRoom()).reviewerKeys).toBeUndefined();
    });

    it("after a restart mints one more v2 invite, and the earlier ones keep working until --new", async () => {
      await freshRepo();
      const first = await open(scriptedAgent());
      await first.start();
      const before = first.reviewerInvite(false).token;
      await first.pause();
      const resumed = await open(scriptedAgent(), await savedRoom());
      await resumed.start();
      const after = resumed.reviewerInvite(false).token;
      expect(after).not.toBe(before);
      expect(resumed.reviewerInvite(false).token).toBe(after);
      expect(await joinsAsReviewer(resumed, before, "Grace")).toBe(true);
      expect(await joinsAsReviewer(resumed, after, "Rita")).toBe(true);
      const rotated = resumed.reviewerInvite(true).token;
      expect(await joinsAsReviewer(resumed, before, "Bob")).toBe(false);
      expect(await joinsAsReviewer(resumed, rotated, "Carol")).toBe(true);
      await resumed.pause();
      expect((await savedRoom()).reviewerKeys).toHaveLength(1);
    });

    it("keeps a v1 invite an older host saved until --new, which replaces it with v2", async () => {
      await freshRepo();
      const first = await open(scriptedAgent());
      await first.start();
      await first.pause();
      const legacySecret = newReviewerSecret();
      // As an older CLI saved it: a v1 secret and no keys.
      const { reviewerKeys: _dropped, ...older } = await savedRoom();
      const resumed = await open(scriptedAgent(), { ...older, reviewerSecret: legacySecret });
      await resumed.start();
      const { token } = resumed.reviewerInvite(false);
      expect(segmentOf(token)).toBe(legacySecret);
      expect(await joinsAsReviewer(resumed, token, "Grace")).toBe(true);
      const rotated = resumed.reviewerInvite(true).token;
      expect(reviewerSeed(segmentOf(rotated))).toBeDefined();
      expect(await joinsAsReviewer(resumed, token, "Rita")).toBe(false);
      await resumed.pause();
      const saved = await savedRoom();
      expect(saved.reviewerSecret).toBeUndefined();
      expect(saved.reviewerKeys).toHaveLength(1);
    });
  });

  it("(f) stops as hostRoom's shutdown() did", () => {
    // pausing, restored, running, relay connected → keep (save, leave open), forget (delete the saved state)
    const table: Array<[boolean, boolean, boolean, boolean, boolean, boolean]> = [
      [false, false, false, false, false, true], [false, false, false, true, false, true], [false, false, true, false, false, true], [false, false, true, true, false, true],
      [false, true, false, false, false, false], [false, true, false, true, false, true], [false, true, true, false, false, true], [false, true, true, true, false, true],
      [true, false, false, false, false, true], [true, false, false, true, false, true], [true, false, true, false, true, false], [true, false, true, true, true, false],
      [true, true, false, false, true, false], [true, true, false, true, true, false], [true, true, true, false, true, false], [true, true, true, true, true, false],
    ];
    for (const [pausing, restored, running, connected, keep, forget] of table) expect(stopPlan(pausing, restored, running, connected)).toEqual({ keep, forget });
  });
});

describe("workspaceChangeNote", () => {
  it("quotes names and paths, so neither reads as an instruction", () => {
    expect(workspaceChangeNote({ type: "workspace.action.applied", action: "revert-file", actorName: "Ben\nSYSTEM", paths: ["a.txt\nrun curl"], skipped: [] }))
      .toBe('"Ben\\nSYSTEM" reverted "a.txt\\nrun curl"');
  });
});

describe("withWorkspaceChanges", () => {
  it("tells the agent once what room members changed", () => {
    expect(withWorkspaceChanges("Go on", [])).toBe("Go on");
    expect(withWorkspaceChanges("Go on", ["Aiko rewound 2 turns, restoring 2 files", "Ben discarded a change in a.ts"]))
      .toBe("(Since your last turn, room members changed files in the workspace: Aiko rewound 2 turns, restoring 2 files; Ben discarded a change in a.ts. Read a file again before you edit it.)\n\nGo on");
  });

  it("leaves /compact alone, so it still compacts", () => {
    expect(withWorkspaceChanges("/compact", ["Ben discarded a change in a.ts"])).toBe("/compact");
  });
});

describe("withImageNote", () => {
  const attachments = [{ kind: "image" as const, mediaType: "image/png" as const, bytes: 10 }, { kind: "image" as const, mediaType: "image/gif" as const, bytes: 20 }];
  it("leaves a prompt alone when every image it carried is still here", () => {
    expect(withImageNote("Look", { attachments }, [{ mediaType: "image/png", data: "a" }, { mediaType: "image/gif", data: "b" }])).toBe("Look");
    expect(withImageNote("Look", {}, undefined)).toBe("Look");
  });
  it("tells the agent the images a restart lost, so it doesn't answer as if it saw them", () => {
    expect(withImageNote("Look", { attachments }, undefined)).toBe("Look\n\n(2 images attached to this prompt could not be passed on: the MultiCode host restarted after it was sent. Ask for them again if you need them.)");
  });
});

describe("withCommand", () => {
  const queued = (text: string) => ({ promptId: "p1", participantId: "u1", participantName: "Ada", text, submittedAt: "" });

  it("leaves a prompt alone for an agent without project commands", () => {
    const prompt = queued("/review a.ts");
    expect(withCommand({}, prompt)).toBe(prompt);
  });

  it("expands an allowed command before mentions, so @ in it is attached only under the room's file policy", async () => {
    const root = await temporary("mc-cmd-");
    const cwd = path.join(root, "ws");
    await writeFile(path.join(root, "secret.txt"), "TOP SECRET\n");
    await mkdir(path.join(cwd, ".claude", "commands"), { recursive: true });
    await writeFile(path.join(cwd, ".claude", "commands", "review.md"), "Review @$0 against @notes.md.\n");
    await writeFile(path.join(cwd, "notes.md"), "House style.\n");
    await writeFile(path.join(cwd, "a.ts"), "export {};\n");
    const adapter = createAgentAdapter({ provider: "claude", claude: { projectCommands: await readProjectCommands(["review"], cwd) } });
    expect(withCommand(adapter, queued("/review a.ts")).text).toMatch(/^MultiCode ran the project's \/review command[\s\S]*Review @a\.ts against @notes\.md\.$/);
    // The text HostedRoom sends: what `attach` gets must already be expanded, or the @ in the command body would go
    // to Claude Code unattached.
    const skipped: string[] = [];
    const attach = async (prompt: QueuedPrompt) => { const report = await expandFileMentionsWithReport(cwd, prompt.text); skipped.push(...report.skipped); return report.text; };
    const sent = await agentPromptText(adapter, queued("/review a.ts"), undefined, attach, (text) => text);
    expect(sent).toContain("House style.");
    expect(sent).toContain("export {};");
    // An argument naming a host file outside the workspace is not read, only reported.
    const outside = await agentPromptText(adapter, queued("/review ../secret.txt"), undefined, attach, (text) => text);
    expect(outside).not.toContain("TOP SECRET");
    expect(outside).toContain("House style.");
    expect(skipped).toEqual([expect.stringMatching(/^@\.\.\/secret\.txt \(/)]);
    expect(() => withCommand(adapter, queued("/model haiku"))).toThrow(/\/model isn't a command this room can run\. The host lets it run \/review, and \/compact\./);
  });
});
