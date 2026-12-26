import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { RoomStateStore, type LoadedRoom, type SavedRoom } from "./room-state.js";
import { currentRoomStateVersion } from "./room-state-schema.js";
import { endPausedRoom, launchOptions, loadAfterPausingHost, planResume, resumeConflict, restoringPausedRoom, waitForExit } from "./resume.js";

/** A fake clock: sleeping advances it, so a timeout is reached without waiting. */
function fakeClock() {
  let time = 0;
  const slept: number[] = [];
  return {
    now: () => time,
    sleep: async (ms: number) => { slept.push(ms); time += ms; },
    slept,
  };
}

describe("waitForExit", () => {
  it("returns at once when the process is already gone", async () => {
    const clock = fakeClock();
    await expect(waitForExit(42, { timeoutMs: 15_000, isAlive: () => false, sleep: clock.sleep, now: clock.now })).resolves.toBe(true);
    expect(clock.slept).toEqual([]);
  });

  it("returns once the process dies, polling every 250 ms", async () => {
    const clock = fakeClock();
    let checks = 0;
    const isAlive = (pid: number) => { expect(pid).toBe(42); checks += 1; return checks <= 3; };
    await expect(waitForExit(42, { timeoutMs: 15_000, isAlive, sleep: clock.sleep, now: clock.now })).resolves.toBe(true);
    expect(clock.slept).toEqual([250, 250, 250]);
  });

  it("gives up at the timeout while the process is still running", async () => {
    const clock = fakeClock();
    await expect(waitForExit(42, { timeoutMs: 15_000, isAlive: () => true, sleep: clock.sleep, now: clock.now })).resolves.toBe(false);
    expect(clock.now()).toBe(15_000);
    expect(clock.slept).toHaveLength(60);
  });
});

describe("loadAfterPausingHost", () => {
  const savedBy = (pid: unknown): Extract<LoadedRoom, { status: "ok" }> => ({ status: "ok", room: { pid } as unknown as SavedRoom, aliveAt: 0, warnings: [] });

  it("reloads the room once the host that saved it has finished pausing", async () => {
    const results = [savedBy(1234), { ...savedBy(1234), aliveAt: 1 }];
    let loads = 0;
    let alive = true;
    const sleep = async () => { alive = false; };
    const loaded = await loadAfterPausingHost(async () => results[loads++] as LoadedRoom, { isAlive: () => alive, sleep, selfPid: 1 });
    expect(loads).toBe(2);
    expect(loaded.status === "ok" && loaded.aliveAt).toBe(1);
  });

  it("loads once when the saving host has already exited", async () => {
    let loads = 0;
    const loaded = await loadAfterPausingHost(async () => { loads += 1; return savedBy(1234); }, { isAlive: () => false, selfPid: 1 });
    expect(loads).toBe(1);
    expect(loaded.status === "ok" && loaded.room.pid).toBe(1234);
  });

  it("does not wait for itself or for a pid that is not a positive integer", async () => {
    for (const pid of [1, 0, -5, 1.5, "1234", undefined]) {
      let loads = 0;
      let checked = false;
      await loadAfterPausingHost(async () => { loads += 1; return savedBy(pid); }, { isAlive: () => { checked = true; return true; }, selfPid: 1, sleep: async () => { throw new Error("should not wait"); } });
      expect(loads).toBe(1);
      expect(checked).toBe(false);
    }
  });

  it("keeps the first result when the host is still running after the wait", async () => {
    let loads = 0;
    let slept = 0;
    const first = savedBy(1234);
    const loaded = await loadAfterPausingHost(async () => { loads += 1; return first; }, { isAlive: () => true, timeoutMs: 0, sleep: async () => { slept += 1; }, selfPid: 1 });
    expect(loads).toBe(1);
    expect(slept).toBe(0);
    expect(loaded).toBe(first);
  });

  it("waits for the host of an unreadable or newer room too, using its envelope", async () => {
    const envelope = { version: 2, roomId: "abc12345", code: "K7MNP-4XQ2R", workspace: "/w", pid: 1234, transport: { kind: "local" as const, listen: "127.0.0.1", port: 4000 } };
    for (const first of [{ status: "newer", version: 2, envelope, aliveAt: 0 }, { status: "unreadable", reason: "secret: bad", roomId: "abc12345", envelope, aliveAt: 0 }] satisfies LoadedRoom[]) {
      let loads = 0;
      let alive = true;
      await loadAfterPausingHost(async () => { loads += 1; return first; }, { isAlive: () => alive, sleep: async () => { alive = false; }, selfPid: 1 });
      expect(loads).toBe(2);
    }
  });

  it("treats a load that fails as no saved room", async () => {
    await expect(loadAfterPausingHost(async () => { throw new Error("unreadable"); })).resolves.toEqual({ status: "none" });
  });
});

