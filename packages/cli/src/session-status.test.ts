import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { parseSessionStatusEvent, sessionStatusFdEnv, type SessionStatusEvent } from "@multicode/protocol";
import { startTestHost, testRoomCode } from "../../room-client/src/test-host.js";

const cli = path.resolve(import.meta.dirname, "../dist/index.js");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe("session status channel", () => {
  it("reports joining a room on the descriptor the parent names, apart from the text output", async () => {
    const secret = randomBytes(32).toString("base64url");
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    const invite = `${host.url}/v3/rooms/${testRoomCode}#token=${testRoomCode}.${secret}`;

    // The same launch the VS Code extension uses: an extra pipe on fd 3.
    const child = spawn(process.execPath, [cli, "join", invite, "--name", "Grace", "--bootstrap-only", "--no-credit"], {
      env: { ...process.env, [sessionStatusFdEnv]: "3" },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let status = "";
    child.stdout.on("data", (data: Buffer) => { stdout += data.toString(); });
    (child.stdio[3] as Readable).on("data", (data: Buffer) => { status += data.toString(); });
    const code = await new Promise<number | null>((resolve) => child.once("close", resolve));

    expect(code).toBe(0);
    const events = status.trim().split("\n").map(parseSessionStatusEvent);
    expect(events).toEqual<(SessionStatusEvent | undefined)[]>([{ kind: "joined", roomCode: testRoomCode }]);
    expect(stdout).toContain("Joined room");
    expect(stdout).not.toContain('"kind"');
  });

  it("ignores lines that are not status events", () => {
    expect(parseSessionStatusEvent("Joined room K7MNP-4XQ2R")).toBeUndefined();
    expect(parseSessionStatusEvent(JSON.stringify({ kind: "future", detail: 1 }))).toBeUndefined();
    expect(parseSessionStatusEvent(JSON.stringify({ kind: "invite", token: "K7MNP-4XQ2R.s", relayUrl: "wss://relay" })))
      .toEqual({ kind: "invite", token: "K7MNP-4XQ2R.s", relayUrl: "wss://relay" });
  });
});
