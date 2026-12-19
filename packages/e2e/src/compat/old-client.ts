/**
 * A thin version adapter for running another checkout's RoomClient and CLI:
 * the golden-fixture capture (capture-wire.ts) and the cross-version tests
 * import a built checkout's `packages/room-client/dist/index.js` through it,
 * so API drift between versions is handled in one place.
 *
 * `root` is a checkout built with `npx tsc -b packages/cli packages/room-client`.
 * Undefined means this tree.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { RoomClientMessage, RoomServerMessage } from "@multicode/protocol";
import type { CloseOutcome, WireFeature } from "@multicode/protocol/testing/compat-fixtures";
import { EventLog } from "../harness/harness.js";

const repositoryRoot = path.resolve(import.meta.dirname, "../../../..");

// The fixture format's names for what a version can do on the wire and how a client reacted to a connection ending.
export type { CloseOutcome, WireFeature };
/** Every wire feature; the scenario runs a step only when every feature it needs is present. */
export const allWireFeatures: readonly WireFeature[] = ["reviewer-invite", "digest", "pause-resume"];

interface ProtocolModule {
  parseInvite(invite: string, defaultRelayUrl: string): unknown;
  newRejoinIdentity(): unknown;
  sessionHelloSchema?: { shape?: { protocolCapabilities?: unknown } };
  /** Since the coordinated wire release, the hello schema takes any strings; the capabilities a client sends are this list. */
  legacyProtocolCapabilities?: unknown;
  decisionDigest?: unknown;
  reviewerProof?: unknown;
}

interface RoomClientLike {
  start(): void;
  close(reason?: string): void;
  send(message: unknown): boolean;
}

interface RoomClientModule {
  RoomClient: new (options: Record<string, unknown>) => RoomClientLike;
}

export interface ClientRoot {
  root: string;
  /** apps/vscode/package.json's version. */
  appVersion: string;
  /** The CLI to run as the host. */
  cliPath: string;
  /** What this version's clients support. */
  clientFeatures: WireFeature[];
  /** What this version's host supports. */
  hostFeatures: WireFeature[];
  /** Whether this version's host takes `--legacy-reviewer-invite` (it makes v2 reviewer invites otherwise). */
  legacyReviewerInviteFlag: boolean;
  /** The protocol capabilities this version's VS Code client can announce. */
  protocolCapabilities: string[];
  join(invite: string, name: string, options: JoinOptions): CompatParticipant;
}

export interface JoinOptions {
  relayUrl: string;
  requestedRole?: "viewer";
  reconnectDelayMs?: number;
}

/** A participant run by some version's RoomClient, recording what it saw. */
export interface CompatParticipant {
  name: string;
  messages: EventLog<RoomServerMessage>;
  statuses: EventLog<string>;
  notices: EventLog<{ kind: string; message?: string }>;
  fatal: EventLog<string>;
  /** One entry per connection that ended, in order. */
  outcomes: Array<{ outcome: CloseOutcome; code?: number; reason?: string }>;
  selfId(): string | undefined;
  welcome(from?: number): Promise<Extract<RoomServerMessage, { type: "room.welcome" }>>;
  send(message: RoomClientMessage): boolean;
  close(): void;
}

async function importFrom<T>(file: string): Promise<T> {
  return await import(pathToFileURL(file).href) as T;
}

/**
 * The protocol capabilities this version's VS Code client sends: the exported
 * `legacyProtocolCapabilities` where there is one, else the enum values of the
 * hello's protocolCapabilities in a zod 4 schema, or an empty list. Without
 * `workspace-mirror-v1` a host that builds checkpoints on demand sends none.
 */
function helloCapabilities(protocol: ProtocolModule): string[] {
  if (Array.isArray(protocol.legacyProtocolCapabilities)) return protocol.legacyProtocolCapabilities.filter((option): option is string => typeof option === "string");
  let schema = protocol.sessionHelloSchema?.shape?.protocolCapabilities as { unwrap?: () => unknown; element?: unknown; options?: unknown } | undefined;
  for (let depth = 0; schema && depth < 4 && !schema.element; depth += 1) schema = schema.unwrap?.() as typeof schema;
  const options = (schema?.element as { options?: unknown } | undefined)?.options;
  return Array.isArray(options) ? options.filter((option): option is string => typeof option === "string") : [];
}

