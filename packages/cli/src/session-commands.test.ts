import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { RelayServer } from "@multicode/relay";
import { sessionEndpoint } from "@multicode/session-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { conversationAge } from "./agent-session.js";
import { conversationLines, exportRoom, serveRelay } from "./session-commands.js";

const validLimits = { host: "127.0.0.1", port: "0", maxRooms: "100", roomsPerIp: "5", maxParticipantsPerRoom: "32" };

describe("serveRelay", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    [{ maxRooms: "0" }, "Invalid room limit: 0"],
    [{ roomsPerIp: "1.5" }, "Invalid per-IP room limit: 1.5"],
    [{ maxParticipantsPerRoom: "1" }, "Invalid participant limit: 1"],
  ] as const)("rejects %o before binding a port", async (limits, error) => {
    const listen = vi.spyOn(RelayServer.prototype, "listen").mockRejectedValue(new Error("listen reached"));
    await expect(serveRelay({ ...validLimits, ...limits, trustProxy: "1" })).rejects.toThrow(error);
    expect(listen).not.toHaveBeenCalled();
  });

  it("rejects an invalid --trust-proxy without binding a port", async () => {
    const listen = vi.spyOn(RelayServer.prototype, "listen");
    await expect(serveRelay({ ...validLimits, trustProxy: "bogus" })).rejects.toThrow('Invalid MULTICODE_TRUST_PROXY "bogus"');
    expect(listen).not.toHaveBeenCalled();
  });

  it("rejects an invalid MULTICODE_TRUST_PROXY without binding a port", async () => {
    vi.stubEnv("MULTICODE_TRUST_PROXY", "11");
    const listen = vi.spyOn(RelayServer.prototype, "listen");
    await expect(serveRelay(validLimits)).rejects.toThrow('Invalid MULTICODE_TRUST_PROXY "11"');
    expect(listen).not.toHaveBeenCalled();
  });

  it("prefers the flag over the environment", async () => {
    vi.stubEnv("MULTICODE_TRUST_PROXY", "bogus");
    const listen = vi.spyOn(RelayServer.prototype, "listen").mockRejectedValue(new Error("listen reached"));
    await expect(serveRelay({ ...validLimits, trustProxy: "cloudflare" })).rejects.toThrow("listen reached");
    expect(listen).toHaveBeenCalledOnce();
  });
});

