/**
 * Captures golden wire fixtures: what real hosts and clients put on the wire,
 * as sealed frames with their plaintext, for the compatibility tests (L1 in
 * packages/protocol, L2 in packages/cli/src/room, L3 in the session model,
 * ChatModel and RoomClient, and wire-freshness.test.ts here). See
 * compat-fixtures/README.md for the layout and when to capture.
 *
 *   npm run compat:capture -- --in-process
 *   npm run compat:capture -- --label 0.4.18 --old-ref v0.4.18
 *   npm run compat:capture -- --label 0.4.18-client-head-host --client-ref v0.4.18
 *
 * `--old-ref <ref>` builds that ref as both host and client; `--client-ref`
 * builds it as the client only, with this tree's host. A ref is extracted with
 * `git archive` into a temporary directory and built with `npm ci` and
 * `npx tsc -b packages/cli packages/room-client`, so this checkout is never
 * touched. `--host-root` and `--client-root` use checkouts that are already
 * built. This tree must be built first (plans/hardening/build-locked.sh or
 * `npm run build`).
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { openFrame, reviewerChannelKey, sessionKey, type SessionFrame } from "@multicode/protocol";
import { cleanup, makeMachine, makeRepo, startRelay } from "../harness/harness.js";
import { allWireFeatures, loadClientRoot, type CloseOutcome, type WireFeature } from "./old-client.js";
import { startRecordingProxy, type ProxyEvent } from "./recording-proxy.js";
import { inProcessFeatures, runInProcessScenario, runProcessScenario, type CaptureRoom, type ScenarioResult } from "./scenario.js";

const execFileAsync = promisify(execFile);
const repositoryRoot = path.resolve(import.meta.dirname, "../../../..");
export const wireFixturesRoot = path.join(repositoryRoot, "compat-fixtures/wire");
export const manifestPath = path.join(wireFixturesRoot, "manifest.json");

/** Each capture directory stays under this. */
export const captureSizeBudgetBytes = 512 * 1024;

// ---------------------------------------------------------------------------
// The fixture format

export interface CaptureEntry {
  label: string;
  /** apps/vscode/package.json's version of the client (and, for a same-version capture, the host). */
  appVersion: string;
  gitSha: string;
  mode: "process" | "in-process";
  /** The features both sides had; the scenario ran only the steps these allow. */
  features: WireFeature[];
  /** Whether this tree's host must admit it. Raising the floor turns old captures to refused-outdated. */
  expect: "accepted" | "refused-outdated";
  /** The host's version, when it differs from the client's. */
  hostVersion?: string;
  hostGitSha?: string;
}

/** A capture that adds nothing over an earlier one: no files, only a pointer. */
export interface SameAsEntry {
  label: string;
  appVersion: string;
  gitSha: string;
  sameAs: string;
}

export interface WireManifest {
  /** The oldest version the host still admits; captures below it are deleted when it is raised. */
  floor: string;
  captures: Array<CaptureEntry | SameAsEntry>;
}

export interface FrameRecord {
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
  plaintext: unknown;
}

export interface RelayRecord {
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
  /** Client side closes: how the client reacted (fatal, routine reconnect, reconnect with the reason shown, or it left). */
  outcome?: CloseOutcome;
}

export interface DigestRecord {
  kind: "approval" | "input";
  requestId: string | number;
  digest: string;
  /** The request as the participant saw it. */
  event: unknown;
}

export interface Capture {
  room: CaptureRoom;
  frames: FrameRecord[];
  relay: RelayRecord[];
  digests: DigestRecord[];
  status: unknown[];
}

// ---------------------------------------------------------------------------
// Decoding the proxy's record

interface ConnState {
  who?: string;
  challenge?: string;
  sid?: string;
  reviewerKey?: Buffer;
  onReviewer: boolean;
  broadcast?: string;
  broadcastAfter: number;
}

function tryOpen(key: Buffer, bytes: Uint8Array): SessionFrame | undefined {
  try { return openFrame(key, bytes); } catch { return undefined; }
}