/** A paused local room saved in a throwaway data directory. */
async function pausedLocalRoom(pid?: number, transport: SavedRoom["transport"] = { kind: "local", listen: "127.0.0.1", port: 4000 }): Promise<{ store: RoomStateStore; file: string; room: SavedRoom }> {
  const data = await mkdtemp(path.join(tmpdir(), "multicode-host-state-"));
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-host-checkout-")));
  const room: SavedRoom = {
    version: currentRoomStateVersion,
    roomId: "K7MNP4XQ2R",
    code: "K7MNP-4XQ2R",
    secret: "s".repeat(43),
    transport,
    workspace,
    baseCommit: "0".repeat(40),
    agent: { provider: "codex" },
    hostName: "Ada",
    ...(pid === undefined ? {} : { pid }),
    checkpoint: { sequence: 0, parent: "0".repeat(40) },
    room: { epoch: "epoch-1234", transcript: { seq: 0, droppedThrough: 0, entries: [] }, returning: [], queue: [], usage: [], promptRecords: [], promptLimit: null },
    turns: { turns: [], completed: [] },
  };
  const store = new RoomStateStore(data);
  await store.save(room);
  return { store, file: path.join(data, "sessions", room.roomId, "room-state.json"), room };
}

describe("endPausedRoom", () => {
  it("treats a room saved without a pid as not running, and ends it", async () => {
    const { store, file, room } = await pausedLocalRoom();
    const loaded = await store.load(room.workspace);
    expect(loaded.status === "ok" && loaded.room.pid).toBeUndefined();
    let checked = false;
    await expect(endPausedRoom(store, room, () => { checked = true; return true; })).resolves.toBe("ended");
    expect(checked).toBe(false);
    await expect(readFile(file)).rejects.toThrow();
  });

  it("leaves a room whose host is still running", async () => {
    const { store, file, room } = await pausedLocalRoom(4242);
    await expect(endPausedRoom(store, room, (pid) => pid === 4242)).resolves.toBe("running");
    await expect(readFile(file, "utf8")).resolves.toContain("K7MNP-4XQ2R");
  });
});

describe("restoringPausedRoom", () => {
  it("ends a paused room whose restore throws, instead of leaving it stuck paused", async () => {
    const { store, file, room } = await pausedLocalRoom();
    await expect(restoringPausedRoom(store, room, () => { throw new Error("bad transcript"); })).rejects.toThrow(/Could not restore paused room K7MNP-4XQ2R \(bad transcript\), so it was ended/);
    await expect(readFile(file)).rejects.toThrow();
  });

  it("keeps the saved state, and says so, when the relay can't end the room either", async () => {
    const { store, file, room } = await pausedLocalRoom(undefined, { kind: "relay", url: "ws://127.0.0.1:9", resumeToken: "r".repeat(43) });
    await expect(restoringPausedRoom(store, room, () => { throw new Error("bad transcript"); })).rejects.toThrow(/Could not restore paused room K7MNP-4XQ2R \(bad transcript\)\. Could not end paused room K7MNP-4XQ2R on the relay \(.+\); run multicode end to try again\./);
    await expect(readFile(file, "utf8")).resolves.toContain("K7MNP-4XQ2R");
  });

  it("passes the result through, and runs a new room's step unguarded", async () => {
    const { store, file, room } = await pausedLocalRoom();
    await expect(restoringPausedRoom(store, room, async () => 7)).resolves.toBe(7);
    await expect(readFile(file, "utf8")).resolves.toContain("K7MNP-4XQ2R");
    await expect(restoringPausedRoom(store, undefined, () => { throw new Error("new room"); })).rejects.toThrow("new room");
    await expect(readFile(file, "utf8")).resolves.toContain("K7MNP-4XQ2R");
  });
});