describe("exportRoom", () => {
  const git = async (cwd: string, ...args: string[]) => (await promisify(execFile)("git", args, { cwd, encoding: "latin1" })).stdout.trim();
  let root = "";
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  /** A room on a repository with one commit, and the files it changed since: one committed, one not, one new, one private. */
  async function room() {
    root = await mkdtemp(path.join(tmpdir(), "multicode-export-"));
    // The room's marker is under ~/.multicode: a temporary home, never the real one. os.homedir() reads USERPROFILE on Windows and HOME elsewhere.
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const work = path.join(root, "work");
    await mkdir(work);
    await git(work, "init", "-q", "-b", "main");
    for (const [key, value] of [["user.name", "Ada"], ["user.email", "ada@example.com"], ["core.autocrlf", "false"]] as const) await git(work, "config", key, value);
    await writeFile(path.join(work, "old.txt"), Buffer.from("caf\u00e9\nline 2\n", "latin1"));
    await writeFile(path.join(work, "logo.bin"), Buffer.from([0, 1, 2, 255]));
    await git(work, "add", "-A");
    await git(work, "commit", "-qm", "Initial");
    const base = await git(work, "rev-parse", "HEAD");
    await writeFile(path.join(work, "logo.bin"), Buffer.from([0, 9, 255, 254]));
    await git(work, "commit", "-qam", "New logo");
    await writeFile(path.join(work, "old.txt"), Buffer.from("caf\u00e9\nna\u00efve\n", "latin1"));
    await writeFile(path.join(work, "new.txt"), "日本\n");
    await writeFile(path.join(work, ".env"), "SECRET=1\n");
    const { directory } = sessionEndpoint("ABCDE-23456");
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, ".multicode-session.json"), JSON.stringify({ version: 4, repositoryRoot: work, workspacePath: work, baseCommit: base }));
    return { work, base };
  }

  it("writes a patch that gives the room's files back byte for byte, whatever the host's git config does to diffs", async () => {
    const { work, base } = await room();
    for (const [key, value] of [["color.ui", "always"], ["diff.noprefix", "true"]] as const) await git(work, "config", key, value);
    const output = path.join(root, "room.patch");
    await exportRoom("ABCDE-23456", { format: "patch", output });

    const clone = path.join(root, "clone");
    await git(root, "-c", "core.autocrlf=false", "clone", "-q", "-c", "core.autocrlf=false", work, clone);
    await git(clone, "checkout", "-q", base);
    await git(clone, "apply", output);
    for (const file of ["old.txt", "logo.bin", "new.txt"]) expect(await readFile(path.join(clone, file))).toEqual(await readFile(path.join(work, file)));
    await expect(readFile(path.join(clone, ".env"))).rejects.toThrow();
    expect(vi.mocked(console.error).mock.calls).toEqual([[expect.stringContaining("Left out a file that may hold secrets: .env")]]);
  });

  it("takes the room code with or without its dash, and says when the room isn't on this computer", async () => {
    const { work } = await room();
    await exportRoom("abcde23456", { format: "commit" });
    // What a script reads is the commit alone.
    expect(vi.mocked(console.log).mock.calls).toEqual([[expect.stringMatching(/^[0-9a-f]{40}$/)]]);
    expect(await git(work, "cat-file", "-t", vi.mocked(console.log).mock.calls[0]?.[0] as string)).toBe("commit");
    await expect(exportRoom("K7MNP-4XQ2R", { format: "commit" })).rejects.toThrow("No room K7MNP-4XQ2R is hosted on this computer. Check the room code.");
  });

  it("replaces a patch from before, but never writes one through a link the agent left in its place", async () => {
    const { work } = await room();
    vi.spyOn(process, "cwd").mockReturnValue(work);
    const target = path.join(work, "multicode-abcde23456.patch");
    await writeFile(target, "an older patch\n");
    await exportRoom("ABCDE-23456", { format: "patch" });
    expect(await readFile(target, "latin1")).toMatch(/^diff --git /);
    expect((await readdir(work)).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    const profile = path.join(root, "profile");
    await writeFile(profile, "mine\n");
    await rm(target);
    await symlink(profile, target);
    await expect(exportRoom("ABCDE-23456", { format: "patch" })).rejects.toThrow(/is a link, so the patch was not written/);
    await expect(exportRoom("ABCDE-23456", { format: "patch", output: target })).rejects.toThrow(/is a link/);
    expect(await readFile(profile, "utf8")).toBe("mine\n");
    // Outside the checkout the host chose it: /dev/stdout is a link too.
    const chosen = path.join(root, "chosen");
    await symlink(profile, chosen);
    await exportRoom("ABCDE-23456", { format: "patch", output: chosen });
    expect(await readFile(profile, "latin1")).toMatch(/^diff --git /);
  });

  it("makes a branch holding the room's files on the commit it started from", async () => {
    const { work, base } = await room();
    await exportRoom("ABCDE-23456", { format: "branch", branch: "from-room" });
    expect(await git(work, "rev-parse", "from-room^")).toBe(base);
    expect((await git(work, "ls-tree", "-r", "--name-only", "from-room")).split("\n")).toEqual(["logo.bin", "new.txt", "old.txt"]);
    expect(await git(work, "branch", "--show-current")).toBe("main");
  });
});

describe("conversationLines", () => {
  const now = Date.UTC(2026, 11, 17, 12);
  const plain = (lines: string[]) => lines.map((line) => line.replace(/\u001b\[[0-9;]*m/g, ""));

  it("lists each conversation with its agent, age, title and ID, then how to continue one", () => {
    const lines = plain(conversationLines([
      { provider: "claude", sessionId: "00000000-0000-4000-8000-000000000001", updatedAt: now - 90 * 60_000, title: "Fix the parser", claudeSandbox: { allowedDomains: [] } },
      { provider: "codex", sessionId: "thr_codex_thread", updatedAt: 0 },
    ], now));
    expect(lines).toEqual([
      "Claude 2 h ago       Fix the parser · sandboxed\n       00000000-0000-4000-8000-000000000001",
      "Codex  some time ago (no prompt yet)\n       thr_codex_thread",
      "",
      "Continue one in a new room with `multicode host --agent <agent> --resume-conversation <id>`.",
    ]);
    expect(plain(conversationLines([], now))).toEqual(["This workspace hasn't hosted an agent conversation yet."]);
  });

  it("says how long ago", () => {
    expect(conversationAge(now - 20_000, now)).toBe("just now");
    expect(conversationAge(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(conversationAge(now - 3 * 86_400_000, now)).toBe("3 d ago");
    expect(conversationAge(now - 60 * 86_400_000, now)).toBe("2026-10-18");
  });
});
