import { describe, expect, it } from "vitest";
import { TokenBucket, relayLimits } from "./limits.js";
import { closeCode, fatalCloseReason, maxCloseReasonBytes, maxSealedPayloadBytes, relayReaderInFlightBudgetBytes, routineCloseReason } from "./pipe.js";
import {
  directReaderMaxBufferedBytes,
  hostRoute,
  networkFullText,
  parseHostControl,
  parseHostHello,
  participantFrameRefusal,
  participantLimitText,
  participantLimits,
  relayReaderMaxBufferedBytes,
  relayText,
} from "./relay-rules.js";

describe("relayText", () => {
  it("keeps every text deployed clients match, word for word", () => {
    expect(relayText).toEqual({
      binaryOnly: "Room messages must be binary",
      tooLarge: "Message is too large",
      rateLimited: "Rate limit exceeded",
      tooSlow: "Connection is too slow to keep up with the room",
      badSetup: "Expected a room create or resume request",
      setupTimeout: "Room setup timed out",
      resumeRefused: "This room has closed or the resume credentials are invalid",
      createRefused: "Could not create the room; try again",
      relayFull: "The relay has reached its room limit; try again later",
      clearing: "The relay is still clearing this room's old connections",
      hostEnded: "The host ended the room",
      hostGone: "The host did not reconnect",
      hostReplaced: "Host connection replaced",
      hostReconnecting: "The host is reconnecting; that message was not delivered.",
      roomNotFound: "Room not found. It may have ended; ask the host for a new invite.",
      roomClosed: "Room is closed",
      invalidFrame: "Invalid data frame",
      removed: "Removed by the host",
      outdated: "Update MultiCode",
      relayRestarting: "The relay is restarting",
    });
    expect(networkFullText(5)).toBe("This network already has 5 open rooms");
    expect(participantLimitText(32)).toBe("Room participant limit of 32 reached");
    expect(Object.isFrozen(relayText)).toBe(true);
  });

  it("fits every text in a close frame, and old clients still read the room-gone texts as the end of the room", () => {
    for (const text of [...Object.values(relayText), networkFullText(1_000), participantLimitText(1_000)]) {
      expect(new TextEncoder().encode(text).byteLength, text).toBeLessThanOrEqual(maxCloseReasonBytes);
    }
    for (const text of [relayText.roomNotFound, relayText.hostEnded, relayText.hostGone, relayText.resumeRefused, relayText.outdated, participantLimitText(3)]) {
      expect(fatalCloseReason.test(text), text).toBe(true);
    }
    for (const text of [relayText.tooSlow, relayText.rateLimited, relayText.tooLarge, relayText.clearing, relayText.hostReplaced]) {
      expect(fatalCloseReason.test(text) || routineCloseReason.test(text), text).toBe(false);
    }
  });
});

describe("participantFrameRefusal", () => {
  const tooLarge = { code: closeCode.tooLarge, reason: "Message is too large", fatal: false };
  const binaryOnly = { code: closeCode.binaryOnly, reason: "Room messages must be binary", fatal: true };
  const rateLimited = { code: closeCode.rateLimited, reason: "Rate limit exceeded", fatal: false };

  it("forwards a binary frame up to the largest sealed payload, and closes one byte more as too large", () => {
    expect(participantFrameRefusal(true, maxSealedPayloadBytes, participantLimits())).toBeUndefined();
    expect(participantFrameRefusal(true, 0, participantLimits())).toBeUndefined();
    expect(participantFrameRefusal(true, maxSealedPayloadBytes + 1, participantLimits())).toEqual(tooLarge);
  });

  it("refuses a text frame before looking at its size, and charges neither refusal to the limits", () => {
    let now = 0;
    const limits = { frames: new TokenBucket({ capacity: 1, refillPerSecond: 1, now: () => now }), bytes: new TokenBucket({ ...relayLimits.participantBytes, now: () => now }) };
    expect(participantFrameRefusal(false, 10, limits)).toEqual(binaryOnly);
    expect(participantFrameRefusal(false, maxSealedPayloadBytes + 1, limits)).toEqual(binaryOnly);
    expect(participantFrameRefusal(true, maxSealedPayloadBytes + 1, limits)).toEqual(tooLarge);
    expect(participantFrameRefusal(true, 1, limits)).toBeUndefined();
    expect(participantFrameRefusal(true, 1, limits)).toEqual(rateLimited);
    now = 1_000;
    expect(participantFrameRefusal(true, 1, limits)).toBeUndefined();
  });

  it("closes a connection over its frame or byte budget as rate limited", () => {
    const frames = participantLimits();
    const allowed = Array.from({ length: relayLimits.participantFrames.capacity + 1 }, () => participantFrameRefusal(true, 1, frames));
    expect(allowed.slice(0, -1).every((refusal) => refusal === undefined)).toBe(true);
    expect(allowed.at(-1)).toEqual(rateLimited);

    const bytes = participantLimits();
    let sent = 0;
    let refusal: ReturnType<typeof participantFrameRefusal>;
    while (!(refusal = participantFrameRefusal(true, maxSealedPayloadBytes, bytes))) sent += maxSealedPayloadBytes;
    expect(refusal).toEqual(rateLimited);
    expect(sent).toBeLessThanOrEqual(relayLimits.participantBytes.capacity);
    expect(sent + maxSealedPayloadBytes).toBeGreaterThan(relayLimits.participantBytes.capacity);
  });
});

