/**
 * Every committed saved-room fixture (compat-fixtures/room-state/) must load
 * and restore in this build, and the fixtures must cover every field the
 * room-state format has. See compat-fixtures/README.md.
 *
 * Freshness is schema-driven: parseSavedRoom reads each fixture through a
 * recording proxy, and every key the schema reads (array positions collapsed
 * to `[]`, transcript message bodies left out) must be present in some
 * fixture. With room-state-schema.ts's compile-time guard (interface ⇔
 * schema), a new field in SavedRoom, RoomHostSnapshot or TurnHistorySnapshot
 * fails here until a fixture holds it.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ParticipantSession, newRejoinIdentity, sessionKey, type ParticipantHelloFields, type RoomServerMessage } from "@multicode/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TurnHistory } from "../workspace-actions.js";
import { hostFreshWorkspace, isolatedGitEnv, materializeRoomStateFixture, readRoomStateFixtures, rejoinIdentityFrom, rejoinKeyOf, runGit, type MaterializedRoom, type RoomStateFixture } from "./compat-fixtures.js";
import { RoomHost, type RoomTransport, type RoomTransportEvents } from "./room-host.js";
import { RoomStateStore, type SavedRoom } from "./room-state.js";
import { currentRoomStateVersion, parseSavedRoom } from "./room-state-schema.js";
import { restoredSeqGap } from "./transcript.js";

const fixtures = await readRoomStateFixtures();
const directories: string[] = [];
const temporary = async (prefix: string) => { const directory = await mkdtemp(path.join(tmpdir(), prefix)); directories.push(directory); return directory; };
const materialized = new Map<string, MaterializedRoom>();

beforeAll(async () => {
  for (const fixture of fixtures) materialized.set(fixture.name, await materializeRoomStateFixture(fixture, { home: await temporary("mc-fixture-home-"), repo: await temporary("mc-fixture-repo-") }));
}, 60_000);
afterAll(async () => { await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true }))); });

// ---------------------------------------------------------------------------
// A restored room, and a participant that joins it

/** Frames the host sends, for one participant on connection 1. */
function memoryTransport(): RoomTransport & { frames: Uint8Array[]; events(): RoomTransportEvents } {
  let events: RoomTransportEvents | undefined;
  const frames: Uint8Array[] = [];
  return {
    frames,
    events: () => events as RoomTransportEvents,
    attach: (attached) => { events = attached; },
    send: (_conn, frame) => { frames.push(frame); },
    broadcast: (frame) => { frames.push(frame); },
    kick: () => undefined,
  };
}

function restoredHost(saved: SavedRoom) {
  const transport = memoryTransport();
  const host = new RoomHost({
    roomId: saved.roomId,
    hostName: saved.hostName,
    key: sessionKey(saved.secret, saved.code),
    transport,
    ...(saved.reviewerSecret ? { reviewer: { secret: saved.reviewerSecret, code: saved.code } } : {}),
    restore: saved.room,
    onPrompt: async () => undefined,
    onSteer: async () => undefined,
    onInterrupt: async () => undefined,
    onWorkspaceAction: async () => undefined,
    onApproval: async () => undefined,
    onInput: async () => undefined,
    onCheckpointRequest: () => undefined,
  });
  /** Connect on a new connection and run the handshake; returns everything the participant was sent. */
  let nextConn = 0;
  const join = (hello: ParticipantHelloFields): RoomServerMessage[] => {
    const conn = ++nextConn;
    transport.frames.length = 0;
    const session = new ParticipantSession(sessionKey(saved.secret, saved.code), hello);
    const messages: RoomServerMessage[] = [];
    transport.events().open(conn);
    while (transport.frames.length) {
      const { reply, messages: received } = session.receive(transport.frames.shift() as Uint8Array);
      messages.push(...received);
      if (reply) transport.events().data(conn, reply);
    }
    return messages;
  };
  return { host, join };
}

/** Turns the transcript started and never finished. */
function unfinishedTurns(saved: SavedRoom): string[] {
  const running = new Set<string>();
  for (const { message } of saved.room.transcript.entries) {
    if (message.type !== "agent.event") continue;
    if (message.event.type === "turn.started") running.add(message.event.turnId);
    else if (message.event.type === "turn.completed") running.delete(message.event.turnId);
    else if (message.event.type === "agent.exited") running.clear();
  }
  return [...running];
}

