/**
 * L3 of the golden wire fixtures (compat-fixtures/wire, see its README): the
 * VS Code chat model renders what real hosts sent each participant. Each
 * participant's delivered messages are handled in order, across its
 * reconnects, and the snapshot is checked against the scenario
 * (packages/e2e/src/compat/scenario.ts), as far as the capture's features allow.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { RoomServerMessage } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { ChatModel, type ChatSnapshot } from "./chat-model.js";

// This package builds to CommonJS, where vitest provides __dirname.
const fixtures = path.resolve(__dirname, "../../../compat-fixtures/wire");

interface Entry { label: string; sameAs?: string; features?: string[] }
interface Frame { dir: "h2c" | "c2h"; who?: string; deliver?: boolean; plaintext: RoomServerMessage }

const manifest = JSON.parse(readFileSync(path.join(fixtures, "manifest.json"), "utf8")) as { captures: Entry[] };
const captures = manifest.captures.filter((entry) => !entry.sameAs);

/** The scenario's texts; the fake Codex (and the in-process scenario) answer `say …` with `fake reply: say …`. */
const say = "say hello from Bob";
const reply = `fake reply: ${say}`;
const afterResume = "fake reply: say after the resume";

function render(label: string, who: string): ChatSnapshot {
  const frames = readFileSync(path.join(fixtures, label, "frames.jsonl"), "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as Frame);
  const model = new ChatModel();
  model.start("join");
  for (const frame of frames) {
    if (frame.dir === "h2c" && frame.deliver && frame.who === who) model.handle(frame.plaintext);
  }
  return model.snapshot();
}

const texts = (snapshot: ChatSnapshot, kind: string) => snapshot.timeline.flatMap((item) => item.kind === kind ? [item.text] : []);

describe.each(captures.map((entry) => [entry.label, entry] as const))("wire capture %s (L3: ChatModel)", (label, entry) => {
  const features = entry.features ?? [];

  it.each(["Bob", "Grace", "Carol"])("%s sees the room as it was", (who) => {
    const snapshot = render(label, who);
    expect(snapshot.connection).toBe("connected");
    expect(snapshot.participants.some((participant) => participant.self && participant.name === who)).toBe(true);
    // The say turn, once: live for Bob and Grace, replayed from history for Carol.
    expect(texts(snapshot, "user").filter((text) => text === say)).toHaveLength(1);
    expect(texts(snapshot, "assistant").filter((text) => text === reply)).toHaveLength(1);
    // The approval was answered, the hanging turn stopped, and nothing is left pending or running.
    const approvals = snapshot.timeline.filter((item) => item.kind === "approval");
    expect(approvals.length).toBeGreaterThan(0);
    expect(approvals.map((item) => item.status)).toContain("approved");
    expect(approvals.filter((item) => item.status === "pending")).toEqual([]);
    expect(texts(snapshot, "system").some((text) => /stopped the turn/.test(text))).toBe(true);
    expect(snapshot.activePrompt).toBeUndefined();
    expect(snapshot.queue).toEqual([]);
    expect(snapshot.activeTurnIds).toEqual([]);
    expect(snapshot.timeline.some((item) => item.kind === "diff")).toBe(true);
  });

  it("shows Bob the refusals and the limit", () => {
    const bob = render(label, "Bob");
    expect(texts(bob, "error").some((text) => /reviewer role/.test(text))).toBe(true);
    expect(texts(bob, "error").some((text) => /limit of 1 prompt/.test(text))).toBe(true);
    expect(bob.promptLimit).toBe(1);
    expect(bob.canApprove).toBe(false);
    expect(render(label, "Grace").canApprove).toBe(true);
  });

  it.runIf(features.includes("pause-resume"))("carries on after the host's pause and resume, without replaying what was seen", () => {
    for (const who of ["Bob", "Grace"]) {
      const snapshot = render(label, who);
      expect(texts(snapshot, "assistant")).toContain(afterResume);
      expect(texts(snapshot, "assistant").filter((text) => text === reply)).toHaveLength(1);
    }
  });
});
