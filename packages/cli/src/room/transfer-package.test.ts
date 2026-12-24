import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { HostIdentity, newHostIdentity, newRejoinIdentity, rejoinPublicKey, type TranscriptEntry, type TransferOffer } from "@multicode/protocol";
import { captureWorkspaceTree, createHandoffBundle, egressConsent } from "@multicode/workspace";
import { afterEach, describe, expect, it } from "vitest";
import type { RoomHostSnapshot } from "./room-host.js";
import { RoomStateStore } from "./room-state.js";
import type { ClaudeTranscriptInstall } from "@multicode/agent-adapters";
import { HandoffTarget, agentMismatch, conversationSummary, encodeCommit, encodePackage, handoffNote, takeHandoffNote, type CommitHeader } from "./transfer-package.js";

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
  const offer: TransferOffer = { transferId: "t".repeat(22), from: { name: "Ada" }, hostDh: "k".repeat(43), expiresAt: Date.now() + 60_000, agent: { provider: "claude" }, conversation: "transcript", workspace: { baseCommit: base, changedFiles: 1, withheld: [], held: [] }, bytes: 1 };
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

async function target(fresh: string, install: () => Promise<ClaudeTranscriptInstall>) {
  const data = await temp("multicode-transfer-data-");
  const store = new RoomStateStore(data);
  const identity = newRejoinIdentity();
  return { store, data, identity, handoffTarget: new HandoffTarget({ code: "abcdefghjk", identity, cwd: fresh, name: "Grace", store, dataDirectory: data, install }) };
}

describe("HandoffTarget", () => {
  it("becomes the room's host under its own key, and refuses a room it wasn't given", async () => {
    const { fresh, base, bundle, offer, header } = await handoff();
    const { store, identity, handoffTarget } = await target(fresh, async () => "installed" as const);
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

  it("adopts the files, installs the transcript and saves the room to resume here", async () => {
    const { fresh, base, bundle, offer, header, transcript } = await handoff();
    const installed: string[] = [];
    const { store, handoffTarget } = await target(fresh, async () => { installed.push("yes"); return "installed" as const; });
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
    const { store, data, handoffTarget } = await target(fresh, async () => "unreadable" as const);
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
    expect(await takeHandoffNote(sessionDirectory)).toMatchObject({ from: "Ada", conversation: "summary", summary: "Ada: Fix it", branch: "multicode/handoff-abcdefghjk" });
    expect(await takeHandoffNote(sessionDirectory)).toBeUndefined();
  });

  it("takes the changes made after the package from the commit", async () => {
    const { old, fresh, base, bundle, offer, header } = await handoff();
    const { handoffTarget } = await target(fresh, async () => "installed" as const);
    await handoffTarget.applyPackage(offer, (await encodePackage({ baseCommit: base, handoff: bundle, summary: "" })).plaintext);
    await writeFile(path.join(old, "app.ts"), "export const answer = 43;\n");
    const latest = await createHandoffBundle({ root: old, roomId: "ABCDEFGHJK", baseCommit: base, tree: await captureWorkspaceTree(old), consent: await egressConsent(old, base), previous: bundle.commit });
    await handoffTarget.applyCommit(offer, encodeCommit({ ...header, handoff: { commit: latest.commit, ref: latest.ref } }, latest.bundle));
    expect(await readFile(path.join(fresh, "app.ts"), "utf8")).toBe("export const answer = 43;\n");
  });

  it("refuses a checkout that isn't the repository's top folder, or isn't clean, and a commit for another room", async () => {
    const { fresh, base, bundle, offer, header } = await handoff();
    await writeFile(path.join(fresh, "stray.txt"), "mine\n");
    const { handoffTarget } = await target(fresh, async () => "installed" as const);
    expect(await handoffTarget.refusal(offer)).toMatch(/uncommitted changes/);
    await rm(path.join(fresh, "stray.txt"));
    const nested = await target(path.join(fresh, "src"), async () => "installed" as const);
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
    const { store, handoffTarget } = await target(fresh, async () => "installed" as const);
    await handoffTarget.applyPackage(offer, (await encodePackage({ baseCommit: base, handoff: bundle, summary: "" })).plaintext);
    await expect(handoffTarget.applyCommit(offer, encodeCommit({ ...header, agent: { ...header.agent, permissionMode: "auto-edit" } }))).rejects.toThrow(/doesn't match the offer/);
    expect(await readFile(path.join(fresh, "app.ts"), "utf8")).toBe("export const answer = 1;\n");
    expect((await store.load(fresh)).status).not.toBe("ok");
  });

  it("leaves no saved room or note behind when saving the room fails", async () => {
    const { fresh, base, bundle, offer, header } = await handoff();
    const { store, data, handoffTarget } = await target(fresh, async () => "installed" as const);
    const save = store.save.bind(store);
    store.save = async (room) => { await save(room); throw new Error("disk full"); };
    await handoffTarget.applyPackage(offer, (await encodePackage({ baseCommit: base, handoff: bundle, summary: "" })).plaintext);
    await expect(handoffTarget.applyCommit(offer, encodeCommit(header))).rejects.toThrow(/disk full/);
    expect((await store.load(fresh)).status).not.toBe("ok");
    await expect(access(path.join(data, "abcdefghjk", "handoff.json"))).rejects.toThrow();
    expect(handoffTarget.adopted).toBeUndefined();
  });

  it("resumes an earlier copy of the conversation kept here, and says so", async () => {
    const { fresh, base, bundle, offer, header, transcript } = await handoff();
    const { store, data, handoffTarget } = await target(fresh, async () => "existing" as const);
    const { decodeTransferPackage, encodeTransferPackage } = await import("@multicode/protocol");
    const decoded = decodeTransferPackage((await encodePackage({ baseCommit: base, handoff: bundle, summary: "Ada: Fix it" })).plaintext);
    await handoffTarget.applyPackage(offer, encodeTransferPackage({ ...(decoded.header as object), transcript: { sessionId: transcript.sessionId, root: transcript.root } }, [decoded.parts[0]!, Buffer.from(JSON.stringify(transcript.files))]));
    await handoffTarget.applyCommit(offer, encodeCommit(header));
    expect(handoffTarget.adopted).toMatchObject({ conversation: "transcript", transcript: "existing" });
    const loaded = await store.load(fresh);
    if (loaded.status !== "ok") throw new Error(`expected a saved room, got ${loaded.status}`);
    expect(loaded.room.agent.threadId).toBe(transcript.sessionId);
    expect(await takeHandoffNote(path.join(data, "abcdefghjk"))).toMatchObject({ conversation: "transcript", transcript: "existing" });
  });
});
