import { execFile } from "node:child_process";
import { access, chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveExecutable } from "./agent.js";
import type { PromptRecord } from "./room/room-host.js";
import { coAuthors, compareUrl, openPullRequest, previewPullRequest, pullRequestBody, pullRequestTitle, slugify, withoutReferences } from "./pull-request.js";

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

  it("leaves what the host wrote as it is", () => {
    const own = { name: "Ada", text: "Fix #12, cc @acme/team", byHost: true };
    expect(pullRequestTitle([own])).toBe(own.text);
    expect(pullRequestBody([own], { files: 1, additions: 1, deletions: 0 })).toContain(own.text);
    expect(pullRequestTitle([{ ...own, byHost: false }])).not.toContain("#12");
  });

  it("keeps people's text from mentioning anyone or closing issues in the host's name", () => {
    const text = "Fixes #12, acme/app#3 and GH-4, cc @acme/team &#64;ada &commat;ada, see https://github.com/acme/app/issues/5, www.github.com/acme/app/pull/6 and https://example.com/a?b=c&d=e, mail ada@example.com";
    const prompt: PromptRecord = { name: "@grace", text, author: { name: "@acme/team", email: "g@example.com" } };
    const body = pullRequestBody([prompt], { files: 1, additions: 1, deletions: 0 });
    for (const written of [body, pullRequestTitle([prompt]), coAuthors([prompt])[0]!.name]) {
      expect(written).not.toMatch(/(?<![a-z])@[a-z]|#\d|GH-\d|https?:\/\/github\.com\/[^ ]*\/issues\/\d|www\.github/i);
    }
    // Only the description is markdown, where a character can also be written by its number or name.
    expect(body).not.toMatch(/(?<!\\)&#?\w+;/);
    // It reads the same, and what isn't a reference still works.
    expect(body.replace(/[\u200b\\]/g, "")).toContain(text);
    expect(body).toContain("https://example.com/a?b=c&d=e, mail ada@example.com");
    // The host's own title is theirs to write.
    expect(pullRequestTitle([prompt], "Fixes #12")).toBe("Fixes #12");
    expect(slugify(pullRequestTitle([prompt]))).toMatch(/^fixes-12-acme-app-3-and-gh-4/);
    // Nor does a character right before a link keep it whole.
    for (const before of ["_", "1", "x"]) {
      expect(withoutReferences(`${before}https://github.com/acme/app/issues/5 ${before}www.github.com/acme/app/pull/6`)).toBe(`${before}https:/\u200b/github.com/acme/app/issues/5 ${before}www.\u200bgithub.com/acme/app/pull/6`);
    }
  });

  it("names and credits whoever changed someone else's prompt", () => {
    const edited: PromptRecord[] = [{ name: "Ada", text: "Fix it", author: { name: "Ada", email: "ada@example.com" }, editors: [{ name: "Grace", author: { name: "Grace Hopper", email: "grace@example.com" } }, { name: "Lin" }] }];
    const body = pullRequestBody(edited, { files: 1, additions: 1, deletions: 0 });
    expect(body).toContain("Contributors: Ada, Grace and Lin.");
    expect(body).toContain("1. **Ada, edited by Grace and Lin:** Fix it");
    expect(coAuthors(edited, { name: "Ada", email: "ada@example.com" })).toEqual([{ name: "Grace Hopper", email: "grace@example.com" }]);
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

  /** What the pull request's branch adds to main on the remote: each commit's subject, then the files it changes. */
  const pushed = async (remote: string, branch: string) => (await git(remote, "log", "--reverse", "--format=* %s", "--name-only", `main..${branch}`)).split("\n").filter(Boolean);

  it("opens a pull request for work that is already committed", async () => {
    const { work, remote } = await repository();
    await writeFile(path.join(work, "math.js"), "export const add = (a, b) => a + b;\n");
    await git(work, "commit", "-qam", "Add instead of subtracting");
    vi.stubEnv("PATH", await pathWithGitOnly());

    const preview = await previewPullRequest({ cwd: work, prompts });
    expect(preview.body).toContain("1 file changed, +1 −1");
    expect(preview.note).toBe("Includes 1 commit already on this branch:\n- Add instead of subtracting");
    // No new commit, so no message for one.
    expect(preview.commitMessage).toBe("");
    const result = await openPullRequest({ cwd: work, prompts, previewId: preview.previewId });
    expect(await git(remote, "rev-parse", result.branch)).toBe(await git(work, "rev-parse", "HEAD"));
  });

  it("counts and previews the unpushed commits that go along with uncommitted changes", async () => {
    const { work, remote } = await repository();
    await writeFile(path.join(work, "a.js"), "1\n2\n");
    await git(work, "add", "-A");
    await git(work, "commit", "-qm", "Add a");
    await writeFile(path.join(work, "b.js"), "1\n");
    vi.stubEnv("PATH", await pathWithGitOnly());

    const preview = await previewPullRequest({ cwd: work, prompts });
    expect(preview.body).toContain("2 files changed, +3 −0");
    expect(preview.note).toBe("Includes 1 commit already on this branch:\n- Add a");
    const result = await openPullRequest({ cwd: work, prompts, previewId: preview.previewId });
    expect(result).toMatchObject({ files: 2, additions: 3, deletions: 0 });
    expect(await pushed(remote, result.branch)).toEqual(["* Add a", "a.js", "* Fix the add function", "b.js"]);
  });

  it("says which changes it leaves out, a tracked .npmrc's among them", async () => {
    const { work } = await repository();
    await writeFile(path.join(work, ".npmrc"), "registry=https://registry.example.invalid/\n");
    await git(work, "add", ".npmrc");
    await git(work, "commit", "-qm", "Use our registry");
    await git(work, "push", "-q", "origin", "main");
    await writeFile(path.join(work, ".npmrc"), "registry=https://registry.example.invalid/\n//registry.example.invalid/:_authToken=t\n");
    await writeFile(path.join(work, "a.js"), "1\n");
    const preview = await previewPullRequest({ cwd: work, prompts });
    expect(preview.note).toBe("Leaves out your changes to .npmrc, which can hold secrets.");
    expect(preview.body).toContain("1 file changed");
  });

  it("never publishes a sensitive file from an unpushed commit, even one a later commit removed", async () => {
    const { work, remote } = await repository();
    await writeFile(path.join(work, "a.js"), "1\n");
    await writeFile(path.join(work, ".env"), "SECRET=1\n");
    await git(work, "add", "-A");
    await git(work, "commit", "-qm", "Add a and .env");
    await git(work, "rm", "-q", "--cached", ".env");
    await git(work, "commit", "-qm", "Drop .env");
    const head = await git(work, "rev-parse", "HEAD");
    vi.stubEnv("PATH", await pathWithGitOnly());

    const preview = await previewPullRequest({ cwd: work, prompts });
    expect(preview.note).toBe("2 commits on this branch become one here, because a pull request leaves out .env. Your own branch keeps them.");
    expect(preview.commitMessage).toContain("Fix the add function");
    const result = await openPullRequest({ cwd: work, prompts, previewId: preview.previewId });
    expect(await pushed(remote, result.branch)).toEqual(["* Fix the add function", "a.js"]);
    expect(await git(remote, "log", "--all", "--format=%s", "--", ".env")).toBe("");
    expect(await git(work, "rev-parse", "HEAD")).toBe(head);
    expect(await readFile(path.join(work, ".env"), "utf8")).toBe("SECRET=1\n");
  });

  it("leaves out and lists what a branch the remote doesn't have would push", async () => {
    const { work, remote } = await repository();
    await git(work, "checkout", "-q", "--no-track", "-b", "topic");
    await writeFile(path.join(work, "a.js"), "1\n");
    await git(work, "add", "-A");
    await git(work, "commit", "-qm", "Add a");
    await writeFile(path.join(work, "b.js"), "1\n");
    expect((await previewPullRequest({ cwd: work, prompts })).note).toBe("Includes 1 commit already on this branch:\n- Add a");
    await writeFile(path.join(work, ".env"), "SECRET=1\n");
    await git(work, "add", ".env");
    await git(work, "commit", "-qm", "Oops");
    vi.stubEnv("PATH", await pathWithGitOnly());
    const preview = await previewPullRequest({ cwd: work, prompts });
    expect(preview).toMatchObject({ base: "topic", note: expect.stringMatching(/^2 commits on this branch become one here.*leaves out \.env/) as string });
    const result = await openPullRequest({ cwd: work, prompts, previewId: preview.previewId });
    expect(await pushed(remote, result.branch)).toEqual(["* Fix the add function", "a.js", "b.js"]);

    // Nothing to compare with at all: refused, not pushed unchecked.
    for (const branch of ["main", result.branch]) await git(work, "update-ref", "-d", `refs/remotes/origin/${branch}`);
    for (const open of [previewPullRequest, openPullRequest]) await expect(open({ cwd: work, prompts })).rejects.toThrow(/git fetch origin/);
  });

  it("never repeats the command line when gh fails without saying why", async () => {
    if (process.platform === "win32") return;
    const { work } = await repository();
    await writeFile(path.join(work, "a.js"), "1\n");
    const bin = await mkdtemp(path.join(tmpdir(), "multicode-pr-bin-"));
    directories.push(bin);
    await writeFile(path.join(bin, "gh"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    vi.stubEnv("PATH", [bin, await pathWithGitOnly()].join(path.delimiter));
    const { note } = await openPullRequest({ cwd: work, prompts });
    expect(note).toBe("The GitHub CLI could not open the pull request: it stopped without saying why (exit code 3)");
  });

  it("proposes to the remote's branch when the current one tracks a local branch with a slash in its name", async () => {
    const { work } = await repository();
    await git(work, "branch", "feature/base");
    await git(work, "checkout", "-q", "--track", "-b", "topic", "feature/base");
    await writeFile(path.join(work, "a.js"), "1\n");
    expect((await previewPullRequest({ cwd: work, prompts })).base).toBe("topic");
    await git(work, "remote", "set-head", "origin", "main");
    expect((await previewPullRequest({ cwd: work, prompts })).base).toBe("main");
  });

  it("refuses when there is nothing to propose", async () => {
    const { work } = await repository();
    await writeFile(path.join(work, ".env"), "SECRET=1\n");
    await expect(openPullRequest({ cwd: work, prompts })).rejects.toThrow(/no changes/);
  });
});
