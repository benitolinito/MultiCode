import { describe, expect, it } from "vitest";
import { parseSessionStatusEvent } from "./session-status.js";

describe("parseSessionStatusEvent", () => {
  it("parses an agent-version warning", () => {
    const event = { kind: "agent-version", provider: "codex", version: "0.1.0", status: "older", message: "Codex 0.1.0 is older than MultiCode supports (minimum 0.157.0)." };
    expect(parseSessionStatusEvent(JSON.stringify(event))).toEqual(event);
  });

  it("drops an agent-version event that is not a warning about an older binary", () => {
    expect(parseSessionStatusEvent(JSON.stringify({ kind: "agent-version", provider: "codex", version: "99.0.0", status: "newer", message: "newer" }))).toBeUndefined();
    expect(parseSessionStatusEvent(JSON.stringify({ kind: "agent-version", provider: "gemini", version: "1.0.0", status: "older", message: "old" }))).toBeUndefined();
  });

  it("still drops unknown kinds and non-JSON lines", () => {
    expect(parseSessionStatusEvent(JSON.stringify({ kind: "future", detail: 1 }))).toBeUndefined();
    expect(parseSessionStatusEvent("not json")).toBeUndefined();
  });
});
