import { describe, expect, it } from "vitest";
import { listForMessage, statusPaths } from "./git.js";
import { hostingBlockers, sensitiveFilesSummary, uncommittedChangesMessage } from "./hosting.js";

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
    expect(hostingBlockers({ dirty: false, changedPaths: [], operationInProgress: false })).toEqual([]);
    expect(hostingBlockers({ dirty: true, changedPaths: ["a.ts"], operationInProgress: true })).toEqual([
      "Commit or stash all tracked and untracked changes before starting a room. Uncommitted: a.ts.",
      "Finish the current Git operation (a merge, rebase, cherry-pick or revert) before starting a room.",
    ]);
    expect(uncommittedChangesMessage({ changedPaths: [] })).toBe("Commit or stash all tracked and untracked changes before starting a room.");
    expect(sensitiveFilesSummary([".env.test", "dev.pem"])).toBe("Tracked files that look like secrets go to everyone in the room: .env.test and dev.pem.");
  });
});
