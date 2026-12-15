import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { agentPolicyMarkdown, credentialPathNames } from "./policy.js";

const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");

describe("README policy statement", () => {
  it("matches what hosts publish", () => {
    const block = /<!-- policy-statement:start[^>]*-->\n([\s\S]*?)\n<!-- policy-statement:end -->/.exec(readme);
    expect(block, "README.md needs its policy-statement block").not.toBeNull();
    // On a mismatch, paste agentPolicyMarkdown()'s output between the markers.
    expect(block?.[1]).toBe(agentPolicyMarkdown());
  });

  it("names every credential store the policy denies", () => {
    for (const name of credentialPathNames) expect(readme).toContain(`\`~/${name}\``);
  });
});
