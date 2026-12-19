import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { maxProjectCommands } from "@multicode/protocol";
import { commandInvocation, expandProjectCommand, parseCommandFile, parseProjectCommandName, parseProjectCommandNames, projectCommandDefinition, readProjectCommands, splitCommandArguments, type ProjectCommandDefinition } from "./project-commands.js";

const workspace = async (files: Record<string, string>): Promise<string> => {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-project-commands-")));
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(cwd, name)), { recursive: true });
    await writeFile(path.join(cwd, name), text);
  }
  return cwd;
};

const command = (body: string, extra: Partial<ProjectCommandDefinition> = {}): ProjectCommandDefinition => ({ name: "fix", kind: "command", source: ".claude/commands/fix.md", argumentNames: [], body, ...extra });
const context = { sessionId: "session-1", projectDir: "/work" };
/** The expansion's text after MultiCode's header. */
const expandedBody = (text: string): string => text.slice(text.indexOf("\n\n") + 2);

describe("project command names", () => {
  it("takes plain names, with or without the /, and refuses the rest", () => {
    expect(parseProjectCommandName(" review ")).toBe("review");
    expect(parseProjectCommandName("/fix-issue_2")).toBe("fix-issue_2");
    for (const bad of ["", "../secret", "a b", "-x", "frontend:component", "x".repeat(65), "a.md"]) expect(() => parseProjectCommandName(bad), bad).toThrow(/isn't a command name/);
  });

  it("refuses MultiCode's own room commands, which clients run themselves", () => {
    for (const reserved of ["compact", "/stop", "Undo", "help", "quit", "approve"]) expect(() => parseProjectCommandName(reserved), reserved).toThrow(/one of MultiCode's own room commands/);
  });

  it("drops repeats and caps how many a room runs", () => {
    expect(parseProjectCommandNames(["review", "/review", "fix"])).toEqual(["review", "fix"]);
    expect(() => parseProjectCommandNames(Array.from({ length: maxProjectCommands + 1 }, (_, index) => `c${index}`))).toThrow(`at most ${maxProjectCommands}`);
  });
});

describe("readProjectCommands", () => {
  it("reads a command, and a skill over a command of the same name", async () => {
    const cwd = await workspace({
      ".claude/commands/review.md": "---\ndescription: \"Review a change\"\nargument-hint: [file]\n---\nReview $ARGUMENTS.\n",
      ".claude/commands/release.md": "Old release command.\n",
      ".claude/skills/release/SKILL.md": "---\nname: release\ndescription: >\n  Cut a\n  release\narguments:\n  - version\n---\n# Release\nShip $version.\n",
    });
    const [review, release] = await readProjectCommands(["review", "release"], cwd);
    expect(review).toEqual({ name: "review", kind: "command", source: ".claude/commands/review.md", description: "Review a change", argumentHint: "[file]", argumentNames: [], body: "Review $ARGUMENTS.\n" });
    expect(release).toMatchObject({ kind: "skill", source: ".claude/skills/release/SKILL.md", directory: path.join(cwd, ".claude", "skills", "release"), description: "Cut a release", argumentNames: ["version"], body: "# Release\nShip $version.\n" });
  });

  it("says which commands the workspace has when a name isn't there", async () => {
    const cwd = await workspace({ ".claude/commands/review.md": "x", ".claude/skills/release/SKILL.md": "y", ".claude/commands/stop.md": "z" });
    await expect(readProjectCommands(["revue"], cwd)).rejects.toThrow("This workspace has no command or skill named /revue (in .claude/commands/<name>.md or .claude/skills/<name>/SKILL.md). It has /release, /review.");
    await expect(readProjectCommands(["review"], await workspace({}))).rejects.toThrow(/It has none\./);
  });

  it("leaves out, with the reason, what it can't use when the list is optional", async () => {
    const cwd = await workspace({ ".claude/commands/review.md": "x", ".claude/skills/internal/SKILL.md": "---\nuser-invocable: false\n---\nx" });
    const skipped: Array<[string, string]> = [];
    const commands = await readProjectCommands(["review", "internal", "absent"], cwd, { onSkipped: (name, why) => skipped.push([name, why]) });
    expect(commands.map((command) => command.name)).toEqual(["review"]);
    expect(skipped).toEqual([["internal", expect.stringMatching(/user-invocable: false/)], ["absent", "This workspace has no command or skill named /absent"]]);
  });

  it.runIf(process.platform === "darwin")("says a name differs from the file's only in capital letters, on a case-insensitive disk", async () => {
    const cwd = await workspace({ ".claude/commands/Review.md": "x" });
    await expect(readProjectCommands(["review"], cwd)).rejects.toThrow(/spelled with different capital letters on disk \(commands\/Review\.md\); command names are case-sensitive/);
  });

  it("refuses a command that says people can't run it", async () => {
    const cwd = await workspace({ ".claude/skills/internal/SKILL.md": "---\nuser-invocable: no\n---\nx" });
    await expect(readProjectCommands(["internal"], cwd)).rejects.toThrow(/user-invocable: false/);
  });

  it.skipIf(process.platform === "win32")("reads only the workspace's own file: no link to a host file, and no linked .claude folder", async () => {
    const outside = await workspace({ "id_ed25519": "PRIVATE KEY" });
    const linkedFile = await workspace({});
    await mkdir(path.join(linkedFile, ".claude", "commands"), { recursive: true });
    await symlink(path.join(outside, "id_ed25519"), path.join(linkedFile, ".claude", "commands", "key.md"));
    await expect(readProjectCommands(["key"], linkedFile)).rejects.toThrow(".claude/commands/key.md is, or is inside, a link");
    const linkedFolder = await workspace({ "elsewhere/commands/key.md": "Hello" });
    await symlink(path.join(linkedFolder, "elsewhere"), path.join(linkedFolder, ".claude"));
    await expect(readProjectCommands(["key"], linkedFolder)).rejects.toThrow(/is, or is inside, a link/);
  });

  it.skipIf(process.platform === "win32")("refuses a FIFO without waiting on it, and files too large or not text", async () => {
    const cwd = await workspace({ ".claude/commands/big.md": "x".repeat(64 * 1024 + 1), ".claude/commands/binary.md": "a\0b" });
    execFileSync("mkfifo", [path.join(cwd, ".claude", "commands", "pipe.md")]);
    await expect(readProjectCommands(["pipe"], cwd)).rejects.toThrow("isn't a regular file");
    await expect(readProjectCommands(["big"], cwd)).rejects.toThrow("larger than 64 KB");
    await expect(readProjectCommands(["binary"], cwd)).rejects.toThrow("isn't a text file");
  });
});

describe("parseCommandFile", () => {
  it("reads simple frontmatter, lists and folded text, and keeps the body as written", () => {
    expect(parseCommandFile("---\r\ndescription: 'Fix it'\r\narguments: [issue, branch]\r\nhooks:\r\n  PreToolUse: x\r\n---\r\nBody\r\n")).toEqual({ fields: { description: "Fix it", arguments: ["issue", "branch"], hooks: "PreToolUse: x" }, body: "Body\n" });
    expect(parseCommandFile("No frontmatter\n---\n")).toEqual({ fields: {}, body: "No frontmatter\n---\n" });
  });

  it("describes a command by its first line when it has no description", () => {
    expect(projectCommandDefinition("fix", "command", ".claude/commands/fix.md", "\n## Fix the bug\nThen test.").description).toBe("Fix the bug");
  });
});

describe("expandProjectCommand", () => {
  it("substitutes the arguments as Claude Code does, in one pass", () => {
    const text = expandProjectCommand(command("All: $ARGUMENTS. First: $0, second: $ARGUMENTS[1], fourth: $3. Price: \\$1.00. Session ${CLAUDE_SESSION_ID} in ${CLAUDE_PROJECT_DIR}."), "\"two words\" $ARGUMENTS", context);
    expect(expandedBody(text)).toBe("All: \"two words\" $ARGUMENTS. First: two words, second: $ARGUMENTS, fourth: $3. Price: $1.00. Session session-1 in /work.");
  });

  it("names arguments the frontmatter declares, and leaves other $words alone", () => {
    expect(expandedBody(expandProjectCommand(command("Fix $issue on $branch, not $HOME.", { argumentNames: ["issue", "branch"] }), "42", context))).toBe("Fix 42 on , not $HOME.");
  });

  it("appends the arguments when nothing in the text takes them", () => {
    expect(expandedBody(expandProjectCommand(command("Fix the build.\n\n"), "quickly please", context))).toBe("Fix the build.\n\nARGUMENTS: quickly please");
    expect(expandedBody(expandProjectCommand(command("Fix $5."), "one", context))).toBe("Fix $5.\n\nARGUMENTS: one");
    expect(expandedBody(expandProjectCommand(command("Fix the build."), "  ", context))).toBe("Fix the build.");
  });

  it("starts with MultiCode's own header, never a /, and says how to run shell lines", () => {
    const text = expandProjectCommand(command("Status:\n!`git status`\n```!\nnpm test\n```", { kind: "skill", name: "check", source: ".claude/skills/check/SKILL.md", directory: "/work/.claude/skills/check" }), "", context);
    expect(text.split("\n").slice(0, 3)).toEqual([
      "MultiCode ran the project's /check skill for this prompt.",
      "Its instructions, from .claude/skills/check/SKILL.md in the workspace (base directory for this skill: /work/.claude/skills/check):",
      "(It has shell commands written as !`command` or in a ```! block, whose output Claude Code would put in their place. MultiCode doesn't run them on its own: run each one with your shell tool, which asks the room, and use its output there.)",
    ]);
    expect(expandProjectCommand(command("KEY=!`cmd` stays"), "", context)).not.toContain("shell commands written");
  });

  it("splits arguments as a shell would", () => {
    expect(splitCommandArguments(` a  "b c" 'd "e"' f\\ g "" `)).toEqual(["a", "b c", "d \"e\"", "f g", ""]);
  });
});

describe("commandInvocation", () => {
  const commands = [command("x", { name: "review" }), command("y", { name: "fix" })];

  it("runs an allowed command with what follows as its arguments", () => {
    expect(commandInvocation("/review  src/a.ts\nand b.ts ", commands)).toMatchObject({ kind: "run", command: { name: "review" }, args: "src/a.ts\nand b.ts" });
    expect(commandInvocation(" /fix", commands)).toMatchObject({ kind: "run", command: { name: "fix" }, args: "" });
  });

  it("leaves text and paths alone, and keeps /compact on its own", () => {
    for (const text of ["Review /review", "/usr/bin/env is gone", "/", "@/review"]) expect(commandInvocation(text, commands), text).toEqual({ kind: "text" });
    expect(commandInvocation("/compact\n", commands)).toEqual({ kind: "compact" });
    expect(commandInvocation("/compact now", commands)).toMatchObject({ kind: "refused", reason: expect.stringMatching(/takes nothing after it/) });
  });

  it("refuses any other command, saying what the room can run", () => {
    expect(commandInvocation("/model haiku", commands)).toEqual({ kind: "refused", reason: "/model isn't a command this room can run. The host lets it run /review, /fix, and /compact. To send text that starts with /, begin the prompt with something else." });
    expect(commandInvocation("/Review", commands)).toMatchObject({ kind: "refused" });
    expect(commandInvocation("/review", [])).toEqual({ kind: "refused", reason: expect.stringMatching(/The host hasn't allowed any of the project's commands/) });
  });
});
