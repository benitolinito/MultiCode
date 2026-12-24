import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildWorkspaceHandoff,
  HandoffStore,
  parseWorkspaceHandoff,
  readWorkspaceHandoffs,
  withWorkspaceHandoff,
  workspaceHandoffId,
  workspaceHandoffsKey,
  workspaceHandoffSecretKey,
  type WorkspaceHandoff,
} from "./workspace-handoff.js";

interface HandoffFixture {
  appVersion: string;
  storageKey: string;
  value: Record<string, Record<string, unknown>>;
}

const fixtureDir = path.resolve(__dirname, "../../../compat-fixtures/vscode-handoff/v1");
const fixtures = readdirSync(fixtureDir)
  .filter((file) => file.endsWith(".json"))
  .map((file) => ({ file, fixture: JSON.parse(readFileSync(path.join(fixtureDir, file), "utf8")) as HandoffFixture }));
const fixtureRecords = fixtures.flatMap(({ fixture }) => Object.values(fixture.value));

const host: WorkspaceHandoff = {
  workspace: "/home/dev/projects/demo-app",
  relay: "wss://relay.example.test",
  name: "Ada",
  role: "participant",
  mode: "host",
  provider: "claude",
  roomLabel: "Hq7vR2mXk9P",
  roomId: "room-1",
  updatedAt: 1_767_225_600_000,
};
const join: WorkspaceHandoff = { ...host, workspace: "/home/dev/rooms/abc/shared", mode: "join", provider: "codex", name: "Grace", role: "viewer" };

describe("workspace handoff keys", () => {
  it("uses a stable opaque key for the same room workspace", () => {
    expect(workspaceHandoffId("/sessions/room/shared")).toBe(workspaceHandoffId("/sessions/room/../room/shared"));
    expect(workspaceHandoffSecretKey("/sessions/room/shared")).not.toContain("/sessions/room/shared");
  });

  it("keeps different room workspaces isolated", () => {
    expect(workspaceHandoffId("/sessions/one/shared")).not.toBe(workspaceHandoffId("/sessions/two/shared"));
  });
});

describe("saved handoff fixtures", () => {
  it("has at least the 0.4.18 fixture, with host and join records", () => {
    expect(fixtures.map(({ file }) => file)).toContain("0.4.18.json");
    expect(new Set(fixtureRecords.map((record) => record.mode))).toEqual(new Set(["host", "join"]));
  });

  it.each(fixtures)("$file parses to the stored records unchanged", ({ fixture }) => {
    expect(fixture.storageKey).toBe(workspaceHandoffsKey);
    expect(readWorkspaceHandoffs(fixture.value)).toEqual(fixture.value);
  });

  it.skipIf(process.platform === "win32")("keys each fixture record by its workspace id", () => {
    for (const { fixture } of fixtures) {
      for (const [id, record] of Object.entries(fixture.value)) expect(workspaceHandoffId(record.workspace as string)).toBe(id);
    }
  });

  it("builds only fields an existing fixture holds (otherwise capture a new fixture)", () => {
    const fixtureKeys = new Set(fixtureRecords.flatMap((record) => Object.keys(record)));
    const connection = { relay: "wss://relay.example.test", name: "Ada", role: "participant" as const };
    for (const roomId of ["room-1", undefined]) {
      for (const mode of ["host", "join", undefined] as const) {
        const built = buildWorkspaceHandoff({ workspace: "/home/dev/projects/demo-app", connection, token: "Hq7vR2mXk9P.secret", mode, provider: "codex", roomLabel: "Hq7vR2mXk9P", roomId, now: 1 });
        for (const key of Object.keys(built)) expect(fixtureKeys).toContain(key);
        expect(parseWorkspaceHandoff(built)).toEqual(built);
      }
    }
  });

  it("builds the same record the 0.4.18 extension wrote", () => {
    const { fixture } = fixtures.find(({ file }) => file === "0.4.18.json")!;
    const stored = Object.values(fixture.value).find((record) => record.mode === "host")!;
    const built = buildWorkspaceHandoff({
      workspace: stored.workspace as string,
      connection: { relay: stored.relay as string, name: stored.name as string, role: stored.role as "participant" },
      mode: "host",
      roomLabel: stored.roomLabel as string,
      provider: stored.provider as "claude",
      roomId: stored.roomId as string,
      now: stored.updatedAt as number,
    });
    expect(built).toEqual(stored);
    expect(Object.keys(built)).toEqual(Object.keys(stored));
  });
});

