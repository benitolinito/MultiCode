import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startTestHost, testRoomCode } from "../../room-client/src/test-host.js";
import { joinRoom } from "./join.js";

const secret = randomBytes(32).toString("base64url");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

function directInvite(url: string, inviteSecret = secret): string {
  return `${url}/v3/rooms/${testRoomCode}#token=${testRoomCode}.${inviteSecret}`;
}

describe("joinRoom", () => {
  it("hands the connection off once the host admits it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const host = await startTestHost(secret);
    cleanups.push(host.close);

    await joinRoom(directInvite(host.url), { name: "Grace", bootstrapOnly: true, credit: false });
    expect(host.paths).toEqual([`/v3/rooms/${testRoomCode}`]);
  });

  it("fails with the room's reason when the invite's secret is wrong", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { errors.push(String(line)); });
    const host = await startTestHost(randomBytes(32).toString("base64url"));
    cleanups.push(host.close);

    await expect(joinRoom(directInvite(host.url), { name: "Mallory", bootstrapOnly: true, credit: false })).rejects.toThrow("Could not join the room");
    expect(errors.join("\n")).toContain("secret doesn't match the room");
  });
});
