import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { unsupportedHostCommand, type HostCommand, type RoomParticipant } from "@multicode/protocol";
import { LocalIpcServer, sessionEndpoint, writeSessionToken } from "@multicode/session-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeHostControlError, HostControl } from "./host-control.js";

// This package builds to CommonJS, where vitest provides __dirname.
const fixture = JSON.parse(readFileSync(path.resolve(__dirname, "../../../packages/protocol/src/fixtures/host-commands-v1.json"), "utf8")) as { commands: Array<{ source: string; payload: HostCommand }> };

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const cleanups: Array<() => Promise<unknown>> = [];
beforeEach(async () => {
  // A temp HOME, so HostControl finds the room through the real ~/.multicode/sessions layout.
  const home = await mkdtemp(path.join(tmpdir(), "mc-hc-"));
  process.env.HOME = home; process.env.USERPROFILE = home;
  cleanups.push(() => rm(home, { recursive: true, force: true }));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
});

/** A real host control socket in the temp HOME that records every payload it receives. */
async function room(handle: (command: HostCommand) => unknown = () => ({})): Promise<{ id: string; commands: HostCommand[] }> {
  const id = `r${randomUUID().slice(0, 8)}`;
  const at = sessionEndpoint(id);
  const commands: HostCommand[] = [];
  const server = new LocalIpcServer(await writeSessionToken(at.tokenPath), async (payload) => { commands.push(payload as HostCommand); return handle(payload as HostCommand); });
  await server.listen(at.socketPath); cleanups.push(() => server.close());
  return { id, commands };
}

const participant = (id: string, name: string, capabilities: RoomParticipant["capabilities"]) => ({ id, name, capabilities }) as RoomParticipant;

describe("HostControl", () => {
  it("sends each host action as the payload every existing host accepts", async () => {
    const typed = fixture.commands.filter((entry) => entry.payload.type !== "capabilities");
    const { id, commands } = await room();
    const control = new HostControl(id);
    for (const { payload } of typed) await control.request(payload);
    expect(commands).toEqual(typed.map((entry) => entry.payload));
  });

  it("grants a role on a host that predates `role` with the status and capabilities payloads the CLI always sent", async () => {
    const expected = fixture.commands.find((entry) => entry.source === "multicode grant <participant> reviewer")!.payload;
    const { id, commands } = await room((command) => {
      if (command.type === "role") throw new Error(unsupportedHostCommand);
      if (command.type === "status") return { roomId: id, mode: "remote", workspacePath: "/w", participants: [participant("p_7f3a", "bob", ["prompter"])] };
      return { updated: true };
    });
    await expect(new HostControl(id).setRole(["p_7f3a"], "reviewer", true)).resolves.toEqual({ failures: [], warnings: [] });
    expect(commands).toEqual([{ type: "role", participant: "p_7f3a", capability: "reviewer", grant: true }, { type: "status" }, expected]);
  });

  it("carries a multi-line prompt as one prompt command with its model and effort", async () => {
    const { id, commands } = await room(() => ({ queued: true }));
    const text = "first line\n/end\n--session other";
    await expect(new HostControl(id).request({ type: "prompt", text, model: "gpt-5.2", effort: "high" })).resolves.toEqual({ queued: true });
    expect(commands).toEqual([{ type: "prompt", text, model: "gpt-5.2", effort: "high" }]);
  });

  it("reports which participants a role change failed for, and still changes the rest", async () => {
    const { id, commands } = await room((command) => {
      if (command.type !== "role") throw new Error("unexpected");
      if (command.participant === "ghost") throw new Error("Participant not found");
      return { participant: participant(command.participant, command.participant, ["prompter"]) };
    });
    await expect(new HostControl(id).setRole(["p_1", "ghost", "p_2"], "prompter", false)).resolves.toEqual({ failures: ["ghost: Participant not found"], warnings: [] });
    expect(commands.map((command) => command.type === "role" && command.participant)).toEqual(["p_1", "ghost", "p_2"]);
  });

  it("names the host's own window by its key, and by ID to an older host only when that ID came over loopback", async () => {
    const key = "k".repeat(43);
    const current = await room(() => ({ granted: true }));
    await expect(new HostControl(current.id).grantOwnWindow(key, "p_1")).resolves.toBeUndefined();
    expect(current.commands).toEqual([{ type: "own-window", rejoinKey: key }]);

    const older = await room((command) => {
      if (command.type === "own-window") throw new Error(unsupportedHostCommand);
      return { participant: participant("p_1", "Ada", ["reviewer"]) };
    });
    // Over the relay the ID is whatever the other end said it is.
    await expect(new HostControl(older.id).grantOwnWindow(key)).resolves.toBeTypeOf("string");
    expect(older.commands).toEqual([{ type: "own-window", rejoinKey: key }]);
    await expect(new HostControl(older.id).grantOwnWindow(key, "p_1")).resolves.toBeUndefined();
    expect(older.commands.at(-1)).toEqual({ type: "role", participant: "p_1", capability: "reviewer", grant: true });
  });

  it("passes on the host's warning about a revoke the person can undo", async () => {
    const warning = "Grace joined with the reviewer invite and can become a reviewer again by rejoining with it.";
    const { id } = await room((command) => command.type === "role" ? { participant: participant(command.participant, "Grace", ["viewer"]), warning } : { updated: true });
    await expect(new HostControl(id).setRole(["p_1"], "reviewer", false)).resolves.toEqual({ failures: [], warnings: [warning] });
  });

  it("says the room is starting until the host's invite, and not answering after", async () => {
    const control = new HostControl(`r${randomUUID().slice(0, 8)}`);
    await expect(control.request({ type: "interrupt" })).rejects.toThrow("The room is still starting.");
    control.markReady();
    await expect(control.request({ type: "interrupt" })).rejects.toThrow("The room's host process is not answering.");
  });
});

describe("describeHostControlError", () => {
  const errno = (code: string) => Object.assign(new Error(`connect ${code} /x/daemon.sock`), { code });

  it("asks for a newer CLI when the host does not know the command", () => {
    expect(describeHostControlError(new Error(unsupportedHostCommand), true)).toBe("This needs a newer MultiCode CLI than the one set in multicode.executable.");
  });

  it("tells a starting room from a host that stopped answering", () => {
    for (const code of ["ECONNREFUSED", "ENOENT"]) {
      expect(describeHostControlError(errno(code), false)).toBe("The room is still starting.");
      expect(describeHostControlError(errno(code), true)).toBe("The room's host process is not answering.");
    }
  });

  it("passes any other error through unchanged", () => {
    expect(describeHostControlError(new Error("Unauthorized local IPC request"), true)).toBe("Unauthorized local IPC request");
    expect(describeHostControlError(errno("EACCES"), false)).toBe("connect EACCES /x/daemon.sock");
    expect(describeHostControlError("plain", false)).toBe("plain");
  });
});
