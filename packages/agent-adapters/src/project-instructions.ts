import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { isGitMetadataPath } from "@multicode/protocol";
import { type AgentPolicy, openedTarget, resolveRealTarget } from "./policy.js";

/**
 * What the instructions file `name` in the workspace root says, as the agent is told it, or undefined when there is
 * none to read. The file can be a link, but an agent in another room on this checkout can also leave a FIFO, a device
 * or a link to a file the room may not see there: so only a regular file that `policy` lets agents read without asking
 * is read, outside any git directory, without waiting for a writer, and no further than `limit` bytes.
 */
export async function projectInstructions(name: string, policy: AgentPolicy, limit: number): Promise<string | undefined> {
  const { workspace } = policy;
  try {
    const target = await resolveRealTarget(path.join(workspace, name), { trusted: workspace });
    if ((await policy.evaluate({ operation: "read", path: target })).decision !== "allow") return undefined;
    if (isGitMetadataPath(path.relative(workspace, target)) || policy.gitDirectoryPaths().some((directory) => policy.isWithin(directory, target))) return undefined;
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!await openedTarget(handle, target) || !(await handle.stat()).isFile()) return undefined;
      const buffer = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const body = buffer.subarray(0, Math.min(length, limit)).toString("utf8");
      return body.trim() ? `Project instructions from ${name} in the workspace root${length > limit ? " (truncated)" : ""}:\n\n${body}` : undefined;
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}
