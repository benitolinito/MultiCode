import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { wireCaptures, wireRelayRecords } from "./testing/wire-fixtures.js";
import { checkpointChunkBytes, maxCheckpointChunks, type RoomServerMessage } from "./index.js";
import { DisplayNameError, HostChannel } from "./session.js";
import {
  canonicalRoomCode,
  closeCode,
  closeDisposition,
  closeReason,
  controlDisposition,
  type Disposition,
  fatalCloseReason,
  fatalKickCodes,
  generateRoomCode,
  hostOutdatedMessage,
  isRoomGoneClose,
  kickControl,
  keepAlive,
  type KickKind,
  legacyCloseDisposition,
  maxCloseReasonBytes,
  pipeDataHeaderBytes,
  reconnectKickCodes,
  relayOutdatedMessage,
  relayReaderInFlightBudgetBytes,
  roomCodeAlphabet,
  roomCodeFromBytes,
} from "./pipe.js";

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

describe("closeReason", () => {
  it("keeps short ASCII reasons unchanged", () => {
    expect(closeReason("Invalid room key")).toBe("Invalid room key");
    expect(closeReason("")).toBe("");
    const exact = "x".repeat(maxCloseReasonBytes);
    expect(closeReason(exact)).toBe(exact);
    expect(closeReason(`${exact}y`)).toBe(exact);
  });

  it("cuts multibyte text by bytes, not characters", () => {
    const reason = closeReason("é".repeat(119));
    expect(reason).toBe("é".repeat(61));
    expect(utf8Bytes(reason)).toBeLessThanOrEqual(maxCloseReasonBytes);
  });

  it("never splits a four-byte character at the boundary", () => {
    for (let prefix = 0; prefix < 8; prefix += 1) {
      const text = `${"a".repeat(prefix)}${"😀".repeat(40)}`;
      const reason = closeReason(text);
      expect(utf8Bytes(reason)).toBeLessThanOrEqual(maxCloseReasonBytes);
      expect(utf8Bytes(reason)).toBeGreaterThan(maxCloseReasonBytes - 4);
      expect(text.startsWith(reason)).toBe(true);
      expect(reason).not.toMatch(/[\uD800-\uDBFF]$/);
    }
  });

  it("always fits, whatever the text", () => {
    const samples = ["ü".repeat(500), "中".repeat(100), "a😀é中".repeat(50), "\uD800".repeat(60), "x\uDC00".repeat(70)];
    for (const text of samples) {
      const reason = closeReason(text);
      expect(Buffer.byteLength(reason, "utf8")).toBeLessThanOrEqual(maxCloseReasonBytes);
      expect(text.startsWith(reason)).toBe(true);
    }
    expect(utf8Bytes(closeReason("é".repeat(20), 9))).toBe(8);
  });
});

describe("relayReaderInFlightBudgetBytes", () => {
  // The windowed checkpoint sender's default window (workspace-perf:paced-windowed-transfer).
  const checkpointWindowChunks = 12;

  it("holds a full window of the largest checkpoint chunk frames", () => {
    const channel = new HostChannel(randomBytes(32), "s".repeat(16));
    const message: RoomServerMessage = {
      type: "workspace.checkpoint.chunk",
      chunk: { sequence: Number.MAX_SAFE_INTEGER, index: maxCheckpointChunks - 1, data: randomBytes(checkpointChunkBytes).toString("base64") },
    };
    const frameBytes = channel.seal(message).byteLength + pipeDataHeaderBytes;
    expect(frameBytes).toBeGreaterThan(checkpointChunkBytes);
    expect(checkpointWindowChunks * frameBytes).toBeLessThanOrEqual(relayReaderInFlightBudgetBytes);
    // And leaves room for broadcasts under the relays' 4 MiB reader backlog.
    expect(relayReaderInFlightBudgetBytes).toBeLessThan(4 * 1024 * 1024);
  });
});

/**
 * Frozen copy of the HEAD (a52f921) RoomClient decisions in
 * packages/room-client/src/index.ts, before the close-code table. Never edit:
 * uncoded input must keep giving exactly these results.
 */
const frozenHead = (() => {
  const fatalCloseReason = /room not found|invalid room|room key|participant limit|room (?:has )?(?:ended|closed)|ended the room|did not reconnect|update multicode|expired/i;
  const routineCloseReason = /^(The host reconnected|The host restarted|Replaced by a newer connection)/;
  return {
    /** "fatal" leaves with the reason; "notice" reconnects showing it; "silent" reconnects quietly. */
    close(reasonBytes: string): { kind: "fatal" | "notice" | "silent"; message?: string } {
      const reason = reasonBytes.slice(0, 200);
      if (Boolean(reason) && fatalCloseReason.test(reason)) return { kind: "fatal", message: reason };
      if (reason && !routineCloseReason.test(reason)) return { kind: "notice", message: reason };
      return { kind: "silent" };
    },
    /** "ignore", "fatal" (leave), or "notice" (show and stay). */
    control(control: { message: string; fatal?: boolean }): { kind: "ignore" | "fatal" | "notice"; message?: string } {
      if (control.fatal && routineCloseReason.test(control.message)) return { kind: "ignore" };
      if (control.fatal) return { kind: "fatal", message: control.message };
      return { kind: "notice", message: control.message };
    },
  };
})();

