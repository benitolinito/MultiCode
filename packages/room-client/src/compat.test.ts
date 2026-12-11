/**
 * L3 of the golden wire fixtures (compat-fixtures/wire, see its README): this
 * RoomClient reacts to every close and relay notice that real hosts and
 * relays sent the way the client at capture time did. Each recorded
 * connection end is replayed by a socket that sends the connection's relay
 * notices, then closes with the recorded code and reason.
 *
 * A fatal end must stay fatal and a routine reconnect must stay silent. A
 * reconnect that showed the reason may since have become routine.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { parseInvite } from "@multicode/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { RoomClient, type RoomClientNotice } from "./index.js";
import { testRoomCode } from "./test-host.js";

const fixtures = path.resolve(import.meta.dirname, "../../../compat-fixtures/wire");

interface Entry { label: string; sameAs?: string }
interface RelayRecord { i: number; side: "host" | "client"; conn: number; who?: string; dir?: string; control?: unknown; close?: { code: number; reason: string }; by?: string; outcome?: "fatal" | "routine" | "reconnected" | "left" }
interface Case { label: string; who: string; controls: string[]; code: number; reason: string; outcome: "fatal" | "routine" | "reconnected" }

const manifest = JSON.parse(readFileSync(path.join(fixtures, "manifest.json"), "utf8")) as { captures: Entry[] };

function cases(): Case[] {
  const unique = new Map<string, Case>();
  for (const entry of manifest.captures.filter((candidate) => !candidate.sameAs)) {
    const records = readFileSync(path.join(fixtures, entry.label, "relay.jsonl"), "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as RelayRecord);
    for (const end of records.filter((record) => record.side === "client" && record.close && record.outcome && record.outcome !== "left")) {
      const controls = records
        .filter((record) => record.side === "client" && record.conn === end.conn && record.dir === "h2c" && record.control !== undefined && record.i < end.i)
        .map((record) => typeof record.control === "string" ? record.control : JSON.stringify(record.control));
      const replay: Case = { label: entry.label, who: end.who ?? `connection ${end.conn}`, controls, code: end.close?.code as number, reason: end.close?.reason as string, outcome: end.outcome as Case["outcome"] };
      const key = JSON.stringify([replay.controls, replay.code, replay.reason, replay.outcome]);
      if (!unique.has(key)) unique.set(key, replay);
    }
  }
  return [...unique.values()];
}

const recorded = cases();
let server: WebSocketServer;
let url = "";
let next: Case | undefined;

beforeAll(async () => {
  server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("connection", (socket) => {
    const replay = next;
    if (!replay) { socket.close(1011, "No case"); return; }
    for (const control of replay.controls) socket.send(control);
    if (replay.code === 1005) socket.close();
    else if (replay.code === 1006) socket.terminate();
    else socket.close(replay.code, replay.reason);
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("recorded connection ends (L3: RoomClient)", () => {
  it("has some to replay", () => {
    expect(recorded.map((replay) => replay.outcome)).toContain("fatal");
  });

  it.each(recorded.map((replay) => [`${replay.label} ${replay.who}: ${replay.code} "${replay.reason}" (${replay.outcome})`, replay] as const))("%s", async (_name, replay) => {
    next = replay;
    const fatal: string[] = [];
    const statuses: string[] = [];
    const notices: RoomClientNotice[] = [];
    const client = new RoomClient({
      invite: parseInvite(`${testRoomCode}.${randomBytes(32).toString("base64url")}`, url),
      hello: { name: "Replay" },
      reconnectDelayMs: 60_000,
      onMessage: () => undefined,
      onStatus: (status) => statuses.push(status),
      onNotice: (notice) => notices.push(notice),
      onFatal: (message) => { fatal.push(message); },
    });
    client.start();
    try {
      await vi.waitFor(() => expect(fatal.length > 0 || statuses.includes("reconnecting")).toBe(true), { timeout: 3_000 });
      // Let anything that follows the close (a fatal after a reconnect notice, say) arrive.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const shown = notices.some((notice) => notice.kind === "error" && notice.message === replay.reason);
      if (replay.outcome === "fatal") {
        expect(fatal).toHaveLength(1);
        expect(statuses).not.toContain("reconnecting");
      } else {
        expect(fatal).toEqual([]);
        expect(statuses).toContain("reconnecting");
        if (replay.outcome === "routine") expect(shown).toBe(false);
      }
    } finally {
      client.close();
    }
  });
});
