import { describe, expect, it } from "vitest";
import { HeldBacklogs, type HeldState } from "../src/held.js";

/** The Worker's accounting of what closed connections still hold, without the runtime. */
const place = 4 * 1024 * 1024;
const holdMs = 15 * 60_000;

function setup(state: HeldState = { slots: [] }) {
  let now = 1_000_000;
  const saved: HeldState[] = [];
  const held = new HeldBacklogs<{ bufferedAmount: number }>(state, (value) => saved.push(value), { holdMs, placeBytes: place, networkPlaces: 16, now: () => now });
  return { held, saved, advance: (ms: number) => { now += ms; } };
}

describe("held backlogs", () => {
  it("charges a closed connection's backlog, capped at one place, until all of it is delivered", () => {
    const { held } = setup();
    const reader = { bufferedAmount: place + 200_000 };
    held.closed(reader, "participant");
    expect(held.places()).toBe(1);
    // What left the queue may only have reached the kernel's buffers, so the charge stays whole.
    reader.bufferedAmount = place / 2;
    held.closed(reader, "participant");
    expect(held.places()).toBe(1);
    reader.bufferedAmount = 0;
    held.closed(reader, "participant");
    expect(held.places()).toBe(0);
  });

  it("adds up smaller backlogs, such as readers that closed first", () => {
    const { held } = setup();
    for (let index = 0; index < 8; index += 1) held.closed({ bufferedAmount: 3.5 * 1024 * 1024 }, "participant");
    expect(held.places()).toBe(7);
  });

  it("frees a connection's charge when it drops, and every charge once the time limit passes", () => {
    const { held, advance } = setup();
    const dropped = { bufferedAmount: place };
    held.closed(dropped, "participant");
    held.closed({ bufferedAmount: place }, "participant");
    expect(held.places()).toBe(2);
    held.dropped(dropped);
    expect(held.places()).toBe(1);
    advance(holdMs + 60_000);
    expect(held.places()).toBe(0);
  });

  it("ignores a socket that was never charged unless it says what it was", () => {
    const { held, saved } = setup();
    held.closed({ bufferedAmount: place }, undefined);
    held.dropped({ bufferedAmount: place });
    expect(held.places()).toBe(0);
    expect(saved).toEqual([]);
  });

  it("keeps its charges in what it saves, so a woken room still counts them", () => {
    const first = setup();
    for (let index = 0; index < 3; index += 1) first.held.closed({ bufferedAmount: place }, "participant");
    first.held.closed({ bufferedAmount: place }, "host");
    const state = first.saved.at(-1)!;
    expect(state.slots.length).toBe(1);
    const woken = setup(structuredClone(state));
    expect(woken.held.places()).toBe(4);
    expect(woken.held.places({ exceptHost: true })).toBe(3);
  });

  it("counts what one network's participants hold, also once woken and in state saved without networks", () => {
    const first = setup({ slots: [[1_000_000 + holdMs, place]] });
    const reader = { bufferedAmount: place };
    first.held.closed(reader, "participant", "a");
    first.held.closed({ bufferedAmount: place }, "participant", "a");
    first.held.closed({ bufferedAmount: place }, "participant", "b");
    first.held.closed({ bufferedAmount: place }, "host");
    const held = (from: HeldBacklogs<{ bufferedAmount: number }>) => [from.places(), from.places({ network: "a" }), from.places({ network: "b" }), from.places({ network: "c" })];
    expect(held(first.held)).toEqual([5, 2, 1, 0]);
    expect(held(setup(structuredClone(first.saved.at(-1)!)).held)).toEqual([5, 2, 1, 0]);
    first.held.dropped(reader);
    expect(held(first.held)).toEqual([4, 1, 1, 0]);
  });

  it("lets one network's backlogs take only so many places, however many it left at once", () => {
    const { held } = setup({ slots: [[1_000_000 + holdMs, place]] });
    const readers = Array.from({ length: 31 }, () => ({ bufferedAmount: place }));
    for (const reader of readers) held.closed(reader, "participant", "a");
    expect(held.places({ network: "a" })).toBe(31);
    expect(held.places()).toBe(17);
    expect(held.places({ exceptHost: true })).toBe(17);
    held.closed({ bufferedAmount: place }, "participant", "b");
    expect(held.places()).toBe(18);
    for (const reader of readers.slice(0, 20)) held.dropped(reader);
    expect(held.places()).toBe(13);
  });

  it("leaves out only the latest host connection's backlog for a resume", () => {
    const { held } = setup();
    const firstHost = { bufferedAmount: place };
    held.closed(firstHost, "host");
    expect(held.places({ exceptHost: true })).toBe(0);
    expect(held.places()).toBe(1);
    const secondHost = { bufferedAmount: place };
    held.closed(secondHost, "host");
    expect(held.places({ exceptHost: true })).toBe(1);
    expect(held.places()).toBe(2);
    // The older host connection's charge moved with its bytes, so its drop frees them where they now are.
    held.dropped(firstHost);
    expect(held.places({ exceptHost: true })).toBe(0);
    expect(held.places()).toBe(1);
    held.dropped(secondHost);
    expect(held.places()).toBe(0);
  });
});