describe.each(fixtures.map((fixture) => [fixture.name, fixture] as const))("saved-room fixture %s", (name, fixture) => {
  const load = async () => {
    const room = materialized.get(name) as MaterializedRoom;
    const loaded = await new RoomStateStore(room.dataDirectory).load(room.workspace);
    if (loaded.status !== "ok") throw new Error(`Expected ok, got ${JSON.stringify(loaded)}`);
    return { room, loaded };
  };

  it("loads without repairs", async () => {
    const { loaded } = await load();
    expect(loaded.warnings).toEqual([]);
    // An older format is migrated; v1 is still written for rooms without a Claude sandbox.
    expect(loaded.migratedFrom).toBe(fixture.version === currentRoomStateVersion ? undefined : fixture.version);
  });

  it("restores the room: epoch, returning people, queue and numbering", async () => {
    const { loaded: { room: saved } } = await load();
    const { host } = restoredHost(saved);
    const snapshot = host.snapshot();
    expect(snapshot.epoch).toBe(saved.room.epoch);
    expect(snapshot.returning.map(([key, remembered]) => [key, remembered.id, remembered.capabilities])).toEqual(saved.room.returning.map(([key, remembered]) => [key, remembered.id, remembered.capabilities]));
    expect(snapshot.queue.map((prompt) => prompt.promptId)).toEqual(saved.room.queue.map((prompt) => prompt.promptId));
    expect(snapshot.transcript.seq).toBeGreaterThanOrEqual(saved.room.transcript.seq + restoredSeqGap);
    host.close();
  });

  it("ends each turn that was running, in the replay a late joiner gets", async () => {
    const { loaded: { room: saved } } = await load();
    const { host, join } = restoredHost(saved);
    const replayed = join({ name: "Late", rejoin: newRejoinIdentity(), history: {} }).flatMap((message) => (message.type === "room.history" ? message.entries : []));
    for (const turnId of unfinishedTurns(saved)) {
      expect(replayed.some((entry) => entry.seq > saved.room.transcript.seq && entry.message.type === "agent.event" && entry.message.event.type === "turn.completed" && entry.message.event.turnId === turnId && entry.message.event.status === "interrupted")).toBe(true);
    }
    host.close();
  });

  it("gives each returning participant their ID and roles back", async () => {
    const { loaded: { room: saved } } = await load();
    const { host, join } = restoredHost(saved);
    for (const { participant, pkcs8 } of fixture.meta.rejoinIdentities) {
      const rejoin = rejoinIdentityFrom(pkcs8);
      const remembered = saved.room.returning.find(([key]) => key === rejoinKeyOf(rejoin))?.[1];
      expect(remembered, `${participant} is remembered`).toBeDefined();
      if (!remembered) continue;
      // A reviewer by invite proves the invite again; one whose role was revoked comes back without it.
      const reviewer = remembered.reviewerByInvite && saved.reviewerSecret ? { reviewer: { secret: saved.reviewerSecret, code: saved.code } } : {};
      const welcome = join({ name: participant, rejoin, history: {}, ...reviewer }).find((message) => message.type === "room.welcome");
      if (welcome?.type !== "room.welcome") throw new Error(`${participant} was not admitted`);
      expect(welcome.selfId).toBe(remembered.id);
      expect(welcome.epoch).toBe(saved.room.epoch);
      // Someone who was away when another person lost the prompter role comes back as a viewer.
      const roles = remembered.held ? remembered.capabilities.filter((capability) => capability !== "prompter") : remembered.capabilities;
      expect(new Set(welcome.participants.find((entry) => entry.id === welcome.selfId)?.capabilities)).toEqual(new Set(roles));
    }
    host.close();
  });

  it("restores the undo history to the same undo target", async () => {
    const { room, loaded: { room: saved } } = await load();
    const turns = new TurnHistory(room.workspace);
    await turns.restore(saved.turns);
    expect(turns.undoTarget() ?? null).toEqual(fixture.meta.expect.undoTarget);
  });
});

// ---------------------------------------------------------------------------
// Freshness

const inherited = (key: string) => key in Object.prototype || key === "then" || key === "toJSON";
const bodyExcluded = (keyPath: string) => keyPath.startsWith("room.transcript.entries[].message.");
const child = (at: string, key: string) => (at ? `${at}.${key}` : key);

/** Every key path the schema reads while parsing `raw`. */
function schemaReads(raw: unknown): Set<string> {
  const read = new Set<string>();
  const wrap = (value: unknown, at: string): unknown => {
    if (typeof value !== "object" || value === null) return value;
    if (Array.isArray(value)) {
      return new Proxy(value, { get: (target, key, receiver) => (typeof key === "string" && /^\d+$/.test(key) ? wrap(target[Number(key)], `${at}[]`) : Reflect.get(target, key, receiver)) });
    }
    return new Proxy(value as Record<string, unknown>, {
      get: (target, key, receiver) => {
        if (typeof key !== "string" || inherited(key)) return Reflect.get(target, key, receiver);
        read.add(child(at, key));
        return wrap(Reflect.get(target, key, receiver), child(at, key));
      },
      has: (target, key) => {
        if (typeof key === "string" && !inherited(key)) read.add(child(at, key));
        return Reflect.has(target, key);
      },
    });
  };
  parseSavedRoom(wrap(raw, ""));
  return read;
}

