import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { newRejoinIdentity, parseHandoffReceiveOutput, rejoinPublicKey, transferProof, type HandoffReceiveInput, type HandoffReceiveOutput, type RoomServerMessage, type TransferOffer } from "@multicode/protocol";
import { captureWorkspaceTree, createHandoffBundle, egressConsent } from "@multicode/workspace";
import { afterEach, describe, expect, it } from "vitest";
import { identityFrom, pickedFolderRefusal, receiveHandoff } from "./receive-handoff.js";
import type { RoomHostSnapshot } from "./room/room-host.js";
import { RoomStateStore } from "./room/room-state.js";
import { encodeCommit, encodePackage, type CommitHeader } from "./room/transfer-package.js";
import { TransferSender, type TransferClientMessage, type TransferOutcome } from "./room/transfer-sender.js";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", ["-C", cwd, ...args])).stdout.trim();
const scratch: string[] = [];
const temp = async (prefix: string) => { const directory = await realpath(await mkdtemp(path.join(tmpdir(), prefix))); scratch.push(directory); return directory; };
afterEach(async () => { await Promise.all(scratch.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

const code = "ABCDE-FGHJK";

/** The old host's checkout with a change, a clean clone for the new host, and a sender offering the room from it. */
async function room() {
  const old = await temp("multicode-receive-old-");
  await git(old, "init", "-q", "-b", "main");
  await git(old, "config", "user.email", "multicode@example.invalid");
  await git(old, "config", "user.name", "MultiCode");
  await writeFile(path.join(old, "app.ts"), "export const answer = 1;\n");
  await git(old, "add", "-A");
  await git(old, "commit", "-qm", "base");
  const base = await git(old, "rev-parse", "HEAD");
  const fresh = path.join(await temp("multicode-receive-new-"), "clone");
  await run("git", ["clone", "-q", old, fresh]);
  await writeFile(path.join(old, "app.ts"), "export const answer = 42;\n");
  const bundle = await createHandoffBundle({ root: old, roomId: "ABCDEFGHJK", baseCommit: base, tree: await captureWorkspaceTree(old), consent: await egressConsent(old, base) });
  const snapshot: RoomHostSnapshot = { epoch: "epoch-0001", transcript: { seq: 3, droppedThrough: 0, entries: [] }, returning: [], queue: [], usage: [], promptRecords: [], promptLimit: null };
  const header: CommitHeader = {
    kind: "multicode-handoff-commit", version: 1, from: "Ada",
    room: { code, secret: "s".repeat(43), relay: { url: "wss://relay.example", resumeToken: "resume-token" } },
    agent: { provider: "codex" },
    checkpointSequence: 7,
    handoff: { commit: bundle.commit, ref: bundle.ref },
    room_state: snapshot,
  };
  const packed = await encodePackage({ baseCommit: base, handoff: bundle, summary: "Ada: Fix it" });
  return { fresh, base, bundle, header, packed };
}

/**
 * The extension's part, played by the test: the sender's messages go to the command's stdin as lines, and the command's
 * `send` lines go back to the sender, each on a later tick as over the relay.
 */
async function carry(cwd: string, setup: Awaited<ReturnType<typeof room>>) {
  const identity = newRejoinIdentity();
  const data = await temp("multicode-receive-data-");
  const store = new RoomStateStore(data);
  const input = new PassThrough();
  const lines: HandoffReceiveOutput[] = [];
  const write = (line: HandoffReceiveInput) => input.write(`${JSON.stringify(line)}\n`);
  let offer: TransferOffer | undefined;
  const sender: TransferSender = new TransferSender({
    code,
    rejoinKey: rejoinPublicKey(identity),
    offer: { from: { name: "Ada" }, agent: { provider: "codex" }, conversation: "summary", workspace: { baseCommit: setup.base, changedFiles: 1, withheld: [], held: [] } },
    package: setup.packed.plaintext,
    commit: async () => encodeCommit(setup.header),
    send: (message: RoomServerMessage) => {
      if (message.type === "room.transfer.offer") offer = message.offer;
      else if (message.type === "room.transfer.chunk" || message.type === "room.transfer.cancelled") setImmediate(() => write({ kind: "message", message }));
      return true;
    },
    timeouts: { offerMs: 5_000, stallMs: 5_000, applyMs: 5_000, takeoverMs: 5_000 },
  });
  const outcome = new Promise<TransferOutcome>((resolve) => void sender.done.then(resolve));
  sender.start();
  if (!offer) throw new Error("no offer went out");
  const done = receiveHandoff({
    input,
    // Through the parser the extension uses, so only what it would accept is carried.
    output: (line) => {
      const parsed = parseHandoffReceiveOutput(JSON.stringify(line));
      if (!parsed) throw new Error(`the extension would drop ${JSON.stringify(line)}`);
      lines.push(parsed);
      if (parsed.kind === "send") setImmediate(() => sender.receive(parsed.message as TransferClientMessage));
    },
    cwd,
    store,
    dataDirectory: data,
  });
  write({ kind: "start", code, name: "Grace", identity: identity.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"), relay: "wss://relay.example", offer });
  return { done, lines, store, sender, outcome, offer, identity, write };
}

describe("multicode receive-handoff", () => {
  it("takes the room over in a clean checkout, answering through the client's connection", async () => {
    const setup = await room();
    const { done, lines, store, sender, outcome } = await carry(setup.fresh, setup);
    await done;
    expect(lines.at(-1)).toEqual({ kind: "end", outcome: "hosting", branch: "multicode/handoff-abcdefghjk", conversation: "The agent starts a new conversation with a summary of the old one." });
    expect(lines.filter((line) => line.kind === "send").map((line) => line.kind === "send" && line.message.type)).toEqual(expect.arrayContaining(["room.transfer.answer", "room.transfer.ready"]));
    expect(lines.some((line) => line.kind === "progress")).toBe(true);
    expect(sender.committed).toBe(true);
    expect(await readFile(path.join(setup.fresh, "app.ts"), "utf8")).toBe("export const answer = 42;\n");
    const loaded = await store.load(setup.fresh);
    if (loaded.status !== "ok") throw new Error(`expected a saved room, got ${loaded.status}`);
    expect(loaded.room).toMatchObject({ code, hostName: "Grace", transport: { kind: "relay", url: "wss://relay.example", resumeToken: "resume-token" } });
    // The saved room names this short-lived process, so `multicode host --resume` never waits for it to exit.
    expect(loaded.room.pid).toBe(process.pid);
    sender.takenOver();
    await expect(outcome).resolves.toMatchObject({ outcome: "taken-over" });
  });

  it("says why a checkout can't take the room, and answers nothing, so another folder can be picked", async () => {
    const setup = await room();
    await writeFile(path.join(setup.fresh, "app.ts"), "uncommitted\n");
    const { done, lines, sender } = await carry(setup.fresh, setup);
    await done;
    expect(lines.map((line) => line.kind)).toEqual(["refused"]);
    // Said for someone who picked the folder in VS Code, not who ran multicode join in it.
    expect(lines[0]).toEqual({ kind: "refused", reason: "This checkout has uncommitted changes; commit or stash them, or choose a clean clone of the room's repository" });
    expect(sender.finished).toBe(false);
    sender.cancel();
  });

  it("asks for the repository's top folder when the folder picked is inside it", async () => {
    const setup = await room();
    const inside = path.join(setup.fresh, "src");
    await mkdir(inside);
    const { done, lines, sender } = await carry(inside, setup);
    await done;
    expect(lines).toEqual([{ kind: "refused", reason: `That folder is inside the repository: choose its top folder (${setup.fresh}) to take the room over` }]);
    sender.cancel();
  });

  it("tells the host when the client gives up partway", async () => {
    const setup = await room();
    const { done, lines, write, outcome } = await carry(setup.fresh, setup);
    write({ kind: "fail", reason: "The room connection dropped" });
    await done;
    expect(lines.at(-1)).toEqual({ kind: "end", outcome: "failed", reason: "The room connection dropped" });
    await expect(outcome).resolves.toMatchObject({ outcome: "failed" });
  });

  it("rewords the base-commit refusal for a picked folder, and leaves the rest as they are", () => {
    expect(pickedFolderRefusal("This checkout doesn't have the room's base commit 0123456789ab; fetch it (or run from a clone of the room's repository) first")).toBe("This checkout doesn't have the room's base commit 0123456789ab; fetch it (or choose a clone of the room's repository) first");
    expect(pickedFolderRefusal("Finish the current merge, rebase, cherry-pick, or revert in this checkout first")).toBe("Finish the current merge, rebase, cherry-pick, or revert in this checkout first");
  });

  it("rebuilds the connection's rejoin key from its private half, and refuses another kind of key", () => {
    const identity = newRejoinIdentity();
    const binding = { transferId: "t".repeat(22), code, hostDh: "h".repeat(43), targetDh: "k".repeat(43) };
    const rebuilt = identityFrom(identity.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"));
    expect(rejoinPublicKey(rebuilt)).toBe(rejoinPublicKey(identity));
    expect(transferProof(rebuilt, binding)).toBe(transferProof(identity, binding));
    expect(() => identityFrom(Buffer.from("not a key").toString("base64url"))).toThrow();
  });
});
