/**
 * Every process-mode saved-room fixture (compat-fixtures/room-state/) must
 * resume in this build's real CLI host, launched the way VS Code relaunches
 * it: `host … --resume --resume-room-only` with the status pipe on fd 3.
 *
 * A relay fixture gets a real paused room on an in-process relay: a raw host
 * socket creates the room and drops, so the relay holds it for its host, and
 * the fixture is materialized with that room's code and resume token. A
 * `--local` fixture gets a free port. Then each participant the fixture
 * remembers comes back with its rejoin identity and must get its ID and roles
 * back, and the agent must be resumed on the saved thread.
 */
import { createServer } from "node:net";
import { relayHostUrl, roomJoinUrl } from "@multicode/protocol";
import { materializeRoomStateFixture, readRoomStateFixtures, rejoinIdentityFrom, rejoinKeyOf } from "@multicode/cli/dist/room/compat-fixtures.js";
import type { SavedRoom } from "@multicode/cli/dist/room/room-state.js";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { cleanup, codexRequests, makeMachine, participant, readCodexLog, spawnHost, startRelay, temporaryDirectory, vscodeHostArgs, type HostProcess } from "./harness/harness.js";

const fixtures = (await readRoomStateFixtures()).filter((fixture) => fixture.meta.mode === "process");
const poll = { interval: 50, timeout: 20_000 };

afterEach(cleanup);

/** Open a room on the relay with a raw host socket, then drop the socket so the relay waits for its host. */
async function pausedRelayRoom(relayUrl: string): Promise<{ code: string; resumeToken: string }> {
  const socket = new WebSocket(relayHostUrl(relayUrl));
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const created = new Promise<{ code: string; resumeToken: string }>((resolve) => {
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      const reply = JSON.parse(data.toString()) as { t?: string; code?: string; resumeToken?: string };
      if (reply.t === "created") resolve({ code: reply.code as string, resumeToken: reply.resumeToken as string });
    });
  });
  socket.send(JSON.stringify({ t: "create" }));
  const room = await created;
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  socket.terminate();
  await closed;
  return room;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe.skipIf(process.platform === "win32").each(fixtures.map((fixture) => [fixture.name, fixture] as const))("saved room %s", (_name, fixture) => {
  it("resumes in this build's host with the same invite, people and agent thread", async () => {
    const machine = await makeMachine();
    const repo = await temporaryDirectory("mc-repo-");
    // Placeholders are JSON strings, so a template parses as it is.
    const local = (JSON.parse(fixture.templates.state) as { transport: { kind: string } }).transport.kind === "local";
    const relay = local ? undefined : await startRelay();
    const values = relay ? { ...(await pausedRelayRoom(relay.url).then(({ code, resumeToken }) => ({ CODE: code, RESUME_TOKEN: resumeToken }))), RELAY_URL: relay.url } : { PORT: await freePort() };
    const room = await materializeRoomStateFixture(fixture, { home: machine.home, repo, values });
    const saved = room.state as unknown as SavedRoom;

    let host: HostProcess;
    let base: string;
    if (relay) {
      host = spawnHost([...vscodeHostArgs("codex", saved.hostName, relay.url), "--resume", "--resume-room-only"], { machine, cwd: room.workspace });
      const invite = await host.invite();
      expect(invite.resumed).toBe(true);
      expect(invite.token).toBe(`${room.code}.${room.secret}`);
      base = relay.url;
    } else {
      host = spawnHost(["room", "host", "--agent", "codex", "--name", saved.hostName, "--local", "--resume", "--resume-room-only"], { machine, cwd: room.workspace });
      await expect.poll(() => host.stdout(), poll).toContain("Resumed room");
      base = `ws://127.0.0.1:${String(room.values.PORT)}`;
    }
    const invite = (token: string) => (relay ? token : `${roomJoinUrl(base, room.code).toString()}#token=${token}`);

    for (const { participant: name, pkcs8 } of fixture.meta.rejoinIdentities) {
      const rejoin = rejoinIdentityFrom(pkcs8);
      const remembered = saved.room.returning.find(([key]) => key === rejoinKeyOf(rejoin))?.[1];
      expect(remembered, `${name} is remembered`).toBeDefined();
      if (!remembered) continue;
      const reviewer = remembered.reviewerByInvite && !remembered.reviewerRevoked && saved.reviewerSecret;
      const who = participant(invite(`${room.code}.${room.secret}${reviewer ? `.${saved.reviewerSecret}` : ""}`), name, { relayUrl: base, rejoin });
      const welcome = await who.welcome();
      expect(welcome.selfId).toBe(remembered.id);
      expect(welcome.epoch).toBe(saved.room.epoch);
      expect(new Set(welcome.participants.find((entry) => entry.id === welcome.selfId)?.capabilities)).toEqual(new Set(remembered.capabilities));
    }

    await expect.poll(async () => codexRequests(await readCodexLog(machine.codexLog), "thread/resume").map((entry) => entry.message?.params?.threadId), poll).toContain(saved.agent.threadId);
    expect(host.child.exitCode).toBeNull();
  });
});