/** Decrypt every participant-side frame of a scenario run with the room's throwaway secrets. */
export function buildCapture(result: ScenarioResult): Capture {
  const { room } = result;
  const key = sessionKey(room.secret, room.code);
  const credential = room.reviewerSecret ? { secret: room.reviewerSecret, code: room.code } : undefined;
  const conns = new Map<string, ConnState>();
  const frames: FrameRecord[] = [];
  const relay: RelayRecord[] = [];
  const outcomeQueues = new Map(Object.entries(result.outcomes).map(([name, list]) => [name, [...list]]));
  const stateOf = (side: string, conn: number) => {
    const id = `${side}:${conn}`;
    let state = conns.get(id);
    if (!state) { state = { onReviewer: false, broadcastAfter: 0 }; conns.set(id, state); }
    return state;
  };
  result.events.forEach((event, i) => {
    const state = stateOf(event.side, event.conn);
    const who = state.who ? { who: state.who } : {};
    if (event.kind === "open") {
      if (event.who) state.who = event.who;
      relay.push({ i, side: event.side, conn: event.conn, ...(event.who ? { who: event.who } : {}), open: event.path });
      return;
    }
    if (event.kind === "text") {
      let control: unknown = event.text;
      try { control = JSON.parse(event.text) as unknown; } catch { /* kept as text */ }
      const dir = event.side === "client" ? (event.dir === "down" ? "h2c" : "c2h") : (event.dir === "down" ? "r2h" : "h2r");
      relay.push({ i, side: event.side, conn: event.conn, ...who, dir, control });
      return;
    }
    if (event.kind === "close") {
      let outcome: CloseOutcome | undefined;
      if (event.side === "client") {
        const queued = state.who ? outcomeQueues.get(state.who)?.shift() : undefined;
        outcome = queued?.outcome ?? (event.by === "peer" ? "left" : undefined);
      }
      relay.push({ i, side: event.side, conn: event.conn, ...who, close: { code: event.code, reason: event.reason }, by: event.by, ...(outcome ? { outcome } : {}) });
      return;
    }
    // Host-side data is the same sealed frames with a pipe header; the participant side is what matters.
    if (event.side === "host") return;
    const bytes = new Uint8Array(event.bytes);
    let frame: SessionFrame | undefined;
    let reviewerChannel = false;
    if (state.onReviewer && state.reviewerKey) {
      frame = tryOpen(state.reviewerKey, bytes);
      reviewerChannel = Boolean(frame);
    }
    frame ??= tryOpen(key, bytes);
    if (!frame && state.reviewerKey) {
      frame = tryOpen(state.reviewerKey, bytes);
      reviewerChannel = Boolean(frame);
    }
    if (!frame) throw new Error(`Frame ${i} on connection ${event.conn} opens with neither the room key nor a reviewer channel key`);
    const message = frame.m as { type?: unknown; challenge?: unknown; sid?: unknown; name?: unknown; rejoin?: { key?: unknown }; reviewer?: unknown; broadcastChannel?: unknown; broadcastAfter?: unknown };
    const record: FrameRecord = {
      i,
      dir: event.dir === "down" ? "h2c" : "c2h",
      conn: event.conn,
      ...who,
      sealed: Buffer.from(bytes).toString("base64"),
      ch: frame.ch,
      n: frame.n,
      ...(reviewerChannel ? { reviewerChannel: true as const } : {}),
      plaintext: frame.m,
    };
    if (record.dir === "h2c") {
      let deliver = false;
      if (frame.ch === "x" && message.type === "session.challenge" && typeof message.challenge === "string") state.challenge = message.challenge;
      else if (state.sid && frame.ch === `d:${state.sid}`) {
        if (message.type === "session.accepted" && typeof message.broadcastChannel === "string") {
          state.broadcast = message.broadcastChannel;
          state.broadcastAfter = typeof message.broadcastAfter === "number" ? message.broadcastAfter : 0;
          state.onReviewer = reviewerChannel;
        } else deliver = true;
      } else if (state.broadcast && frame.ch === state.broadcast && frame.n > state.broadcastAfter) deliver = true;
      record.deliver = deliver;
    } else if (message.type === "session.hello" && typeof message.sid === "string") {
      state.sid = message.sid;
      if (typeof message.name === "string" && !state.who) state.who = message.name;
      const rejoinKey = typeof message.rejoin?.key === "string" ? message.rejoin.key : undefined;
      if (message.reviewer && credential && rejoinKey && state.challenge) state.reviewerKey = reviewerChannelKey(credential, state.challenge, message.sid, rejoinKey);
      if (state.who) record.who = state.who;
    }
    frames.push(record);
  });
  return { room, frames, relay, digests: digestsOf(frames), status: result.status };
}

