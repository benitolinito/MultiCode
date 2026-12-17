import { execFile } from "node:child_process";
import { access, chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveExecutable } from "./agent.js";
import { coAuthors, compareUrl, openPullRequest, previewPullRequest, pullRequestBody, pullRequestTitle, slugify } from "./pull-request.js";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd })).stdout.trim();

/**
 * A PATH that finds git but not the GitHub CLI: the directory git runs from
 * (Git's cmd directory on Windows), and on POSIX the system directories git may need.
 */
async function pathWithGitOnly(): Promise<string> {
  const executable = await resolveExecutable("git");
  if (!path.isAbsolute(executable)) throw new Error("git is not on PATH");
  return [path.dirname(executable), ...(process.platform === "win32" ? [] : ["/usr/bin", "/bin"])].join(path.delimiter);
}

const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function repository(): Promise<{ work: string; remote: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "multicode-pr-test-"));
  directories.push(root);
  const remote = path.join(root, "remote.git");
  const work = path.join(root, "work");
  await run("git", ["init", "--bare", "-b", "main", remote]);
  await run("git", ["init", "-b", "main", work]);
  await git(work, "config", "user.name", "Ada Lovelace");
  await git(work, "config", "user.email", "ada@example.com");
  await writeFile(path.join(work, "math.js"), "export const add = (a, b) => a - b;\n");
  await git(work, "add", ".");
  await git(work, "commit", "-m", "Initial");
  await git(work, "remote", "add", "origin", remote);
  await git(work, "push", "-u", "origin", "main");
  return { work, remote };
}

const prompts = [
  { name: "Ada", text: "Fix the add function\nIt subtracts." },
  { name: "Grace", text: "Also add a *test*", author: { name: "Grace Hopper", email: "grace@example.com" } },
  { name: "Grace", text: "And a README", author: { name: "Grace Hopper", email: "grace@example.com" } },
  { name: "Lin", text: "Use the host's email", author: { name: "Ada again", email: "ADA@example.com" } },
];

