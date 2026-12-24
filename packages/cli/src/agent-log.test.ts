import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentDiagnostics, agentLogPath } from "./agent-log.js";

const temporaryData = () => mkdtemp(path.join(tmpdir(), "multicode-agent-log-"));

describe("agentDiagnostics", () => {
  it("appends timestamped, labelled, redacted lines to a private log", async () => {
    const dataDirectory = await temporaryData();
    const notices: string[] = [];
    const log = agentDiagnostics("codex", { dataDirectory, roomId: "room1", now: () => Date.UTC(2026, 0, 2, 3, 4, 5), writeNotice: (line) => notices.push(line) });
    log.sink({ level: "log", text: "starting app-server" });
    log.sink({ level: "log", text: "two\nlines with sk-ant-api03-abcdefghij" });
    await log.flush();
    expect(log.path).toBe(agentLogPath(dataDirectory));
    expect(await readFile(log.path, "utf8")).toBe([
      "2026-01-02T03:04:05.000Z [codex room1] starting app-server",
      "2026-01-02T03:04:05.000Z [codex room1] two",
      "2026-01-02T03:04:05.000Z [codex room1] lines with [REDACTED]",
      "",
    ].join("\n"));
    if (process.platform !== "win32") {
      expect((await stat(log.path)).mode & 0o777).toBe(0o600);
      expect((await stat(path.dirname(log.path))).mode & 0o777).toBe(0o700);
    }
    // Raw lines are for the file only, never the host's terminal.
    expect(notices).toEqual([]);
  });

  it("rotates to agent.log.1 at the size cap", async () => {
    const dataDirectory = await temporaryData();
    const log = agentDiagnostics("claude", { dataDirectory, maxBytes: 200, writeNotice: () => undefined });
    for (let index = 0; index < 4; index += 1) log.sink({ level: "log", text: `entry ${index} ${"x".repeat(40)}` });
    await log.flush();
    const current = await readFile(log.path, "utf8");
    const rotated = await readFile(`${log.path}.1`, "utf8");
    expect(Buffer.byteLength(current)).toBeLessThanOrEqual(200);
    expect(rotated).toContain("entry 0");
    expect(current).toContain("entry 3");
    expect(current).not.toContain("entry 0");
  });

  it("shows notices on the host once per 30 seconds and logs them every time", async () => {
    const dataDirectory = await temporaryData();
    let clock = 1_000_000;
    const notices: string[] = [];
    const log = agentDiagnostics("codex", { dataDirectory, now: () => clock, writeNotice: (line) => notices.push(line) });
    log.sink({ level: "notice", text: "Invalid JSON from Codex (12 bytes)" });
    clock += 10_000;
    log.sink({ level: "notice", text: "Invalid JSON from Codex (12 bytes)" });
    log.sink({ level: "notice", text: "Codex exited with code 1." });
    clock += 30_000;
    log.sink({ level: "notice", text: "Invalid JSON from Codex (12 bytes)" });
    await log.flush();
    expect(notices.map((line) => line.replace(/\u001b\[[0-9;]*m/g, ""))).toEqual([
      "[codex] Invalid JSON from Codex (12 bytes)",
      "[codex] Codex exited with code 1.",
      "[codex] Invalid JSON from Codex (12 bytes)",
    ]);
    expect((await readFile(log.path, "utf8")).match(/Invalid JSON/g)).toHaveLength(3);
  });

  it("strips escape sequences and control characters from the notices it shows and from the log", async () => {
    const dataDirectory = await temporaryData();
    const notices: string[] = [];
    const log = agentDiagnostics("codex", { dataDirectory, writeNotice: (line) => notices.push(line) });
    log.sink({ level: "notice", text: "moved in: x\u001b]52;c;aGk=\u0007\u001b[2J\ry/.git" });
    await log.flush();
    expect(notices.map((line) => line.replace(/\u001b\[[0-9;]*m/g, ""))).toEqual(["[codex] moved in: x\ny/.git"]);
    expect((await readFile(log.path, "utf8")).replace(/^\S+ /gm, "")).toBe("[codex] moved in: x\n[codex] y/.git\n");
  });

  it("swallows write failures", async () => {
    const dataDirectory = await temporaryData();
    // A file where the logs directory should be makes every append fail.
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(dataDirectory, "logs"), "not a directory");
    const log = agentDiagnostics("codex", { dataDirectory, writeNotice: () => undefined });
    expect(() => log.sink({ level: "log", text: "lost" })).not.toThrow();
    await expect(log.flush()).resolves.toBeUndefined();
  });
});
