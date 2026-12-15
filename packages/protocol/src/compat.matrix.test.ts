/**
 * The version-skew matrix for the 0.5 wire release (protocol-evolution:
 * compat-matrix-tests), at the level of decisions: what every generation of
 * relay puts on a participant's socket for each event, and what every
 * generation of client then does.
 *
 * Old relays, hosts and clients are FROZEN copies of their logic, taken from
 * git history. Never edit them: they stand for what is deployed in the field.
 * The new side is this tree (`controlDisposition`, `closeDisposition`,
 * `kickControl`, `kickDisposition`). The end-to-end versions of these rows are
 * packages/room-client/src/compat.matrix.test.ts, packages/cli/src/room/compat.test.ts
 * and the relay conformance suite (packages/relay/src/conformance.ts).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { currentHostFeatures, hostFeatures } from "./features.js";
import { type RoomServerMessage } from "./index.js";
import {
  closeCode,
  closeDisposition,
  controlDisposition,
  fatalCloseReason,
  hostOutdatedMessage,
  kickControl,
  kickDisposition,
  type HostControl,
  type KickKind,
} from "./pipe.js";
import { checkHistoryEntries, checkRoomServerMessage } from "./server-messages.js";
import { DisplayNameError } from "./session.js";

type ErrorControl = { message: string; fatal?: boolean; code?: number };
/** What a participant's socket gets for one event: relay error controls, then a close. */
interface Sequence { controls: ErrorControl[]; close: { code: number; reason: string } }
/** How a client ends the connection: leave, reconnect showing the reason, or reconnect silently. */
type Outcome = "fatal" | "notice" | "silent";

// ---- Frozen clients -------------------------------------------------------

const fatalReason0418 = /room not found|invalid room|room key|participant limit|room (?:has )?(?:ended|closed)|ended the room|did not reconnect|update multicode|expired/i;

/** FROZEN: packages/room-client/src/index.ts at v0.4.18 (a7aacab). No routine filter on fatal controls; its routine regex lacks "The host restarted". */
function client0418(sequence: Sequence): Outcome {
  const routine = /^(The host reconnected|Replaced by a newer connection)/;
  if (sequence.controls.some((control) => control.fatal)) return "fatal";
  const reason = sequence.close.reason.slice(0, 200);
  if (reason && fatalReason0418.test(reason)) return "fatal";
  return reason && !routine.test(reason) ? "notice" : "silent";
}

/** FROZEN: packages/room-client/src/index.ts at a52f921, what git-clone users ran before the close-code table. */
function clientHead(sequence: Sequence): Outcome {
  const routine = /^(The host reconnected|The host restarted|Replaced by a newer connection)/;
  if (sequence.controls.some((control) => control.fatal && !routine.test(control.message))) return "fatal";
  const reason = sequence.close.reason.slice(0, 200);
  if (reason && fatalReason0418.test(reason)) return "fatal";
  return reason && !routine.test(reason) ? "notice" : "silent";
}

const oldClients = { "0.4.18 client": client0418, "HEAD client": clientHead } as const;

/** This tree's RoomClient: each control in order, then the close (see RoomClient.decideClose). */
function clientNew(sequence: Sequence): Outcome {
  if (sequence.controls.some((control) => controlDisposition(control).kind === "fatal")) return "fatal";
  const close = closeDisposition(sequence.close);
  if (close.kind === "fatal") return "fatal";
  return close.kind === "reconnect" && close.message ? "notice" : "silent";
}

// ---- Frozen relays ----------------------------------------------------------

/** What a participant can be dropped for, besides a host's kick. */
type Drop = "binary" | "rateLimit" | "tooLarge" | "tooSlow" | "notFound" | "full" | "hostEnded" | "hostGone" | "relayRestart";
type Kick = Extract<HostControl, { t: "kick" }>;
type Relay = { kick(kick: Kick): Sequence; drop(drop: Drop): Sequence | undefined };

const refuse = (message: string, code: number): Sequence => ({ controls: [{ message, fatal: true }], close: { code, reason: message.slice(0, 120) } });
const plain = (code: number, reason: string): Sequence => ({ controls: [], close: { code, reason } });
const notFound = "Room not found. It may have ended; ask the host for a new invite.";
const full = "Room participant limit of 1 reached";