describe("readWorkspaceHandoffs", () => {
  it("reads a non-object value as no handoffs", () => {
    for (const raw of [undefined, null, "handoffs", 42, true, [host]]) expect(readWorkspaceHandoffs(raw)).toEqual({});
  });

  it("drops an entry that is not an object and keeps the rest", () => {
    expect(readWorkspaceHandoffs({ a: host, b: "broken", c: null, d: [host] })).toEqual({ a: host });
  });

  it("drops an unknown provider and keeps the rest of the record", () => {
    const { provider: _provider, ...rest } = host;
    expect(readWorkspaceHandoffs({ a: { ...host, provider: "gemini" } })).toEqual({ a: rest });
  });

  it("keeps a record with a 200-character name, without the name", () => {
    const parsed = readWorkspaceHandoffs({ a: { ...host, name: "n".repeat(200) } }).a;
    expect(parsed).toBeDefined();
    expect(parsed?.name).toBeUndefined();
    expect(parsed).toMatchObject({ workspace: host.workspace, mode: "host", roomId: "room-1" });
  });

  it("drops a record whose updatedAt is missing or not a finite number", () => {
    const { updatedAt: _updatedAt, ...missing } = host;
    for (const record of [missing, { ...host, updatedAt: Number.NaN }, { ...host, updatedAt: "1767225600000" }, { ...host, updatedAt: Number.POSITIVE_INFINITY }, { ...host, updatedAt: null }]) {
      expect(readWorkspaceHandoffs({ a: record })).toEqual({});
    }
  });

  it("drops a join record without a relay, but keeps a host record without one", () => {
    const { relay: _relay, ...noRelay } = join;
    expect(readWorkspaceHandoffs({ a: noRelay, b: { ...join, relay: "" }, c: { ...join, relay: 7 } })).toEqual({});
    const { relay: _hostRelay, ...hostNoRelay } = host;
    expect(readWorkspaceHandoffs({ a: hostNoRelay })).toEqual({ a: { ...host, relay: "" } });
  });

  it("drops a record whose workspace or mode is unusable", () => {
    for (const record of [{ ...host, workspace: 42 }, { ...host, workspace: "" }, { ...host, mode: "observe" }, { ...host, mode: undefined }]) {
      expect(readWorkspaceHandoffs({ a: record })).toEqual({});
    }
  });

  it("defaults an invalid role to viewer and an invalid label to empty", () => {
    expect(readWorkspaceHandoffs({ a: { ...join, role: "owner", roomLabel: 5, roomId: 9 } }).a).toEqual({ ...join, role: "viewer", roomLabel: "", roomId: undefined });
    const parsed = readWorkspaceHandoffs({ a: { ...join, roomId: 9 } }).a!;
    expect("roomId" in parsed).toBe(false);
  });

  it("treats a stored __proto__ key as a plain entry, not the result's prototype", () => {
    const read = readWorkspaceHandoffs(JSON.parse(`{"__proto__": ${JSON.stringify(host)}}`));
    expect(Object.getPrototypeOf(read)).toBe(Object.prototype);
    expect(Object.keys(read)).toEqual(["__proto__"]);
    expect((read as Record<string, unknown>).workspace).toBeUndefined();
  });

  it("marks a host record handed over from another machine, and never a join", () => {
    const connection = { relay: host.relay, name: "Grace", role: "participant" as const };
    const handedOver = { from: "Ada", arrived: true };
    const built = buildWorkspaceHandoff({ workspace: host.workspace, connection, mode: "host", provider: "codex", roomLabel: "ABCDE-FGHJK", roomId: undefined, now: 1, handedOver });
    expect(built.handedOver).toEqual(handedOver);
    expect(parseWorkspaceHandoff(built)).toEqual(built);
    // Not yet arrived: the room may be here, or still with Ada.
    expect(parseWorkspaceHandoff({ ...host, handedOver: { from: "Ada", arrived: false } })?.handedOver).toEqual({ from: "Ada", arrived: false });
    expect(buildWorkspaceHandoff({ workspace: host.workspace, connection, mode: "join", provider: "codex", roomLabel: "ABCDE-FGHJK", roomId: undefined, now: 1, handedOver })).not.toHaveProperty("handedOver");
    expect(parseWorkspaceHandoff({ ...join, handedOver })).not.toHaveProperty("handedOver");
    for (const malformed of [true, "yes", { from: "Ada" }, { from: "Ada", arrived: "yes" }]) expect(parseWorkspaceHandoff({ ...host, handedOver: malformed })).toEqual(host);
  });

  it("keeps a handed-over room's mark whatever its old host is called", () => {
    const connection = { relay: host.relay, name: "Grace", role: "participant" as const };
    const long = "A".repeat(65);
    const built = buildWorkspaceHandoff({ workspace: host.workspace, connection, mode: "host", provider: "codex", roomLabel: "ABCDE-FGHJK", roomId: undefined, now: 1, handedOver: { from: long, arrived: false } });
    expect(built.handedOver).toEqual({ from: `${"A".repeat(63)}…`, arrived: false });
    expect(parseWorkspaceHandoff(built)).toEqual(built);
    for (const from of ["", 5, undefined, "\u202e\n"]) expect(parseWorkspaceHandoff({ ...host, handedOver: { from, arrived: false } })?.handedOver).toEqual({ from: "the previous host", arrived: false });
    // As a version before this one stored it.
    expect(parseWorkspaceHandoff({ ...host, handedOver: { from: long, arrived: true } })?.handedOver).toEqual({ from: `${"A".repeat(63)}…`, arrived: true });
  });

  it("keeps fields a newer version added", () => {
    expect(readWorkspaceHandoffs({ a: { ...host, futureField: { x: 1 } } })).toEqual({ a: { ...host, futureField: { x: 1 } } });
  });
});

