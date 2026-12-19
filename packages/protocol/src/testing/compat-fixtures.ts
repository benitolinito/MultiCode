/**
 * Test support: the one reader for compat-fixtures/ (see the README there),
 * the recorded output of earlier MultiCode versions that the compatibility
 * tests replay. It knows each kind's layout: wire captures (the manifest, its
 * `sameAs` entries, and each capture's room, frames, relay records, digests
 * and status lines), saved-room fixtures (room-state/v<n>/) and VS Code
 * workspace handoffs (vscode-handoff/v<n>/).
 *
 * Not part of the protocol: no runtime module imports it, so no bundle carries
 * it. Every package's tests import it as @multicode/protocol/testing/compat-fixtures;
 * the protocol package sits below all of them, so that adds no dependency.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { AgentEvent } from "../index.js";

/** compat-fixtures/, from src/testing or dist/testing alike. */
export const compatFixturesRoot = path.resolve(import.meta.dirname, "../../../../compat-fixtures");
export const wireFixturesRoot = path.join(compatFixturesRoot, "wire");
export const roomStateFixturesRoot = path.join(compatFixturesRoot, "room-state");
export const vscodeHandoffFixturesRoot = path.join(compatFixturesRoot, "vscode-handoff");

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;
const readJsonl = <T>(file: string): T[] => readFileSync(file, "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as T);

// ---------------------------------------------------------------------------
// wire: golden wire fixtures

/** What both sides of a capture supported, which decides the scenario steps that ran. */
export type WireFeature = "reviewer-invite" | "digest" | "pause-resume";
/** How a client reacted to its connection ending: it gave up, reconnected silently, reconnected showing the reason, or closed the connection itself. */
export type CloseOutcome = "fatal" | "routine" | "reconnected" | "left";

/** A manifest entry with files of its own. */
export interface WireCaptureEntry {
  label: string;
  /** apps/vscode/package.json's version of the client (and, for a same-version capture, the host). */
  appVersion: string;
  gitSha: string;
  /** `process`: real binaries. `in-process`: this tree's RoomHost and ParticipantSession. */
  mode: "process" | "in-process";
  /** The features both sides had; the scenario ran only the steps these allow. */
  features: WireFeature[];
  /** Whether this tree's host must admit it. Raising the floor turns old captures to refused-outdated. */
  expect: "accepted" | "refused-outdated";
  /** The host's version, when it differs from the client's. */
  hostVersion?: string;
  hostGitSha?: string;
}

/** A capture that added nothing over an earlier one: no files, only a pointer. */
export interface WireSameAsEntry {
  label: string;
  appVersion: string;
  gitSha: string;
  sameAs: string;
}

export type WireManifestEntry = WireCaptureEntry | WireSameAsEntry;

export interface WireManifest {
  /** The oldest version the host still admits; captures below it are deleted when it is raised. */
  floor: string;
  captures: WireManifestEntry[];
}

/** room.json: the capture room's throwaway secrets. */
export interface WireRoom {
  code: string;
  secret: string;
  reviewerSecret?: string;
}

/** One line of frames.jsonl. Tests name the plaintext type they read it as; the capture script writes it as `unknown`. */
export interface WireFrame<Plaintext = Record<string, unknown>> {
  /** Position in the capture's timeline, shared with relay.jsonl. */
  i: number;
  /** h2c: host to participant (as the participant received it); c2h: participant to host. */
  dir: "h2c" | "c2h";
  conn: number;
  who?: string;
  /** The sealed payload, base64. */
  sealed: string;
  ch: string;
  n: number;
  /** Sealed with the reviewer channel's key instead of the room's. */
  reviewerChannel?: true;
  /** h2c only: whether the participant's session hands this message to the client (its own channel, or a broadcast after its admission). */
  deliver?: boolean;
  plaintext: Plaintext;
}

/** One line of relay.jsonl: a connection opening, a relay control (text frame), or a close. */
export interface WireRelayRecord {
  i: number;
  side: "host" | "client";
  conn: number;
  who?: string;
  open?: string;
  /** For a text control: client side h2c/c2h, host side r2h (relay to host) or h2r. */
  dir?: "h2c" | "c2h" | "r2h" | "h2r";
  /** The control as JSON, or its text when it was not JSON. */
  control?: unknown;
  close?: { code: number; reason: string };
  by?: "relay" | "peer";
  /** Client side closes: how the client reacted. */
  outcome?: CloseOutcome;
}

/** A request a digest answers. */
export type DigestedEvent = Extract<AgentEvent, { type: "approval.requested" | "input.requested" }>;

/** One entry of digests.json: an answer's `decisionDigest`, with the request as the participant saw it. */
export interface WireDigest<Event = DigestedEvent> {
  kind: "approval" | "input";
  requestId: string | number;
  digest: string;
  event: Event;
}

/** Orders the manifest's versions (`appVersion`, `hostVersion`, `floor`) part by part: negative when `a` is older, positive when newer. */
export function compareVersions(a: string, b: string): number {
  const parts = (value: string) => value.split(/[.-]/).map((part) => Number(part) || 0);
  const [left, right] = [parts(a), parts(b)];
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

export function isSameAs(entry: WireManifestEntry): entry is WireSameAsEntry {
  return "sameAs" in entry;
}

export function readWireManifest(): WireManifest {
  return readJson<WireManifest>(path.join(wireFixturesRoot, "manifest.json"));
}

/** The manifest entries with files of their own, in manifest order: every distinct capture, without the `sameAs` pointers. */
export function wireCaptures(manifest = readWireManifest()): WireCaptureEntry[] {
  return manifest.captures.filter((entry): entry is WireCaptureEntry => !isSameAs(entry));
}

/** The capture whose files `label` uses: the entry itself, or the one its `sameAs` points at. */
export function wireCapture(label: string, manifest = readWireManifest()): WireCaptureEntry {
  const entry = manifest.captures.find((candidate) => candidate.label === label);
  if (!entry) throw new Error(`compat-fixtures/wire/manifest.json has no capture ${label}`);
  if (!isSameAs(entry)) return entry;
  const target = manifest.captures.find((candidate) => candidate.label === entry.sameAs);
  if (!target || isSameAs(target)) throw new Error(`${label} is sameAs ${entry.sameAs}, which is not a capture with files`);
  return target;
}

/** The directory holding `label`'s files, following `sameAs`. */
export function wireCaptureDirectory(label: string): string {
  return path.join(wireFixturesRoot, wireCapture(label).label);
}

export function readWireRoom(label: string): WireRoom {
  return readJson<WireRoom>(path.join(wireCaptureDirectory(label), "room.json"));
}

export function readWireFrames<Plaintext = Record<string, unknown>>(label: string): Array<WireFrame<Plaintext>> {
  return readJsonl<WireFrame<Plaintext>>(path.join(wireCaptureDirectory(label), "frames.jsonl"));
}

export function readWireRelay(label: string): WireRelayRecord[] {
  return readJsonl<WireRelayRecord>(path.join(wireCaptureDirectory(label), "relay.jsonl"));
}

/** Empty for a capture without the `digest` feature, which has no digests.json. */
export function readWireDigests(label: string): WireDigest[] {
  const file = path.join(wireCaptureDirectory(label), "digests.json");
  return existsSync(file) ? readJson<WireDigest[]>(file) : [];
}

/** The host's status events from fd 3; empty for an in-process capture, which has no status.jsonl. */
export function readWireStatus(label: string): unknown[] {
  const file = path.join(wireCaptureDirectory(label), "status.jsonl");
  return existsSync(file) ? readJsonl<unknown>(file) : [];
}

// ---------------------------------------------------------------------------
// room-state: saved-room fixtures

export interface RoomStateFixtureMeta {
  /** apps/vscode/package.json's version when the fixture was captured. */
  appVersion: string;
  /** The commit of the build that wrote it; `dirty` when that tree had uncommitted changes. */
  writerSha: string;
  dirty?: boolean;
  scenario: string;
  /** `process`: the real host binary saved it. `in-process`: this tree's RoomHost, TurnHistory and RoomTranscript did. */
  mode: "process" | "in-process";
  /** Participants' fixed rejoin identities (Ed25519 PKCS#8 DER, base64), so a test can come back as them. */
  rejoinIdentities: Array<{ participant: string; pkcs8: string }>;
  /** What the writer's build made of it after a restore. */
  expect: { undoTarget: { turnId: string; author?: string } | null };
}

/** The git objects and checkout a fixture needs, by placeholder name. File contents are UTF-8 text. */
export interface RoomStateFixtureFiles {
  trees: Record<string, Record<string, string>>;
  /** Parents before children. */
  commits: Array<{ id: string; tree: string; parents: string[]; message: string }>;
  /** Ref name (placeholders allowed) to commit placeholder. */
  refs: Record<string, string>;
  /** The ref HEAD points at. */
  head: string;
  /** The checkout as the room left it, changes included. */
  worktree: Record<string, string>;
}

export interface RoomStateFixture {
  /** `<writerSha>-<scenario>` */
  name: string;
  /** The room-state format version, from the `v<n>` directory. */
  version: number;
  directory: string;
  meta: RoomStateFixtureMeta;
  files: RoomStateFixtureFiles;
  /** The templated files, placeholders unfilled. `lease` is missing when the writer released the lease on its way out (a clean pause does). */
  templates: { state: string; pointer: string; marker: string; lease?: string };
}

/** The `v<n>` directories under `root`, lowest version first. */
function versionDirectories(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((name) => /^v\d+$/.test(name)).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

/** Every committed saved-room fixture, oldest format first. */
export function readRoomStateFixtures(root = roomStateFixturesRoot): RoomStateFixture[] {
  const fixtures: RoomStateFixture[] = [];
  for (const versionName of versionDirectories(root)) {
    for (const name of readdirSync(path.join(root, versionName)).sort()) {
      const directory = path.join(root, versionName, name);
      const text = (file: string) => readFileSync(path.join(directory, file), "utf8");
      fixtures.push({
        name,
        version: Number(versionName.slice(1)),
        directory,
        meta: JSON.parse(text("meta.json")) as RoomStateFixtureMeta,
        files: JSON.parse(text("files.json")) as RoomStateFixtureFiles,
        templates: {
          state: text("room-state.json"),
          pointer: text("pointer.json"),
          marker: text("session-marker.json"),
          ...(existsSync(path.join(directory, "lease.json")) ? { lease: text("lease.json") } : {}),
        },
      });
    }
  }
  return fixtures;
}

// ---------------------------------------------------------------------------
// vscode-handoff: workspace handoff records

/** A record set an earlier extension wrote to its global state. */
export interface VscodeHandoffFixture {
  appVersion: string;
  storageKey: string;
  value: Record<string, Record<string, unknown>>;
}

/** Every handoff fixture of format version `version`, by file name. */
export function readVscodeHandoffFixtures(version: number): Array<{ file: string; fixture: VscodeHandoffFixture }> {
  const directory = path.join(vscodeHandoffFixturesRoot, `v${version}`);
  return readdirSync(directory).filter((file) => file.endsWith(".json")).sort()
    .map((file) => ({ file, fixture: readJson<VscodeHandoffFixture>(path.join(directory, file)) }));
}
