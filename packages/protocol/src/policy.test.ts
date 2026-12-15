import { describe, expect, it } from "vitest";
import * as root from "./index.js";
import {
  type EgressPoint,
  egressPoints,
  isSensitiveReadPath,
  isSensitiveWorkspacePath,
  isWorkspaceControlPath,
  mayLeaveHost,
  normalizePolicySegment,
  protectedWorkspaceRule,
  protectedWorkspaceRules,
} from "./policy.js";

describe("normalizePolicySegment", () => {
  it.each([
    [".GIT", "linux", ".git"],
    [".g‌it", "darwin", ".git"],
    ["﻿.git", "darwin", ".git"],
    [".git.", "win32", ".git"],
    [".git .", "win32", ".git"],
    [".git::$INDEX_ALLOCATION", "win32", ".git"],
    [".git:stream", "win32", ".git"],
    ["GIT~1", "win32", ".git"],
    ["GIT~1", "linux", "git~1"],
    ["Café", "darwin", "café"],
  ])("%j on %s is %j", (segment, platform, expected) => {
    expect(normalizePolicySegment(segment, platform)).toBe(expected);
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
    "README.md",
  ])("does not protect %j", (file) => {
    expect(protectedWorkspaceRule(file, "linux")).toBeUndefined();
    expect(protectedWorkspaceRule(file, "win32")).toBeUndefined();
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
    expect(isWorkspaceControlPath(".git/config", "linux")).toBe(false);
    expect(isWorkspaceControlPath(".multicode/x", "linux")).toBe(false);
    expect(isWorkspaceControlPath(".vscode/.git/x", "linux")).toBe(true);
    expect(isWorkspaceControlPath("src/a.ts", "linux")).toBe(false);
  });
});

describe("sensitive reads", () => {
  it.each([".env", "a/.env.local", "keys/id_rsa", ".git/config", ".GIT/config", "sub/.git/credentials", ".git/credentials"])("asks to read %j", (file) => {
    expect(isSensitiveReadPath(file, "linux")).toBe(true);
  });

  it.each([".env.example", ".git/HEAD", ".git/hooks/config", "config", "src/config.ts"])("reads %j freely", (file) => {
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
  ])("blocks credential-like path %s", (file) => {
    expect(isSensitiveWorkspacePath(file)).toBe(true);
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