describe("pull requests from a room", () => {
  it("titles, credits, and describes the room's work", () => {
    expect(pullRequestTitle(prompts)).toBe("Fix the add function");
    expect(pullRequestTitle(prompts, "  Custom  ")).toBe("Custom");
    expect(pullRequestTitle([])).toBe("Shared workspace changes");
    expect(slugify("Fix the add() function!")).toBe("fix-the-add-function");
    expect(coAuthors(prompts, { name: "Ada", email: "ada@example.com" })).toEqual([{ name: "Grace Hopper", email: "grace@example.com" }]);
    const body = pullRequestBody(prompts, { files: 1, additions: 2, deletions: 1 }, false);
    expect(body).toContain("Contributors: Ada, Grace and Lin.");
    expect(body).not.toMatch(/multicode/i);
    // Credited by default; the host can leave it out.
    expect(pullRequestBody(prompts, { files: 1, additions: 2, deletions: 1 })).toContain("Created with [MultiCode](https://multicode.party/).");
    expect(pullRequestBody([], { files: 1, additions: 2, deletions: 1 }, false)).not.toMatch(/multicode/i);
    expect(body).toContain("2. **Grace:** Also add a \\*test\\*");
    expect(body).toContain("1 file changed, +2 −1");
    expect(compareUrl("git@github.com:acme/app.git", "main", "multicode/x")).toBe("https://github.com/acme/app/compare/main...multicode%2Fx?expand=1");
    expect(compareUrl("https://gitlab.com/acme/app.git", "main", "b")).toBeUndefined();
  });

  it("previews locally and refuses a stale preview before pushing", async () => {
    const { work, remote } = await repository();
    await writeFile(path.join(work, "math.js"), "a + b\n");
    const preview = await previewPullRequest({ cwd: work, prompts });
    expect(preview.title).toBe("Fix the add function");
    expect(preview.body).toContain("1 file changed");
    expect(preview.commitMessage).toContain("Co-authored-by: Grace Hopper <grace@example.com>");
    // The preview shows the credit line the pull request will have, so turning it off afterwards needs a new preview.
    expect(preview.body).toContain("Created with [MultiCode](https://multicode.party/).");
    const options = { cwd: work, prompts, previewId: preview.previewId };
    await expect(openPullRequest({ ...options, creditMultiCode: false })).rejects.toThrow(/changed after preview/);
    await writeFile(path.join(work, "math.js"), "b + a\n");
    await expect(openPullRequest(options)).rejects.toThrow(/changed after preview/);
    expect(await git(remote, "branch", "--list")).toBe("* main");
  });

  it("pushes a branch with the room's changes and leaves the host's checkout untouched", async () => {
    const { work, remote } = await repository();
    await writeFile(path.join(work, "math.js"), "export const add = (a, b) => a + b;\n");
    await writeFile(path.join(work, "README.md"), "# Math\n");
    await writeFile(path.join(work, ".env"), "SECRET=1\n");
    await git(work, "add", "README.md");
    const statusBefore = await git(work, "status", "--porcelain");
    // No GitHub CLI on PATH: the branch is still pushed and the result says how to open the pull request.
    vi.stubEnv("PATH", await pathWithGitOnly());

    const preview = await previewPullRequest({ cwd: work, prompts });
    const result = await openPullRequest({ cwd: work, prompts, previewId: preview.previewId });
    expect(result).toMatchObject({ base: "main", files: 2, additions: 2, deletions: 1 });
    expect(result.url).toBeUndefined();
    expect(result.branch).toMatch(/^multicode\/fix-the-add-function-[0-9a-f]{6}$/);

    expect(await git(work, "status", "--porcelain")).toBe(statusBefore);
    expect(await git(work, "branch", "--show-current")).toBe("main");
    const files = (await git(remote, "ls-tree", "-r", "--name-only", result.branch)).split("\n");
    expect(files.sort()).toEqual(["README.md", "math.js"]);
    expect(await git(remote, "show", `${result.branch}:math.js`)).toContain("a + b");
    const message = await git(remote, "log", "-1", "--format=%B", result.branch);
    expect(message).toContain("Fix the add function");
    expect(message).toContain("Co-authored-by: Grace Hopper <grace@example.com>");
    expect(message).not.toContain("ADA@example.com");
    expect(await git(remote, "log", "-1", "--format=%an <%ae>", result.branch)).toBe("Ada Lovelace <ada@example.com>");
    expect(await readFile(path.join(work, ".env"), "utf8")).toBe("SECRET=1\n");
  });

  it("keeps a consented, tracked .env out of the pull request and runs no repository hooks", async () => {
    const { work, remote } = await repository();
    await writeFile(path.join(work, ".env"), "SHARED=1\n");
    await git(work, "add", ".env");
    await git(work, "commit", "-qm", "Shared env");
    await git(work, "push", "-q", "origin", "main");
    const marker = path.join(path.dirname(work), "hook-ran");
    for (const hook of ["pre-push", "post-index-change", "reference-transaction"]) {
      await writeFile(path.join(work, ".git", "hooks", hook), `#!/bin/sh\ntouch '${marker}'\n`);
      await chmod(path.join(work, ".git", "hooks", hook), 0o755);
    }
    await writeFile(path.join(work, ".env"), "SHARED=2\n");
    await writeFile(path.join(work, ".env.local"), "SECRET=1\n");
    await writeFile(path.join(work, "math.js"), "export const add = (a, b) => a + b;\n");
    vi.stubEnv("PATH", await pathWithGitOnly());

    const result = await openPullRequest({ cwd: work, prompts });
    expect(result).toMatchObject({ files: 1 });
    expect((await git(remote, "ls-tree", "-r", "--name-only", result.branch)).split("\n").sort()).toEqual([".env", "math.js"]);
    expect(await git(remote, "show", `${result.branch}:.env`)).toBe("SHARED=1");
    await expect(access(marker)).rejects.toThrow();
  });

  it("keeps each participant's chosen name on one line and plain in the commit and the description", async () => {
    // A name saved before names were checked, from a prompter who shared no git identity.
    const injected = [{ name: "Mallory\n\nSigned-off-by: Alice <alice@example.invalid>\nX: y", text: "Add a feature" }, { name: "Bob\n\n# Approved [click](https://example.invalid/x) ~~not~~", text: "Polish ~~it~~" }];
    const body = pullRequestBody(injected, { files: 1, additions: 1, deletions: 0 });
    expect(body).toContain("Contributors: Mallory Signed-off-by: Alice \\<alice@example.invalid\\> X: y and Bob # Approved \\[click\\](https://example.invalid/x) \\~\\~not\\~\\~.");
    expect(body).toContain("2. **Bob # Approved \\[click\\](https://example.invalid/x) \\~\\~not\\~\\~:** Polish \\~\\~it\\~\\~");
    expect(body.split("\n").filter((line) => line.startsWith("#"))).toEqual(["## Prompts", "## Changes"]);

    const { work, remote } = await repository();
    await writeFile(path.join(work, "math.js"), "export const add = (a, b) => a + b;\n");
    vi.stubEnv("PATH", await pathWithGitOnly());
    const result = await openPullRequest({ cwd: work, prompts: injected });
    const message = await git(remote, "log", "-1", "--format=%B", result.branch);
    expect(message.split("\n\n")).toEqual(["Add a feature", "Prompts by Mallory Signed-off-by: Alice <alice@example.invalid> X: y, Bob # Approved [click](https://example.invalid/x) ~~not~~."]);
    expect(await git(remote, "log", "-1", "--format=%(trailers)", result.branch)).toBe("");
  });

  it("refuses when there is nothing to propose", async () => {
    const { work } = await repository();
    await writeFile(path.join(work, ".env"), "SECRET=1\n");
    await expect(openPullRequest({ cwd: work, prompts })).rejects.toThrow(/no changes/);
  });
});
