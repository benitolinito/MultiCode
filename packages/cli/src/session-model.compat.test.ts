/**
 * L3 of the golden wire fixtures (compat-fixtures/wire, see its README): the
 * terminal's session model renders what real hosts sent each participant.
 * Each participant's delivered messages are folded in order, across its
 * reconnects, and checked against the scenario (packages/e2e/src/compat/scenario.ts),
 * as far as the capture's features allow.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { RoomServerMessage } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { applyUiEvent, initialSession, type SessionState } from "./session-model.js";

const fixtures = path.resolve(import.meta.dirname, "../../../compat-fixtures/wire");

interface Entry { label: string; sameAs?: string; features?: string[] }
interface Frame { dir: "h2c" | "c2h"; who?: string; deliver?: boolean; plaintext: RoomServerMessage }

const manifest = JSON.parse(readFileSync(path.join(fixtures, "manifest.json"), "utf8")) as { captures: Entry[] };
const captures = manifest.captures.filter((entry) => !entry.sameAs);

/** The scenario's texts; the fake Codex (and the in-process scenario) answer `say …` with `fake reply: say …`. */
const say = "say hello from Bob";
const reply = `fake reply: ${say}`;
const afterResume = "fake reply: say after the resume";

function fold(label: string, who: string): SessionState {
  const frames = readFileSync(path.join(fixtures, label, "frames.jsonl"), "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as Frame);
  let state = initialSession();
  for (const frame of frames) {
    if (frame.dir === "h2c" && frame.deliver && frame.who === who) state = applyUiEvent(state, { kind: "room", message: frame.plaintext }, 0);
  }
  return state;
}

const texts = (state: SessionState, kind: string) => state.transcript.flatMap((item) => item.kind === kind && "text" in item ? [item.text] : []);

describe.each(captures.map((entry) => [entry.label, entry] as const))("wire capture %s (L3: session model)", (label, entry) => {
  const features = entry.features ?? [];

  it.each(["Bob", "Grace", "Carol"])("%s sees the room as it was", (who) => {
    const state = fold(label, who);
    expect(state.room.localRole).toBe("participant");
    expect(state.room.selfId).toBeTruthy();
    expect(state.room.roomCode).toBeTruthy();
    // The say turn, once: live for Bob and Grace, replayed from history for Carol.
    expect(texts(state, "prompt").filter((text) => text === say)).toHaveLength(1);
    expect(texts(state, "message").filter((text) => text === reply)).toHaveLength(1);
    // The approval was answered, the hanging turn interrupted, and nothing is left pending or running.
    expect(state.transcript.some((item) => item.kind === "decision" && item.outcome === "approved")).toBe(true);
    expect(state.transcript.some((item) => item.kind === "turn" && item.status === "interrupted")).toBe(true);
    expect(state.room.approvals).toEqual([]);
    expect(state.room.questions).toEqual([]);
    expect(state.room.activePrompt).toBeNull();
    expect(state.room.queue).toEqual([]);
    expect(state.transcript.some((item) => item.kind === "diff")).toBe(true);
  });

  it("shows Bob the refusals and the limit", () => {
    const bob = fold(label, "Bob");
    expect(texts(bob, "log").some((text) => /reviewer role/.test(text))).toBe(true);
    expect(texts(bob, "log").some((text) => /limit of 1 prompt/.test(text))).toBe(true);
    expect(bob.room.promptLimit).toBe(1);
    expect(bob.room.usage.find((entry) => entry.name === "Bob")?.prompts).toBeGreaterThan(0);
  });

  it.runIf(features.includes("pause-resume"))("carries on after the host's pause and resume, without replaying what was seen", () => {
    for (const who of ["Bob", "Grace"]) {
      const state = fold(label, who);
      expect(texts(state, "message")).toContain(afterResume);
      expect(texts(state, "message").filter((text) => text === reply)).toHaveLength(1);
    }
  });
});
