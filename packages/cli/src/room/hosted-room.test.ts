import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { newRejoinIdentity, parseInvite, type AgentAdapter, type AgentConfig, type AgentEvent, type RoomServerMessage, type SessionStatusEvent } from "@multicode/protocol";
import { RelayServer } from "@multicode/relay";
import { RoomClient } from "@multicode/room-client";
import { HostControlClient } from "@multicode/session-core";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { HostReporter } from "./host-reporter.js";
import { HostedRoom, stopPlan, type HostedRoomOptions } from "./hosted-room.js";
import { launchOptions } from "./resume.js";
import { RoomStateStore, type SavedRoom } from "./room-state.js";
import { RelayTransport } from "./transports.js";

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
function scriptedAgent(gate: Promise<void> = Promise.resolve()) {
  const log: string[] = [];
  const pending: AgentEvent[] = [];
  let wake: () => void = () => undefined;
  let ended = false;
  let turns = 0;
  const finish = () => { ended = true; wake(); };
  const adapter: AgentAdapter = {
    provider: "codex",
    start: async () => { await gate; log.push("start"); return { threadId: "thread-1" }; },
    configuration: () => config,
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
  return { adapter, log, finish };
}

describe("HostedRoom", () => {
  const home = process.env.HOME;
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
  const reporter: HostReporter = { info: () => undefined, warn: () => undefined, error: () => undefined, status: (event) => { statuses.push(event); }, agentEvent: () => undefined, roomEvent: () => undefined, ready: (details) => { readies.push(details); } };

  beforeAll(async () => { process.env.HOME = await temporary("mc-home-"); });
  afterAll(async () => {
    process.env.HOME = home;
    await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })));
  });

  beforeAll(async () => {
    relay = new RelayServer({ logger: () => undefined });
    relayUrl = `ws://127.0.0.1:${(await relay.listen({ host: "127.0.0.1", port: 0 })).port}`;
  });
  afterAll(async () => { await relay.close(); });

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    for (const room of rooms.splice(0)) await room.stop();
    for (const takeover of takeovers.splice(0)) await takeover.close();
    readies.length = 0;
    statuses.length = 0;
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
    await vi.waitFor(() => expect(agent.log).toEqual(["start", "prompt:early"]));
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
    await room.execute({ type: "role", participant: "Grace", capability: "reviewer", grant: true });
    await room.execute({ type: "prompt", text: "first" });
    await room.execute({ type: "prompt", text: "second" });
    await vi.waitFor(() => expect(room.room.snapshot().transcript.entries.some((entry) => entry.message.type === "agent.event" && entry.message.event.type === "turn.started")).toBe(true));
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
    await vi.waitFor(() => expect(second.log).toEqual(["start", "prompt:second"]));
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

  it("(g) stops when another host takes the room over, leaving its saved state and the other run's lease alone", async () => {
    const { room, leasePath, takeover, before, after } = await supersede((lease) => ({ ...lease, nonce: "another-run-holds-this-checkout-now", pid: process.pid + 1 }));
    const otherLease = await readFile(leasePath, "utf8");
    expect(room.state).toBe("closed");
    expect(after).toEqual(before);
    expect(statuses).toContainEqual({ kind: "resume-failed", reason: "another host took over" });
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