/** A close disposition in the frozen logic's terms: reconnect with a message is its notice, routine and a bare reconnect are silent. */
function asFrozenClose(disposition: Disposition): { kind: "fatal" | "notice" | "silent"; message?: string } {
  if (disposition.kind === "fatal") return { kind: "fatal", message: disposition.message ?? "" };
  if (disposition.kind === "reconnect" && disposition.message) return { kind: "notice", message: disposition.message };
  if (disposition.kind === "reconnect" || disposition.kind === "routine") return { kind: "silent" };
  throw new Error(`A close cannot be ${disposition.kind}`);
}

/** Every reason string a relay, host or older relay generation is known to send. */
const knownReasons = [
  "",
  "Connection is too slow to keep up with the room",
  "Could not create the room; try again",
  "Expected a room create or resume request",
  "Host connection replaced",
  "Host stopped room",
  "Invalid data frame",
  "Invalid room handshake",
  "Invalid room key. Ask the host for a new invite.",
  "Message is too large",
  "Participant left",
  "Rate limit exceeded",
  "Relay shutting down",
  "Replaced by a newer connection",
  "Room is closed",
  "Room messages must be binary",
  "Room not found. It may have ended; ask the host for a new invite.",
  "Room participant limit reached",
  "Room setup timed out",
  "The host did not reconnect",
  "The host ended the room",
  "The host is reconnecting; that message was not delivered.",
  "The host is restarting",
  "The host reconnected after a restart; catching you up",
  "The host reconnected; catching you up",
  "The host replaced the reviewer invite",
  "The host restarted",
  "The relay has reached its room limit; try again later",
  "The relay is restarting",
  "The room handshake timed out",
  "This room has closed or the resume credentials are invalid",
  "Update MultiCode",
  relayOutdatedMessage,
  hostOutdatedMessage,
  new DisplayNameError().message,
];

describe("close-code table", () => {
  it("gives every code its own number in the application range", () => {
    const codes = Object.values(closeCode);
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of codes) expect(code).toBeGreaterThanOrEqual(4000);
    for (const code of codes) expect(code).toBeLessThanOrEqual(4999);
    expect(fatalKickCodes).toEqual([4003, 4005, 4010]);
    expect(reconnectKickCodes).toEqual([4021, 4022]);
  });

  const expected: Record<keyof typeof closeCode, Disposition["kind"]> = {
    hostReplaced: "reconnect", // legacy path: no reason here is fatal
    setupTimeout: "reconnect",
    badSetup: "reconnect",
    kicked: "reconnect",
    notFound: "fatal",
    ended: "fatal",
    binaryOnly: "fatal",
    full: "fatal",
    rateLimited: "reconnect",
    tooLarge: "reconnect",
    outdated: "fatal",
    tooSlow: "reconnect",
    busy: "reconnect",
    hostPaused: "reconnect",
    catchUp: "routine",
    reconnect: "reconnect",
  };

  for (const [name, code] of Object.entries(closeCode) as [keyof typeof closeCode, number][]) {
    it(`decides close ${code} (${name}), with and without a coded control`, () => {
      const reason = "Something neutral happened";
      const close = closeDisposition({ code, reason });
      expect(close.kind).toBe(expected[name]);
      expect(close.outdated).toBe(code === 4010);
      if (close.kind === "fatal" || close.kind === "reconnect") expect(close.message).toBe(reason);
      // A coded control is fatal exactly when its close is, and otherwise defers to that close.
      const control = controlDisposition({ message: reason, fatal: true, code });
      expect(control.kind).toBe(expected[name] === "fatal" ? "fatal" : "ignore");
      expect(control.code).toBe(code);
      expect(control.outdated).toBe(code === 4010);
      expect(controlDisposition({ message: reason, code }).kind).toBe(control.kind);
    });
  }

  it("decides a coded close by code, whatever its reason says", () => {
    expect(closeDisposition({ code: 4021, reason: "The host ended the room" })).toEqual({ kind: "routine", code: 4021, outdated: false });
    expect(closeDisposition({ code: 4022, reason: "The host replaced the reviewer invite" })).toEqual({ kind: "reconnect", message: "The host replaced the reviewer invite", code: 4022, outdated: false });
    expect(closeDisposition({ code: 4008, reason: "Rate limit exceeded" })).toEqual({ kind: "reconnect", message: "Rate limit exceeded", code: 4008, outdated: false });
    expect(closeDisposition({ code: 4012, reason: "" })).toEqual({ kind: "reconnect", code: 4012, outdated: false });
    expect(closeDisposition({ code: 4007, reason: "Room participant limit reached" })).toMatchObject({ kind: "fatal", message: "Room participant limit reached" });
    expect(closeDisposition({ code: 4010, reason: "Update MultiCode" })).toEqual({ kind: "fatal", message: "Update MultiCode", code: 4010, outdated: true });
    expect(closeDisposition({ code: 4005, reason: "" })).toMatchObject({ kind: "fatal", message: expect.any(String) });
    expect(closeDisposition({ code: 4010, reason: "" }).message).toMatch(fatalCloseReason);
  });

  it("lets the close decide after a coded control that is not fatal", () => {
    expect(controlDisposition({ message: "The host ended the room", fatal: true, code: 4003 })).toEqual({ kind: "ignore", code: 4003, outdated: false });
    expect(controlDisposition({ message: "Rate limit exceeded", fatal: true, code: 4008 }).kind).toBe("ignore");
    expect(controlDisposition({ message: hostOutdatedMessage, fatal: true, code: 4010 })).toEqual({ kind: "fatal", message: hostOutdatedMessage, code: 4010, outdated: true });
  });
});