/** FROZEN: the v0.4.18 Worker drops by `refuse` (a fatal control, then the close). Its 4004 is both "not found" and "full". */
const workerDrops0418: Record<Drop, Sequence | undefined> = {
  binary: refuse("Room messages must be binary", 4006),
  rateLimit: refuse("Rate limit exceeded", 4008),
  tooLarge: refuse("Message is too large", 4009),
  tooSlow: undefined,
  notFound: refuse(notFound, 4004),
  full: refuse(full, 4004),
  hostEnded: refuse("The host ended the room", 4005),
  hostGone: refuse("The host did not reconnect", 4005),
  relayRestart: undefined,
};

const oldRelays: Record<string, Relay> = {
  /** FROZEN: apps/relay-worker at v0.4.18. Ignores the kick's `fatal`. */
  "v0.4.18 Worker": {
    kick: (kick) => refuse(kick.reason.slice(0, 200) || "Removed by the host", 4003),
    drop: (drop) => workerDrops0418[drop],
  },
  /** FROZEN: apps/relay-worker at a52f921. Honours `fatal: false` with a plain 4003. */
  "HEAD Worker": {
    kick: (kick) => kick.fatal === false ? plain(4003, kick.reason.slice(0, 200) || "Removed by the host") : refuse(kick.reason.slice(0, 200) || "Removed by the host", 4003),
    drop: (drop) => workerDrops0418[drop],
  },
  /** FROZEN: packages/relay at a52f921. Plain 1003, 1008, 1009 and 1013 closes; 1001 when the room times out or the relay stops. */
  "HEAD Node": {
    kick: (kick) => kick.fatal === false ? plain(4003, kick.reason) : refuse(kick.reason, 4003),
    drop: (drop) => ({
      binary: plain(1003, "Room messages must be binary"),
      rateLimit: plain(1008, "Rate limit exceeded"),
      tooLarge: plain(1009, "Message is too large"),
      tooSlow: plain(1013, "Connection is too slow to keep up with the room"),
      notFound: refuse(notFound, 4004),
      full: refuse(full, 4004),
      hostEnded: refuse("The host ended the room", 4005),
      hostGone: refuse("The host did not reconnect", 1001),
      relayRestart: refuse("The relay is restarting", 1001),
    })[drop],
  },
};

/** This tree's relays (both run the conformance suite, which checks these exact sequences). */
const newRefuse = (message: string, code: number): Sequence => ({ controls: [{ message, fatal: true, code }], close: { code, reason: message } });
const newRelay: Relay = {
  kick: (kick) => {
    const { code, fatal } = kickDisposition(kick);
    const reason = kick.reason.slice(0, 200) || "Removed by the host";
    return fatal ? newRefuse(reason, code) : plain(code, reason);
  },
  drop: (drop) => ({
    binary: newRefuse("Room messages must be binary", closeCode.binaryOnly),
    rateLimit: plain(closeCode.rateLimited, "Rate limit exceeded"),
    tooLarge: plain(closeCode.tooLarge, "Message is too large"),
    tooSlow: plain(closeCode.tooSlow, "Connection is too slow to keep up with the room"),
    notFound: newRefuse(notFound, closeCode.notFound),
    full: newRefuse(full, closeCode.full),
    hostEnded: newRefuse("The host ended the room", closeCode.ended),
    hostGone: newRefuse("The host did not reconnect", closeCode.ended),
    relayRestart: newRefuse("The relay is restarting", closeCode.ended),
  })[drop],
};

// ---- Hosts ------------------------------------------------------------------

/**
 * Every kick a host sends: as the FROZEN a52f921 host sent it (`fatal: false`
 * or nothing), and as this tree's host sends it (`kind`).
 */