describe("withWorkspaceHandoff", () => {
  it("replaces the workspace's record and keeps the 20 most recently updated", () => {
    const existing = Object.fromEntries(
      Array.from({ length: 25 }, (_, index) => {
        const handoff = { ...join, workspace: `/rooms/${index}/shared`, updatedAt: index };
        return [workspaceHandoffId(handoff.workspace), handoff];
      }),
    );
    const next = withWorkspaceHandoff(existing, { ...join, workspace: "/rooms/3/shared", updatedAt: 100 });
    expect(Object.keys(next)).toHaveLength(20);
    expect(Object.values(next)[0]).toMatchObject({ workspace: "/rooms/3/shared", updatedAt: 100 });
    expect(Object.values(next).map((handoff) => handoff.updatedAt).at(-1)).toBe(6);
  });
});

class FakeMemento {
  readonly values = new Map<string, unknown>();
  get(key: string): unknown { return this.values.get(key); }
  update(key: string, value: unknown): Promise<void> { this.values.set(key, JSON.parse(JSON.stringify(value))); return Promise.resolve(); }
}

class FakeSecrets {
  readonly values = new Map<string, string>();
  get(key: string): Promise<string | undefined> { return Promise.resolve(this.values.get(key)); }
  store(key: string, value: string): Promise<void> { this.values.set(key, value); return Promise.resolve(); }
  delete(key: string): Promise<void> { this.values.delete(key); return Promise.resolve(); }
}

