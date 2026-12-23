import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { unsupportedHostCommand, type HostCommand, type RoomParticipant } from "@multicode/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { controlAddress, HostControlClient, LocalIpcServer, sessionEndpoint, writeSessionToken, type SessionEndpoint } from "./index.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function endpoint(): Promise<SessionEndpoint> {
  const root = await mkdtemp(path.join(tmpdir(), "multicode-hc-")); cleanups.push(() => rm(root, { recursive: true, force: true }));
  return sessionEndpoint(`r${randomUUID().slice(0, 8)}`, { root });
}

async function host(at: SessionEndpoint, handle: (command: HostCommand) => unknown, token?: string): Promise<{ commands: HostCommand[]; server: LocalIpcServer }> {
  const commands: HostCommand[] = [];
  const server = new LocalIpcServer(await writeSessionToken(at.tokenPath, token), async (payload) => { commands.push(payload as HostCommand); return handle(payload as HostCommand); });
  await server.listen(at.socketPath); cleanups.push(() => server.close());
  return { commands, server };
}

const participant = (id: string, name: string, capabilities: RoomParticipant["capabilities"] = ["viewer"]) => ({ id, name, capabilities }) as RoomParticipant;
const status = (participants: RoomParticipant[]) => ({ roomId: "R", mode: "local", workspacePath: "/w", participants });

describe("HostControlClient", () => {
  it("sends typed commands with the session token, and refuses a host that can't prove it holds the token", async () => {
    const at = await endpoint();
    const { commands } = await host(at, () => status([]));
    const client = new HostControlClient(at);
    await expect(client.request({ type: "status" })).resolves.toEqual(status([]));
    expect(commands).toEqual([{ type: "status" }]);
    await writeSessionToken(at.tokenPath, "not-the-token");
    // On Windows the other token names another pipe, which nothing holds.
    if (process.platform === "win32") await expect(client.request({ type: "status" })).rejects.toMatchObject({ code: "ENOENT" });
    else await expect(client.request({ type: "status" })).rejects.toThrow("The process on this room's control socket could not prove it is the room's host");
    expect(commands).toEqual([{ type: "status" }]);
  });

  it("re-reads the token file, so a restarted host's new token is used", async () => {
    const at = await endpoint();
    const first = await host(at, () => ({ queued: true }), "first-token");
    const client = HostControlClient.forSession(at.roomId, undefined, { root: path.dirname(at.directory) });
    await expect(client.request({ type: "prompt", text: "hi" })).resolves.toEqual({ queued: true });
    await first.server.close();
    await host(at, () => ({ queued: true }), "second-token");
    await expect(client.request({ type: "prompt", text: "again" })).resolves.toEqual({ queued: true });
  });

  it("says when a room isn't on this computer and when its host isn't running, with the system error's code", async () => {
    const root = path.dirname((await endpoint()).directory);
    const client = HostControlClient.forSession("hh5u4ljm3n", undefined, { root });
    await expect(client.request({ type: "status" })).rejects.toMatchObject({ message: "No room HH5U4-LJM3N is hosted on this computer. Check the room code.", code: "ENOENT" });
    await writeSessionToken(sessionEndpoint("hh5u4ljm3n", { root }).tokenPath);
    await expect(client.request({ type: "status" })).rejects.toMatchObject({
      message: "Room HH5U4-LJM3N isn't running. If it is paused, multicode host --resume in its folder carries it on.",
      code: expect.stringMatching(/^(?:ENOENT|ECONNREFUSED)$/),
    });
  });

  it("times out a host that never answers", async () => {
    const at = await endpoint();
    await host(at, () => new Promise(() => undefined));
    await expect(new HostControlClient(at).request({ type: "status" }, 100)).rejects.toThrow("Session daemon request timed out");
  });

  it("rejects at once when the host closes the connection without replying", async () => {
    const at = await endpoint();
    await mkdir(at.directory, { recursive: true }); const token = await writeSessionToken(at.tokenPath);
    const server = createServer((socket) => socket.once("data", () => socket.end()));
    await new Promise<void>((resolve) => server.listen(controlAddress(at.socketPath, token), resolve)); cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const started = Date.now();
    await expect(new HostControlClient(at).request({ type: "status" }, 5_000)).rejects.toThrow("The room's host closed the connection");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("sends role to a host that supports it", async () => {
    const at = await endpoint();
    const { commands } = await host(at, () => ({ participant: participant("p1", "ada", ["viewer", "prompter"]) }));
    await expect(new HostControlClient(at).setRole("ada", "prompter", true)).resolves.toEqual({ participant: participant("p1", "ada", ["viewer", "prompter"]) });
    expect(commands).toEqual([{ type: "role", participant: "ada", capability: "prompter", grant: true }]);
  });

  it("passes on the host's warning about a role change", async () => {
    const at = await endpoint();
    await host(at, () => ({ participant: participant("p1", "ada", ["viewer"]), warning: "ada can rejoin with the reviewer invite" }));
    await expect(new HostControlClient(at).setRole("ada", "reviewer", false)).resolves.toEqual({ participant: participant("p1", "ada", ["viewer"]), warning: "ada can rejoin with the reviewer invite" });
  });

  it("falls back to status and capabilities on a host without role", async () => {
    const at = await endpoint();
    const people = [participant("bob", "ada"), participant("p2", "bob", ["viewer", "prompter"]), participant("p3", "cy"), participant("p4", "cy")];
    const { commands } = await host(at, (command) => {
      if (command.type === "role") throw new Error(unsupportedHostCommand);
      if (command.type === "status") return status(people);
      return { updated: true };
    });
    const client = new HostControlClient(at);
    await expect(client.setRole("ada", "prompter", true)).resolves.toEqual({ participant: participant("bob", "ada", ["viewer", "prompter"]) });
    expect(commands.at(-1)).toEqual({ type: "capabilities", participantId: "bob", capabilities: ["viewer", "prompter"] });
    // An exact id wins over another participant's name.
    await client.setRole("bob", "prompter", false);
    expect(commands.at(-1)).toEqual({ type: "capabilities", participantId: "bob", capabilities: ["viewer"] });
    await expect(client.setRole("cy", "reviewer", true)).rejects.toThrow("Several participants are named cy; use the id from /participants");
    await expect(client.setRole("p3", "reviewer", true)).resolves.toMatchObject({ participant: { id: "p3", capabilities: ["viewer", "reviewer"] } });
    await expect(client.setRole("nobody", "viewer", true)).rejects.toThrow("Participant not found");
  });

  it("does not fall back when role fails for another reason", async () => {
    const at = await endpoint();
    const { commands } = await host(at, () => { throw new Error("Participant not found"); });
    await expect(new HostControlClient(at).setRole("ada", "viewer", false)).rejects.toThrow("Participant not found");
    expect(commands).toEqual([{ type: "role", participant: "ada", capability: "viewer", grant: false }]);
  });
});