const hostKicks: Array<{ reason: string; headFatal: boolean; kind: KickKind }> = [
  { reason: "Invalid room key. Ask the host for a new invite.", headFatal: true, kind: "removed" },
  { reason: "Invalid room handshake", headFatal: true, kind: "removed" },
  // A refused display name: the HEAD host refused it as any invalid handshake.
  { reason: new DisplayNameError().message, headFatal: true, kind: "removed" },
  { reason: "The room handshake timed out", headFatal: true, kind: "removed" },
  { reason: "Room participant limit reached", headFatal: true, kind: "removed" },
  { reason: "The host ended the room", headFatal: true, kind: "ended" },
  { reason: "The host reconnected; catching you up", headFatal: false, kind: "catch-up" },
  { reason: "The host reconnected after a restart; catching you up", headFatal: false, kind: "catch-up" },
  { reason: "The host replaced the reviewer invite", headFatal: false, kind: "reconnect" },
  { reason: "Replaced by a newer connection", headFatal: true, kind: "catch-up" },
];
const headKick = (reason: string, fatal: boolean): Kick => ({ t: "kick", conn: 1, reason, ...(fatal ? {} : { fatal: false }) });
const newKick = (reason: string, kind: KickKind) => kickControl(1, reason, kind) as Kick;
const drops: Drop[] = ["binary", "rateLimit", "tooLarge", "tooSlow", "notFound", "full", "hostEnded", "hostGone", "relayRestart"];

describe("old relay + new client: decides exactly as the HEAD client did", () => {
  for (const [relayName, relay] of Object.entries(oldRelays)) {
    it(`${relayName}: every drop and every host's kick`, () => {
      const sequences: Array<[string, Sequence]> = [
        ...drops.flatMap((drop): Array<[string, Sequence]> => { const sequence = relay.drop(drop); return sequence ? [[drop, sequence]] : []; }),
        ...hostKicks.flatMap(({ reason, headFatal, kind }): Array<[string, Sequence]> => [[`HEAD host: ${reason}`, relay.kick(headKick(reason, headFatal))], [`new host: ${reason}`, relay.kick(newKick(reason, kind))]]),
        ["new host: outdated", relay.kick(newKick(hostOutdatedMessage, "outdated"))],
      ];
      for (const [name, sequence] of sequences) {
        // No old relay sends a code, so both decisions take the legacy path.
        expect(sequence.controls.every((control) => control.code === undefined), name).toBe(true);
        expect(clientNew(sequence), name).toBe(clientHead(sequence));
      }
    });
  }

  it("keeps an old Worker's rate-limit close fatal, and a Node relay's a reconnect", () => {
    expect(clientNew(oldRelays["v0.4.18 Worker"]!.drop("rateLimit")!)).toBe("fatal");
    expect(clientNew(oldRelays["HEAD Worker"]!.drop("rateLimit")!)).toBe("fatal");
    expect(clientNew(oldRelays["HEAD Node"]!.drop("rateLimit")!)).toBe("notice");
  });

  it("is caught up silently on a HEAD relay, and told to leave by the v0.4.18 Worker that ignores fatal: false, as before", () => {
    const catchUp = newKick("The host reconnected; catching you up", "catch-up");
    expect(clientNew(oldRelays["HEAD Worker"]!.kick(catchUp))).toBe("silent");
    expect(clientNew(oldRelays["HEAD Node"]!.kick(catchUp))).toBe("silent");
    // Routine, so the HEAD client (and this one) ignore the fatal control and reconnect quietly.
    expect(clientNew(oldRelays["v0.4.18 Worker"]!.kick(catchUp))).toBe("silent");
    const replaced = newKick("The host replaced the reviewer invite", "reconnect");
    expect(clientNew(oldRelays["HEAD Worker"]!.kick(replaced))).toBe("notice");
    expect(clientNew(oldRelays["v0.4.18 Worker"]!.kick(replaced))).toBe("fatal");
  });
});

/**
 * Where an old client's outcome on a new relay differs from the same relay
 * family before the close-code table, and why that is acceptable.
 */
const newRelayChanges: Record<string, Partial<Record<Drop, Outcome>>> = {
  // Being rate-limited or sending one oversized frame now reconnects instead of leaving the room.
  "HEAD Worker": { rateLimit: "notice", tooLarge: "notice" },
  "v0.4.18 Worker": { rateLimit: "notice", tooLarge: "notice" },
  // A text frame is a broken client; the Node relay now refuses it like the Worker always did.
  "HEAD Node": { binary: "fatal" },
};