describe("resumeConflict", () => {
  const relayRoom = (url: string): SavedRoom => ({ agent: { provider: "codex" }, transport: { kind: "relay", url, resumeToken: "t" } }) as unknown as SavedRoom;
  const localRoom = { agent: { provider: "claude" }, transport: { kind: "local", listen: "127.0.0.1", port: 4000 } } as unknown as SavedRoom;
  const base = { name: "Ada", listen: "127.0.0.1", port: "0" };

  it.each([
    ["the same agent and relay", relayRoom("wss://r.example"), { relay: "wss://r.example", agent: "codex" }, undefined],
    ["no flags", relayRoom("wss://r.example"), {}, undefined],
    ["another agent", relayRoom("wss://r.example"), { agent: "claude" }, "the paused room runs Codex, not claude"],
    ["another agent on a local room", localRoom, { agent: "codex" }, "the paused room runs Claude, not codex"],
    ["--local for a relay room", relayRoom("wss://r.example"), { local: true }, "the paused room uses the relay, not --local"],
    ["--local for a local room", localRoom, { local: true }, undefined],
    ["another relay", relayRoom("wss://r.example"), { relay: "wss://other.example" }, "the paused room uses a different relay"],
    ["--relay for a local room", localRoom, { relay: "wss://r.example" }, "the paused room uses a different relay"],
    ["another conversation", { ...localRoom, agent: { provider: "claude", threadId: "t1" } } as unknown as SavedRoom, { resumeConversation: "t2" }, "the paused room runs a different conversation"],
    ["its own conversation", { ...localRoom, agent: { provider: "claude", threadId: "t1" } } as unknown as SavedRoom, { resumeConversation: "t1" }, undefined],
  ])("%s", (_name, saved, flags, expected) => {
    expect(resumeConflict(saved, { ...base, ...flags })).toBe(expected);
  });
});