/** Every key path present in `value`, and the longest array seen at each array path. */
function present(value: unknown, at = "", paths = new Set<string>(), arrays = new Map<string, number>()): { paths: Set<string>; arrays: Map<string, number> } {
  if (Array.isArray(value)) {
    arrays.set(at, Math.max(arrays.get(at) ?? 0, value.length));
    for (const item of value) present(item, `${at}[]`, paths, arrays);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) { paths.add(child(at, key)); present(item, child(at, key), paths, arrays); }
  }
  return { paths, arrays };
}

/** What the committed fixtures miss: schema paths none of them has, and arrays that are empty in all of them (so their items were never read). */
function coverageGaps(states: unknown[]): { missing: string[]; empty: string[] } {
  const read = new Set<string>();
  const paths = new Set<string>();
  const arrays = new Map<string, number>();
  for (const state of states) {
    for (const keyPath of schemaReads(state)) read.add(keyPath);
    present(state, "", paths, arrays);
  }
  const relevant = [...read].filter((keyPath) => !bodyExcluded(keyPath));
  return {
    missing: relevant.filter((keyPath) => !paths.has(keyPath)).sort(),
    empty: relevant.filter((keyPath) => arrays.get(keyPath) === 0).sort(),
  };
}

const states = () => fixtures.map((fixture) => (materialized.get(fixture.name) as MaterializedRoom).state);

describe("saved-room fixture freshness", () => {
  it("has fixtures for the format this build writes", () => {
    expect(fixtures.filter((fixture) => fixture.version === currentRoomStateVersion).length, `no compat-fixtures/room-state/v${currentRoomStateVersion} fixture: run npm run compat:capture -- room-state`).toBeGreaterThan(0);
  });

  it("covers every field of the room-state format", () => {
    const gaps = coverageGaps(states());
    expect(gaps, "room-state format grew: run npm run compat:capture -- room-state").toEqual({ missing: [], empty: [] });
  });

  it("notices a field no fixture has (self-check)", () => {
    const withoutMode = structuredClone(states()).map((state) => { delete (state.agent as Record<string, unknown>).mode; return state; });
    expect(coverageGaps(withoutMode).missing).toEqual(["agent.mode"]);
    const withoutRevoked = structuredClone(states()).map((state) => {
      for (const [, remembered] of (state.room as SavedRoom["room"]).returning) delete remembered.reviewerRevoked;
      return state;
    });
    expect(coverageGaps(withoutRevoked).missing).toEqual(["room.returning[][].reviewerRevoked"]);
  });

  it("runs git through a helper that tolerates git exiting before it reads its input (self-check)", async () => {
    const repo = await temporary("mc-fixture-epipe-");
    // More than a pipe holds, to a git that never reads stdin: the write fails with EPIPE.
    await expect(runGit(repo, ["--version"], isolatedGitEnv(repo), "x".repeat(1024 * 1024))).resolves.toMatch(/^git version/);
    await expect(runGit(repo, ["--version"], isolatedGitEnv(repo))).resolves.toMatch(/^git version/);
  });

  it("has the session marker and lease keys a host writes today", async () => {
    const home = await temporary("mc-fixture-home-");
    const repo = await temporary("mc-fixture-repo-");
    const env = isolatedGitEnv(home);
    for (const [name, value] of Object.entries(env)) if (name.startsWith("GIT_")) vi.stubEnv(name, value as string);
    try {
      await runGit(repo, ["init", "--quiet", "--initial-branch=main"], env);
      await runGit(repo, ["commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", "Initial commit"], env);
      const fresh = await hostFreshWorkspace({ repo, home, roomId: "ABCDE23456" });
      const keys = (value: Record<string, unknown>) => Object.keys(value).sort();
      const withLease = fixtures.filter((fixture: RoomStateFixture) => fixture.templates.lease !== undefined);
      expect(withLease.length, "some fixture keeps a lease (a crash leaves one)").toBeGreaterThan(0);
      for (const fixture of fixtures) {
        expect(keys(JSON.parse(fixture.templates.marker) as Record<string, unknown>), `${fixture.name} session marker`).toEqual(keys(fresh.marker));
        if (fixture.templates.lease !== undefined) expect(keys(JSON.parse(fixture.templates.lease) as Record<string, unknown>), `${fixture.name} lease`).toEqual(keys(fresh.lease));
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