/** Every answer that carried a digest, with the request it answered as the participant saw it. */
function digestsOf(frames: FrameRecord[]): DigestRecord[] {
  const seen = new Map<string, unknown>();
  const digests: DigestRecord[] = [];
  for (const frame of frames) {
    if (frame.dir === "h2c" && frame.deliver) {
      for (const message of roomMessagesIn(frame.plaintext)) {
        const event = (message as { type?: string; event?: { type?: string; requestId?: string | number } }).event;
        if ((message as { type?: string }).type !== "agent.event" || !event) continue;
        if (event.type === "approval.requested") seen.set(`${frame.who}|a:${String(event.requestId)}`, event);
        if (event.type === "input.requested") seen.set(`${frame.who}|i:${String(event.requestId)}`, event);
      }
      continue;
    }
    const message = frame.plaintext as { type?: string; requestId?: string | number; digest?: unknown };
    if (frame.dir !== "c2h" || typeof message.digest !== "string" || message.requestId === undefined) continue;
    const kind = message.type === "approval.resolve" ? "approval" : message.type === "input.resolve" ? "input" : undefined;
    const event = kind ? seen.get(`${frame.who}|${kind === "approval" ? "a" : "i"}:${String(message.requestId)}`) : undefined;
    if (kind && event) digests.push({ kind, requestId: message.requestId, digest: message.digest, event });
  }
  return digests;
}

/** A message, and for room.history every message it carries. */
function roomMessagesIn(value: unknown): unknown[] {
  const message = value as { type?: string; entries?: Array<{ message?: unknown }> };
  if (message?.type === "room.history" && Array.isArray(message.entries)) return [message, ...message.entries.map((entry) => entry.message)];
  return [message];
}

// ---------------------------------------------------------------------------
// Shapes

/** Subtrees whose keys are data, not protocol: approval details, tool previews, answers. */
const freeForm = new Set(["details", "preview", "answers"]);

function walk(value: unknown, prefix: string, keyPath: string, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, prefix, `${keyPath}[]`, into);
    if (!value.length && keyPath) into.add(`${prefix}:${keyPath}[]`);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      const childPath = keyPath ? `${keyPath}.${key}` : key;
      into.add(`${prefix}:${childPath}`);
      if (!freeForm.has(key)) walk(child, prefix, childPath, into);
    }
  }
}

/** `dir:messageType[/eventType]:keyPath` for every key of every message, the messages inside room.history included. */
export function messageShapes(dir: string, value: unknown, into = new Set<string>()): Set<string> {
  const message = value as { type?: unknown; event?: { type?: unknown }; entries?: Array<{ message?: unknown }> } | null;
  if (!message || typeof message !== "object" || typeof message.type !== "string") return into;
  const prefix = `${dir}:${message.type}${message.type === "agent.event" && typeof message.event?.type === "string" ? `/${message.event.type}` : ""}`;
  if (message.type === "room.history" && Array.isArray(message.entries)) {
    const { entries, ...rest } = message;
    walk(rest, prefix, "", into);
    for (const entry of entries) {
      const { message: inner, ...meta } = entry;
      walk(meta, prefix, "entries[]", into);
      into.add(`${prefix}:entries[].message`);
      messageShapes(dir, inner, into);
    }
    return into;
  }
  walk(message, prefix, "", into);
  return into;
}

export function shapeSet(frames: Array<Pick<FrameRecord, "dir" | "plaintext">>): Set<string> {
  const shapes = new Set<string>();
  for (const frame of frames) messageShapes(frame.dir, frame.plaintext, shapes);
  return shapes;
}

/** The hello shapes alone, for deciding whether a capture adds anything. */
export function helloShapes(frames: Array<Pick<FrameRecord, "dir" | "plaintext">>): Set<string> {
  return shapeSet(frames.filter((frame) => (frame.plaintext as { type?: unknown })?.type === "session.hello"));
}

// ---------------------------------------------------------------------------
// Reading and writing

const jsonl = (records: unknown[]) => records.map((record) => JSON.stringify(record)).join("\n") + (records.length ? "\n" : "");

function parseJsonl<T>(text: string): T[] {
  return text.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as T);
}

export async function readManifest(): Promise<WireManifest> {
  return JSON.parse(await readFile(manifestPath, "utf8")) as WireManifest;
}

export function isSameAs(entry: CaptureEntry | SameAsEntry): entry is SameAsEntry {
  return "sameAs" in entry;
}

export async function readCapture(label: string): Promise<Capture> {
  const directory = path.join(wireFixturesRoot, label);
  const read = (name: string) => readFile(path.join(directory, name), "utf8").catch(() => "");
  const digests = await read("digests.json");
  return {
    room: JSON.parse(await read("room.json")) as CaptureRoom,
    frames: parseJsonl<FrameRecord>(await read("frames.jsonl")),
    relay: parseJsonl<RelayRecord>(await read("relay.jsonl")),
    digests: digests ? JSON.parse(digests) as DigestRecord[] : [],
    status: parseJsonl(await read("status.jsonl")),
  };
}

