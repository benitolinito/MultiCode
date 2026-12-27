import { describe, expect, it } from "vitest";
import * as root from "./index.js";
import {
  type EgressPoint,
  egressPoints,
  foldPolicyCase,
  isSensitiveReadPath,
  isSensitiveWorkspacePath,
  isWorkspaceControlPath,
  mayLeaveHost,
  normalizePolicySegment,
  protectedWorkspaceRule,
  protectedWorkspaceRules,
  sensitiveSearchGlobs,
} from "./policy.js";

describe("normalizePolicySegment", () => {
  it.each([
    [".GIT", "linux", ".git"],
    ["GIT~2", "win32", ".git"],
    ["VSCODE~1", "win32", ".vscode"],
    ["VSCODE~1", "linux", "vscode~1"],
    ["CLAUDE~3", "win32", ".claude"],
    ["CLAUDE~1.MD", "win32", "claude.md"],
    ["AGENTS~1.MD", "win32", "agents.md"],
    ["WORKFL~1", "win32", "workflows"],
    ["GITATT~1", "win32", ".gitattributes"],
    ["MCP~1.JSO", "win32", ".mcp.json"],
    ["WOA1B2~1", "win32", "workflows"],
    ["ENV~1", "win32", ".env"],
    ["ENV~1.LOC", "win32", ".env.loc"],
    ["ID_ED2~1", "win32", "id_ed25519"],
    ["PROGRA~1", "win32", "progra~1"],
    ["notes~1.txt", "win32", "notes~1.txt"],
    [".g‌it", "darwin", ".git"],
    ["﻿.git", "darwin", ".git"],
    [".git.", "win32", ".git"],
    [".git .", "win32", ".git"],
    [".git::$INDEX_ALLOCATION", "win32", ".git"],
    [".git:stream", "win32", ".git"],
    ["GIT~1", "win32", ".git"],
    ["GIT~1", "linux", "git~1"],
    ["Café", "darwin", "café"],
    [".vſcode", "darwin", ".vscode"],
    [".ıdea", "win32", ".idea"],
    ["K", "linux", "k"],
    ["Straẞe", "darwin", "strasse"],
    [".ｖｓｃｏｄｅ", "darwin", ".vscode"],
  ])("%j on %s is %j", (segment, platform, expected) => {
    expect(normalizePolicySegment(segment, platform)).toBe(expected);
  });

  it("folds every character whose case mapping or compatibility form is ASCII letters to those letters", () => {
    const missed: string[] = [];
    for (let codePoint = 0x80; codePoint <= 0x10ffff; codePoint += 1) {
      if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue;
      const character = String.fromCodePoint(codePoint);
      for (const mapped of [character.toLowerCase(), character.toUpperCase(), character.normalize("NFKD")]) {
        if (/^[a-z]+$/i.test(mapped) && normalizePolicySegment(character, "darwin") !== mapped.toLowerCase()) missed.push(codePoint.toString(16));
      }
    }
    expect(missed).toEqual([]);
  });

  it("drops a long run of trailing dots and spaces, and reads one in the middle, at once", () => {
    const run = ". ".repeat(100_000);
    const started = performance.now();
    expect(normalizePolicySegment(`.git${run}`, "linux")).toBe(".git");
    expect(normalizePolicySegment(`${run}x`, "linux")).toBe(`${run}x`);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("folds case to a fixed point without adding path syntax", () => {
    for (const text of ["ẞ", "ſ", "İ", "Σ", "／", "‥"]) {
      expect(foldPolicyCase(foldPolicyCase(text)), text).toBe(foldPolicyCase(text));
      expect(foldPolicyCase(text), text).not.toMatch(/[\\/.:]/);
    }
  });
});

describe("protected workspace paths", () => {
  it.each([
    ".git",
    ".git/config",
    ".GIT/hooks/x",
    ".g‌it/config",
    ".gi‍t/hooks/pre-commit",
    "sub/.git/config",
    "sub/../.git/x",
    ".vscode/settings.json",
    "pkg/.vscode/tasks.json",
    ".idea/workspace.xml",
    ".husky/pre-commit",
    ".devcontainer/devcontainer.json",
    ".envrc",
    "a/.envrc",
    ".mcp.json",
    "pkg/.mcp.json",
    ".gitattributes",
    "pkg/.gitattributes",
    ".GitAttributes",
    ".lfsconfig",
    "vendor/.lfsconfig",
    ".claude/settings.json",
    ".codex/config.toml",
    ".agents/skills/x.md",
    ".multicode/x",
    ".github/workflows/ci.yml",
    ".GitHub/Workflows/ci.yml",
    "ça/.vscode/settings.json".normalize("NFD"),
    ".Vscode/settings.json".normalize("NFD"),
    ".vscode\\settings.json",
    // U+017F (long s), which case-insensitive volumes read as s, and dotless i, which the policy folds to i more broadly than APFS.
    ".v\u017fcode/tasks.json",
    ".hu\u017fky/pre-commit",
    ".mcp.j\u017fon",
    "pkg/.mcp.j\u017fon",
    ".agent\u017f/skills/x/SKILL.md",
    ".github/workflow\u017f/ci.yml",
    ".cursor/hooks.json",
    "pkg/.cursor/mcp.json",
    ".windsurf/hooks.json",
    "CLAUDE.md",
    "claude.md",
    "pkg/AGENTS.md",
    "AGENTS.override.md",
    "CLAUDE.local.md",
    ".g\u0131t/config",
    ".\u0131dea/workspace.xml",
    ".devcontainer.json",
    "project.code-workspace",
    "Project.Code-Workspace",
    ".yarnrc.yml",
    ".yarnrc",
    ".pre-commit-config.yaml",
    "lefthook.yml",
    ".lefthook.toml",
    "lefthook-local.yaml",
    ".config/lefthook.jsonc",
    ".github/actions/setup/action.yml",
    ".gitlab-ci.yml",
    ".circleci/config.yml",
    "azure-pipelines.yml",
    "bitbucket-pipelines.yml",
    "Jenkinsfile",
  ])("protects %j", (file) => {
    expect(protectedWorkspaceRule(file, "linux")).toBeDefined();
    expect(protectedWorkspaceRule(file, "darwin")).toBeDefined();
    expect(protectedWorkspaceRule(file, "win32")).toBeDefined();
  });

  it.each([
    ".git./config",
    "GIT~1/config",
    ".git::$INDEX_ALLOCATION/config",
    ".vscode./settings.json",
    "VSCODE~1/tasks.json",
    "CLAUDE~1/settings.json",
    "GITHUB~1/WORKFL~1/ci.yml",
    "CLAUDE.md::$DATA",
  ])("protects the win32 alias %j", (file) => {
    expect(protectedWorkspaceRule(file, "win32")).toBeDefined();
  });

  it.each([
    ".github/ISSUE_TEMPLATE/x",
    "pkg/.github/workflows/ci.yml",
    ".gitignore",
    ".gitattributes.bak",
    ".gitmodules",
    "src/git/x",
    "src/.gitkeep",
    "docs/vscode.md",
    "docs/claude.md.txt",
    "src/cursor/index.ts",
    "README.md",
    "package.json",
    "src/lefthook-config.ts",
    "docs/lefthook.md",
    "src/lefthook.ts",
    "lefthook.lock",
    "docs/code-workspace.md",
    "pkg/.github/actions/x/action.yml",
    ".github/dependabot.yml",
    // Accents are not case: no filesystem reads \u015b as s.
    ".v\u015bcode/tasks.json",
  ])("does not protect %j", (file) => {
    expect(protectedWorkspaceRule(file, "linux")).toBeUndefined();
    expect(protectedWorkspaceRule(file, "win32")).toBeUndefined();
  });

  it("matches every protected name as its rule writes it", () => {
    for (const rule of protectedWorkspaceRules) {
      expect(rule.pattern.split(" (")[0]!.split(", ").map((name) => name.replace(/\/$/, ""))).toEqual(rule.names);
      for (const name of rule.names) expect(rule.matches(name.replace("*", "x").split("/").map((part) => normalizePolicySegment(part, "darwin"))), name).toBe(true);
    }
  });

  it("gives every rule a reason", () => {
    for (const rule of protectedWorkspaceRules) expect(rule.why.length).toBeGreaterThan(10);
    expect(protectedWorkspaceRule(".husky/pre-commit", "linux")?.id).toBe("git-hooks");
    expect(protectedWorkspaceRule("pkg/.gitattributes", "linux")?.id).toBe("git-attributes");
  });

  it("separates workspace control files from git and MultiCode data", () => {
    expect(isWorkspaceControlPath(".vscode/settings.json", "linux")).toBe(true);
    expect(isWorkspaceControlPath(".github/workflows/ci.yml", "linux")).toBe(true);
    expect(isWorkspaceControlPath(".envrc", "linux")).toBe(true);
    expect(isWorkspaceControlPath(".lfsconfig", "linux")).toBe(true);
    expect(isWorkspaceControlPath(".devcontainer.json", "linux")).toBe(true);
    expect(isWorkspaceControlPath(".git/config", "linux")).toBe(false);
    expect(isWorkspaceControlPath(".multicode/x", "linux")).toBe(false);
    expect(isWorkspaceControlPath(".vscode/.git/x", "linux")).toBe(true);
    expect(isWorkspaceControlPath("src/a.ts", "linux")).toBe(false);
    // Only text: a changed one is no reason to warn that something may run.
    expect(isWorkspaceControlPath("CLAUDE.md", "linux")).toBe(false);
    expect(isWorkspaceControlPath(".cursor/CLAUDE.md", "linux")).toBe(true);
    expect(isWorkspaceControlPath(".v\u017fcode/tasks.json", "darwin")).toBe(true);
    expect(isWorkspaceControlPath(".mcp.j\u017fon", "darwin")).toBe(true);
  });
});

describe("sensitive reads", () => {
  it.each([".env", "a/.env.local", "keys/id_rsa", "keys/id_r\u017fa", ".git/config", ".GIT/config", "sub/.git/credentials", ".git/credentials",
    ".git/config.worktree", ".git/modules/lib/config", ".git/worktrees/side/config.worktree", ".npmrc", "pkg/.envrc", ".netrc", "_netrc", ".git-credentials", ".pypirc", ".NPMRC",
    "prod.env", "deploy/Prod.ENV", ".env~", ".dev.vars", ".dev.vars.staging", ".yarnrc.yml", "infra/prod.tfvars", "infra/prod.auto.tfvars.json", "terraform.tfstate", "terraform.tfstate.backup",
    "keys/id_ed25519_sk", "keys/id_ecdsa_sk", ".aws/credentials", "docker/.docker/config.json", ".cargo/credentials.toml", ".cargo/credentials", ".kube/config", ".KUBE/Config"])("asks to read %j", (file) => {
    expect(isSensitiveReadPath(file, "linux")).toBe(true);
  });

  it.each([".env.example", ".git/HEAD", ".git/hooks/config", ".git/refs/heads/config", ".npmrc.md", "config", "src/config.ts",
    ".dev.vars.example", "example.env", "variables.tf", "infra/prod.tfvars.example", ".aws/config", "docker/config.json", ".cargo/config.toml", "kube/config", "src/env.ts"])("reads %j freely", (file) => {
    expect(isSensitiveReadPath(file, "linux")).toBe(false);
  });
});

describe("sensitive workspace paths", () => {
  it.each([
    ".env.example",
    "deploy/.env.sample",
    "config/.env.template",
    "CONFIG/.ENV.EXAMPLE",
    "src/config.ts",
    // Accents are not case: no filesystem reads \u015b as s.
    "keys/id_r\u015ba",
  ])("allows shareable template %s", (file) => {
    expect(isSensitiveWorkspacePath(file)).toBe(false);
  });

  it.each([
    ".env",
    "deploy/.env.local",
    "deploy/.env.production",
    "deploy/.env.example.local",
    "keys/id_rsa",
    "keys/id_ed25519",
    "certificates/server.pem",
    "certificates/server.key",
    "certificates/client.p12",
    "certificates/client.pfx",
    // Spellings a case-insensitive volume opens as a credential file.
    "keys/id_r\u017fa",
    "keys/id_ecd\u017fa",
    "keys/ID_RSA",
    "keys/ID_R\u017fA",
    "deploy/.ENV",
    "deploy/.ENV.LOCAL",
    "deploy/.\uff25\uff4e\uff56",
    "certificates/server.\uff50\uff45\uff4d",
    "deploy/.e\u200cnv",
    // Spellings Windows opens as the file.
    ".env::$DATA",
    "keys/id_rsa::$DATA",
    "certificates/server.key::$DATA",
    ".env. ",
    // Folding never turns a sensitive name into a template.
    ".env.\uff45xample",
    ".env.exampl\u00ade",
  ])("blocks credential-like path %s", (file) => {
    expect(isSensitiveWorkspacePath(file)).toBe(true);
  });
});

describe("sensitiveSearchGlobs", () => {
  it("covers every name a read of it would ask about, in any case", () => {
    const patterns = sensitiveSearchGlobs.map((glob) => new RegExp(`^${glob.replace("**/", "(?:.*/)?").replace(/\./g, "\\.").replace(/\*(?=[^/)]*$)/g, "[^/]*").replace("(?:\\.*/)", "(?:.*/)")}$`));
    const excluded = (file: string) => patterns.some((pattern) => pattern.test(file));
    for (const file of [".env", "a/.env.staging", "SERVER.KEY", "keys/prod.PEM", "id_rsa", "a/.npmrc", ".envrc", "_netrc", ".git", "infra/prod.tfvars", ".dev.vars", ".kube/config", "a/.docker/config.json"]) expect(excluded(file), file).toBe(true);
    for (const file of ["src/a.ts", ".gitignore", "environment.ts", "docs/keys.md", "pem"]) expect(excluded(file), file).toBe(false);
  });
});

describe("mayLeaveHost", () => {
  const consent = { sharedSensitive: new Set([".env"]) };
  const none = { sharedSensitive: new Set<string>() };
  const expected: Record<EgressPoint, { consented: boolean; unconsented: boolean; git: boolean; plain: boolean }> = {
    checkpoint: { consented: true, unconsented: false, git: false, plain: true },
    preview: { consented: true, unconsented: false, git: false, plain: true },
    mention: { consented: false, unconsented: false, git: false, plain: true },
    "pull-request": { consented: false, unconsented: false, git: false, plain: true },
    "workspace-action": { consented: false, unconsented: false, git: false, plain: true },
  };

  it.each(egressPoints)("applies the egress rule at %s", (point) => {
    expect(mayLeaveHost(point, ".env", consent, "linux")).toBe(expected[point].consented);
    expect(mayLeaveHost(point, ".env", none, "linux")).toBe(expected[point].unconsented);
    expect(mayLeaveHost(point, ".git/config", { sharedSensitive: new Set([".git/config"]) }, "linux")).toBe(expected[point].git);
    expect(mayLeaveHost(point, ".GIT/hooks/pre-push", consent, "linux")).toBe(false);
    expect(mayLeaveHost(point, "src/a.ts", none, "linux")).toBe(expected[point].plain);
  });

  it("keeps what a room does to a tool's credential file here, and lets a room start with a tracked one", () => {
    for (const file of [".npmrc", ".yarnrc.yml", "prod.env", "prod.tfvars", ".dev.vars", ".kube/config"]) expect(isSensitiveWorkspacePath(file), file).toBe(false);
    for (const point of ["checkpoint", "preview", "pull-request"] as const) expect(mayLeaveHost(point, "pkg/.npmrc", none, "linux"), point).toBe(false);
    // AgentPolicy decides these two, by whether the file is only the committed one.
    expect(mayLeaveHost("mention", ".npmrc", none, "linux")).toBe(true);
  });

  it("never lets a consented .env into a pull request", () => {
    expect(mayLeaveHost("pull-request", ".env", consent, "linux")).toBe(false);
  });
});

describe("exports", () => {
  it("keeps isSensitiveWorkspacePath on the package root", () => {
    expect(root.isSensitiveWorkspacePath).toBe(isSensitiveWorkspacePath);
    expect(root.mayLeaveHost).toBe(mayLeaveHost);
  });
});
