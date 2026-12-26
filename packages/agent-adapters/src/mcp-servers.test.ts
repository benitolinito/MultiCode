import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { claudeConfigPath, mcpToolServer, parseMcpServerNames, readClaudeMcpServers, startedBy } from "./mcp-servers.js";

describe("parseMcpServerNames", () => {
  it("keeps plain names once and refuses others", () => {
    expect(parseMcpServerNames([" docs", "docs", "my_db-2"])).toEqual(["docs", "my_db-2"]);
    expect(() => parseMcpServerNames(["a b"])).toThrow(/isn't an MCP server name/);
    expect(() => parseMcpServerNames(["x".repeat(65)])).toThrow(/isn't an MCP server name/);
    expect(() => parseMcpServerNames(Array.from({ length: 17 }, (_, index) => `s${index}`))).toThrow(/at most 16/);
  });
});

describe("readClaudeMcpServers", () => {
  const setup = async (config: unknown) => {
    const base = await mkdtemp(path.join(tmpdir(), "multicode-mcp-"));
    const file = path.join(base, ".claude.json");
    await writeFile(file, JSON.stringify(config));
    return { base, file };
  };

  it("reads the user's servers and the project's local ones, the local winning", async () => {
    const { base, file } = await setup({});
    await writeFile(file, JSON.stringify({
      mcpServers: { docs: { command: "user-docs" }, web: { type: "http", url: "https://mcp.example.com" } },
      projects: { [base]: { mcpServers: { docs: { command: "local-docs" } } } },
    }));
    expect(await readClaudeMcpServers(["docs", "web"], base, file)).toEqual({ docs: { command: "local-docs" }, web: { type: "http", url: "https://mcp.example.com" } });
    expect(await readClaudeMcpServers([], base, path.join(base, "missing.json"))).toEqual({});
  });

  it("says which servers there are when a name isn't one, and refuses kinds it can't share", async () => {
    const { base, file } = await setup({ mcpServers: { docs: { command: "docs" }, inproc: { type: "sdk", name: "x" } } });
    await expect(readClaudeMcpServers(["nope"], base, file)).rejects.toThrow(/No MCP server named "nope".*It has docs, inproc\..*\.mcp\.json/);
    await expect(readClaudeMcpServers(["inproc"], base, file)).rejects.toThrow(/can't share \(sdk\)/);
    await expect(readClaudeMcpServers(["docs"], base, path.join(base, "none.json"))).rejects.toThrow(/no Claude Code configuration/);
  });

  it("finds the configuration where Claude Code keeps it", () => {
    expect(claudeConfigPath({}, "/home/ada")).toBe(path.join("/home/ada", ".claude.json"));
    expect(claudeConfigPath({ CLAUDE_CONFIG_DIR: "/cfg" }, "/home/ada")).toBe(path.join("/cfg", ".claude.json"));
  });
});

describe("mcpToolServer", () => {
  it("names the server of an MCP tool", () => {
    expect(mcpToolServer("mcp__docs__search")).toBe("docs");
    expect(mcpToolServer("ListMcpResourcesTool")).toBe("");
    expect(mcpToolServer("Bash")).toBeUndefined();
  });
});

describe("startedBy", () => {
  it("puts the starter before the command of each server Claude Code runs, and leaves the ones it connects to", () => {
    const web = { type: "http" as const, url: "https://mcp.example.com" };
    expect(startedBy({ command: "node", args: ["cli.mjs", "mcp-start", "--"] }, { docs: { command: "npx", args: ["-y", "docs"], env: { KEY: "x" } }, bare: { command: "bare" }, web })).toEqual({
      docs: { command: "node", args: ["cli.mjs", "mcp-start", "--", "npx", "-y", "docs"], env: { KEY: "x" } },
      bare: { command: "node", args: ["cli.mjs", "mcp-start", "--", "bare"] },
      web,
    });
  });
});
