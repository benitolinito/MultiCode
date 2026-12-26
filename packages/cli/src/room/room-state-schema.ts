/**
 * The format of a saved room (room-state.json), and how a file is read back.
 *
 * Rules for changing it:
 * - An additive optional field needs no version bump when an older reader
 *   that ignores it still resumes the room safely. Declare it with
 *   `.exactOptional()` (see `optional`), so older readers, which ignore it,
 *   and this reader agree.
 * - A field an older reader must not ignore (one that keeps a protection on,
 *   such as the Claude sandbox) bumps the version, and a room that holds it is
 *   written with that version, so an older build refuses the room ("saved by
 *   a newer MultiCode") instead of resuming it without the protection.
 * - Write the lowest version that can represent the room
 *   (`roomStateFileVersion`): a room without the newer field keeps the older
 *   version, so older builds still resume ordinary rooms. Every version this
 *   build writes reads back through `migrations`.
 * - A rename, a removal or a change of meaning bumps `currentRoomStateVersion`
 *   and adds a step to `migrations` from the old version.
 * - Widening an enum in a critical field (a new agent provider or transport
 *   kind) also bumps the version, because older readers reject the new value.
 * - Never reuse a version number.
 * - The envelope (`savedRoomEnvelopeSchema`) never changes: it is how any
 *   build, older or newer, finds out enough about a file it cannot fully read
 *   to report it and end its room.
 * - No check may be stricter than what the writer guarantees: a file this
 *   reader refuses is ended, so an over-strict check would end live rooms on
 *   upgrade.
 */
import { z } from "zod";
import { parseSandboxDomains } from "@multicode/agent-adapters";
import { canonicalRoomCode, promptImageMediaTypes, savedHostIdentitySchema, type RoomServerMessage } from "@multicode/protocol";
import type { TurnHistorySnapshot, TurnRecord } from "../workspace-actions.js";
import type { PromptRecord, Remembered, RoomHostSnapshot } from "./room-host.js";
import type { SavedRoom } from "./room-state.js";

/**
 * The newest version this build writes, and the one every file is migrated
 * to when read. v2 adds `agent.claudeSandbox`; v1 builds ignore unknown
 * fields, so only a sandboxed room is written as v2 (see
 * `roomStateFileVersion`).
 */
export const currentRoomStateVersion = 2;

/**
 * The version to write `room` as: the lowest that represents it. A sandboxed
 * Claude room needs v2, so a build that predates the saved sandbox refuses it
 * rather than resuming Claude unsandboxed; any other room stays v1, which
 * those builds still resume.
 */
export function roomStateFileVersion(room: Pick<SavedRoom, "agent">): 1 | 2 {
  return room.agent.claudeSandbox ? 2 : 1;
}

const roomIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
/** A Git object ID: SHA-1 or SHA-256. These reach git as arguments, so a tampered file can't smuggle an option in. */
const objectIdPattern = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** As in the participant hello's history epoch. */
const epochPattern = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * The part of a saved room that every version shares, frozen forever: enough
 * to say which room it is, who saved it, and how to end it on the relay.
 */
export const savedRoomEnvelopeSchema = z.object({
  version: z.number().int().min(1),
  roomId: z.string().regex(roomIdPattern),
  code: z.string().refine((code) => canonicalRoomCode(code) !== undefined, "not a room code"),
  workspace: z.string(),
  /** A missing or damaged pid means "not running": never 0, which would signal our own process group. */
  pid: z.number().int().positive().exactOptional().catch(() => undefined as never),
  transport: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("relay"), url: z.string(), resumeToken: z.string().min(1) }),
    z.object({ kind: z.literal("local"), listen: z.string(), port: z.number().int().min(1).max(65_535), publicUrl: z.string().exactOptional() }),
  ]),
  /** The build that wrote the file, so a "newer" report can name it. */
  writer: z.object({ version: z.string() }).exactOptional().catch(() => undefined as never),
});

export type SavedRoomEnvelope = z.output<typeof savedRoomEnvelopeSchema>;

/** Applies to a raw file of one version and returns it in the next version's format. */
type RoomStateMigration = (raw: Record<string, unknown>) => Record<string, unknown>;

/** Migration steps by the version they read. */
export const migrations: Readonly<Record<number, RoomStateMigration>> = {
  // v2 only added the optional `agent.claudeSandbox`, so a v1 file is a v2 file without it.
  1: (raw) => ({ ...raw, version: 2 }),
};

