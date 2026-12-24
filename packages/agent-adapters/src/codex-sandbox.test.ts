import { mkdir, mkdtemp, readdir, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { quarantineArrival, quarantineHead } from "./codex-sandbox.js";

/** What a command still running does just before the next rename. */
let beforeRename: (() => Promise<void>) | undefined;
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      const act = beforeRename;
      beforeRename = undefined;
      await act?.();
      return actual.rename(from, to);
    },
  };
});
afterEach(() => { beforeRename = undefined; });

/** A workspace with a repository moved into `sub`, and one of the host's beside it. */
async function repositories() {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-quarantine-")));
  const workspace = path.join(base, "workspace"), outside = path.join(base, "outside"), sub = path.join(workspace, "sub");
  for (const folder of [sub, outside]) {
    await mkdir(path.join(folder, ".git"), { recursive: true });
    await writeFile(path.join(folder, ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(path.join(folder, "HEAD"), "ref: refs/heads/main\n");
  }
  /** Puts a link to the host's folder where `sub` was. */
  const swap = async () => {
    await rename(sub, path.join(workspace, "aside"));
    await symlink(outside, sub, "junction");
  };
  return { workspace, outside, sub, swap };
}

describe("quarantining what a command brought in", () => {
  it("renames a protected name and the HEAD in it", async () => {
    const { workspace, sub } = await repositories();
    const renamed = await quarantineArrival(workspace, path.join("sub", ".git"));
    expect(renamed).toMatch(/^sub[\\/]\.git\.multicode-quarantined-[0-9a-f]{8}$/);
    expect((await readdir(path.join(workspace, renamed as string))).join()).toMatch(/^HEAD\.multicode-quarantined-[0-9a-f]{8}$/);
    expect(await quarantineHead(workspace, sub)).toEqual([[path.join("sub", "HEAD"), expect.stringMatching(/HEAD\.multicode-quarantined-/)]]);
  });

  it("leaves a repository outside the workspace alone when a command swaps the folder for a link to it", async () => {
    const arrival = await repositories();
    beforeRename = arrival.swap;
    await quarantineArrival(arrival.workspace, path.join("sub", ".git"));
    expect(await readdir(arrival.outside)).toEqual([".git", "HEAD"]);
    expect(await readdir(path.join(arrival.outside, ".git"))).toEqual(["HEAD"]);

    const head = await repositories();
    beforeRename = head.swap;
    await quarantineHead(head.workspace, head.sub);
    expect(await readdir(head.outside)).toEqual([".git", "HEAD"]);
  });
});
