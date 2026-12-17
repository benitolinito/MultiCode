import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { agentPolicyMarkdown, credentialPathNames } from "./policy.js";

const doc = readFileSync(new URL("../../../docs/agents-and-approvals.md", import.meta.url), "utf8");

describe("Documented policy statement", () => {
  it("matches what hosts publish", () => {
    const block = /<!-- policy-statement:start[^>]*-->\n([\s\S]*?)\n<!-- policy-statement:end -->/.exec(doc);
    expect(block, "docs/agents-and-approvals.md needs its policy-statement block").not.toBeNull();
    // On a mismatch, paste agentPolicyMarkdown()'s output between the markers.
    expect(block?.[1]).toBe(agentPolicyMarkdown());
  });

  it("names every credential store the policy denies", () => {
    for (const name of credentialPathNames) expect(doc).toContain(`\`~/${name}\``);
  });
});
