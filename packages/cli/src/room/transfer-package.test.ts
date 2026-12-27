import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { HostIdentity, delegatedHostIdentity, newHostIdentity, newRejoinIdentity, promptOwner, rejoinPublicKey, type TranscriptEntry, type TransferOffer } from "@multicode/protocol";
import { captureWorkspaceTree, createHandoffBundle, egressConsent } from "@multicode/workspace";
import { afterEach, describe, expect, it } from "vitest";
import type { RoomHostSnapshot } from "./room-host.js";
import { RoomStateStore } from "./room-state.js";
import { defaultRelayUrl } from "../room-common.js";
import type { ClaudeTranscript, ClaudeTranscriptInstall } from "@multicode/agent-adapters";
import { RoomUsage } from "./room-usage.js";
import { HandoffTarget, agentMismatch, conversationSummary, encodeCommit, encodePackage, handoffNote, installedAgent, readHandoffNote, clearHandoffNote, stateToHandOver, type CommitHeader } from "./transfer-package.js";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", ["-C", cwd, ...args])).stdout.trim();
const scratch: string[] = [];
const temp = async (prefix: string) => { const directory = await realpath(await mkdtemp(path.join(tmpdir(), prefix))); scratch.push(directory); return directory; };

afterEach(async () => { await Promise.all(scratch.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

const entry = (seq: number, message: TranscriptEntry["message"]): TranscriptEntry => ({ seq, at: seq, message });
const prompt = (name: string, text: string) => ({ promptId: `p${text.length}`, participantId: name, participantName: name, text, submittedAt: "2026-01-01T00:00:00.000Z" });

describe("conversationSummary", () => {
  it("keeps prompts and answers, newest first when it must cut", () => {
    const entries = [
      entry(1, { type: "prompt.started", prompt: prompt("Ada", "Fix the parser") }),
      entry(2, { type: "agent.event", event: { type: "tool.started", threadId: "t", turnId: "u", itemId: "i", tool: "Bash" } as never }),
      entry(3, { type: "agent.event", event: { type: "agent.message.completed", threadId: "t", turnId: "u", itemId: "m", text: "Fixed it." } }),
      entry(4, { type: "prompt.steered", prompt: prompt("Grace", "Add a test too") }),
    ];
    expect(conversationSummary(entries)).toBe("Ada: Fix the parser\n\nAgent: Fixed it.\n\nGrace (steering): Add a test too");
    const cut = conversationSummary(entries, 40);
    expect(cut).toBe("(earlier conversation left out)\n\nGrace (steering): Add a test too");
  });

  it("tells the agent where it is, and what it has instead of the conversation", () => {
    const note = { from: "Ada", workspace: "/w", summary: "Ada: hi", branch: "b", held: [], withheld: [] };
    expect(handoffNote({ ...note, conversation: "summary" })).toContain("only this summary of it");
    expect(handoffNote({ ...note, conversation: "summary" })).toContain("Ada: hi");
    expect(handoffNote({ ...note, conversation: "transcript" })).not.toContain("Ada: hi");
    // An earlier copy kept here may be missing the latest turns, so the summary comes too.
    expect(handoffNote({ ...note, conversation: "transcript", transcript: "existing" })).toContain("Ada: hi");
  });
});

/** The old host's checkout with a room's changes, a clone for the new host, and an offer for it. */
async function handoff() {
  const old = await temp("multicode-transfer-old-");
  await git(old, "init", "-q", "-b", "main");
  await git(old, "config", "user.email", "multicode@example.invalid");
  await git(old, "config", "user.name", "MultiCode");
  await writeFile(path.join(old, "app.ts"), "export const answer = 1;\n");
  await mkdir(path.join(old, "src"));
  await writeFile(path.join(old, "src", "lib.ts"), "export {};\n");
  await git(old, "add", "-A");
  await git(old, "commit", "-qm", "base");
  const base = await git(old, "rev-parse", "HEAD");
  const fresh = path.join(await temp("multicode-transfer-new-"), "clone");
  await run("git", ["clone", "-q", old, fresh]);
  await writeFile(path.join(old, "app.ts"), "export const answer = 42;\n");
  const bundle = await createHandoffBundle({ root: old, roomId: "ABCDEFGHJK", baseCommit: base, tree: await captureWorkspaceTree(old), consent: await egressConsent(old, base) });
  const offer: TransferOffer = { transferId: "t".repeat(22), from: { name: "Ada" }, hostDh: "k".repeat(43), expiresAt: Date.now() + 60_000, agent: { provider: "claude", model: "claude-sonnet" }, conversation: "transcript", workspace: { baseCommit: base, changedFiles: 1, withheld: [], held: [] }, bytes: 1 };
  const snapshot: RoomHostSnapshot = { epoch: "epoch-0001", transcript: { seq: 3, droppedThrough: 0, entries: [] }, returning: [], queue: [], usage: [], promptRecords: [], promptLimit: null };
  const header: CommitHeader = {
    kind: "multicode-handoff-commit", version: 1, from: "Ada",
    room: { code: "ABCDE-FGHJK", secret: "s".repeat(43), relay: { url: "wss://relay.example", resumeToken: "resume-token" } },
    agent: { provider: "claude", model: "claude-sonnet" },
    checkpointSequence: 7,
    handoff: { commit: bundle.commit, ref: bundle.ref },
    room_state: snapshot,
  };
  // A transcript as exportClaudeTranscript gives it: what the new host installs, or falls back from.
  const transcript = { sessionId: "0b5f8f2e-3f7a-4c1e-9d2b-6a7c8e9f0a1b", root: old, files: [{ entries: [{ type: "user", uuid: "u1" }] }] };
  return { old, fresh, base, bundle, offer, header, transcript };
}

type Install = (transcript: ClaudeTranscript) => Promise<ClaudeTranscriptInstall>;
const putInPlace = (outcome: "installed" | "existing"): Install => async ({ sessionId }) => ({ outcome, sessionId });

async function target(fresh: string, install: Install, relay?: string, invite: { secret?: string; signed?: boolean } = {}) {
  const data = await temp("multicode-transfer-data-");
  const store = new RoomStateStore(data);
  const identity = newRejoinIdentity();
  return { store, data, identity, handoffTarget: new HandoffTarget({ code: "abcdefghjk", ...invite, identity, cwd: fresh, name: "Grace", ...(relay === "" ? {} : { relay: relay ?? "wss://relay.example" }), store, dataDirectory: data, install }) };
}

describe("HandoffTarget", () => {
  it("becomes the room's host under its own key, and refuses a room it wasn't given", async () => {
    const { fresh, base, bundle, offer, header } = await handoff();
    const { store, identity, handoffTarget } = await target(fresh, putInPlace("installed"));
    const { secret, saved } = newHostIdentity();
    const old = new HostIdentity(header.room.code, secret, saved);
    const commit = (key: string) => encodeCommit({ ...header, room: { ...header.room, secret, hostDelegations: old.delegate(key) } });
    await handoffTarget.applyPackage(offer, (await encodePackage({ baseCommit: base, handoff: bundle, summary: "Ada: Fix it" })).plaintext);
    await expect(handoffTarget.applyCommit(offer, commit(rejoinPublicKey(newRejoinIdentity())))).rejects.toThrow("host key doesn't match");
    expect(await readFile(path.join(fresh, "app.ts"), "utf8")).toBe("export const answer = 1;\n");
    await handoffTarget.applyCommit(offer, commit(rejoinPublicKey(identity)));
    const loaded = await store.load(fresh);
    if (loaded.status !== "ok") throw new Error(`expected a saved room, got ${loaded.status}`);
    const resumed = HostIdentity.restore(loaded.room.code, loaded.room.secret, loaded.room.hostIdentity);
    expect(resumed?.delegations).toEqual([expect.objectContaining({ key: rejoinPublicKey(identity) })]);
    expect(JSON.stringify(loaded.room)).not.toContain(saved.privateKey);
  });

  it("tells the prompts of the host who started the room from those of a host who was given it", async () => {
    const { secret, saved } = newHostIdentity(), between = newRejoinIdentity(), code = "ABCDE-FGHJK";
    const first = new HostIdentity(code, secret, saved);
    const second = new HostIdentity(code, secret, delegatedHostIdentity(code, secret, first.delegate(rejoinPublicKey(between)), between));
    const queue = [{ ...prompt("host", "One"), editedBy: [] }, { ...prompt("u1", "Theirs"), editedBy: [{ participantId: "host", participantName: "Ada" }] }];
    const owners = async (from: HostIdentity) => {
      const { fresh, base, bundle, offer, header } = await handoff();
      const { store, identity, handoffTarget } = await target(fresh, putInPlace("installed"));
      await handoffTarget.applyPackage(offer, (await encodePackage({ baseCommit: base, handoff: bundle, summary: "" })).plaintext);
      await handoffTarget.applyCommit(offer, encodeCommit({ ...header, room: { ...header.room, secret, hostDelegations: from.delegate(rejoinPublicKey(identity)) }, room_state: { ...header.room_state, queue } }));
      const loaded = await store.load(fresh);
      if (loaded.status !== "ok") throw new Error(`expected a saved room, got ${loaded.status}`);
      return loaded.room.room.queue.map((entry) => promptOwner(entry).id);
    };
    expect(await owners(first)).toEqual(["original-host", "original-host"]);
    expect(await owners(second)).toEqual(["previous-host", "previous-host"]);
  });

  it("refuses a room whose secret isn't the invite's, or that came without its host's signature", async () => {
    const { fresh, base, bundle, offer, header } = await handoff();
    const { secret, saved } = newHostIdentity();
    const plain = header.room.secret, packed = (await encodePackage({ baseCommit: base, handoff: bundle, summary: "" })).plaintext;
    const attempt = async (invite: { secret?: string; signed?: boolean }, sent: string) => {
      const { handoffTarget } = await target(fresh, putInPlace("installed"), undefined, invite);
      await handoffTarget.applyPackage(offer, packed);
      return handoffTarget.applyCommit(offer, encodeCommit({ ...header, room: { ...header.room, secret: sent } }));
    };
    await expect(attempt({ secret }, plain)).rejects.toThrow(/doesn't fit the invite/);
    await expect(attempt({ secret }, secret)).rejects.toThrow(/without its old host's signature/);
    // An older extension says only that the invite names a host key, or nothing at all.
    await expect(attempt({ signed: true }, plain)).rejects.toThrow(/without its old host's signature/);
    await expect(attempt({}, secret)).rejects.toThrow(/without its old host's signature/);
    expect(await readFile(path.join(fresh, "app.ts"), "utf8")).toBe("export const answer = 1;\n");
    // One that a different host key signed for this machine is another room, too.
    const other = newHostIdentity(), { identity, handoffTarget } = await target(fresh, putInPlace("installed"), undefined, { secret });
    await handoffTarget.applyPackage(offer, packed);
    await expect(handoffTarget.applyCommit(offer, encodeCommit({ ...header, room: { ...header.room, secret: other.secret, hostDelegations: new HostIdentity(header.room.code, other.secret, other.saved).delegate(rejoinPublicKey(identity)) } }))).rejects.toThrow(/doesn't fit the invite/);
    expect(saved.delegations).toEqual([]);
    // A room from before host keys still moves.
    await attempt({ secret: plain }, plain);
    expect(await readFile(path.join(fresh, "app.ts"), "utf8")).toBe("export const answer = 42;\n");
  });

  it("takes no use below zero, and nobody's ID for two rejoin keys", async () => {
    const { fresh, base, bundle, offer, header } = await handoff();
    const { store, handoffTarget } = await target(fresh, putInPlace("installed"));
    await handoffTarget.applyPackage(offer, (await encodePackage({ baseCommit: base, handoff: bundle, summary: "" })).plaintext);
    const prompter: Array<"viewer" | "prompter"> = ["viewer", "prompter"];
    await handoffTarget.applyCommit({ ...offer, limits: { prompts: 5, spendUsd: 5 } }, encodeCommit({ ...header, room_state: {
      ...header.room_state,
      returning: [["grace-key", { id: "u1", capabilities: prompter }], ["bob-key", { id: "u2", capabilities: prompter }], ["other-key", { id: "u1", capabilities: prompter }], ["odd-key", { id: "\0ada", capabilities: prompter }]],
      usage: [{ name: "Ada", prompts: -10, tokens: -10, costUsd: -1_000_000, participants: [{ id: "u2", prompts: -10, tokens: -10, costUsd: -1_000_000 }] }, { name: "Bob", prompts: 1, tokens: 1, costUsd: 6 }],
    } }));
    const loaded = await store.load(fresh);
    if (loaded.status !== "ok") throw new Error(`expected a saved room, got ${loaded.status}`);
    expect(loaded.room.room.returning.map(([key]) => key)).toEqual(["bob-key"]);
    const usage = new RoomUsage(null, loaded.room.room);
    expect(usage.promptsRun("u2")).toBe(0);
    expect([usage.spentUsd(), usage.overSpendLimit()]).toEqual([6, true]);
  });

  it("adopts the files, installs the transcript and saves the room to resume here", async () => {
    const { fresh, base, bundle, offer, header, transcript } = await handoff();
    const installed: string[] = [];
    const { store, handoffTarget } = await target(fresh, async (transcript) => { installed.push("yes"); return putInPlace("installed")(transcript); });
    expect(await handoffTarget.refusal(offer)).toBeUndefined();
    const plaintext = await encodePackage({ baseCommit: base, handoff: bundle, summary: "Ada: Fix it" });
    // encodePackage only adds a transcript it exported; put one in by hand, as a Claude host would.
    const { decodeTransferPackage, encodeTransferPackage } = await import("@multicode/protocol");
    const decoded = decodeTransferPackage(plaintext.plaintext);
    const withTranscript = encodeTransferPackage({ ...(decoded.header as object), transcript: { sessionId: transcript.sessionId, root: transcript.root } }, [decoded.parts[0]!, Buffer.from(JSON.stringify(transcript.files))]);
    await handoffTarget.applyPackage(offer, withTranscript);
    // Nothing in the checkout changes until the commit.
    expect(await readFile(path.join(fresh, "app.ts"), "utf8")).toBe("export const answer = 1;\n");
    await handoffTarget.applyCommit(offer, encodeCommit(header));

    expect(installed).toEqual(["yes"]);
    expect(handoffTarget.adopted).toMatchObject({ code: "ABCDE-FGHJK", root: fresh, branch: "multicode/handoff-abcdefghjk", conversation: "transcript", transcript: "installed" });
    expect(await readFile(path.join(fresh, "app.ts"), "utf8")).toBe("export const answer = 42;\n");
    const loaded = await store.load(fresh);
    if (loaded.status !== "ok") throw new Error(`expected a saved room, got ${loaded.status}`);
    expect(loaded.room).toMatchObject({
      roomId: "ABCDEFGHJK", code: "ABCDE-FGHJK", hostName: "Grace", workspace: fresh, baseCommit: base,
      transport: { kind: "relay", url: "wss://relay.example", resumeToken: "resume-token" },
      agent: { provider: "claude", model: "claude-sonnet", threadId: transcript.sessionId },
      checkpoint: { sequence: 7, parent: bundle.commit },
    });
  });

  it("falls back to the summary when the transcript can't be resumed here", async () => {
    const { fresh, base, bundle, offer, header, transcript } = await handoff();
    const { store, data, handoffTarget } = await target(fresh, async () => ({ outcome: "unreadable" as const }));
    const { decodeTransferPackage, encodeTransferPackage } = await import("@multicode/protocol");
    const decoded = decodeTransferPackage((await encodePackage({ baseCommit: base, handoff: bundle, summary: "Ada: Fix it" })).plaintext);
    await handoffTarget.applyPackage(offer, encodeTransferPackage({ ...(decoded.header as object), transcript: { sessionId: transcript.sessionId, root: transcript.root } }, [decoded.parts[0]!, Buffer.from(JSON.stringify(transcript.files))]));
    await handoffTarget.applyCommit(offer, encodeCommit(header));
    expect(handoffTarget.adopted?.conversation).toBe("summary");
    const loaded = await store.load(fresh);
    if (loaded.status !== "ok") throw new Error(`expected a saved room, got ${loaded.status}`);
    expect(loaded.room.agent.threadId).toBeUndefined();
    // The note the new host's room reads once when it starts.
    const sessionDirectory = path.join(data, "abcdefghjk");
    expect(await readHandoffNote(sessionDirectory)).toMatchObject({ from: "Ada", conversation: "summary", summary: "Ada: Fix it", branch: "multicode/handoff-abcdefghjk" });
    await clearHandoffNote(sessionDirectory);
    expect(await readHandoffNote(sessionDirectory)).toBeUndefined();
  });

  it("takes the changes made after the package from the commit", async () => {
    const { old, fresh, base, bundle, offer, header } = await handoff();
    const { handoffTarget } = await target(fresh, putInPlace("installed"));
    await handoffTarget.applyPackage(offer, (await encodePackage({ baseCommit: base, handoff: bundle, summary: "" })).plaintext);
    await writeFile(path.join(old, "app.ts"), "export const answer = 43;\n");
    const latest = await createHandoffBundle({ root: old, roomId: "ABCDEFGHJK", baseCommit: base, tree: await captureWorkspaceTree(old), consent: await egressConsent(old, base), previous: bundle.commit });
    await handoffTarget.applyCommit(offer, encodeCommit({ ...header, handoff: { commit: latest.commit, ref: latest.ref } }, latest.bundle));
    expect(await readFile(path.join(fresh, "app.ts"), "utf8")).toBe("export const answer = 43;\n");
  });

  it("refuses a checkout that isn't the repository's top folder, or isn't clean, and a commit for another room", async () => {
    const { fresh, base, bundle, offer, header } = await handoff();
    await writeFile(path.join(fresh, "stray.txt"), "mine\n");
    const { handoffTarget } = await target(fresh, putInPlace("installed"));
    expect(await handoffTarget.refusal(offer)).toMatch(/uncommitted changes/);
    await rm(path.join(fresh, "stray.txt"));
    const nested = await target(path.join(fresh, "src"), putInPlace("installed"));
    expect(await nested.handoffTarget.refusal(offer)).toMatch(/top folder/);
    await handoffTarget.applyPackage(offer, (await encodePackage({ baseCommit: base, handoff: bundle, summary: "" })).plaintext);
    await expect(handoffTarget.applyCommit(offer, encodeCommit({ ...header, room: { ...header.room, code: "WXYZ2-3456K" } }))).rejects.toThrow(/another room/);
    expect(await readFile(path.join(fresh, "app.ts"), "utf8")).toBe("export const answer = 1;\n");
  });

  it("refuses an agent that doesn't run the way the offer said, before anything changes", async () => {
    const { fresh, base, bundle, offer, header } = await handoff();
    expect(agentMismatch({ provider: "claude", permissionMode: "plan" }, { provider: "claude", permissionMode: "plan" })).toBeUndefined();
    expect(agentMismatch({ provider: "claude" }, { provider: "codex" })).toMatch(/codex arrived/);
    expect(agentMismatch({ provider: "claude", permissionMode: "ask" }, { provider: "claude", permissionMode: "auto-edit" })).toMatch(/auto-edit arrived/);
    expect(agentMismatch({ provider: "claude", sandboxed: true }, { provider: "claude" })).toMatch(/without the sandbox/);
    // A mode in the field only older versions read, one no version knows, and domains the offer didn't name.
    expect(agentMismatch({ provider: "claude" }, { provider: "claude", mode: "auto-edit" })).toMatch(/auto-edit arrived/);
    expect(agentMismatch({ provider: "claude" }, { provider: "claude", mode: "yolo" })).toMatch(/another arrived/);
    expect(agentMismatch({ provider: "claude", sandboxed: true, sandboxDomains: ["a.example"] }, { provider: "claude", claudeSandbox: { allowedDomains: ["a.example", "b.example"] } })).toMatch(/other allowed domains/);
    expect(agentMismatch({ provider: "claude", sandboxed: true, sandboxDomains: ["a.example"] }, { provider: "claude", claudeSandbox: { allowedDomains: ["a.example"] } })).toBeUndefined();
    const { store, handoffTarget } = await target(fresh, putInPlace("installed"));
    await handoffTarget.applyPackage(offer, (await encodePackage({ baseCommit: base, handoff: bundle, summary: "" })).plaintext);
    for (const agent of [{ permissionMode: "auto-edit" as const }, { mode: "auto-edit" }]) await expect(handoffTarget.applyCommit(offer, encodeCommit({ ...header, agent: { ...header.agent, ...agent } }))).rejects.toThrow(/doesn't match the offer/);
    expect(await readFile(path.join(fresh, "app.ts"), "utf8")).toBe("export const answer = 1;\n");
    expect((await store.load(fresh)).status).not.toBe("ok");
  });

  it("leaves no saved room or note behind when saving the room fails", async () => {
    const { fresh, base, bundle, offer, header } = await handoff();
    const { store, data, handoffTarget } = await target(fresh, putInPlace("installed"));
    const save = store.save.bind(store);
    store.save = async (room) => { await save(room); throw new Error("disk full"); };
    await handoffTarget.applyPackage(offer, (await encodePackage({ baseCommit: base, handoff: bundle, summary: "" })).plaintext);
    await expect(handoffTarget.applyCommit(offer, encodeCommit(header))).rejects.toThrow(/disk full/);
    // Nor a checkout on the room's branch, which would refuse the next try.
    expect((await promisify(execFile)("git", ["-C", fresh, "status", "--porcelain", "--branch"])).stdout.trim()).toMatch(/^## main/);
    await expect(access(path.join(data, "abcdefghjk"))).rejects.toThrow();
    expect((await store.load(fresh)).status).not.toBe("ok");
    await expect(access(path.join(data, "abcdefghjk", "handoff.json"))).rejects.toThrow();
    expect(handoffTarget.adopted).toBeUndefined();
  });

  it("resumes an earlier copy of the conversation kept here, and says so", async () => {
    const { fresh, base, bundle, offer, header, transcript } = await handoff();
    const { store, data, handoffTarget } = await target(fresh, putInPlace("existing"));
    const { decodeTransferPackage, encodeTransferPackage } = await import("@multicode/protocol");
    const decoded = decodeTransferPackage((await encodePackage({ baseCommit: base, handoff: bundle, summary: "Ada: Fix it" })).plaintext);
    await handoffTarget.applyPackage(offer, encodeTransferPackage({ ...(decoded.header as object), transcript: { sessionId: transcript.sessionId, root: transcript.root } }, [decoded.parts[0]!, Buffer.from(JSON.stringify(transcript.files))]));
    await handoffTarget.applyCommit(offer, encodeCommit(header));
    expect(handoffTarget.adopted).toMatchObject({ conversation: "transcript", transcript: "existing" });
    const loaded = await store.load(fresh);
    if (loaded.status !== "ok") throw new Error(`expected a saved room, got ${loaded.status}`);
    expect(loaded.room.agent.threadId).toBe(transcript.sessionId);
    expect(await readHandoffNote(path.join(data, "abcdefghjk"))).toMatchObject({ conversation: "transcript", transcript: "existing" });
  });

  it("installs what the offer said, whatever else the commit holds", async () => {
    const { fresh, base, bundle, offer, header, transcript } = await handoff();
    const { store, data, handoffTarget } = await target(fresh, async () => { throw new Error("not for a summary"); });
    // Hosts from before this list neither limits nor the sandbox's domains.
    const summary: TransferOffer = { ...offer, conversation: "summary", agent: { provider: "claude", model: "claude-sonnet", permissionMode: "ask", sandboxed: true } };
    const { decodeTransferPackage, encodeTransferPackage } = await import("@multicode/protocol");
    const decoded = decodeTransferPackage((await encodePackage({ baseCommit: base, handoff: bundle, summary: "" })).plaintext);
    await handoffTarget.applyPackage(summary, encodeTransferPackage({ ...(decoded.header as object), transcript: { sessionId: transcript.sessionId, root: transcript.root } }, [decoded.parts[0]!, Buffer.from(JSON.stringify(transcript.files))]));
    const prompt = { promptId: "p1", participantName: "Ada", text: "hi", submittedAt: "2026-01-01T00:00:00.000Z" };
    await handoffTarget.applyCommit(summary, encodeCommit({
      ...header,
      from: "Someone else",
      room: { ...header.room, reviewerSecret: "v".repeat(43), reviewerKeys: [{ id: "k".repeat(43), x25519Pub: "x".repeat(43), createdAt: "2026-12-12T00:00:00.000Z" }], relay: { url: "wss://elsewhere.example", resumeToken: "resume-token" } } as never,
      agent: { provider: "claude", model: "another", permissionMode: "ask", mode: "ask", claudeSandbox: { allowedDomains: ["old.example"] }, threadId: transcript.sessionId, conversation: [{ turnId: "t" }] } as never,
      room_state: {
        ...header.room_state,
        returning: [["ada-key", { id: "u1", capabilities: ["viewer", "prompter", "reviewer", "host"] }], ["bob-key", { id: "u2", capabilities: ["viewer", "reviewer"], reviewerByInvite: true, reviewerRevoked: true }], ["own-key", { id: "host", capabilities: ["viewer"] }]],
        queue: [{ ...prompt, participantId: "host" }, { ...prompt, promptId: "p2", participantId: "u1" }],
        promptLimit: 7,
      },
    }));
    const loaded = await store.load(fresh);
    if (loaded.status !== "ok") throw new Error(`expected a saved room, got ${loaded.status}`);
    const { room } = loaded;
    expect(room.agent).toEqual({ provider: "claude", model: "claude-sonnet", permissionMode: "ask", mode: "ask", claudeSandbox: { allowedDomains: [] } });
    expect(room.reviewerSecret).toBeUndefined();
    expect(room.reviewerKeys).toBeUndefined();
    expect(room.transport).toEqual({ kind: "relay", url: "wss://relay.example", resumeToken: "resume-token" });
    expect(room.room.returning).toEqual([["ada-key", { id: "u1", capabilities: ["viewer", "prompter"] }], ["bob-key", { id: "u2", capabilities: ["viewer"] }]]);
    expect(room.room.queue.map((entry) => entry.participantId)).toEqual(["previous-host", "u1"]);
    expect(room.room.promptLimit).toBe(7);
    expect(handoffTarget.adopted?.conversation).toBe("summary");
    expect(await readHandoffNote(path.join(data, "abcdefghjk"))).toMatchObject({ from: "Ada", conversation: "summary", droppedDomains: ["old.example"] });
  });

  it("takes the limits and domains an offer names", () => {
    expect(installedAgent({ provider: "claude", permissionMode: "plan", sandboxed: true, sandboxDomains: ["a.example"] })).toEqual({ provider: "claude", permissionMode: "plan", mode: "plan", claudeSandbox: { allowedDomains: ["a.example"] } });
    expect(installedAgent({ provider: "codex", permissionMode: "ask" })).toEqual({ provider: "codex", permissionMode: "ask" });
    expect(() => installedAgent({ provider: "claude", sandboxed: true, sandboxDomains: ["*.com"] })).toThrow(/Invalid sandbox domain/);
    const state: RoomHostSnapshot = { epoch: "epoch-0001", transcript: { seq: 0, droppedThrough: 0, entries: [] }, returning: [], queue: [], usage: [], promptRecords: [], promptLimit: null };
    expect(stateToHandOver(state, { prompts: 3, spendUsd: null })).toMatchObject({ promptLimit: 3, spendLimitUsd: null });
  });

  it("doesn't take the old host's use and edits for the new host's, and keeps what the host decided about people", () => {
    const used = (id: string) => ({ id, prompts: 2, tokens: 10, costUsd: 1 });
    const prompt = { promptId: "p1", participantId: "u1", participantName: "Bob", text: "hi", submittedAt: "2026-01-01T00:00:00.000Z", editedBy: [{ participantId: "host", participantName: "Ada" }] };
    const state: RoomHostSnapshot = {
      epoch: "epoch-0001", transcript: { seq: 0, droppedThrough: 0, entries: [] }, promptRecords: [{ name: "Ada", text: "Fix #1", byHost: true }], promptLimit: 3, spendLimitUsd: 5, demoted: ["u2"],
      returning: [["bob-key", { id: "u1", capabilities: ["viewer", "prompter"], byHost: true }]],
      queue: [prompt],
      usage: [{ name: "Ada", prompts: 4, tokens: 20, costUsd: 2, participants: [used("host"), used("u3")] }, { name: "Bob", prompts: 2, tokens: 10, costUsd: 1, participants: [used("u1")] }],
    };
    const handed = stateToHandOver(state, undefined);
    expect(handed).toMatchObject({ demoted: ["u2"], returning: state.returning, queue: [{ participantId: "u1", editedBy: [{ participantId: "previous-host", participantName: "Ada" }] }] });
    expect(handed.promptRecords).toEqual([{ name: "Ada", text: "Fix #1" }]);
    const usage = new RoomUsage(null, handed);
    expect(["host", "u3", "u1"].map((id) => usage.promptsRun(id))).toEqual([0, 2, 2]);
    // The windows the old host hosted from are the old host too.
    expect(stateToHandOver(state, undefined, ["u1"]).queue).toMatchObject([{ participantId: "previous-host" }]);
    // All of it still counts toward the room's cap.
    expect(usage.spentUsd()).toBe(3);
    expect(usage.report().usage.map(({ name, prompts }) => [name, prompts])).toEqual([["Ada", 4], ["Bob", 2]]);
  });

  it("keeps the room on the public relay when its client doesn't say which it is on", async () => {
    const { fresh, base, bundle, offer, header } = await handoff();
    const { store, handoffTarget } = await target(fresh, putInPlace("installed"), "");
    await handoffTarget.applyPackage(offer, (await encodePackage({ baseCommit: base, handoff: bundle, summary: "" })).plaintext);
    await expect(handoffTarget.applyCommit(offer, encodeCommit(header))).rejects.toThrow(/too old to take a room over on this relay/);
    await handoffTarget.applyCommit(offer, encodeCommit({ ...header, room: { ...header.room, relay: { url: defaultRelayUrl, resumeToken: "resume-token" } } }));
    expect(await store.load(fresh)).toMatchObject({ status: "ok", room: { transport: { url: defaultRelayUrl } } });
  });
});