describe("HandoffStore", () => {
  const setup = () => {
    const state = new FakeMemento();
    const secrets = new FakeSecrets();
    return { state, secrets, store: new HandoffStore(state, secrets) };
  };
  const input = (workspace: string, mode: "host" | "join", now = 1) => ({
    workspace, connection: { relay: "wss://relay.example.test", name: "Ada", role: "participant" as const },
    token: "Hq7vR2mXk9P.room-secret.reviewer-secret", mode, provider: "codex" as const, roomLabel: "Hq7vR2mXk9P", roomId: "room-1", now,
  });

  it("stores under the v1 key a record older versions read", async () => {
    const { state, store } = setup();
    await store.persist(input(host.workspace, "host"));
    const stored = state.values.get(workspaceHandoffsKey) as Record<string, WorkspaceHandoff>;
    expect(readWorkspaceHandoffs(stored)).toEqual(stored);
    expect(stored[workspaceHandoffId(host.workspace)]).toMatchObject({ mode: "host", roomLabel: "Hq7vR2mXk9P", relay: "wss://relay.example.test" });
  });

  it("on Windows finds a join saved as C:\\… from the c:\\… VS Code opens it as, and keeps one record for both", async () => {
    const state = new FakeMemento();
    const secrets = new FakeSecrets();
    const store = new HandoffStore(state, secrets, "win32");
    const [saved, opened] = ["C:\\Users\\ada\\mirrors\\workspace", "c:\\Users\\ada\\mirrors\\workspace"];
    await store.persist(input(saved, "join"));
    expect(await store.get(opened)).toEqual({ handoff: expect.objectContaining({ mode: "join", workspace: saved }), token: input(saved, "join").token });
    await store.setProvider(opened, "claude");
    expect((await store.get(saved))?.handoff.provider).toBe("claude");
    await store.persist(input(opened, "join", 2));
    expect(Object.keys(store.all())).toHaveLength(1);
    expect(secrets.values.size).toBe(1);
    await store.forget(saved);
    expect(store.all()).toEqual({});
    expect(secrets.values.size).toBe(0);
    // Elsewhere case matters.
    const linux = new HandoffStore(new FakeMemento(), new FakeSecrets(), "linux");
    await linux.persist(input("/home/ada/Demo", "join"));
    expect(await linux.get("/home/ada/demo")).toBeUndefined();
  });

  it("finds a hosted room by the folder it was hosted from, inside its checkout", async () => {
    const { store } = setup();
    const folder = `${host.workspace}/packages/app`;
    await store.persist({ ...input(host.workspace, "host"), folder });
    expect((await store.get(folder))?.handoff).toMatchObject({ mode: "host", workspace: host.workspace, folder });
    expect((await store.get(host.workspace))?.handoff.folder).toBe(folder);
    expect(await store.get(`${host.workspace}/packages`)).toBeUndefined();
    await store.forget(folder);
    expect(store.all()).toEqual({});
    // Nothing to add when the window has the checkout itself open.
    await store.persist({ ...input(host.workspace, "host"), folder: host.workspace });
    expect((await store.get(host.workspace))?.handoff).not.toHaveProperty("folder");
  });

  it("a host persist stores no secret and removes one an older version stored", async () => {
    const { secrets, store } = setup();
    secrets.values.set(workspaceHandoffSecretKey(host.workspace), "stale.reviewer.token");
    await store.persist(input(host.workspace, "host"));
    expect(secrets.values.size).toBe(0);
    expect(await store.get(host.workspace)).toEqual({ handoff: expect.objectContaining({ mode: "host" }) });
  });

  it("restores an old host handoff that still holds a secret, without reading it", async () => {
    const { state, secrets, store } = setup();
    state.values.set(workspaceHandoffsKey, { [workspaceHandoffId(host.workspace)]: host });
    secrets.values.set(workspaceHandoffSecretKey(host.workspace), "old.reviewer.token");
    expect(await store.get(host.workspace)).toEqual({ handoff: host });
  });

  it("a join persist stores the token and get reads it back", async () => {
    const { secrets, store } = setup();
    await store.persist(input(join.workspace, "join"));
    expect(secrets.values.get(workspaceHandoffSecretKey(join.workspace))).toBe("Hq7vR2mXk9P.room-secret.reviewer-secret");
    expect(await store.get(join.workspace)).toMatchObject({ handoff: { mode: "join" }, token: "Hq7vR2mXk9P.room-secret.reviewer-secret" });
    expect(await store.get("/elsewhere")).toBeUndefined();
  });

  it("keeps only the 20 most recently updated workspaces", async () => {
    const { store } = setup();
    for (let index = 0; index < 25; index += 1) await store.persist(input(`/rooms/${index}/shared`, "join", index));
    expect(Object.keys(store.all())).toHaveLength(20);
    expect(await store.get("/rooms/4/shared")).toBeUndefined();
    expect(await store.get("/rooms/5/shared")).toBeDefined();
  });

  it("forget removes the record and the secret and leaves the rest", async () => {
    const { secrets, store } = setup();
    await store.persist(input(join.workspace, "join"));
    await store.persist(input(host.workspace, "host"));
    await store.forget(join.workspace);
    expect(await store.get(join.workspace)).toBeUndefined();
    expect(secrets.values.size).toBe(0);
    expect(Object.keys(store.all())).toEqual([workspaceHandoffId(host.workspace)]);
    await store.forget("/never/stored");
  });

  it("touch and setProvider update an existing record only", async () => {
    const { store } = setup();
    await store.persist(input(host.workspace, "host"));
    await store.touch(host.workspace);
    const touched = (await store.get(host.workspace))!.handoff;
    expect(touched.updatedAt).toBeGreaterThan(1);
    await store.setProvider(host.workspace, "claude");
    expect((await store.get(host.workspace))!.handoff).toMatchObject({ provider: "claude", roomLabel: "Hq7vR2mXk9P" });
    await store.touch("/never/stored");
    await store.setProvider("/never/stored", "claude");
    expect(Object.keys(store.all())).toHaveLength(1);
  });
});