describe("hostRoute", () => {
  it("lets only a connection that names no room create one", () => {
    expect(hostRoute(new URLSearchParams(""))).toEqual({ resume: false });
    expect(hostRoute(new URLSearchParams("other=1"))).toEqual({ resume: false });
    expect(hostRoute(new URLSearchParams("room=k7mnp4xq2r"))).toEqual({ resume: true, code: "K7MNP-4XQ2R" });
    for (const query of ["room=", "room=not-a-code", "room=K7MNP"]) expect(hostRoute(new URLSearchParams(query)), query).toEqual({ resume: true, code: undefined });
  });
});

describe("parseHostHello", () => {
  it("reads a create and a resume, with the room code made canonical", () => {
    expect(parseHostHello(JSON.stringify({ t: "create" }))).toEqual({ t: "create" });
    expect(parseHostHello(JSON.stringify({ t: "resume", code: "k7mnp-4xq2r", resumeToken: "secret" }))).toEqual({ t: "resume", code: "K7MNP-4XQ2R", resumeToken: "secret", end: false });
    expect(parseHostHello(JSON.stringify({ t: "resume", code: "K7MNP-4XQ2R", resumeToken: "secret", end: true }))).toMatchObject({ end: true });
  });

  it("keeps a resume with a bad code, token or end, for the relay to refuse as not found", () => {
    expect(parseHostHello(JSON.stringify({ t: "resume", code: "nope", resumeToken: 7, end: "yes" }))).toEqual({ t: "resume", code: undefined, resumeToken: undefined, end: false });
    // Only a string names a room; the relays used to convert anything else with String(), which a JSON object can make throw.
    for (const code of [{ toString: "K7MNP-4XQ2R" }, ["K7MNP-4XQ2R"], 7, null]) {
      expect(parseHostHello(JSON.stringify({ t: "resume", code, resumeToken: "secret" })), JSON.stringify(code)).toEqual({ t: "resume", code: undefined, resumeToken: "secret", end: false });
    }
  });

  it("returns undefined for anything else, including a binary frame", () => {
    for (const text of [undefined, "", "not json", "null", "7", "\"create\"", "[]", JSON.stringify({ t: "kick", conn: 1, reason: "x" }), JSON.stringify({})]) {
      expect(parseHostHello(text), String(text)).toBeUndefined();
    }
  });
});

describe("parseHostControl", () => {
  it("passes a viewer snapshot through for the viewer feed to check", () => {
    const watch = { t: "watch", id: "a".repeat(22), data: "b".repeat(40), expires: 1 };
    expect(parseHostControl(JSON.stringify(watch))).toEqual(watch);
  });

  it("reads a kick with the codes relays honour and a reason cut to 200 characters", () => {
    expect(parseHostControl(JSON.stringify({ t: "kick", conn: 3, reason: "Bye" }))).toEqual({ t: "kick", conn: 3, reason: "Bye", code: closeCode.kicked, fatal: true });
    expect(parseHostControl(JSON.stringify({ t: "kick", conn: 3, reason: "", fatal: false, code: closeCode.reconnect }))).toEqual({ t: "kick", conn: 3, reason: "Removed by the host", code: closeCode.reconnect, fatal: false });
    expect(parseHostControl(JSON.stringify({ t: "kick", conn: 3, reason: "x", code: closeCode.tooSlow }))).toMatchObject({ code: closeCode.kicked, fatal: true });
    expect(parseHostControl(JSON.stringify({ t: "kick", conn: 3, reason: "é".repeat(300) }))).toMatchObject({ reason: "é".repeat(200) });
  });

  it("ignores anything else", () => {
    for (const text of ["", "null", "[]", JSON.stringify({ t: "create" }), JSON.stringify({ t: "kick", conn: 1.5, reason: "x" }), JSON.stringify({ t: "kick", conn: 1 }), JSON.stringify({ t: "kick", conn: "1", reason: "x" })]) {
      expect(parseHostControl(text), text).toBeUndefined();
    }
  });
});

describe("slow-reader bounds", () => {
  it("leaves a host's in-flight budget room under the relays' bound, and gives a direct host at least as much", () => {
    expect(relayReaderMaxBufferedBytes).toBe(4 * 1024 * 1024);
    expect(relayReaderInFlightBudgetBytes).toBeLessThan(relayReaderMaxBufferedBytes);
    expect(directReaderMaxBufferedBytes).toBeGreaterThanOrEqual(relayReaderMaxBufferedBytes);
  });
});
