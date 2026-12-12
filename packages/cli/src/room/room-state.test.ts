import { mkdir, mkdtemp, readFile, realpath, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { newReviewerInvite, type RoomServerMessage } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { RoomStateStore, resumableForMs, roomStateWriterVersion, savedAgentMode, savedAgentModeFields, type LoadedRoom, type SavedRoom } from "./room-state.js";
import { migrate, parseSavedRoom } from "./room-state-schema.js";

async function setUp(): Promise<{ store: RoomStateStore; data: string; workspace: string; room: SavedRoom; file: string }> {
  const data = await mkdtemp(path.join(tmpdir(), "multicode-state-"));
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-checkout-")));
  const room: SavedRoom = {
    version: 1,
    roomId: "abc12345",
    code: "K7MNP-4XQ2R",
    secret: "s".repeat(43),
    transport: { kind: "relay", url: "wss://relay.example", resumeToken: "r".repeat(43) },
    workspace: workspace,
    baseCommit: "0".repeat(40),
    agent: { provider: "codex", threadId: "thread-1234" },
    hostName: "Ada",
    pid: 1,
    checkpoint: { sequence: 3, parent: "1".repeat(40) },
    room: { epoch: "epoch-1234", transcript: { seq: 0, droppedThrough: 0, entries: [] }, returning: [], queue: [], usage: [], promptRecords: [], promptLimit: null },
    turns: { turns: [], completed: [] },
  };
  return { store: new RoomStateStore(data), data, workspace, room, file: path.join(data, "sessions", room.roomId, "room-state.json") };
}

/** Every optional field required, all the way down; room messages are left as they are (the schema only checks their shape). */
type DeepRequired<T> = T extends RoomServerMessage ? T : T extends object ? { [K in keyof T]-?: DeepRequired<T[K]> } : T;

/**
 * A saved room with every field filled in. Typed with DeepRequired, so a field
 * added to SavedRoom (or anything it holds) fails to compile here until it is
 * filled in, and the round trip below then proves the schema keeps it.
 */
function maximalSavedRoom(workspace: string): DeepRequired<SavedRoom> {
  const tree = (digit: string) => digit.repeat(40);
  return {
    version: 1,
    roomId: "K7MNP4XQ2R",
    code: "K7MNP-4XQ2R",
    secret: "s".repeat(43),
    reviewerSecret: "v".repeat(43),
    reviewerKeys: [{ id: "k".repeat(43), x25519Pub: "x".repeat(43), createdAt: "2026-12-12T00:00:00.000Z" }],
    transport: { kind: "local", listen: "0.0.0.0", port: 4321, publicUrl: "https://tunnel.example" },
    workspace,
    baseCommit: "a".repeat(64),
    agent: { provider: "claude", threadId: "session-1", model: "opus", effort: "high", mode: "auto-edit", permissionMode: "auto-edit" },
    hostName: "Ada",
    pid: 4242,
    checkpoint: { sequence: 12, parent: "b".repeat(40) },
    room: {
      epoch: "epoch-1234",
      transcript: {
        seq: 9,
        droppedThrough: 2,
        entries: [
          { seq: 3, at: 1_000, message: { type: "prompt.started", seq: 3, prompt: { promptId: "p1", participantId: "u1", participantName: "Grace", text: "hi", submittedAt: "2026-01-01T00:00:00.000Z" } } },
          { seq: 4, at: 1_001, message: { type: "agent.event", seq: 4, event: { type: "turn.started", threadId: "t", turnId: "turn-1" } } },
        ],
      },
      returning: [["rejoin-key", { id: "u1", capabilities: ["viewer", "prompter", "reviewer"], reviewerByInvite: true, reviewerRevoked: false }]],
      queue: [{ promptId: "p2", participantId: "u1", participantName: "Grace", text: "next", model: "sonnet", effort: "low", submittedAt: "2026-01-01T00:00:01.000Z" }],
      usage: [{ name: "Grace", prompts: 2, tokens: 1234, costUsd: 0.5 }],
      promptRecords: [{ name: "Grace", text: "hi", author: { name: "Grace", email: "grace@example.com" } }],
      promptLimit: 5,
    },
    turns: {
      turns: [["turn-1", { before: tree("c"), after: tree("d"), changed: true, undone: false, author: "Grace" }]],
      completed: ["turn-1"],
      active: ["turn-2"],
    },
    writer: { version: roomStateWriterVersion },
  };
}

async function writeRaw(file: string, mutate: (raw: Record<string, any>) => void): Promise<void> {
  const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, any>;
  mutate(raw);
  await writeFile(file, JSON.stringify(raw));
}

const expectStatus = <S extends LoadedRoom["status"]>(loaded: LoadedRoom, status: S): Extract<LoadedRoom, { status: S }> => {
  expect(loaded.status).toBe(status);
  return loaded as Extract<LoadedRoom, { status: S }>;
};

describe("RoomStateStore", () => {
  it("saves a room only its owner can read and loads it for the same checkout", async () => {
    const { store, workspace, room, file } = await setUp();
    await store.save(room, 1_000);
    // Windows has no POSIX modes (Node reports every writable file as 0o666): there the file
    // is protected by the ACL it inherits from the user's profile, which holds ~/.multicode.
    expect((await stat(file)).mode & 0o777).toBe(process.platform === "win32" ? 0o666 : 0o600);
    const loaded = expectStatus(await store.load(workspace, 2_000), "ok");
    expect(loaded.room).toEqual({ ...room, writer: { version: roomStateWriterVersion } });
    expect(loaded.warnings).toEqual([]);
    const other = await mkdtemp(path.join(tmpdir(), "multicode-other-"));
    expect(await store.load(other, 2_000)).toEqual({ status: "none" });
  });

  it("forgets a room whose host has been gone longer than the relay waits", async () => {
    const { store, workspace, room, file } = await setUp();
    await store.save(room, 1_000);
    await store.touch(workspace, room.roomId, 5_000);
    expect((await store.load(workspace, 5_000 + resumableForMs)).status).toBe("ok");
    expect(await store.load(workspace, 5_001 + resumableForMs)).toEqual({ status: "expired" });
    await expect(readFile(file)).rejects.toThrow();
    // The relays' 10-minute away window plus a minute's margin; saved rooms depend on it.
    expect(resumableForMs).toBe(660_000);
  });

  it("deletes a room when it ends, and prunes rooms nobody resumed", async () => {
    const { store, workspace, room, file } = await setUp();
    await store.save(room, 1_000);
    await store.delete(workspace, room.roomId);
    expect(await store.load(workspace, 1_000)).toEqual({ status: "none" });

    await store.save(room, 1_000);
    await store.prune(1_000 + resumableForMs + 1);
    await expect(readFile(file)).rejects.toThrow();
  });

  it("prunes a stale state file no pointer refers to, and keeps a referenced one", async () => {
    const { store, data, room, file } = await setUp();
    const now = Date.now();
    await store.save(room, now);
    // What an older build leaves behind when it can't read a newer file: the checkout now points elsewhere.
    const orphan = path.join(data, "sessions", "orphan1", "room-state.json");
    const recentOrphan = path.join(data, "sessions", "orphan2", "room-state.json");
    const preserved = path.join(data, "sessions", "orphan1", "workspace.txt");
    for (const target of [orphan, recentOrphan, preserved]) {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "{}");
    }
    const old = new Date(now - resumableForMs - 60_000);
    await utimes(orphan, old, old);
    await utimes(preserved, old, old);
    await utimes(file, old, old);

    await store.prune(now);
    await expect(readFile(orphan)).rejects.toThrow();
    await expect(readFile(recentOrphan, "utf8")).resolves.toBe("{}");
    await expect(readFile(preserved, "utf8")).resolves.toBe("{}");
    // Referenced by a live pointer, so kept however old the file is.
    await expect(readFile(file, "utf8")).resolves.toContain(room.code);
  });

  it("reports a missing state file as nothing paused", async () => {
    const { store, workspace, room } = await setUp();
    await store.touch(workspace, room.roomId, 1_000);
    expect(await store.load(workspace, 1_000)).toEqual({ status: "none" });
  });

  it("loads a v1 file as earlier builds wrote it", async () => {
    const { store, workspace, room, file } = await setUp();
    await store.save(room, 1_000);
    // No writer field, and every field as 0.2.0 saved it.
    await writeFile(file, `${JSON.stringify({ ...room, reviewerSecret: "v".repeat(43) })}\n`);
    const loaded = expectStatus(await store.load(workspace, 1_000), "ok");
    expect(loaded.room).toEqual({ ...room, reviewerSecret: "v".repeat(43) });
    expect(loaded.warnings).toEqual([]);
    expect(loaded.migratedFrom).toBeUndefined();
  });

  it("keeps only v2 reviewer invites' public keys: a seed never reaches the file", async () => {
    const { store, workspace, room, file } = await setUp();
    const { segment, key } = newReviewerInvite();
    await store.save({ ...room, reviewerKeys: [key] }, 1_000);
    const text = await readFile(file, "utf8");
    expect(text).not.toContain(segment);
    expect(text).not.toContain(Buffer.from(segment, "base64url").subarray(1).toString("base64url"));
    expect(expectStatus(await store.load(workspace, 1_000), "ok").room.reviewerKeys).toEqual([key]);
  });

  it("round-trips a room with every field filled in, unchanged and without warnings", async () => {
    const { store, workspace } = await setUp();
    const maximal = maximalSavedRoom(workspace);
    await store.save(maximal, 1_000);
    const loaded = expectStatus(await store.load(workspace, 1_000), "ok");
    expect(loaded.warnings).toEqual([]);
    expect(loaded.room).toStrictEqual(maximal);
  });

  it.each([
    ["secret", (raw: Record<string, any>) => { raw.secret = "short"; }],
    ["baseCommit", (raw: Record<string, any>) => { raw.baseCommit = "HEAD"; }],
    ["checkpoint.parent", (raw: Record<string, any>) => { raw.checkpoint.parent = "--upload-pack=touch /tmp/x"; }],
    ["checkpoint.sequence", (raw: Record<string, any>) => { raw.checkpoint.sequence = -1; }],
    ["agent.provider", (raw: Record<string, any>) => { raw.agent.provider = "gpt"; }],
    ["hostName", (raw: Record<string, any>) => { raw.hostName = 5; }],
    ["room.epoch", (raw: Record<string, any>) => { raw.room.epoch = "bad epoch!"; }],
    ["room.transcript.seq", (raw: Record<string, any>) => { raw.room.transcript.seq = 1.5; }],
    ["room", (raw: Record<string, any>) => { delete raw.room; }],
  ])("reports damage to %s as unreadable, with the envelope to end the room", async (field, mutate) => {
    const { store, workspace, room, file } = await setUp();
    await store.save(room, 1_000);
    await writeRaw(file, mutate);
    const loaded = expectStatus(await store.load(workspace, 1_000), "unreadable");
    expect(loaded.reason).toContain(field);
    expect(loaded.envelope).toMatchObject({ roomId: room.roomId, code: room.code, workspace, pid: 1, transport: room.transport });
    // load never deletes it; the caller decides.
    await expect(readFile(file)).resolves.toBeDefined();
  });

  it.each([
    ["code", (raw: Record<string, any>) => { raw.code = "not-a-code"; }],
    ["transport", (raw: Record<string, any>) => { raw.transport = { kind: "carrier-pigeon" }; }],
    ["transport.resumeToken", (raw: Record<string, any>) => { raw.transport.resumeToken = ""; }],
    ["version", (raw: Record<string, any>) => { raw.version = "1"; }],
  ])("reports damage to the envelope's %s as unreadable without an envelope", async (field, mutate) => {
    const { store, workspace, room, file } = await setUp();
    await store.save(room, 1_000);
    await writeRaw(file, mutate);
    const loaded = expectStatus(await store.load(workspace, 1_000), "unreadable");
    expect(loaded.reason).toContain(field);
    expect(loaded.envelope).toBeUndefined();
    expect(loaded.roomId).toBe(room.roomId);
  });

  it("reports truncated JSON as unreadable without an envelope", async () => {
    const { store, workspace, room, file } = await setUp();
    await store.save(room, 1_000);
    await writeFile(file, "{\"version\":1,");
    const loaded = expectStatus(await store.load(workspace, 1_000), "unreadable");
    expect(loaded).toMatchObject({ reason: "the file is not valid JSON", roomId: room.roomId });
    expect(loaded.envelope).toBeUndefined();
    await expect(readFile(file, "utf8")).resolves.toBe("{\"version\":1,");
  });

  it("reports a newer format as newer, naming its writer, and leaves the file alone", async () => {
    const { store, workspace, room, file } = await setUp();
    await store.save(room, 1_000);
    await writeRaw(file, (raw) => { raw.version = 2; raw.writer = { version: "9.9.9" }; raw.secret = { rotated: true }; });
    const loaded = expectStatus(await store.load(workspace, 1_000), "newer");
    expect(loaded.version).toBe(2);
    expect(loaded.envelope).toMatchObject({ roomId: room.roomId, code: room.code, pid: 1, transport: room.transport, writer: { version: "9.9.9" } });
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ version: 2, secret: { rotated: true } });
  });

  it("round-trips the provider-neutral approval mode, writing the legacy one only for Claude", async () => {
    const { store, workspace, room } = await setUp();
    expect(savedAgentModeFields("codex", "plan")).toEqual({ permissionMode: "plan" });
    expect(savedAgentModeFields("claude", "plan")).toEqual({ permissionMode: "plan", mode: "plan" });
    expect(savedAgentModeFields("codex", undefined)).toEqual({});
    const codex: SavedRoom = { ...room, agent: { ...room.agent, ...savedAgentModeFields("codex", "ask") } };
    await store.save(codex, 1_000);
    const loaded = expectStatus(await store.load(workspace, 1_000), "ok");
    expect(loaded.warnings).toEqual([]);
    expect(loaded.room.agent).toEqual({ provider: "codex", threadId: "thread-1234", permissionMode: "ask" });
    expect(loaded.room.agent).not.toHaveProperty("mode");
    expect(savedAgentMode(loaded.room.agent)).toEqual({ mode: "ask" });
  });

  it("resumes a legacy Claude room's mode, saved before the provider-neutral field", async () => {
    const { store, workspace, room, file } = await setUp();
    await store.save(room, 1_000);
    await writeRaw(file, (raw) => { raw.agent = { provider: "claude", threadId: "00000000-0000-4000-8000-000000000001", mode: "plan" }; });
    const loaded = expectStatus(await store.load(workspace, 1_000), "ok");
    expect(loaded.warnings).toEqual([]);
    expect(savedAgentMode(loaded.room.agent)).toEqual({ mode: "plan" });
    // The provider-neutral field wins over the legacy one.
    expect(savedAgentMode({ permissionMode: "auto-edit", mode: "plan" })).toEqual({ mode: "auto-edit" });
  });

  it("resumes a room whose saved mode this version does not know, with a warning", async () => {
    const { store, workspace, room, file } = await setUp();
    await store.save(room, 1_000);
    await writeRaw(file, (raw) => { raw.agent = { provider: "claude", mode: "bypass", permissionMode: "careful" }; });
    const loaded = expectStatus(await store.load(workspace, 1_000), "ok");
    expect(loaded.warnings).toEqual(['ignored the saved approval mode "careful", which this version does not know']);
    expect(loaded.room.agent).toEqual({ provider: "claude", mode: "bypass" });
    expect(savedAgentMode(loaded.room.agent)).toEqual({ ignored: "bypass" });
    // A known legacy mode still applies when only the new field is unknown.
    expect(savedAgentMode({ mode: "plan" })).toEqual({ mode: "plan" });
    expect(savedAgentMode({})).toEqual({});
  });

  it("accepts a long host name: the CLI's --name has no limit", async () => {
    const { store, workspace, room } = await setUp();
    await store.save({ ...room, hostName: "A".repeat(200) }, 1_000);
    expect(expectStatus(await store.load(workspace, 1_000), "ok").room.hostName).toHaveLength(200);
  });

  it.each([["missing", undefined], ["zero", 0], ["negative", -4], ["a string", "1234"]])("reads a %s pid as no pid, never as a running process", async (_label, pid) => {
    const { store, workspace, room, file } = await setUp();
    await store.save(room, 1_000);
    await writeRaw(file, (raw) => { if (pid === undefined) delete raw.pid; else raw.pid = pid; });
    const loaded = expectStatus(await store.load(workspace, 1_000), "ok");
    expect("pid" in loaded.room).toBe(false);
  });

  it.each([
    ["queue entries", "dropped 1 of 2 queue entries", (raw: Record<string, any>) => {
      raw.room.queue = [{ promptId: "p1", participantId: "u1", participantName: "Grace", text: "kept", submittedAt: "now" }, { promptId: "p2", participantId: "u1", participantName: "Grace", submittedAt: "now" }];
    }, (room: SavedRoom) => expect(room.room.queue.map((prompt) => prompt.promptId)).toEqual(["p1"])],
    ["transcript entries", "dropped 1 of 2 transcript entries", (raw: Record<string, any>) => {
      raw.room.transcript.entries = [{ seq: 1, at: 1, message: { type: "room.error", message: "x", seq: 1 } }, { seq: 2, at: 2, message: { type: "agent.event", seq: 2 } }];
    }, (room: SavedRoom) => expect(room.room.transcript.entries.map((entry) => entry.seq)).toEqual([1])],
    ["turn records", "dropped 1 of 2 turn records", (raw: Record<string, any>) => {
      raw.turns.turns = [["t1", { before: "c".repeat(40) }], ["t2", { before: "--orphan" }]];
      raw.turns.completed = ["t1", "t2"];
    }, (room: SavedRoom) => expect(room.turns.turns.map(([turnId]) => turnId)).toEqual(["t1"])],
    ["turn records", "dropped 1 of 1 turn records", (raw: Record<string, any>) => { raw.turns.turns = [["t1", { before: "c".repeat(40), after: "HEAD~1" }]]; }, (room: SavedRoom) => expect(room.turns.turns).toEqual([])],
    ["usage entries", "reset damaged usage entries", (raw: Record<string, any>) => { raw.room.usage = "lots"; }, (room: SavedRoom) => expect(room.room.usage).toEqual([])],
    ["prompt records", "dropped 1 of 1 prompt records", (raw: Record<string, any>) => { raw.room.promptRecords = [{ name: "Grace" }]; }, (room: SavedRoom) => expect(room.room.promptRecords).toEqual([])],
    ["prompt limit", "reset damaged prompt limit", (raw: Record<string, any>) => { raw.room.promptLimit = "five"; }, (room: SavedRoom) => expect(room.room.promptLimit).toBeNull()],
    ["transcript position", "reset damaged transcript position", (raw: Record<string, any>) => { raw.room.transcript.droppedThrough = -3; }, (room: SavedRoom) => expect(room.room.transcript.droppedThrough).toBe(0)],
    ["reviewer invite", "dropped damaged reviewer invite (a new one will be made)", (raw: Record<string, any>) => { raw.reviewerSecret = 42; }, (room: SavedRoom) => expect("reviewerSecret" in room).toBe(false)],
    ["reviewer keys", "dropped damaged reviewer invites (they stop working; a new one will be made)", (raw: Record<string, any>) => { raw.reviewerKeys = [{ id: "short", x25519Pub: "x".repeat(43), createdAt: "now" }]; }, (room: SavedRoom) => expect("reviewerKeys" in room).toBe(false)],
    ["agent thread", "dropped damaged agent thread", (raw: Record<string, any>) => { raw.agent.threadId = { id: 1 }; }, (room: SavedRoom) => expect(room.agent).toEqual({ provider: "codex" })],
    ["capabilities", "dropped unknown capability \"admin\"", (raw: Record<string, any>) => {
      raw.room.returning = [["key", { id: "u1", capabilities: ["viewer", "admin", "reviewer"], reviewerByInvite: true }]];
    }, (room: SavedRoom) => expect(room.room.returning).toEqual([["key", { id: "u1", capabilities: ["viewer", "reviewer"], reviewerByInvite: true }]])],
  ])("repairs damaged %s and says so", async (_label, warning, mutate, check) => {
    const { store, workspace, room, file } = await setUp();
    await store.save(room, 1_000);
    await writeRaw(file, mutate);
    const loaded = expectStatus(await store.load(workspace, 1_000), "ok");
    expect(loaded.warnings).toContain(warning);
    check(loaded.room);
  });
});

describe("migrations", () => {
  const legacy = async () => {
    const { room } = await setUp();
    // An imagined v0 that called the host's name `host`.
    const { hostName, ...rest } = room;
    return { ...rest, version: 0, host: hostName } as Record<string, unknown>;
  };

  it("applies each step up to the current version", async () => {
    const steps = { 0: ({ host, ...raw }: Record<string, unknown>) => ({ ...raw, version: 1, hostName: host }) };
    const parsed = parseSavedRoom(await legacy(), steps);
    expect(parsed).toMatchObject({ ok: true, migratedFrom: 0, warnings: [], room: { version: 1, hostName: "Ada" } });
  });

  it("reports a missing step as unreadable", async () => {
    expect(parseSavedRoom(await legacy(), {})).toEqual({ ok: false, reason: "no migration from v0" });
    expect(migrate({ version: 0 }, { 0: (raw) => raw })).toEqual({ ok: false, reason: "the migration from v0 did not advance the version" });
  });

  it("leaves a current file alone", () => {
    const raw = { version: 1, roomId: "x" };
    expect(migrate(raw)).toEqual({ ok: true, raw });
  });
});