describe("new relay + old clients: the same outcome as on the relay they were built against", () => {
  for (const [relayName, relay] of Object.entries(oldRelays)) {
    for (const [clientName, decide] of Object.entries(oldClients)) {
      it(`${clientName}, ${relayName} → this tree's relay`, () => {
        for (const drop of drops) {
          const before = relay.drop(drop);
          if (!before) continue;
          const changed = newRelayChanges[relayName]?.[drop];
          expect(decide(newRelay.drop(drop)!), drop).toBe(changed ?? decide(before));
        }
      });
    }
  }

  it("lists only real changes", () => {
    for (const [relayName, changes] of Object.entries(newRelayChanges)) {
      for (const [drop, outcome] of Object.entries(changes) as Array<[Drop, Outcome]>) {
        const before = oldRelays[relayName]!.drop(drop)!;
        expect(Object.values(oldClients).some((decide) => decide(before) !== outcome), `${relayName} ${drop}`).toBe(true);
      }
    }
  });
});

describe("new host + old relays + old clients", () => {
  /** The new host's kick gives the same outcome as the HEAD host's, except a retired stale socket, which no client still reads. */
  const staleSocket = "Replaced by a newer connection";

  for (const [relayName, relay] of [...Object.entries(oldRelays), ["this tree's relay", newRelay] as const]) {
    for (const [clientName, decide] of Object.entries(oldClients)) {
      it(`${clientName} via ${relayName}: every kick decides as the HEAD host's did`, () => {
        for (const { reason, headFatal, kind } of hostKicks) {
          const before = decide(oldRelays["HEAD Worker"]!.kick(headKick(reason, headFatal)));
          const now = decide(relay.kick(newKick(reason, kind)));
          if (reason === staleSocket) expect(["fatal", "silent"]).toContain(now);
          else if (relayName === "v0.4.18 Worker") expect(now, reason).toBe(decide(relay.kick(headKick(reason, headFatal))));
          else expect(now, reason).toBe(before);
        }
      });

      it(`${clientName} via ${relayName}: the outdated refusal is fatal`, () => {
        expect(decide(relay.kick(newKick(hostOutdatedMessage, "outdated")))).toBe("fatal");
        // Fatal from the close alone too, for a relay that dropped the control.
        expect(decide(plain(closeCode.kicked, hostOutdatedMessage.slice(0, 120)))).toBe("fatal");
      });
    }
  }

  it("keeps the outdated refusal short enough for every relay's close reason", () => {
    expect(new TextEncoder().encode(hostOutdatedMessage).byteLength).toBeLessThanOrEqual(120);
    expect(hostOutdatedMessage).toMatch(fatalCloseReason);
    expect(kickControl(1, hostOutdatedMessage, "outdated")).toEqual({ t: "kick", conn: 1, reason: hostOutdatedMessage, code: closeCode.outdated });
  });
});

describe("old host + new client: recorded host frames", () => {
  const fixtures = path.resolve(import.meta.dirname, "../../../compat-fixtures/wire");
  const manifest = JSON.parse(readFileSync(path.join(fixtures, "manifest.json"), "utf8")) as { captures: Array<{ label: string; sameAs?: string; mode?: string }> };
  const oldHosts = manifest.captures.filter((entry) => !entry.sameAs && entry.mode === "process");

  it.each(oldHosts.map((entry) => [entry.label] as const))("%s: every frame passes this client's guards, and the welcome means the baseline", (label) => {
    const frames = readFileSync(path.join(fixtures, label, "frames.jsonl"), "utf8").split("\n").filter((line) => line.trim())
      .map((line) => JSON.parse(line) as { dir: string; deliver?: boolean; plaintext: Record<string, unknown> });
    const delivered = frames.filter((frame) => frame.dir === "h2c" && frame.deliver && !String(frame.plaintext.type).startsWith("session."));
    expect(delivered.length).toBeGreaterThan(0);
    let welcomes = 0;
    for (const { plaintext } of delivered) {
      const check = checkRoomServerMessage(plaintext);
      expect(check.ok, JSON.stringify(check)).toBe(true);
      const message = (check as { message: RoomServerMessage }).message;
      if (message.type === "room.history") expect(checkHistoryEntries(message.entries)).toHaveLength(message.entries.length);
      if (message.type === "room.welcome") {
        welcomes += 1;
        // Hosts before 0.5.0 send no `host`, which means the baseline; later ones may advertise only features this client knows.
        if (message.host === undefined) expect(hostFeatures(message).size).toBe(0);
        else for (const feature of hostFeatures(message)) expect(currentHostFeatures).toContain(feature);
      }
    }
    expect(welcomes).toBeGreaterThan(0);
  });
});
