import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { resolveAgentMode } from "./agent.js";
import { hostOptions } from "./host-options.js";

/** The options `multicode host` would get from `args`. */
function parse(args: string[]): Record<string, unknown> {
  let parsed: Record<string, unknown> = {};
  const command = hostOptions(new Command("host").exitOverride().configureOutput({ writeErr: () => undefined }))
    .action((options: Record<string, unknown>) => { parsed = options; });
  command.parse(args, { from: "user" });
  return parsed;
}

describe("hostOptions: the Claude sandbox flags", () => {
  it("leaves claudeSandbox undefined when neither --claude-sandbox nor --no-claude-sandbox is given, so a resumed room keeps its own", () => {
    const options = parse(["--agent", "claude"]);
    expect(options.claudeSandbox).toBeUndefined();
    expect("claudeSandbox" in options).toBe(false);
    expect(options.claudeSandboxAllowDomain).toBeUndefined();
  });

  it("reads --claude-sandbox as true and --no-claude-sandbox as false", () => {
    expect(parse(["--claude-sandbox"]).claudeSandbox).toBe(true);
    expect(parse(["--no-claude-sandbox"]).claudeSandbox).toBe(false);
    expect(parse(["--claude-sandbox", "--claude-sandbox-allow-domain", "Registry.npmjs.org"])).toMatchObject({ claudeSandbox: true, claudeSandboxAllowDomain: ["registry.npmjs.org"] });
  });

  it("refuses --no-claude-sandbox with --claude-sandbox-allow-domain, before anything starts", () => {
    const options = parse(["--agent", "claude", "--no-claude-sandbox", "--claude-sandbox-allow-domain", "example.com"]);
    expect(() => resolveAgentMode({ ...options, agent: "claude" })).toThrow("--no-claude-sandbox turns the sandbox off, so it can't take --claude-sandbox-allow-domain; pass one or the other");
  });

  it("lets a Codex room take --no-claude-sandbox: it asks for nothing", () => {
    expect(resolveAgentMode({ ...parse(["--agent", "codex", "--no-claude-sandbox"]), agent: "codex" })).toBeUndefined();
  });
});