describe("legacy decisions (relays and hosts without codes)", () => {
  it("matches the sequences old relays send", () => {
    expect(controlDisposition({ message: "The host reconnected; catching you up", fatal: true }).kind).toBe("ignore");
    expect(closeDisposition({ code: 4003, reason: "The host reconnected; catching you up" }).kind).toBe("routine");
    expect(controlDisposition({ message: "Rate limit exceeded", fatal: true })).toEqual({ kind: "fatal", message: "Rate limit exceeded", outdated: false });
    expect(closeDisposition({ code: 1001, reason: "The host ended the room" })).toMatchObject({ kind: "fatal", message: "The host ended the room" });
    expect(closeDisposition({ code: 1008, reason: "Rate limit exceeded" })).toEqual({ kind: "reconnect", message: "Rate limit exceeded", outdated: false });
    expect(closeDisposition({ code: 4003, reason: "The host replaced the reviewer invite" })).toEqual({ kind: "reconnect", message: "The host replaced the reviewer invite", outdated: false });
    expect(closeDisposition({ code: 1012, reason: "The host is restarting" })).toEqual({ kind: "reconnect", message: "The host is restarting", outdated: false });
    expect(closeDisposition({ code: 1006, reason: "" })).toEqual({ kind: "reconnect", outdated: false });
    expect(controlDisposition({ message: "The host is reconnecting; that message was not delivered." })).toEqual({ kind: "notice", message: "The host is reconnecting; that message was not delivered.", outdated: false });
  });

  it("gives every recorded relay close and control the outcome the old client had", () => {
    let checked = 0;
    for (const { label: scenario } of wireCaptures()) {
      for (const record of wireRelayRecords(scenario)) {
        const event = record as typeof record & { control?: { t: string; message: string; fatal?: boolean } };
        if (event.side !== "client") continue;
        if (event.close) {
          const disposition = closeDisposition(event.close);
          expect(asFrozenClose(disposition)).toEqual(frozenHead.close(event.close.reason));
          if (event.outcome === "fatal" || event.outcome === "routine") expect(disposition.kind).toBe(event.outcome);
          checked += 1;
        }
        if (event.control?.t === "error") {
          expect(controlDisposition(event.control)).toMatchObject(frozenHead.control(event.control));
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(10);
  });

  it("equals the frozen HEAD RoomClient logic for every uncoded input", () => {
    // Codes the table does not decide: anything a relay or host of any generation might use with differing meaning.
    const legacyCodes = [1000, 1001, 1003, 1005, 1006, 1008, 1009, 1011, 1012, 1013, 3000, 4000, 4001, 4002, 4003, 4011, 4013, 4020, 4999];
    const words = ["room", "not", "found", "ended", "closed", "The host reconnected", "Replaced by a newer connection", "expired", "update multicode", "key", "invalid", "has", " ", ";", "é", "😀"];
    const reasons = [...knownReasons];
    let seed = 7;
    const next = (limit: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % limit; };
    for (let index = 0; index < 500; index += 1) {
      const count = next(6);
      reasons.push(Array.from({ length: count }, () => words[next(words.length)]).join(next(2) ? " " : ""));
    }
    for (const reason of reasons) {
      for (const fatal of [undefined, false, true]) {
        const control = fatal === undefined ? { message: reason } : { message: reason, fatal };
        const disposition = controlDisposition(control);
        expect(disposition).toMatchObject(frozenHead.control(control));
        expect(disposition.outdated).toBe(false);
        expect(disposition.code).toBeUndefined();
      }
      expect(asFrozenClose(legacyCloseDisposition(reason))).toEqual(frozenHead.close(reason));
      for (const code of legacyCodes) expect(closeDisposition({ code, reason })).toEqual(legacyCloseDisposition(reason));
    }
  });
});

describe("kickControl", () => {
  it("leaves fatal absent except for the reconnect kinds, so old relays act as before", () => {
    const cases: [KickKind, number, boolean | undefined][] = [
      ["removed", 4003, undefined],
      ["ended", 4005, undefined],
      ["outdated", 4010, undefined],
      ["catch-up", 4021, false],
      ["reconnect", 4022, false],
    ];
    for (const [kind, code, fatal] of cases) {
      const control = kickControl(3, "why", kind);
      expect(control).toEqual(fatal === undefined ? { t: "kick", conn: 3, reason: "why", code } : { t: "kick", conn: 3, reason: "why", fatal, code });
      if (fatal === undefined) expect(fatalKickCodes).toContain(code);
      else expect(reconnectKickCodes).toContain(code);
    }
    expect(kickControl(1, "The host reconnected; catching you up", "catch-up")).toMatchObject({ fatal: false });
  });
});

describe("outdated messages", () => {
  it("are fatal to every client generation", () => {
    expect(hostOutdatedMessage).toMatch(fatalCloseReason);
    expect(hostOutdatedMessage.length).toBeLessThan(120);
    expect(closeReason(hostOutdatedMessage)).toBe(hostOutdatedMessage);
    // The relay's text is frozen and goes only to pre-pipe clients as a fatal room.error;
    // the close that carries it uses the reason "Update MultiCode", which the regex matches.
    expect(relayOutdatedMessage).toBe("This MultiCode version is too old for the relay. Update the MultiCode extension or CLI, then try again.");
    expect("Update MultiCode").toMatch(fatalCloseReason);
  });
});

describe("isRoomGoneClose", () => {
  it("recognises the room-gone codes and the legacy reasons", () => {
    expect(isRoomGoneClose(4004, "")).toBe(true);
    expect(isRoomGoneClose(4005, "")).toBe(true);
    expect(isRoomGoneClose(undefined, "This room has closed or the resume credentials are invalid")).toBe(true);
    expect(isRoomGoneClose(1006, "Room not found. It may have ended; ask the host for a new invite.")).toBe(true);
    expect(isRoomGoneClose(1001, "The relay is restarting")).toBe(false);
    expect(isRoomGoneClose(4008, "Rate limit exceeded")).toBe(false);
    expect(isRoomGoneClose(undefined, "")).toBe(false);
  });
});

describe("room codes", () => {
  it("use 32 unique symbols, so byte % 32 is unbiased", () => {
    expect(new Set(roomCodeAlphabet).size).toBe(32);
    expect(roomCodeAlphabet).toHaveLength(32);
    expect(256 % roomCodeAlphabet.length).toBe(0);
  });

  it("are accepted by canonicalRoomCode for exactly the alphabet's symbols", () => {
    for (const symbol of roomCodeAlphabet) expect(canonicalRoomCode(symbol.repeat(10))).toBe(`${symbol.repeat(5)}-${symbol.repeat(5)}`);
    for (const symbol of ["I", "O", "0", "1"]) expect(canonicalRoomCode(`ABCD${symbol}FGHJK`)).toBeUndefined();
  });

  it("map bytes to symbols deterministically", () => {
    expect(roomCodeFromBytes(new Uint8Array(10))).toBe("AAAAA-AAAAA");
    expect(roomCodeFromBytes(new Uint8Array(10).fill(0xff))).toBe("99999-99999");
    expect(roomCodeFromBytes(Uint8Array.from({ length: 10 }, (_, index) => index))).toBe("ABCDE-FGHJK");
    expect(() => roomCodeFromBytes(new Uint8Array(9))).toThrow();
    expect(() => roomCodeFromBytes(new Uint8Array(11))).toThrow();
  });

  it("are generated in canonical form", () => {
    for (let index = 0; index < 1_000; index += 1) {
      const code = generateRoomCode();
      expect(canonicalRoomCode(code)).toBe(code);
    }
  });
});

describe("keepAlive", () => {
  it("drops a silent link, but not one it can't hear because the socket is paused", () => {
    vi.useFakeTimers();
    try {
      const socket = Object.assign(new EventEmitter(), { isPaused: false, ping: vi.fn(), terminate: vi.fn() });
      keepAlive(socket, 1_000);
      vi.advanceTimersByTime(1_000);
      socket.isPaused = true;
      vi.advanceTimersByTime(10_000);
      socket.isPaused = false;
      vi.advanceTimersByTime(1_000);
      expect(socket.terminate).not.toHaveBeenCalled();
      expect(socket.ping).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(1_000);
      expect(socket.terminate).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});