/** The total size of a capture directory's files. */
export async function captureBytes(label: string): Promise<number> {
  const directory = path.join(wireFixturesRoot, label);
  let total = 0;
  for (const name of await readdir(directory)) total += (await stat(path.join(directory, name))).size;
  return total;
}

async function writeCapture(label: string, capture: Capture, features: WireFeature[]): Promise<void> {
  const directory = path.join(wireFixturesRoot, label);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  const room = { ...capture.room, note: "Throwaway secrets of a room on a loopback relay that existed only for this capture." };
  await writeFile(path.join(directory, "room.json"), `${JSON.stringify(room, null, 2)}\n`);
  await writeFile(path.join(directory, "frames.jsonl"), jsonl(capture.frames));
  await writeFile(path.join(directory, "relay.jsonl"), jsonl(capture.relay));
  if (features.includes("digest")) await writeFile(path.join(directory, "digests.json"), `${JSON.stringify(capture.digests, null, 2)}\n`);
  if (capture.status.length) await writeFile(path.join(directory, "status.jsonl"), jsonl(withoutLocalRoot(capture.status)));
}

/** Status lines with this checkout's path (such as the fake Codex's, in a version warning) replaced by `<repo>`, so a capture names no local folder. */
function withoutLocalRoot(lines: unknown[]): unknown[] {
  return lines.map((line) => JSON.parse(JSON.stringify(line).split(JSON.stringify(repositoryRoot).slice(1, -1)).join("<repo>")) as unknown);
}

