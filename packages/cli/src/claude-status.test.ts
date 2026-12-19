import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeAuthFacts, claudeCredential, claudeStatusReading, readClaudeStatus, statusObject } from "./claude-status.js";

let directory: string;
beforeEach(async () => { directory = await mkdtemp(path.join(tmpdir(), "multicode-claude-status-")); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

/** A stand-in `claude` that prints `stdout` and `stderr` for any arguments; on Windows through a `.cmd` shim, as npm installs it. */
async function fakeClaude(name: string, stdout: string, stderr = "", exitCode = 0): Promise<string> {
  const executable = path.join(directory, name);
  const script = `process.stdout.write(${JSON.stringify(stdout)});\nprocess.stderr.write(${JSON.stringify(stderr)});\nprocess.exit(${exitCode});\n`;
  if (process.platform === "win32") {
    await writeFile(`${executable}.js`, script);
    await writeFile(`${executable}.cmd`, `@"${process.execPath}" "${executable}.js" %*\r\n`);
    return executable;
  }
  await writeFile(executable, `#!/usr/bin/env node\n${script}`);
  await chmod(executable, 0o755);
  return executable;
}

describe("claudeCredential", () => {
  it("lets an API key win over the subscription type of the account Claude remembers", () => {
    expect(claudeCredential({ loggedIn: true, authMethod: "api_key", subscriptionType: "max" })).toBe("api-key");
    expect(claudeCredential({ loggedIn: true, authMethod: "claude.ai" })).toBe("subscription");
    expect(claudeCredential({ loggedIn: true, subscriptionType: "pro" })).toBe("subscription");
    expect(claudeCredential({ loggedIn: true, authMethod: "oauth_token", subscriptionType: "pro" })).toBe("subscription");
    expect(claudeCredential({ loggedIn: true, authMethod: "oauth_token" })).toBe("oauth-token");
    expect(claudeCredential({ loggedIn: true, authMethod: "third_party" })).toBe("third-party");
    expect(claudeCredential({ loggedIn: true, authMethod: "future_method" })).toBe("unknown");
  });
});

describe("reading claude auth status", () => {
  it("keeps only the fields it reads, and only with the expected types", () => {
    expect(claudeAuthFacts({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", apiProvider: "firstParty", apiKeySource: 3, email: "private@example.com" }))
      .toEqual({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", apiProvider: "firstParty" });
    expect(claudeAuthFacts({ loggedIn: "yes" })).toEqual({});
    for (const value of [undefined, null, "text", ["loggedIn"]]) expect(claudeAuthFacts(value)).toBeUndefined();
  });

  it("finds the status object around other output", () => {
    expect(statusObject('{"loggedIn":true}\n')).toEqual({ loggedIn: true });
    expect(statusObject('Warning: update available\n{"loggedIn":true}\n')).toEqual({ loggedIn: true });
    expect(statusObject("no json here")).toBeUndefined();
  });

  it("says why a status could not be read, never that Claude is signed out", () => {
    expect(claudeStatusReading(undefined, "garbage", 0)).toEqual({ error: "Claude returned an unreadable authentication status" });
    expect(claudeStatusReading(undefined, " Unknown command: auth\n", 2)).toEqual({ error: "Unknown command: auth" });
    expect(claudeStatusReading(undefined, "", null)).toEqual({ error: "Claude exited with code unknown" });
  });

  it("reads the status from stdout first, then from everything Claude printed", async () => {
    const status = JSON.stringify({ loggedIn: true, authMethod: "api_key" });
    await expect(readClaudeStatus(await fakeClaude("plain", status), process.env)).resolves.toEqual({ facts: { loggedIn: true, authMethod: "api_key" } });
    // Braces in a stderr warning don't spoil a status that stdout holds whole.
    await expect(readClaudeStatus(await fakeClaude("warned", status, "warning: {deprecated}\n"), process.env)).resolves.toMatchObject({ facts: { authMethod: "api_key" } });
    // A signed-out Claude exits non-zero with its status.
    await expect(readClaudeStatus(await fakeClaude("signed-out", JSON.stringify({ loggedIn: false, authMethod: "none" }), "", 1), process.env)).resolves.toEqual({ facts: { loggedIn: false, authMethod: "none" } });
    await expect(readClaudeStatus(await fakeClaude("stderr-only", "", status), process.env)).resolves.toMatchObject({ facts: { authMethod: "api_key" } });
    await expect(readClaudeStatus(await fakeClaude("garbled", "loggedIn: yes"), process.env)).resolves.toEqual({ error: "Claude returned an unreadable authentication status" });
    await expect(readClaudeStatus(path.join(directory, "missing"), process.env)).rejects.toThrow(/Could not run/);
  });
});