describe("planResume", () => {
  const flags = { name: "Ada", listen: "127.0.0.1", port: "0" };
  const empty = async () => {
    const store = new RoomStateStore(await mkdtemp(path.join(tmpdir(), "multicode-plan-state-")));
    return { store, cwd: await realpath(await mkdtemp(path.join(tmpdir(), "multicode-plan-checkout-"))) };
  };

  it("refuses a room-only resume when there is no paused room, and starts a new room otherwise", async () => {
    const { store, cwd } = await empty();
    const warned: string[] = [];
    await expect(planResume(store, { ...flags, resume: true, resumeRoomOnly: true }, (line) => warned.push(line), cwd)).resolves.toEqual({ kind: "refuse", reason: "there is no paused room for this checkout" });
    await expect(planResume(store, { ...flags, resume: true }, (line) => warned.push(line), cwd)).resolves.toEqual({ kind: "new", notResumed: "there is no paused room for this checkout" });
    await expect(planResume(store, flags, (line) => warned.push(line), cwd)).resolves.toEqual({ kind: "new" });
    expect(warned).toEqual([]);
  });

  it("resumes a paused room that matches the flags", async () => {
    const { store, room } = await pausedLocalRoom();
    const plan = await planResume(store, { ...flags, resume: true, local: true }, () => undefined, room.workspace);
    expect(plan.kind === "resume" && plan.saved.code).toBe("K7MNP-4XQ2R");
  });

  it("ends a paused room that conflicts, but keeps it when only it may be resumed", async () => {
    const { store, file, room } = await pausedLocalRoom();
    const warned: string[] = [];
    await expect(planResume(store, { ...flags, resume: true, resumeRoomOnly: true, relay: "wss://other.example" }, (line) => warned.push(line), room.workspace))
      .resolves.toEqual({ kind: "refuse", reason: expect.stringMatching(/^the paused room uses a different relay; it is still paused, so run/) as string });
    expect(warned).toEqual([]);
    await expect(readFile(file, "utf8")).resolves.toContain("K7MNP-4XQ2R");
    await expect(planResume(store, { ...flags, resume: true, agent: "claude" }, (line) => warned.push(line), room.workspace))
      .resolves.toEqual({ kind: "new", notResumed: "the paused room runs Codex, not claude" });
    expect(warned).toEqual(["Ended paused room K7MNP-4XQ2R: the paused room runs Codex, not claude."]);
    await expect(readFile(file)).rejects.toThrow();
  });

  it("refuses a room a newer build saved when a resume is asked for, and leaves it for that build", async () => {
    // As a build that predates the saved Claude sandbox sees a sandboxed room: it must not resume it unsandboxed.
    const { store, file, room } = await pausedLocalRoom();
    const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    await writeFile(file, JSON.stringify({ ...raw, version: currentRoomStateVersion + 1, writer: { version: "9.9.9" } }));
    const warned: string[] = [];
    for (const requested of [{ ...flags, resume: true }, { ...flags, resume: true, resumeRoomOnly: true }]) {
      await expect(planResume(store, requested, (line) => warned.push(line), room.workspace))
        .resolves.toEqual({ kind: "refuse", reason: "the paused room was saved by a newer MultiCode (version 9.9.9); update MultiCode or run `multicode end`" });
    }
    expect(warned).toEqual([]);
    await expect(readFile(file, "utf8")).resolves.toContain("9.9.9");
  });

  it("leaves a paused room alone while its host is still running, even when a new room is asked for", async () => {
    const { store, file, room } = await pausedLocalRoom(process.pid);
    await expect(planResume(store, flags, () => undefined, room.workspace)).resolves.toEqual({ kind: "new" });
    await expect(readFile(file, "utf8")).resolves.toContain("K7MNP-4XQ2R");
  });

  /** A relay that answers the first request with `answer`, and what the host sent it. */
  async function relayAnswering(answer: (socket: WebSocket) => void) {
    const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const request = new Promise<{ url: string; hello: unknown }>((resolve) => relay.on("connection", (socket, upgrade) => socket.once("message", (data) => {
      resolve({ url: upgrade.url ?? "", hello: JSON.parse(data.toString()) });
      answer(socket);
    })));
    await new Promise<void>((resolve) => relay.once("listening", () => resolve()));
    return { relay, request, url: `ws://127.0.0.1:${(relay.address() as AddressInfo).port}` };
  }

  it("ends a relay room whose host is gone on the relay, and forgets it", async () => {
    const { relay, request, url } = await relayAnswering((socket) => {
      socket.send(JSON.stringify({ t: "error", message: "The host ended the room", fatal: true, code: 4005 }));
      socket.close(4005, "The host ended the room");
    });
    try {
      const { store, file, room } = await pausedLocalRoom(999_999_999, { kind: "relay", url, resumeToken: "r".repeat(43) });
      const warned: string[] = [];
      await expect(planResume(store, { ...flags, resume: true, local: true }, (line) => warned.push(line), room.workspace)).resolves.toEqual({ kind: "new", notResumed: "the paused room uses the relay, not --local" });
      // It asks the relay to end the room, which needs no slot on this network, rather than to take it over.
      await expect(request).resolves.toMatchObject({ url: expect.stringContaining("K7MNP"), hello: { t: "resume", code: "K7MNP-4XQ2R", end: true } });
      expect(warned).toEqual(["Ended paused room K7MNP-4XQ2R: the paused room uses the relay, not --local."]);
      await expect(readFile(file)).rejects.toThrow();
    } finally {
      relay.close();
    }
  });

  it("says so, and keeps the saved state, when the relay does not end the room", async () => {
    const { relay, url } = await relayAnswering((socket) => {
      socket.send(JSON.stringify({ t: "error", message: "This network already has 5 open rooms", fatal: true, code: 4013 }));
      socket.close(4013, "This network already has 5 open rooms");
    });
    try {
      const { store, file, room } = await pausedLocalRoom(999_999_999, { kind: "relay", url, resumeToken: "r".repeat(43) });
      await expect(endPausedRoom(store, room, () => false)).rejects.toThrow("Could not end paused room K7MNP-4XQ2R on the relay (This network already has 5 open rooms)");
      await expect(readFile(file, "utf8")).resolves.toContain("K7MNP-4XQ2R");
      const warned: string[] = [];
      await expect(planResume(store, { ...flags, resume: true, local: true }, (line) => warned.push(line), room.workspace)).resolves.toMatchObject({ kind: "new" });
      expect(warned).toEqual(["Could not end paused room K7MNP-4XQ2R on the relay (This network already has 5 open rooms); the relay closes it when its resume window ends."]);
      await expect(readFile(file, "utf8")).resolves.toContain("K7MNP-4XQ2R");
    } finally {
      relay.close();
    }
  });
});

