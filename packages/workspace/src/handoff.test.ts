import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { captureWorkspaceTree, closeDirectHostedWorkspace, egressConsent, resumeDirectHostedWorkspace } from "./index.js";
import { adoptDirectHostedWorkspace, createHandoffBundle, inspectAdoptableCheckout, receiveHandoffBundle } from "./handoff.js";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", ["-C", cwd, ...args])).stdout.trim();
const scratch: string[] = [];

async function temp(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  scratch.push(directory);
  return directory;
}

/** The old host's checkout with a base commit, and a clone of it standing in for the new host's. */
async function twoCheckouts() {
  const old = await temp("multicode-handoff-old-");
  await git(old, "init", "-q", "-b", "main");
  await git(old, "config", "user.email", "multicode@example.invalid");
  await git(old, "config", "user.name", "MultiCode");
  await mkdir(path.join(old, ".claude"), { recursive: true });
  await writeFile(path.join(old, "app.ts"), "export const answer = 1;\n");
  await writeFile(path.join(old, "gone.ts"), "remove me\n");
  await writeFile(path.join(old, ".claude", "settings.json"), "{}\n");
  await git(old, "add", "-A");
  await git(old, "commit", "-qm", "base");
  const base = await git(old, "rev-parse", "HEAD");
  const parent = await temp("multicode-handoff-new-");
  const fresh = path.join(parent, "clone");
  await run("git", ["clone", "-q", old, fresh]);
  return { old, fresh, base };
}

/** The room's changes on the old host: an edit, a new file, a deletion, a protected file and a sensitive one. */
async function roomChanges(old: string) {
  await writeFile(path.join(old, "app.ts"), "export const answer = 42;\n");
  await mkdir(path.join(old, "src"), { recursive: true });
  await writeFile(path.join(old, "src", "new.ts"), "export {};\n");
  await rm(path.join(old, "gone.ts"));
  await writeFile(path.join(old, ".claude", "settings.json"), "{\"hooks\":{\"PreToolUse\":[]}}\n");
  await writeFile(path.join(old, ".env"), "TOKEN=secret\n");
}