/** Bring a raw file up to `target`, one step at a time. */
export function migrate(raw: Record<string, unknown>, registry: Readonly<Record<number, RoomStateMigration>> = migrations, target = currentRoomStateVersion): { ok: true; raw: Record<string, unknown> } | { ok: false; reason: string } {
  let current = raw;
  let version = current.version;
  while (typeof version === "number" && version < target) {
    const step = registry[version];
    if (!step) return { ok: false, reason: `no migration from v${version}` };
    current = step(current);
    if (typeof current.version !== "number" || current.version <= version) return { ok: false, reason: `the migration from v${version} did not advance the version` };
    version = current.version;
  }
  if (version !== target) return { ok: false, reason: `unexpected version ${String(version)}` };
  return { ok: true, raw: current };
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Enough of a message for the transcript to restore it: a type, and for an agent event an event with a type. */
const transcriptMessage = z.custom<RoomServerMessage>((message) =>
  isObject(message) && typeof message.type === "string" && (message.type !== "agent.event" || (isObject(message.event) && typeof message.event.type === "string")));

/** An allowlist as the CLI saves it: parseSandboxDomains' checked, lowercased list, without repeats. Also checks the conversation record's (agent-session.ts). */
export function isCheckedDomainList(domains: string[]): boolean {
  try {
    const checked = parseSandboxDomains(domains);
    return checked.length === domains.length && checked.every((domain, index) => domain === domains[index]);
  } catch {
    return false;
  }
}

/** Builds the schema for one parse, recording what had to be repaired in `warnings`. */
function savedRoomSchema(warnings: string[]) {
  /** A field that falls back to `fallback` (with a warning) when it is damaged or missing. */
  const recoverable = <T extends z.ZodType>(schema: T, fallback: z.output<T>, label: string) =>
    schema.catch(() => { warnings.push(`reset damaged ${label}`); return fallback; });
  /** An optional field that is dropped (with a warning) when it is damaged. */
  const optional = <T extends z.ZodType>(schema: T, label?: string) =>
    schema.exactOptional().catch((context) => {
      if (label && context.value !== undefined) warnings.push(`dropped damaged ${label}`);
      return undefined as never;
    });
  /** An array whose bad elements are dropped, and counted in a warning. A value that isn't an array at all becomes empty. */
  const tolerantArray = <T extends z.ZodType>(item: T, label: string) =>
    z.array(z.unknown()).catch((context) => {
      warnings.push(context.value === undefined ? `${label} were missing` : `reset damaged ${label}`);
      return [];
    }).transform((items) => {
      const kept: Array<z.output<T>> = [];
      for (const element of items) {
        const parsed = item.safeParse(element);
        if (parsed.success) kept.push(parsed.data);
      }
      if (kept.length < items.length) warnings.push(`dropped ${items.length - kept.length} of ${items.length} ${label}`);
      return kept;
    });

  const capability = z.enum(["viewer", "prompter", "reviewer", "host"]);
  const remembered = z.object({
    id: z.string(),
    name: optional(z.string()),
    // An unknown capability is dropped, not the person.
    capabilities: z.array(z.unknown()).transform((values) => values.filter((value): value is z.output<typeof capability> => {
      if (capability.safeParse(value).success) return true;
      warnings.push(`dropped unknown capability ${JSON.stringify(value)}`);
      return false;
    })),
    reviewerByInvite: optional(z.boolean()),
    reviewerRevoked: optional(z.boolean()),
    byHost: optional(z.boolean()),
    // Older builds ignore it, and give the prompter role back as they always did.
    held: optional(z.boolean()),
  });
  const author = z.object({ name: z.string(), email: z.string() });
  const queuedPrompt = z.object({
    promptId: z.string(),
    participantId: z.string(),
    participantName: z.string(),
    text: z.string(),
    model: optional(z.string()),
    effort: optional(z.string()),
    submittedAt: z.string(),
    attachments: optional(z.array(z.object({ kind: z.literal("image"), mediaType: z.enum(promptImageMediaTypes), bytes: z.number().int().nonnegative() }))),
    editedBy: optional(z.array(z.object({ participantId: z.string(), participantName: z.string() }))),
  });
  // Below zero, one person's use would pay for the others' and keep the room under its spending cap.
  const amount = z.number().transform((value) => Math.max(0, value));
  const used = { prompts: amount, tokens: amount, costUsd: optional(amount) };
  // Older builds read the totals by name and ignore who is behind each.
  const usage = z.object({ name: z.string(), ...used, participants: optional(z.array(z.object({ id: z.string(), ...used })), "usage by participant") });
  const promptRecord = z.object({ name: z.string(), text: z.string(), byHost: optional(z.boolean()), author: optional(author), editors: optional(z.array(z.object({ name: z.string(), author: optional(author) }))) });
  const transcriptEntry = z.object({ seq: z.number().int(), at: z.number(), message: transcriptMessage });
  const turnRecord = z.object({
    before: z.string().regex(objectIdPattern),
    // Not repaired: a record with a damaged `after` is dropped, like one with a damaged `before`.
    after: z.string().regex(objectIdPattern).exactOptional(),
    changed: optional(z.boolean()),
    undone: optional(z.boolean()),
    author: optional(z.string()),
  });

  const room = z.object({
    epoch: z.string().regex(epochPattern),
    transcript: z.object({
      seq: z.number().int().min(0),
      droppedThrough: recoverable(z.number().int().min(0), 0, "transcript position"),
      entries: tolerantArray(transcriptEntry, "transcript entries"),
    }),
    returning: tolerantArray(z.tuple([z.string(), remembered]), "returning participants").transform((people) => {
      // Roles are given by participant ID, so an ID under two rejoin keys would give one person's role to another. Nobody
      // can say whose it is: both join as someone new.
      const keys = new Map<string, number>();
      for (const [, { id }] of people) keys.set(id, (keys.get(id) ?? 0) + 1);
      const kept = people.filter(([, { id }]) => keys.get(id) === 1);
      if (kept.length < people.length) warnings.push(`forgot ${people.length - kept.length} returning participants who shared an ID`);
      return kept;
    }),
    queue: tolerantArray(queuedPrompt, "queue entries"),
    usage: tolerantArray(usage, "usage entries"),
    promptRecords: tolerantArray(promptRecord, "prompt records"),
    promptLimit: recoverable(z.number().int().positive().nullable(), null, "prompt limit"),
    // Older saves have none; a damaged one is dropped, and the room takes --spend-limit's instead.
    spendLimitUsd: optional(z.number().positive().nullable(), "spending cap"),
    // Credit only: damage drops the whole list, and older saves have none.
    promptAuthors: optional(z.array(z.tuple([z.string(), author])), "queued prompt authors"),
    // Older builds ignore it, and let newcomers prompt as they always did.
    demoted: optional(z.array(z.string()), "who the host stopped from prompting"),
    promptIds: optional(z.array(z.string()), "prompt ids"),
    names: optional(z.array(z.string()), "names of people who were here"),
  });
  /**
   * The Claude sandbox the room was started with (--claude-sandbox). Damage
   * fails closed: the room keeps the sandbox, with no allowed domains, and a
   * warning says so. A Codex room has no such sandbox, so the field is
   * ignored there (a tampered file can't turn a Claude-only option on).
   */
  const damagedSandbox = { allowedDomains: [] as string[] };
  const claudeSandbox = z.object({ allowedDomains: z.array(z.string()).refine(isCheckedDomainList) }).exactOptional()
    .catch((context) => (context.value === undefined ? undefined as never : damagedSandbox));
  const turns = z.object({
    turns: tolerantArray(z.tuple([z.string(), turnRecord]), "turn records"),
    completed: tolerantArray(z.string(), "completed turns"),
    active: optional(z.array(z.string()), "active turns"),
  });

  const schema = savedRoomEnvelopeSchema.extend({
    version: z.literal(currentRoomStateVersion),
    secret: z.string().regex(/^[A-Za-z0-9_-]{40,}$/),
    reviewerSecret: optional(z.string().min(1), "reviewer invite (a new one will be made)"),
    reviewerKeys: optional(z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{43}$/), x25519Pub: z.string().regex(/^[A-Za-z0-9_-]{43}$/), createdAt: z.string() })), "reviewer invites (they stop working; a new one will be made)"),
    hostIdentity: optional(savedHostIdentitySchema, "host key"),
    baseCommit: z.string().regex(objectIdPattern),
    agent: z.object({
      provider: z.enum(["codex", "claude"]),
      claudeSandbox,
      threadId: optional(z.string(), "agent thread"),
      model: optional(z.string(), "agent model"),
      effort: optional(z.string(), "agent effort"),
      mode: optional(z.string(), "agent mode"),
      // The adapter checks each turn's IDs again; a damaged list only loses conversation rewind for the saved turns.
      conversation: optional(z.array(z.object({
        turnId: z.string(),
        start: z.string().exactOptional(),
        end: z.string().exactOptional(),
        steered: z.literal(true).exactOptional(),
        first: z.literal(true).exactOptional(),
      })).max(256), "agent conversation turns"),
      // An approval mode this build does not know (one a newer build added) is dropped; the agent starts in its default.
      permissionMode: z.enum(["ask", "auto-edit", "plan", "sandboxed"]).exactOptional().catch((context) => {
        if (context.value !== undefined) warnings.push(`ignored the saved approval mode ${JSON.stringify(context.value)}, which this version does not know`);
        return undefined as never;
      }),
    }).transform((agent) => {
      if (agent.claudeSandbox === undefined) return agent;
      if (agent.provider !== "claude") {
        warnings.push("ignored a Claude sandbox saved with a Codex room");
        delete agent.claudeSandbox;
      } else if (agent.claudeSandbox === damagedSandbox) {
        warnings.push("kept the Claude sandbox with no allowed domains: its saved settings were damaged");
        agent.claudeSandbox = { allowedDomains: [] };
      }
      return agent;
    }),
    // Any string: the CLI's --name has no limits, and a stricter check would end rooms it saved.
    hostName: z.string(),
    handedTo: optional(z.string()),
    checkpoint: z.object({ sequence: z.number().int().min(0), parent: z.string().regex(objectIdPattern) }),
    room,
    turns,
  });
  return { schema, room, turns, remembered, turnRecord, promptRecord };
}

