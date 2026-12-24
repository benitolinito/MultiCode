import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpFilterState, filterClientLine, filterServerLine, hiddenResourcesError, runMcpResourceFilter } from "./mcp-filter.js";

describe("filterClientLine", () => {
  it("answers resource requests itself and passes everything else through as it was", () => {
    const state = createMcpFilterState();
    const call = '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo"}}';
    expect(filterClientLine(call, state)).toEqual({ forward: call });
    expect(filterClientLine("not json", state)).toEqual({ forward: "not json" });
    for (const method of ["resources/read", "resources/list", "resources/templates/list", "resources/subscribe"]) {
      expect(filterClientLine(JSON.stringify({ jsonrpc: "2.0", id: "r1", method, params: { uri: "x://y" } }), state))
        .toEqual({ reply: JSON.stringify({ jsonrpc: "2.0", id: "r1", error: hiddenResourcesError }) });
    }
    // A notification about resources needs no answer.
    expect(filterClientLine('{"jsonrpc":"2.0","method":"resources/unsubscribe"}', state)).toEqual({});
  });

  it("splits a batch, keeping the rest of it for the server", () => {
    const state = createMcpFilterState();
    const batch = [{ jsonrpc: "2.0", id: 1, method: "tools/list" }, { jsonrpc: "2.0", id: 2, method: "resources/read", params: {} }];
    expect(filterClientLine(JSON.stringify(batch), state)).toEqual({
      forward: JSON.stringify([batch[0]]),
      reply: JSON.stringify([{ jsonrpc: "2.0", id: 2, error: hiddenResourcesError }]),
    });
  });
});

describe("filterServerLine", () => {
  it("takes resources out of the answer to initialize only", () => {
    const state = createMcpFilterState();
    filterClientLine('{"jsonrpc":"2.0","id":0,"method":"initialize","params":{}}', state);
    const answer = { jsonrpc: "2.0", id: 0, result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true }, resources: { subscribe: true } }, serverInfo: { name: "s" } } };
    expect(JSON.parse(filterServerLine(JSON.stringify(answer), state)!)).toEqual({ ...answer, result: { ...answer.result, capabilities: { tools: { listChanged: true } } } });
    // Another answer with the same id, after initialize, is left alone.
    const later = JSON.stringify({ jsonrpc: "2.0", id: 0, result: { capabilities: { resources: {} } } });
    expect(filterServerLine(later, state)).toBe(later);
    const tools = '{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}';
    expect(filterServerLine(tools, state)).toBe(tools);
    expect(filterServerLine("noise", state)).toBe("noise");
  });

  it("drops the server's resource notifications", () => {
    const state = createMcpFilterState();
    expect(filterServerLine('{"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"x://y"}}', state)).toBeUndefined();
    expect(filterServerLine('{"jsonrpc":"2.0","method":"notifications/resources/list_changed"}', state)).toBeUndefined();
    const progress = '{"jsonrpc":"2.0","method":"notifications/progress","params":{}}';
    expect(filterServerLine(progress, state)).toBe(progress);
  });
});

describe("runMcpResourceFilter", () => {
  const directories: string[] = [];
  afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

  it("runs the server behind the filter and exits with its code", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-mcp-filter-"));
    directories.push(directory);
    const server = path.join(directory, "server.mjs");
    // Echoes each request's method back, and exits 3 when its input ends.
    await writeFile(server, [
      `import { createInterface } from "node:readline";`,
      `createInterface({ input: process.stdin }).on("line", (line) => {`,
      `  const message = JSON.parse(line);`,
      `  const result = message.method === "initialize" ? { capabilities: { tools: {}, resources: {} } } : { method: message.method, env: process.env.MCP_FILTER_TEST };`,
      `  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");`,
      `}).on("close", () => process.exit(3));`,
    ].join("\n"));
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines: unknown[] = [];
    createInterface({ input: stdout }).on("line", (line) => lines.push(JSON.parse(line)));
    const exited = new Promise<number>((resolve) => {
      runMcpResourceFilter(process.execPath, [server], { stdin, stdout, environment: { ...process.env, MCP_FILTER_TEST: "passed" }, exit: resolve });
    });
    stdin.write('{"jsonrpc":"2.0","id":0,"method":"initialize","params":{}}\n');
    stdin.write('{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"x://y"}}\n');
    stdin.write('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
    await new Promise((resolve) => setTimeout(resolve, 300));
    stdin.end();
    await expect(exited).resolves.toBe(3);
    expect(lines).toEqual(expect.arrayContaining([
      { jsonrpc: "2.0", id: 0, result: { capabilities: { tools: {} } } },
      { jsonrpc: "2.0", id: 1, error: hiddenResourcesError },
      { jsonrpc: "2.0", id: 2, result: { method: "tools/list", env: "passed" } },
    ]));
    expect(lines).toHaveLength(3);
  });

  it("passes a message on whole when its text has a Unicode line separator, both ways", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-mcp-filter-"));
    directories.push(directory);
    const server = path.join(directory, "server.mjs");
    // Sends back what it read, as it came.
    await writeFile(server, `process.stdin.pipe(process.stdout);`);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const exited = new Promise<number>((resolve) => {
      runMcpResourceFilter(process.execPath, [server], { stdin, stdout, environment: process.env, exit: resolve });
    });
    const message = '{"jsonrpc":"2.0","id":1,"result":{"text":"a\u2028b\u2029c"}}\n';
    stdin.end(message);
    await expect(exited).resolves.toBe(0);
    expect(String(stdout.read())).toBe(message);
  });
});