afterEach(async () => {
  await Promise.all(scratch.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("room handoff workspace", () => {
  it("lands the room's uncommitted changes on a new branch, holding back protected paths and sensitive files", async () => {
    const { old, fresh, base } = await twoCheckouts();
    await roomChanges(old);
    const sent = await createHandoffBundle({ root: old, roomId: "ABCDE-FGHJK", baseCommit: base, tree: await captureWorkspaceTree(old), consent: await egressConsent(old, base) });
    expect(sent.changed.sort()).toEqual([".claude/settings.json", "app.ts", "gone.ts", "src/new.ts"]);
    expect(sent.withheld).toEqual([".env"]);
    expect(sent.held).toEqual([".claude/settings.json"]);
    expect(sent.bundle).toBeDefined();
    // The old checkout is left exactly as it was.
    expect(await git(old, "status", "--porcelain")).toContain("app.ts");
    expect(await git(old, "rev-parse", "HEAD")).toBe(base);

    await inspectAdoptableCheckout({ cwd: fresh, baseCommit: base });
    await receiveHandoffBundle({ cwd: fresh, roomId: "ABCDE-FGHJK", bundle: sent.bundle!, ref: sent.ref, commit: sent.commit });
    // Receiving touches no files.
    expect(await git(fresh, "status", "--porcelain")).toBe("");

    const dataDirectory = await temp("multicode-handoff-data-");
    const adopted = await adoptDirectHostedWorkspace({ cwd: fresh, roomId: "ABCDE-FGHJK", baseCommit: base, commit: sent.commit, branch: "multicode/handoff-abcde-fghjk", dataDirectory });
    expect(adopted.branch).toBe("multicode/handoff-abcde-fghjk");
    expect(adopted.held).toEqual([".claude/settings.json"]);
    expect(await git(fresh, "symbolic-ref", "--short", "HEAD")).toBe("multicode/handoff-abcde-fghjk");
    expect(await git(fresh, "rev-parse", "HEAD")).toBe(base);
    expect(await readFile(path.join(fresh, "app.ts"), "utf8")).toBe("export const answer = 42;\n");
    expect(await readFile(path.join(fresh, "src", "new.ts"), "utf8")).toBe("export {};\n");
    await expect(readFile(path.join(fresh, "gone.ts"))).rejects.toThrow();
    expect(await readFile(path.join(fresh, ".claude", "settings.json"), "utf8")).toBe("{}\n");
    await expect(readFile(path.join(fresh, ".env"))).rejects.toThrow();
    // Uncommitted: nothing staged, the new file untracked.
    const status = (await run("git", ["-C", fresh, "status", "--porcelain", "--untracked-files=all"])).stdout.split("\n").filter(Boolean).sort();
    expect(status).toEqual([" D gone.ts", " M app.ts", "?? src/new.ts"]);
    expect(await git(fresh, "rev-parse", "refs/multicode/checkpoints/abcde-fghjk")).toBe(sent.commit);

    // The adopted room resumes like any paused direct room.
    await closeDirectHostedWorkspace(adopted.hosted);
    const resumed = await resumeDirectHostedWorkspace({ cwd: fresh, roomId: "ABCDE-FGHJK", baseCommit: base, dataDirectory });
    expect(resumed.checkpointCommit).toBe(sent.commit);
    await closeDirectHostedWorkspace(resumed);
  });

  it("sends only what changed since the package, and nothing when nothing did", async () => {
    const { old, base } = await twoCheckouts();
    await roomChanges(old);
    const consent = await egressConsent(old, base);
    const first = await createHandoffBundle({ root: old, roomId: "room", baseCommit: base, tree: await captureWorkspaceTree(old), consent });
    const same = await createHandoffBundle({ root: old, roomId: "room", baseCommit: base, tree: await captureWorkspaceTree(old), consent, previous: first.commit });
    expect(same).toMatchObject({ commit: first.commit });
    expect(same.bundle).toBeUndefined();
    await writeFile(path.join(old, "app.ts"), "export const answer = 43;\n");
    const delta = await createHandoffBundle({ root: old, roomId: "room", baseCommit: base, tree: await captureWorkspaceTree(old), consent, previous: first.commit });
    expect(delta.commit).not.toBe(first.commit);
    expect(delta.bundle!.byteLength).toBeLessThan(first.bundle!.byteLength + 1);
    expect(await git(old, "rev-parse", `${delta.commit}^`)).toBe(first.commit);
  });

  it("refuses a checkout that is dirty or lacks the base, and a bundle that doesn't hold the named commit", async () => {
    const { old, fresh, base } = await twoCheckouts();
    await writeFile(path.join(fresh, "stray.txt"), "mine\n");
    await expect(inspectAdoptableCheckout({ cwd: fresh, baseCommit: base })).rejects.toThrow(/uncommitted changes/);
    await rm(path.join(fresh, "stray.txt"));
    await expect(inspectAdoptableCheckout({ cwd: fresh, baseCommit: "1".repeat(40) })).rejects.toThrow(/doesn't have the room's base commit/);

    await roomChanges(old);
    const sent = await createHandoffBundle({ root: old, roomId: "room", baseCommit: base, tree: await captureWorkspaceTree(old), consent: await egressConsent(old, base) });
    await expect(receiveHandoffBundle({ cwd: fresh, roomId: "room", bundle: sent.bundle!, ref: sent.ref, commit: base })).rejects.toThrow(/doesn't match/);
  });

  it("puts the checkout back when the room can't be adopted", async () => {
    const { old, fresh, base } = await twoCheckouts();
    await roomChanges(old);
    const sent = await createHandoffBundle({ root: old, roomId: "room", baseCommit: base, tree: await captureWorkspaceTree(old), consent: await egressConsent(old, base) });
    await receiveHandoffBundle({ cwd: fresh, roomId: "room", bundle: sent.bundle!, ref: sent.ref, commit: sent.commit });
    const dataDirectory = await temp("multicode-handoff-data-");
    // Another room holds the checkout, so the lease fails after the branch was made.
    const lease = path.join(fresh, ".git", "multicode", "checkout-lease.json");
    await mkdir(path.dirname(lease), { recursive: true });
    await writeFile(lease, JSON.stringify({ version: 3, roomId: "other", pid: process.pid }));
    await expect(adoptDirectHostedWorkspace({ cwd: fresh, roomId: "room", baseCommit: base, commit: sent.commit, branch: "multicode/handoff-room", dataDirectory })).rejects.toThrow(/already in use by room other/);
    expect(await git(fresh, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(await git(fresh, "status", "--porcelain")).toBe("");
    expect(await git(fresh, "branch", "--list", "multicode/handoff-room")).toBe("");
  });
});