type Schemas = ReturnType<typeof savedRoomSchema>;

/* Compile-time guard: the schema's output must be exactly the interfaces it reads into. Adding a field to
   SavedRoom, RoomHostSnapshot, TurnHistorySnapshot or the records they hold without adding it here (or the
   other way round) fails to compile. */
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const schemaMatchesInterfaces: [
  Equals<z.output<Schemas["schema"]>, SavedRoom>,
  Equals<z.output<Schemas["room"]>, RoomHostSnapshot>,
  Equals<z.output<Schemas["turns"]>, TurnHistorySnapshot>,
  Equals<z.output<Schemas["remembered"]>, Remembered>,
  Equals<z.output<Schemas["turnRecord"]>, TurnRecord>,
  Equals<z.output<Schemas["promptRecord"]>, PromptRecord>,
] = [true, true, true, true, true, true];
void schemaMatchesInterfaces;

/** "transport.port: Too big" style descriptions of what failed. */
function describeIssues(error: z.ZodError): string {
  return error.issues.slice(0, 3).map((issue) => `${issue.path.length ? issue.path.join(".") : "file"}: ${issue.message}`).join("; ");
}

type ParsedEnvelope = { ok: true; envelope: SavedRoomEnvelope } | { ok: false; reason: string };

export function parseSavedRoomEnvelope(raw: unknown): ParsedEnvelope {
  const parsed = savedRoomEnvelopeSchema.safeParse(raw);
  return parsed.success ? { ok: true, envelope: parsed.data } : { ok: false, reason: describeIssues(parsed.error) };
}

type ParsedRoom =
  | { ok: true; room: SavedRoom; warnings: string[]; migratedFrom?: number }
  | { ok: false; reason: string };

/**
 * Read a saved room of this version or an older one (after migrating it).
 * Damage to a field the room can't be carried on without makes it unreadable;
 * damage elsewhere is repaired and reported in `warnings`.
 */
export function parseSavedRoom(raw: unknown, registry: Readonly<Record<number, RoomStateMigration>> = migrations): ParsedRoom {
  if (!isObject(raw)) return { ok: false, reason: "the file is not an object" };
  const fromVersion = raw.version;
  const migrated = migrate(raw, registry);
  if (!migrated.ok) return migrated;
  const warnings: string[] = [];
  const parsed = savedRoomSchema(warnings).schema.safeParse(migrated.raw);
  if (!parsed.success) return { ok: false, reason: describeIssues(parsed.error) };
  // A damaged optional field comes back as an explicit undefined; JSON has none, so a round trip drops them.
  const room = JSON.parse(JSON.stringify(parsed.data)) as SavedRoom;
  return { ok: true, room, warnings, ...(typeof fromVersion === "number" && fromVersion !== currentRoomStateVersion ? { migratedFrom: fromVersion } : {}) };
}
