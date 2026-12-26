import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";

/**
 * The host's own MCP servers a room may use. Rooms use none by default: the host names each one it shares
 * (`multicode host --mcp-server <name>`), the room is told their names only, and every call to one of their tools
 * asks the room first. Claude rooms read them from Claude Code's configuration (below), and a read of their resources
 * asks too; Codex rooms from Codex's (codexRoomThreadConfig), behind mcp-filter.ts, which hides their resources.
 */

/** What a shared server's name may be, as the room sees it: Claude Code's own rule for names. */
export const mcpServerNamePattern = /^[A-Za-z0-9_-]{1,64}$/;
/** At most this many shared servers. */
export const maxSharedMcpServers = 16;

/** Checks one `--mcp-server` name. */
export function parseMcpServerName(value: string): string {
  const name = value.trim();
  if (!mcpServerNamePattern.test(name)) throw new Error(`"${value}" isn't an MCP server name: use letters, digits, - and _ (at most 64)`);
  return name;
}

/** The names to share, checked, without repeats; throws on a bad name or too many. */
export function parseMcpServerNames(values: readonly string[]): string[] {
  const names = [...new Set(values.map(parseMcpServerName))];
  if (names.length > maxSharedMcpServers) throw new Error(`A room can share at most ${maxSharedMcpServers} MCP servers`);
  return names;
}

/** Where Claude Code keeps its user and local MCP servers. */
export function claudeConfigPath(environment: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const directory = environment.CLAUDE_CONFIG_DIR?.trim();
  return directory ? path.join(directory, ".claude.json") : path.join(home, ".claude.json");
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A server Claude Code runs (stdio) or connects to (SSE, HTTP); in-process SDK servers and unknown kinds are refused. */
function serverConfig(name: string, value: unknown): McpServerConfig {
  if (!isObject(value)) throw new Error(`The MCP server "${name}" in your Claude Code configuration isn't one MultiCode can read`);
  const type = value.type ?? "stdio";
  if (type === "stdio" && typeof value.command === "string" && value.command) return value as unknown as McpServerConfig;
  if ((type === "sse" || type === "http") && typeof value.url === "string" && value.url) return value as unknown as McpServerConfig;
  throw new Error(`The MCP server "${name}" in your Claude Code configuration is of a kind MultiCode can't share (${String(type)})`);
}

/**
 * The named servers from the host's Claude Code configuration: its user servers and this project's local ones (a
 * local server wins over a user one of the same name), as `claude mcp add` writes them. Not the project's `.mcp.json`:
 * the agent can edit that file. Throws, listing what there is, when a name isn't there.
 */
export async function readClaudeMcpServers(names: readonly string[], cwd: string, configPath = claudeConfigPath()): Promise<Record<string, McpServerConfig>> {
  if (!names.length) return {};
  let config: unknown;
  try {
    config = JSON.parse(await readFile(configPath, "utf8"));
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    throw new Error(missing ? `There is no Claude Code configuration at ${configPath}, so it has no MCP servers to share. Add one with \`claude mcp add\`.` : `MultiCode couldn't read the MCP servers in ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isObject(config)) throw new Error(`MultiCode couldn't read the MCP servers in ${configPath}`);
  const projects = isObject(config.projects) ? config.projects : {};
  const project = await realpath(cwd).catch(() => path.resolve(cwd));
  const local = [project, path.resolve(cwd)].map((key) => projects[key]).find(isObject);
  const available: Record<string, unknown> = { ...(isObject(config.mcpServers) ? config.mcpServers : {}), ...(local && isObject(local.mcpServers) ? local.mcpServers : {}) };
  const missing = names.filter((name) => !Object.hasOwn(available, name));
  if (missing.length) {
    const listed = Object.keys(available).filter((name) => mcpServerNamePattern.test(name)).sort();
    throw new Error(`No MCP server named ${missing.map((name) => `"${name}"`).join(", ")} in your Claude Code configuration (${configPath}). ${listed.length ? `It has ${listed.join(", ")}.` : "It has none: add one with `claude mcp add`."} A project's .mcp.json can't be shared, because the agent can edit it.`);
  }
  return Object.fromEntries(names.map((name) => [name, serverConfig(name, available[name])]));
}

/** `servers` with each one Claude Code runs itself started by `starter`, a command line that ends where the server's begins (see runMcpServer). */
export function startedBy(starter: { command: string; args: readonly string[] }, servers: Record<string, McpServerConfig>): Record<string, McpServerConfig> {
  return Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, "command" in server ? { ...server, command: starter.command, args: [...starter.args, server.command, ...(server.args ?? [])] } : server]));
}

/**
 * The server a tool belongs to, for Claude's `mcp__<server>__<tool>` names; "" for its MCP resource tools, which reach
 * any server; undefined for every other tool.
 */
export function mcpToolServer(toolName: string): string | undefined {
  const named = /^mcp__(.+?)__.+$/.exec(toolName);
  if (named) return named[1];
  if (toolName === "ListMcpResourcesTool" || toolName === "ReadMcpResourceTool" || toolName === "ReadMcpResourceDirTool") return "";
  return undefined;
}