export async function loadClientRoot(root = repositoryRoot): Promise<ClientRoot> {
  const resolved = path.resolve(root);
  const protocol = await importFrom<ProtocolModule>(path.join(resolved, "packages/protocol/dist/index.js"));
  const client = await importFrom<RoomClientModule>(path.join(resolved, "packages/room-client/dist/index.js"));
  const appVersion = (JSON.parse(await readFile(path.join(resolved, "apps/vscode/package.json"), "utf8")) as { version: string }).version;
  const cliPath = path.join(resolved, "packages/cli/dist/index.js");
  // The host's options were in index.js until they moved to host-options.js; read both.
  const hostSource = (await Promise.all(["index.js", "host-options.js"].map((file) => readFile(path.join(resolved, "packages/cli/dist", file), "utf8").catch(() => "")))).join("\n");
  const clientFeatures: WireFeature[] = [];
  if (typeof protocol.reviewerProof === "function") clientFeatures.push("reviewer-invite");
  if (typeof protocol.decisionDigest === "function") clientFeatures.push("digest");
  const hostFeatures: WireFeature[] = [...clientFeatures];
  if (hostSource.includes("resume-room-only")) hostFeatures.push("pause-resume");
  const protocolCapabilities = helloCapabilities(protocol);

  return {
    root: resolved,
    appVersion,
    cliPath,
    clientFeatures,
    hostFeatures,
    legacyReviewerInviteFlag: hostSource.includes("legacy-reviewer-invite"),
    protocolCapabilities,
    join: (invite, name, options) => {
      const messages = new EventLog<RoomServerMessage>();
      const statuses = new EventLog<string>();
      const notices = new EventLog<{ kind: string; message?: string }>();
      const fatal = new EventLog<string>();
      const outcomes: CompatParticipant["outcomes"] = [];
      let selfId: string | undefined;
      let ending: { code?: number; reason: string; noticed: boolean } | undefined;
      let left = false;
      /** Whether the current connection's end is already recorded. */
      let ended = false;
      const finish = (outcome: CloseOutcome) => {
        if (!ending || ended) return;
        ended = true;
        outcomes.push({ outcome, ...(ending.code !== undefined ? { code: ending.code } : {}), ...(ending.reason ? { reason: ending.reason } : {}) });
        ending = undefined;
      };
      const roomClient = new client.RoomClient({
        invite: protocol.parseInvite(invite, options.relayUrl),
        // The hello the VS Code extension sends (since 0.4.18 at least): a git
        // author, an explicit requested role, and every protocol capability.
        hello: {
          name,
          author: { name, email: `${name.toLowerCase()}@e2e.invalid` },
          rejoin: protocol.newRejoinIdentity(),
          requestedRole: options.requestedRole ?? "participant",
          ...(protocolCapabilities.length ? { protocolCapabilities } : {}),
        },
        reconnectDelayMs: options.reconnectDelayMs ?? 100,
        onMessage: (message: RoomServerMessage) => {
          if (message.type === "room.welcome") selfId = message.selfId;
          messages.push(message);
        },
        onStatus: (status: string) => {
          statuses.push(status);
          if (status === "reconnecting") finish(ending?.reason && ending.noticed ? "reconnected" : "routine");
        },
        onNotice: (notice: { kind: string; message?: string }) => {
          notices.push(notice);
          if (ending && notice.kind === "error" && notice.message === ending.reason) ending.noticed = true;
        },
        onFatal: (message: string) => { fatal.push(message); },
        onDiagnostic: (event: string, details: Record<string, unknown>) => {
          if (event === "connection.opened") { ended = false; ending = undefined; return; }
          if (event === "connection.closed") {
            ending = { ...(typeof details.code === "number" ? { code: details.code } : {}), reason: typeof details.reason === "string" ? details.reason : "", noticed: false };
            if (details.fatal === true) finish("fatal");
            else if (left || details.reconnecting === false) finish("left");
          } else if (event === "connection.fatal") {
            // A fatal relay notice closes the client before its socket reports the close.
            ending ??= { reason: typeof details.message === "string" ? details.message : "", noticed: false };
            finish("fatal");
          }
        },
      });
      roomClient.start();
      return {
        name,
        messages,
        statuses,
        notices,
        fatal,
        outcomes,
        selfId: () => selfId,
        welcome: async (from = 0) => await messages.waitFor((message) => message.type === "room.welcome", { from, what: `${name}'s welcome` }) as Extract<RoomServerMessage, { type: "room.welcome" }>,
        send: (message) => roomClient.send(message),
        close: () => { left = true; roomClient.close(); },
      };
    },
  };
}
