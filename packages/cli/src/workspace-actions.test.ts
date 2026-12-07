import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { TurnHistory, expandFileMentions, openWorkspaceAction, sealWorkspaceAction, withLastTurn } from "./workspace-actions.js";

const run = promisify(execFile);
const repositories: string[] = [];

async function repository(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "multicode-actions-"));
  repositories.push(root);
  const git = (...args: string[]) => run("git", args, { cwd: root });
  await git("init", "-q");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test");
  await writeFile(path.join(root, "a.txt"), "a1\n");
  await writeFile(path.join(root, "b.txt"), "b1\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "base");
  return root;
}

const read = (root: string, file: string) => readFile(path.join(root, file), "utf8").catch(() => undefined);
const staged = async (root: string) => (await run("git", ["diff", "--cached", "--name-only"], { cwd: root })).stdout.trim().split("\n").filter(Boolean);

afterEach(async () => {
  await Promise.all(repositories.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("TurnHistory", () => {
  it("undoes the last turn but keeps files someone changed afterwards", async () => {
    const root = await repository();
    await writeFile(path.join(root, "a.txt"), "human edit before the turn\n");
    const turns = new TurnHistory(root);
    await turns.beforePrompt();
    turns.turnStarted("t1");
    await writeFile(path.join(root, "a.txt"), "agent edit\n");
    await unlink(path.join(root, "b.txt"));
    await writeFile(path.join(root, "new.txt"), "agent file\n");
    await writeFile(path.join(root, "later.txt"), "agent\n");
    await turns.turnCompleted("t1");
    await writeFile(path.join(root, "later.txt"), "teammate changed this after the turn\n");

    const event = await turns.apply({ action: "undo-turn", turnId: "t1" }, "Aiko");

    expect(event).toMatchObject({ type: "workspace.action.applied", action: "undo-turn", actorName: "Aiko", turnId: "t1" });
    expect(event.paths.sort()).toEqual(["a.txt", "b.txt", "new.txt"]);
    expect(event.skipped).toEqual(["later.txt"]);
    expect(await read(root, "a.txt")).toBe("human edit before the turn\n");
    expect(await read(root, "b.txt")).toBe("b1\n");
    expect(await read(root, "new.txt")).toBeUndefined();
    expect(await read(root, "later.txt")).toBe("teammate changed this after the turn\n");
    await expect(turns.apply({ action: "undo-turn", turnId: "t1" }, "Aiko")).rejects.toThrow(/already undone/);
  });

  it("only undoes the most recent finished turn", async () => {
    const root = await repository();
    const turns = new TurnHistory(root);
    for (const turnId of ["t1", "t2"]) {
      await turns.beforePrompt();
      turns.turnStarted(turnId);
      await writeFile(path.join(root, `${turnId}.txt`), turnId);
      await turns.turnCompleted(turnId);
    }
    await expect(turns.apply({ action: "undo-turn", turnId: "t1" }, "Ben")).rejects.toThrow(/most recent/);
    await turns.beforePrompt();
    turns.turnStarted("t3");
    await expect(turns.apply({ action: "undo-turn", turnId: "t2" }, "Ben")).rejects.toThrow(/current turn/);
    expect(withLastTurn({ action: "undo-turn" }, turns.lastTurnId)).toEqual({ action: "undo-turn", turnId: "t2" });
  });

  it("reverts and accepts single files", async () => {
    const root = await repository();
    const turns = new TurnHistory(root);
    await writeFile(path.join(root, "a.txt"), "changed\n");
    await run("git", ["add", "a.txt"], { cwd: root });
    await writeFile(path.join(root, "untracked.txt"), "new\n");
    await writeFile(path.join(root, "b.txt"), "accepted\n");

    await turns.apply({ action: "revert-file", path: "a.txt" }, "Ben");
    await turns.apply({ action: "revert-file", path: "untracked.txt" }, "Ben");
    await turns.apply({ action: "accept-file", path: "b.txt" }, "Ben");

    expect(await read(root, "a.txt")).toBe("a1\n");
    expect(await read(root, "untracked.txt")).toBeUndefined();
    expect(await staged(root)).toEqual(["b.txt"]);
    await expect(turns.apply({ action: "revert-file", path: "../outside.txt" }, "Ben")).rejects.toThrow();
    await expect(turns.apply({ action: "accept-file", path: ".env" }, "Ben")).rejects.toThrow(/sensitive/);
  });
});

describe("workspace action transport", () => {
  it("round-trips a sealed action and rejects a mismatched action id", () => {
    const key = Buffer.alloc(32, 7);
    const actionId = randomUUID();
    const sealed = sealWorkspaceAction(key, actionId, { action: "revert-file", path: "src/a.ts" });
    expect(openWorkspaceAction(key, actionId, sealed)).toEqual({ action: "revert-file", path: "src/a.ts" });
    expect(() => openWorkspaceAction(key, randomUUID(), sealed)).toThrow();
  });
});

describe("expandFileMentions", () => {
  it("attaches mentioned text files and ignores everything else", async () => {
    const root = await repository();
    await writeFile(path.join(root, ".env"), "SECRET=1\n");
    const expanded = await expandFileMentions(root, "Compare @a.txt with @b.txt, ignore @missing.txt, @.env and email me@example.com");
    expect(expanded).toContain('<file path="a.txt">\na1\n</file>');
    expect(expanded).toContain('<file path="b.txt">\nb1\n</file>');
    expect(expanded).not.toContain("missing.txt\">");
    expect(expanded).not.toContain("SECRET");
    expect(expanded).not.toContain("example.com\">");
    expect(await expandFileMentions(root, "no mentions here")).toBe("no mentions here");
  });
});
