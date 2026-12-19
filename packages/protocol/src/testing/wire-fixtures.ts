/**
 * Test support: reads the golden wire fixtures in compat-fixtures/wire (see its README). Only tests import it, by
 * relative path from any package; packages/e2e/src/compat/capture-wire.ts writes them.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

/** compat-fixtures/wire, found from this file in src/testing or dist/testing. */
export const wireFixturesRoot = path.resolve(import.meta.dirname, "../../../../compat-fixtures/wire");

/** A recorded session between a client and a host. */
export interface WireCapture {
  label: string;
  /** The client's MultiCode version (and the host's, unless `hostVersion` says otherwise). */
  appVersion: string;
  gitSha: string;
  mode: "process" | "in-process";
  /** The features both sides had; the scenario ran only the steps these allow. */
  features: string[];
  /** Whether this tree's host must admit it. Raising the floor turns old captures to refused-outdated. */
  expect: "accepted" | "refused-outdated";
  hostVersion?: string;
  hostGitSha?: string;
}

/** A capture that adds nothing over an earlier one: no files, only a pointer. */
export interface WireSameAs { label: string; appVersion: string; gitSha: string; sameAs: string }

export interface WireManifest {
  /** The oldest version the host still admits. */
  floor: string;
  captures: Array<WireCapture | WireSameAs>;
}

/** One sealed frame of a capture, with what it opened to. */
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
  /** h2c only: whether the participant's session hands this message to the client. */
  deliver?: boolean;
  plaintext: Plaintext;
}

/** One relay-level event of a capture: a connection opening, a text control, or a close. */
export interface WireRelayRecord {
  i: number;
  side: "host" | "client";
  conn: number;
  who?: string;
  open?: string;
  /** For a text control: client side h2c/c2h, host side r2h (relay to host) or h2r. */
  dir?: "h2c" | "c2h" | "r2h" | "h2r";
  control?: unknown;
  close?: { code: number; reason: string };
  by?: "relay" | "peer";
  /** Client side closes: how the client reacted. */
  outcome?: string;
}

const readJsonl = <T>(file: string): T[] => readFileSync(file, "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as T);

export function readWireManifest(): WireManifest {
  return JSON.parse(readFileSync(path.join(wireFixturesRoot, "manifest.json"), "utf8")) as WireManifest;
}

/** The captures that have files of their own (not `sameAs` pointers), oldest first. */
export function wireCaptures(): WireCapture[] {
  return readWireManifest().captures.filter((entry): entry is WireCapture => !("sameAs" in entry));
}

export function wireFrames<Plaintext = Record<string, unknown>>(label: string): Array<WireFrame<Plaintext>> {
  return readJsonl<WireFrame<Plaintext>>(path.join(wireFixturesRoot, label, "frames.jsonl"));
}

export function wireRelayRecords(label: string): WireRelayRecord[] {
  return readJsonl<WireRelayRecord>(path.join(wireFixturesRoot, label, "relay.jsonl"));
}

/** A capture's room.json: the room it ran in, with its secrets. */
export function wireRoom<Room = { code: string; secret: string; reviewerSecret?: string }>(label: string): Room {
  return JSON.parse(readFileSync(path.join(wireFixturesRoot, label, "room.json"), "utf8")) as Room;
}
