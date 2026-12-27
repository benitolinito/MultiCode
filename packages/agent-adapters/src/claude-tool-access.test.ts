import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { planFileTarget, strictestVerdict } from "./claude-tool-access.js";
import { claudeApprovalRequest } from "./claude-normalize.js";
import { AgentPolicy } from "./policy.js";

describe("planFileTarget", () => {
  let root = "";
  let plans = "";
  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-plan-file-")));
    plans = path.join(root, "config", "plans");
    await mkdir(plans, { recursive: true });
    await mkdir(path.join(root, "elsewhere"));
    await writeFile(path.join(root, "elsewhere", "notes.md"), "elsewhere\n");
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  it("takes a .md file directly in the plans folder, for each file tool, whether or not it exists yet", async () => {
    const file = path.join(plans, "calm-yawning-bonbon.md");
    for (const toolName of ["Write", "Edit", "MultiEdit", "Read"]) {
      expect(await planFileTarget(toolName, { file_path: file, content: "# Plan\n" }, plans)).toBe(file);
    }
  });

  it("follows a plans folder reached through a link", async () => {
    const linked = path.join(root, "linked-config");
    await symlink(path.join(root, "config"), linked);
    expect(await planFileTarget("Write", { file_path: path.join(linked, "plans", "a.md") }, path.join(linked, "plans"))).toBe(path.join(plans, "a.md"));
  });

  it("refuses anything else", async () => {
    const link = path.join(plans, "link-out.md");
    await symlink(path.join(root, "elsewhere", "notes.md"), link);
    const cases: Array<[string, Record<string, unknown>]> = [
      ["Write", { file_path: "plans/relative.md" }],
      ["Write", { file_path: path.join(plans, "nested", "deep.md") }],
      ["Write", { file_path: path.join(plans, "notes.txt") }],
      ["Write", { file_path: path.join(plans, ".hidden.md") }],
      ["Write", { file_path: path.join(plans, "..", "settings.md") }],
      ["Write", { file_path: path.join(root, "elsewhere", "notes.md") }],
      // A link in the folder that leads out of it.
      ["Write", { file_path: link }],
      ["Bash", { command: `cat ${path.join(plans, "a.md")}` }],
      ["Glob", { path: plans, pattern: "*.md" }],
      ["NotebookEdit", { notebook_path: path.join(plans, "a.md") }],
      ["Write", {}],
    ];
    for (const [toolName, input] of cases) {
      expect(await planFileTarget(toolName, input as never, plans), `${toolName} ${JSON.stringify(input)}`).toBeUndefined();
    }
  });
});

describe.runIf(process.platform === "win32")("A path as Git Bash writes it", () => {
  const gitBash = (file: string) => `/${file[0]!.toLowerCase()}${file.slice(2).replaceAll("\\", "/")}`;

  it("is judged and shown as the file Claude Code's tools open", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-git-bash-")));
    try {
      const workspace = path.join(root, "work");
      await mkdir(path.join(workspace, "src"), { recursive: true });
      const policy = await AgentPolicy.create({ workspace, home: path.join(root, "home"), environment: {} });
      const verdict = async (tool: string, input: Record<string, unknown>) => (await strictestVerdict(policy, tool, input as never))?.decision;
      const inside = gitBash(workspace);
      for (const [tool, input] of [
        ["Read", { file_path: `${inside}/src/a.ts` }], ["Write", { file_path: `${inside}/src/a.ts` }], ["Edit", { file_path: `${inside}/src/a.ts` }],
        ["Grep", { path: `${inside}/src`, glob: "a.ts" }], ["Glob", { path: inside, pattern: "*.ts" }], ["Glob", { pattern: `${inside}/src/*.ts` }],
      ] as const) expect(await verdict(tool, input), JSON.stringify([tool, input])).toBeUndefined();
      expect(await verdict("Write", { file_path: `${inside}/.git/config` })).toBe("ask");
      expect(await verdict("Read", { file_path: `${inside}/.env` })).toBe("ask");
      expect(await verdict("Grep", { path: inside, glob: ".env" })).toBe("ask");
      expect(await verdict("Read", { file_path: `${gitBash(root)}/other.txt` })).toBe("deny");
      // Another tool may not read such a path so.
      expect(await verdict("mcp__files__write", { path: `${inside}/src/a.ts` })).toBe("deny");
      expect(claudeApprovalRequest(workspace, "Write", { file_path: `${inside}/src/a.ts`, content: "" }, { runsIn: workspace }, false)).toMatchObject({ files: [{ path: "src/a.ts" }] });
      // In a workspace that has a folder named after the drive, the path still leads out of it.
      const drive = path.parse(root).root;
      const other = drive[0]!.toLowerCase() === "q" ? "r" : "q";
      const wide = await AgentPolicy.create({ workspace: drive, home: path.join(root, "home"), environment: {} });
      expect((await strictestVerdict(wide, "Read", { file_path: `/${other}/notes.txt` }))?.decision).toBe("deny");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
