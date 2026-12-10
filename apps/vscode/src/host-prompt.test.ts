import { describe, expect, it } from "vitest";
import { hostPromptFallbackArgs } from "./host-prompt.js";

describe("hostPromptFallbackArgs", () => {
  it("addresses the prompt to the active room", () => {
    expect(hostPromptFallbackArgs("9xreh43gay", "fix the tests")).toEqual([
      "prompt", "--session", "9xreh43gay", "--", "fix the tests",
    ]);
  });

  it("keeps multi-line text as a single argument after --", () => {
    const text = "first line\nsecond line\n/end";
    const args = hostPromptFallbackArgs("room-1", text);
    expect(args.slice(args.indexOf("--") + 1)).toEqual([text]);
  });

  it("does not let a slash command or option-like prompt escape the text argument", () => {
    for (const text of ["/end", "/grant bob reviewer", "-x", "--session other"]) {
      const args = hostPromptFallbackArgs("room-1", text);
      expect(args.indexOf("--")).toBe(args.length - 2);
      expect(args.at(-1)).toBe(text);
      expect(args.slice(0, 3)).toEqual(["prompt", "--session", "room-1"]);
    }
  });
});
