import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listForMessage, statusPaths } from "./git.js";
import { hiddenChangesMessage, hostingBlockers, inspectHosting, sensitiveFilesSummary, uncommittedChangesMessage } from "./hosting.js";
import { prepareDirectHostedWorkspace } from "./index.js";
import { gitOutput, initHostRepository } from "./mirror-test-support.js";

describe("changes git was told not to look at", () => {
  it.each(["--skip-worktree", "--assume-unchanged"])("keep a room from starting until they are out of the way (%s)", async (flag) => {
    const { host } = await initHostRepository("multicode-hidden-", { "local é.json": "{}\n", "same.txt": "same\n", "other.txt": "other\n" });
    await gitOutput(host, ["update-index", flag, "local é.json", "same.txt"]);
    // Written again as it was.
    await writeFile(path.join(host, "same.txt"), "same\n");
    expect((await inspectHosting(host)).hiddenPaths).toEqual([]);
    await writeFile(path.join(host, "local é.json"), "{\"mine\":1}\n");
    expect(await gitOutput(host, ["status", "--porcelain"])).toBe("");
    const { repository, hiddenPaths } = await inspectHosting(host);
    expect(hiddenPaths).toEqual(["local é.json"]);
    expect(repository.dirty).toBe(false);
    await expect(prepareDirectHostedWorkspace({ cwd: host, roomId: "hidden", dataDirectory: path.join(host, ".git", "data") })).rejects.toThrow(/ignore your changes to local é\.json/);
  }, 30_000);

  it("don't include what a sparse checkout leaves out", async () => {
    const { host } = await initHostRepository("multicode-sparse-", { "kept.txt": "kept\n", "left-out.txt": "out\n" });
    await gitOutput(host, ["sparse-checkout", "set", "--no-cone", "/kept.txt"]);
    expect(await gitOutput(host, ["ls-files", "-v"])).toContain("S left-out.txt");
    expect((await inspectHosting(host)).hiddenPaths).toEqual([]);
    await gitOutput(host, ["sparse-checkout", "disable"]);
    // Marked by hand and deleted: nothing of it would be shared.
    await gitOutput(host, ["update-index", "--skip-worktree", "left-out.txt"]);
    await rm(path.join(host, "left-out.txt"));
    expect((await inspectHosting(host)).hiddenPaths).toEqual([]);
  }, 30_000);
});

describe("statusPaths", () => {
  it("reads each path from porcelain v1 status, a rename's new path and a first line that lost its leading space", () => {
    expect(statusPaths("M src/a.ts\n M src/b.ts\nA  new.ts\nR  old.ts -> moved.ts\n?? notes/\n?? \"with space.md\"")).toEqual(["src/a.ts", "src/b.ts", "new.ts", "moved.ts", "notes/", "with space.md"]);
    expect(statusPaths("")).toEqual([]);
  });
});

describe("listForMessage", () => {
  it("joins a short list and counts the rest", () => {
    expect(listForMessage(["a"])).toBe("a");
    expect(listForMessage(["a\n\u001b[2Jb", "c d"])).toBe("\"a\\n\\u001b[2Jb\" and c d");
    expect(listForMessage(["a", "b"])).toBe("a and b");
    expect(listForMessage(["a", "b", "c", "d", "e", "f", "g"])).toBe("a, b, c, d, e and 2 more");
  });
});

describe("hosting messages", () => {
  it("names what blocks a room, in the CLI's order", () => {
    expect(hostingBlockers({ repository: { dirty: false, changedPaths: [], operationInProgress: false }, hiddenPaths: [] })).toEqual([]);
    expect(hostingBlockers({ repository: { dirty: true, changedPaths: ["a.ts"], operationInProgress: true }, hiddenPaths: ["local.json"] })).toEqual([
      "Commit or stash all tracked and untracked changes before starting a room. Uncommitted: a.ts.",
      hiddenChangesMessage(["local.json"]),
      "Finish the current Git operation (a merge, rebase, cherry-pick or revert) before starting a room.",
    ]);
    expect(uncommittedChangesMessage({ changedPaths: [] })).toBe("Commit or stash all tracked and untracked changes before starting a room.");
    expect(sensitiveFilesSummary([".env.test", "dev.pem"])).toBe("Tracked files that look like secrets go to everyone in the room: .env.test and dev.pem.");
  });
});
