import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fixturesRoot } from "./testing/record.js";
import { scenarios } from "./testing/scenarios.js";
import { findLeaks } from "./testing/scrub.js";
import { parseTimeline } from "./testing/timeline.js";

/**
 * Fixture hygiene: every committed fixture is scrubbed, holds no secret or
 * real home path (the recording machine's username is unknown here, so it
 * looks for home-path shapes that are not placeholders), sits in the
 * directory its meta names, and belongs to a supported agent version.
 */

const list = (directory: string): string[] => {
  try { return readdirSync(directory).filter((name) => !name.startsWith(".")); } catch { return []; }
};
const isDirectory = (file: string) => statSync(file).isDirectory();

const providers = list(fixturesRoot).filter((name) => isDirectory(path.join(fixturesRoot, name)));
const versionDirectories = providers.flatMap((provider) => list(path.join(fixturesRoot, provider)).map((version) => ({ provider, version })));
const files = versionDirectories.flatMap(({ provider, version }) =>
  list(path.join(fixturesRoot, provider, version)).map((name) => ({ provider, version, name, file: path.join(fixturesRoot, provider, version, name) })));
const timelines = files.filter((entry) => entry.name.endsWith(".jsonl"));

interface VersionContracts {
  agentVersionContracts: Record<string, { minimum: string; testedThrough: string }>;
  compareVersions(left: string, right: string): number;
}

/** versions.ts, once adapter-tests:version-contract has landed; until then the range check is skipped. */
async function versionContracts(): Promise<VersionContracts | undefined> {
  const source = new URL("./versions.ts", import.meta.url);
  if (!existsSync(source)) return undefined;
  return await import(/* @vite-ignore */ source.href) as VersionContracts;
}

describe("fixture hygiene", () => {
  it("knows only codex and claude, each with at most two versions (the minimum and testedThrough)", () => {
    for (const provider of providers) expect(["codex", "claude"]).toContain(provider);
    for (const provider of providers) expect(versionDirectories.filter((entry) => entry.provider === provider).length).toBeLessThanOrEqual(2);
  });

  it("holds only timelines and their event snapshots, each snapshot beside its timeline", () => {
    for (const { name, file } of files) {
      expect(name, file).toMatch(/\.(?:jsonl|events\.json)$/);
      if (name.endsWith(".events.json")) expect(existsSync(file.replace(/\.events\.json$/, ".jsonl")), `${file} has no timeline`).toBe(true);
    }
  });

  for (const { provider, version, name, file } of timelines) {
    it(`${provider}/${version}/${name} is scrubbed and in its place`, () => {
      const text = readFileSync(file, "utf8");
      const { meta } = parseTimeline(text);
      expect(meta.scrubbed).toBe(true);
      expect(meta.scrubberVersion).toBeGreaterThanOrEqual(1);
      expect(meta.provider).toBe(provider);
      expect(meta.agentVersion).toBe(version);
      expect(`${meta.scenario}.jsonl`).toBe(name);
      expect((scenarios as Record<string, { providers: readonly string[] } | undefined>)[meta.scenario]?.providers).toContain(provider);
    });
  }

  for (const { provider, version, name, file } of files) {
    it(`${provider}/${version}/${name} has no secrets, real emails or home paths`, () => {
      expect(findLeaks(readFileSync(file, "utf8"))).toEqual([]);
    });
  }

  it("keeps every fixture version within [minimum, testedThrough]", async (context) => {
    const contracts = await versionContracts();
    if (!contracts) {
      context.skip();
      return;
    }
    for (const { provider, version } of versionDirectories) {
      const contract = contracts.agentVersionContracts[provider];
      expect(contract, provider).toBeDefined();
      if (!contract) continue;
      expect(contracts.compareVersions(version, contract.minimum), `${provider} ${version} is older than ${contract.minimum}`).toBeGreaterThanOrEqual(0);
      expect(contracts.compareVersions(version, contract.testedThrough), `${provider} ${version} is newer than ${contract.testedThrough}`).toBeLessThanOrEqual(0);
    }
  });
});

describe("findLeaks", () => {
  it.each([
    ["an Anthropic key", "key sk-ant-api03-abcdefghijklmnop"],
    ["an OpenAI key", "sk-proj-abcdefghijklmnopqrstuvwx"],
    ["a bearer token", "Authorization: Bearer abcdefghijklmnop"],
    ["a JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl"],
    ["an email", "mail alice@corp.io"],
    ["a macOS home", "/Users/alice/project"],
    ["a Linux home", "/home/alice/project"],
    ["a Windows home", "C:\\\\Users\\\\alice\\\\project"],
  ])("finds %s", (_label, text) => {
    expect(findLeaks(text)).not.toEqual([]);
  });

  it("accepts placeholders, example.com emails and redactions", () => {
    expect(findLeaks("{{home}}/.codex {{workspace}}/a.txt fixture@example.com Bearer [REDACTED] [REDACTED] codex_cli_rs/0.157.0")).toEqual([]);
  });
});
