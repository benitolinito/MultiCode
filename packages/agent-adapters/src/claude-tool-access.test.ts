import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { planFileTarget } from "./claude-tool-access.js";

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
