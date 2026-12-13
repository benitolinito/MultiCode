import { describe, expect, it } from "vitest";
import { distribution, parseDistribution, updateHint } from "./distribution.js";

describe("distribution", () => {
  it("is a source checkout when no bundle defined it", () => {
    expect(distribution).toBe("source");
  });

  it("accepts only the known bundle names", () => {
    expect(parseDistribution("npm")).toBe("npm");
    expect(parseDistribution("vscode")).toBe("vscode");
    expect(parseDistribution(undefined)).toBe("source");
    expect(parseDistribution("homebrew")).toBe("source");
  });

  it("tells each install how to update", () => {
    expect(updateHint("npm")).toContain("npm i -g @benitolinito/multicode@latest");
    expect(updateHint("vscode")).toContain("VS Code extension");
    expect(updateHint("source")).toContain("git pull && npm run setup:cli");
  });
});