describe("launchOptions", () => {
  const flags = { name: "Ada", listen: "127.0.0.1", port: "0", prompt: "hi" };

  it("carries on a resumed agent's thread and settings unless the flags choose, and drops the initial prompt", async () => {
    const { room } = await pausedLocalRoom();
    const saved = { ...room, agent: { provider: "codex" as const, threadId: "thread-1", model: "gpt-x", effort: "high" } };
    const options = launchOptions({ ...flags, effort: "low" }, "codex", saved);
    expect(options).toMatchObject({ agent: "codex", resumeSessionId: "thread-1", model: "gpt-x", effort: "low" });
    expect(options.prompt).toBeUndefined();
    expect(launchOptions(flags, "codex")).toEqual({ ...flags, agent: "codex" });
  });

  it("starts a new conversation for a room saved without one, never the checkout's last", async () => {
    const { room } = await pausedLocalRoom();
    for (const provider of ["codex", "claude"] as const) {
      const options = launchOptions({ ...flags, resume: true, resumeClaude: true }, provider, { ...room, agent: { provider } });
      for (const field of ["resume", "resumeClaude", "resumeConversation", "resumeSessionId"]) expect(options).not.toHaveProperty(field);
    }
    // Its own conversation is resumed by its id alone.
    const own = launchOptions({ ...flags, resume: true, resumeConversation: "thread-1" }, "codex", { ...room, agent: { provider: "codex", threadId: "thread-1" } });
    expect(own.resumeSessionId).toBe("thread-1");
    expect(own).not.toHaveProperty("resumeConversation");
    // With no paused room, --resume still finds the checkout's last conversation.
    expect(launchOptions({ ...flags, resume: true }, "codex")).toHaveProperty("resume", true);
  });

  it("resumes the saved mode, and announces Codex's default to a room saved before Codex had modes", async () => {
    const { room } = await pausedLocalRoom();
    const codex = (agent: Record<string, unknown>) => ({ ...room, agent: { provider: "codex" as const, threadId: "thread-1", ...agent } });
    // Saved before Codex had modes: Codex starts in its default, and the room hears so once.
    const legacy = launchOptions(flags, "codex", codex({}));
    expect(legacy.agentMode).toBeUndefined();
    expect(legacy.announceMode).toBe(true);
    // Saved with a mode: carried on, nothing to announce.
    for (const permissionMode of ["sandboxed", "plan"]) {
      const options = launchOptions(flags, "codex", codex({ permissionMode }));
      expect(options).toMatchObject({ agentMode: permissionMode });
      expect(options.announceMode).toBeUndefined();
    }
    // A mode flag wins, and the host chose it: nothing to announce.
    expect(launchOptions({ ...flags, agentMode: "ask" }, "codex", codex({ permissionMode: "plan" }))).toMatchObject({ agentMode: "ask" });
    expect(launchOptions({ ...flags, agentMode: "ask" }, "codex", codex({})).announceMode).toBeUndefined();
    // Claude rooms always had modes, and a new room has nothing to resume.
    expect(launchOptions(flags, "claude", { ...room, agent: { provider: "claude" as const } }).announceMode).toBeUndefined();
    expect(launchOptions(flags, "codex").announceMode).toBeUndefined();
  });

  describe("the Claude sandbox", () => {
    const sandboxed = async (allowedDomains: string[] = ["registry.npmjs.org"]) => {
      const { room } = await pausedLocalRoom();
      return { ...room, agent: { provider: "claude" as const, threadId: "thread-1", claudeSandbox: { allowedDomains } } };
    };
    const notices = () => {
      const lines: { info: string[]; warn: string[] } = { info: [], warn: [] };
      return { lines, notices: { info: (line: string) => lines.info.push(line), warn: (line: string) => lines.warn.push(line) } };
    };

    it("keeps the paused room's sandbox and domains when no sandbox flag is given, and says so", async () => {
      const { lines, notices: report } = notices();
      const options = launchOptions(flags, "claude", await sandboxed(), report);
      expect(options).toMatchObject({ claudeSandbox: true, claudeSandboxAllowDomain: ["registry.npmjs.org"] });
      expect(lines.info).toEqual(["Kept the Claude sandbox from the paused room (allowed domains: registry.npmjs.org). To turn it off, start a new room or pass --no-claude-sandbox."]);
      expect(lines.warn).toEqual([]);
      // With no allowed domains, it stays a sandbox with no network.
      const { lines: none, notices: quiet } = notices();
      expect(launchOptions(flags, "claude", await sandboxed([]), quiet)).toMatchObject({ claudeSandbox: true, claudeSandboxAllowDomain: [] });
      expect(none.info).toEqual(["Kept the Claude sandbox from the paused room. To turn it off, start a new room or pass --no-claude-sandbox."]);
    });

    it("takes the command line's sandbox and domains, an empty list included, over the saved ones", async () => {
      const { lines, notices: report } = notices();
      expect(launchOptions({ ...flags, claudeSandbox: true, claudeSandboxAllowDomain: ["*.example.com"] }, "claude", await sandboxed(), report))
        .toMatchObject({ claudeSandbox: true, claudeSandboxAllowDomain: ["*.example.com"] });
      const replaced = launchOptions({ ...flags, claudeSandbox: true }, "claude", await sandboxed(), report);
      expect(replaced.claudeSandbox).toBe(true);
      expect(replaced.claudeSandboxAllowDomain).toBeUndefined();
      expect(lines).toEqual({ info: [], warn: [] });
    });

    it("turns a saved sandbox off with --no-claude-sandbox, with a warning", async () => {
      const { lines, notices: report } = notices();
      const options = launchOptions({ ...flags, claudeSandbox: false }, "claude", await sandboxed(), report);
      expect(options.claudeSandbox).toBe(false);
      expect(options.claudeSandboxAllowDomain).toBeUndefined();
      expect(lines.warn).toEqual(["Turned off the Claude sandbox the paused room was started with (--no-claude-sandbox): approved shell commands run without it."]);
      // Nothing to turn off: no warning.
      const { lines: quiet, notices: silent } = notices();
      const { room } = await pausedLocalRoom();
      launchOptions({ ...flags, claudeSandbox: false }, "claude", { ...room, agent: { provider: "claude" } }, silent);
      launchOptions({ ...flags, claudeSandbox: false }, "claude", undefined, silent);
      expect(quiet).toEqual({ info: [], warn: [] });
    });

    it("never gives Codex a sandbox from the saved room", async () => {
      const { lines, notices: report } = notices();
      const saved = await sandboxed();
      const tampered = { ...saved, agent: { ...saved.agent, provider: "codex" as const } };
      const options = launchOptions(flags, "codex", tampered, report);
      expect(options.claudeSandbox).toBeUndefined();
      expect(options.claudeSandboxAllowDomain).toBeUndefined();
      expect(lines).toEqual({ info: [], warn: [] });
    });
  });
});