async function writeManifest(manifest: WireManifest): Promise<void> {
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

async function gitSha(root: string, fallback?: string): Promise<string> {
  if (fallback) return fallback;
  try { return (await execFileAsync("git", ["-C", root, "rev-parse", "HEAD"])).stdout.trim(); } catch { return "unknown"; }
}

/** Extract `ref` into a temporary directory and build only what the capture imports. */
async function buildRef(ref: string): Promise<{ root: string; sha: string }> {
  const sha = (await execFileAsync("git", ["-C", repositoryRoot, "rev-parse", `${ref}^{commit}`])).stdout.trim();
  const root = await mkdtemp(path.join(tmpdir(), `multicode-compat-${ref.replace(/[^A-Za-z0-9.]/g, "-")}-`));
  console.error(`Building ${ref} (${sha.slice(0, 12)}) in ${root}`);
  await execFileAsync("sh", ["-c", `git -C '${repositoryRoot}' archive '${sha}' | tar -x -C '${root}'`]);
  await execFileAsync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  await execFileAsync("npx", ["tsc", "-b", "packages/cli", "packages/room-client"], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  return { root, sha };
}

// ---------------------------------------------------------------------------
// The command

interface CaptureOptions {
  label?: string;
  inProcess: boolean;
  hostRoot?: string;
  clientRoot?: string;
  oldRef?: string;
  clientRef?: string;
  gitSha?: string;
  expect: "accepted" | "refused-outdated";
  sameAsIfUnchanged: boolean;
}

function parseArguments(argv: string[]): CaptureOptions {
  const options: CaptureOptions = { inProcess: false, expect: "accepted", sameAsIfUnchanged: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => { const next = argv[++index]; if (!next) throw new Error(`${flag} needs a value`); return next; };
    if (flag === "--in-process") options.inProcess = true;
    else if (flag === "--label") options.label = value();
    else if (flag === "--host-root") options.hostRoot = value();
    else if (flag === "--client-root") options.clientRoot = value();
    else if (flag === "--old-ref") options.oldRef = value();
    else if (flag === "--client-ref") options.clientRef = value();
    else if (flag === "--git-sha") options.gitSha = value();
    else if (flag === "--expect") options.expect = value() === "refused-outdated" ? "refused-outdated" : "accepted";
    else if (flag === "--same-as-if-unchanged") options.sameAsIfUnchanged = true;
    else throw new Error(`Unknown option ${flag}`);
  }
  return options;
}

export async function captureInProcess(): Promise<Capture> {
  return buildCapture(await runInProcessScenario());
}

async function captureProcess(hostRoot: string | undefined, clientRoot: string | undefined): Promise<{ capture: Capture; features: WireFeature[]; host: Awaited<ReturnType<typeof loadClientRoot>>; client: Awaited<ReturnType<typeof loadClientRoot>> }> {
  const host = await loadClientRoot(hostRoot);
  const client = await loadClientRoot(clientRoot);
  const features = allWireFeatures.filter((feature) => host.hostFeatures.includes(feature) && (feature === "pause-resume" || client.clientFeatures.includes(feature)));
  const relay = await startRelay();
  const proxy = await startRecordingProxy(relay.url);
  try {
    const machine = await makeMachine();
    const repo = await makeRepo(machine);
    const result = await runProcessScenario({ host, client, features, proxyUrl: proxy.url, proxyEvents: proxy.events, machine, repo });
    return { capture: buildCapture(result), features, host, client };
  } finally {
    await proxy.close();
    await cleanup();
  }
}

/** Replace the entry with the same label where it stands, or add it at the end. */
function upsert(captures: WireManifest["captures"], entry: CaptureEntry | SameAsEntry): WireManifest["captures"] {
  const index = captures.findIndex((candidate) => candidate.label === entry.label);
  return index < 0 ? [...captures, entry] : captures.map((candidate, at) => at === index ? entry : candidate);
}

async function main(argv: string[]): Promise<void> {
  const options = parseArguments(argv);
  const manifest = await readManifest().catch((): WireManifest => ({ floor: "0.0.0", captures: [] }));
  const temporary: string[] = [];
  let entry: CaptureEntry;
  let capture: Capture;
  try {
    if (options.inProcess) {
      capture = await captureInProcess();
      const head = await loadClientRoot();
      entry = { label: options.label ?? "head", appVersion: head.appVersion, gitSha: await gitSha(repositoryRoot, options.gitSha), mode: "in-process", features: inProcessFeatures, expect: options.expect };
    } else {
      let hostRoot = options.hostRoot;
      let clientRoot = options.clientRoot;
      let hostSha: string | undefined;
      let clientSha: string | undefined;
      if (options.oldRef) {
        const built = await buildRef(options.oldRef);
        temporary.push(built.root);
        hostRoot = built.root;
        clientRoot = built.root;
        hostSha = built.sha;
        clientSha = built.sha;
      } else if (options.clientRef) {
        const built = await buildRef(options.clientRef);
        temporary.push(built.root);
        clientRoot = built.root;
        clientSha = built.sha;
      }
      const run = await captureProcess(hostRoot, clientRoot);
      capture = run.capture;
      clientSha ??= await gitSha(run.client.root, options.gitSha);
      hostSha ??= await gitSha(run.host.root);
      entry = {
        label: options.label ?? run.client.appVersion,
        appVersion: run.client.appVersion,
        gitSha: clientSha,
        mode: "process",
        features: run.features,
        expect: options.expect,
        ...(run.host.root !== run.client.root ? { hostVersion: run.host.appVersion, hostGitSha: hostSha } : {}),
      };
    }
  } finally {
    for (const directory of temporary) await rm(directory, { recursive: true, force: true });
  }

  const others = manifest.captures.filter((candidate) => candidate.label !== entry.label);
  const previous = [...others].reverse().find((candidate): candidate is CaptureEntry => !isSameAs(candidate));
  if (options.sameAsIfUnchanged && previous) {
    const before = await readCapture(previous.label);
    const shapes = shapeSet(before.frames);
    const hellos = [...helloShapes(before.frames)].sort().join("\n");
    const adds = [...shapeSet(capture.frames)].some((shape) => !shapes.has(shape));
    if (!adds && [...helloShapes(capture.frames)].sort().join("\n") === hellos) {
      manifest.captures = upsert(manifest.captures, { label: entry.label, appVersion: entry.appVersion, gitSha: entry.gitSha, sameAs: previous.label });
      await writeManifest(manifest);
      console.error(`${entry.label} adds nothing over ${previous.label}; recorded as sameAs.`);
      return;
    }
  }
  await writeCapture(entry.label, capture, entry.features);
  const bytes = await captureBytes(entry.label);
  manifest.captures = upsert(manifest.captures, entry);
  await writeManifest(manifest);
  console.error(`Wrote compat-fixtures/wire/${entry.label}: ${capture.frames.length} frames, ${capture.relay.length} relay records, ${Math.round(bytes / 1024)} KB; features [${entry.features.join(", ")}].`);
  if (bytes > captureSizeBudgetBytes) console.error(`Warning: over the ${captureSizeBudgetBytes / 1024} KB budget.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(() => process.exit(0), (error: unknown) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exit(1);
  });
}
