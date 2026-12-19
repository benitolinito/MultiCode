import { redactSecrets } from "@multicode/agent-adapters";
import type { AgentPlanItem, AgentQuestion, TranscriptEntry, WorkspaceDiffFile } from "@multicode/protocol";
import type { TranscriptSnapshot } from "./transcript.js";

/**
 * A room's conversation as a read-only share (`multicode share`, `/share`):
 * built field by field from the host's transcript, never by copying a room
 * message, so nothing reaches it that this file does not name.
 *
 * Left out on purpose: the agent's reasoning, command and tool output, tool
 * previews (file contents), approval details (full patches and arguments),
 * working directories, usage and cost, room errors and image bytes (the
 * transcript has none). What is kept goes through `redactShareText`.
 */
export interface ShareDocument {
  version: 1;
  host: string;
  agent: string;
  /** When the share was made, in milliseconds. */
  createdAt: number;
  /** When the first entry it holds happened, if any. */
  startedAt?: number;
  /** The room dropped its oldest conversation for space, or the share dropped its oldest rows: earlier activity is missing. */
  truncated: boolean;
  /** Some long entries were cut short. */
  shortened: boolean;
  /** Everyone who prompted, stopped the agent or decided something, in order of appearance. */
  people: string[];
  rows: ShareRow[];
  /** The latest workspace diff: its files always, the patch only when the host asked for it. */
  diff?: { files: WorkspaceDiffFile[]; additions: number; deletions: number; patch?: string; truncated?: boolean };
}

export type ShareRow = { at: number } & (
  | { kind: "prompt" | "steer"; by: string; host?: true; text: string; images?: number }
  | { kind: "reply"; text: string }
  | { kind: "command"; text: string; ok?: boolean }
  | { kind: "tool"; text: string; ok?: boolean }
  | { kind: "plan"; items: AgentPlanItem[] }
  | { kind: "decision"; text: string; by?: string }
  | { kind: "question"; text: string; answer?: string; by?: string }
  | { kind: "interrupt"; by: string }
  | { kind: "event"; text: string }
);

export interface ShareOptions {
  host: string;
  agent: string;
  /** Include the latest diff's patch text, which may contain private code. */
  patches?: boolean;
  /** Replace people's names with "Host" and "Participant 1", "Participant 2"… */
  anonymize?: boolean;
  /** Shown as `.` wherever it appears. */
  workspacePath?: string;
  /** Shown as `~` wherever it appears. */
  home?: string;
  /** Whose secret-looking variables' values are redacted; the host's own environment by default. */
  environment?: NodeJS.ProcessEnv;
  now?: number;
}

/** The most one entry keeps, in characters; the transcript already caps an event at 60,000. */
export const maxShareRowText = 20_000;
/** The most of a patch a share keeps, in characters. */
export const maxSharePatch = 200_000;
/** The most all rows together take, as JSON; the oldest go first past it. */
export const maxShareRowsBytes = 3 * 1024 * 1024;

const redacted = "[REDACTED]";
/** Variables whose names say they hold a secret: their values are redacted wherever they appear. */
const secretName = /SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL|(?:^|_)KEY$/i;
const minimumSecretLength = 8;

const secretPatterns: Array<[RegExp, string]> = [
  // PEM private keys, through their end line (or the end of the text, when it was cut).
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, redacted],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, redacted],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, redacted],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, redacted],
  [/\bAIza[0-9A-Za-z_-]{35}/g, redacted],
  [/\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g, redacted],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, redacted],
  // JSON Web Tokens: three base64url parts, the first a JSON header.
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, redacted],
  // Credentials in a URL: scheme://user:password@host.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${redacted}@`],
  // Environment-style assignments: API_TOKEN=…, export DB_PASSWORD="…", SECRET_KEY: …
  [/\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY)[A-Z0-9_]*)(\s*[=:]\s*)(["']?)(?=[^\s"']*[A-Za-z])[^\s"']{6,}\3/g, `$1$2$3${redacted}$3`],
  // Quoted keys in JSON or YAML: "apiKey": "…", client_secret: '…'
  [/((["']?)(?:api[_-]?key|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|password|passwd)\2\s*:\s*)(["'])[^"'\s]{6,}\3/gi, `$1$3${redacted}$3`],
];

/**
 * `text` with credentials replaced by [REDACTED], best effort: the values of
 * the environment's secret-looking variables, keys by their well-known shapes,
 * private keys, URL credentials and secret assignments; then the workspace
 * path as `.` and the home directory as `~`.
 */
export function redactShareText(text: string, options: Pick<ShareOptions, "environment" | "workspacePath" | "home"> = {}): string {
  const environment = options.environment ?? process.env;
  let result = redactSecrets(text, environment);
  const values = Object.entries(environment)
    .filter(([name, value]) => secretName.test(name) && typeof value === "string" && value.trim().length >= minimumSecretLength)
    .map(([, value]) => (value as string).trim())
    .sort((left, right) => right.length - left.length);
  for (const value of values) result = result.split(value).join(redacted);
  for (const [pattern, replacement] of secretPatterns) result = result.replace(pattern, replacement);
  // The workspace first: it is usually inside the home directory.
  for (const [prefix, shown] of [[options.workspacePath, "."], [options.home, "~"]] as const) {
    if (prefix && prefix.length > 1) result = result.split(prefix).join(shown);
  }
  return result;
}

/** The share of a host's transcript; see `ShareDocument` for what it leaves out. */
export function buildShareDocument(transcript: Pick<TranscriptSnapshot, "entries" | "droppedThrough">, options: ShareOptions): ShareDocument {
  let shortened = false;
  const clean = (text: string, limit = maxShareRowText): string => {
    const value = redactShareText(text, options);
    if (value.length <= limit) return value;
    shortened = true;
    return value.slice(0, limit) + "…";
  };
  const aliases = new Map<string, string>();
  const person = (name: string | undefined, host = false): string => {
    const shown = (name ?? "").trim().slice(0, 60) || (host ? options.host : "Someone");
    if (!options.anonymize) return shown;
    if (host || shown === options.host) return "Host";
    if (!aliases.has(shown)) aliases.set(shown, `Participant ${aliases.size + 1}`);
    return aliases.get(shown) as string;
  };
  const people: string[] = [];
  const met = (name: string): string => { if (!people.includes(name)) people.push(name); return name; };

  const rows: ShareRow[] = [];
  const keyed = new Map<string, ShareRow>();
  const keep = (key: string | undefined, row: ShareRow): void => {
    rows.push(row);
    if (key) keyed.set(key, row);
  };
  const questions = new Map<string, AgentQuestion[]>();
  let diff: ShareDocument["diff"];

  for (const entry of transcript.entries as TranscriptEntry[]) {
    const { message, at } = entry;
    switch (message.type) {
      case "prompt.started":
      case "prompt.steered": {
        const prompt = message.prompt;
        const host = prompt.participantId === "host";
        const images = prompt.attachments?.filter((attachment) => attachment.kind === "image").length ?? 0;
        keep(undefined, { at, kind: message.type === "prompt.steered" ? "steer" : "prompt", by: met(person(prompt.participantName, host)), ...(host ? { host: true as const } : {}), text: clean(prompt.text), ...(images ? { images } : {}) });
        break;
      }
      case "agent.interrupt.requested":
        keep(undefined, { at, kind: "interrupt", by: met(person(message.name, message.participantId === "host")) });
        break;
      case "workspace.diff": {
        const files = (message.diff.files ?? []).map((file) => ({ path: clean(file.path, 500), additions: file.additions, deletions: file.deletions, ...(file.binary ? { binary: true } : {}) }));
        const sum = (field: "additions" | "deletions") => message.diff[field] ?? files.reduce((total, file) => total + file[field], 0);
        let patch: string | undefined;
        if (options.patches && !message.diff.text.startsWith("Unable to read workspace diff:")) patch = clean(message.diff.text, maxSharePatch);
        diff = { files, additions: sum("additions"), deletions: sum("deletions"), ...(patch !== undefined ? { patch } : {}), ...(message.diff.truncated ? { truncated: true } : {}) };
        break;
      }
      case "agent.event": {
        const event = message.event;
        switch (event.type) {
          case "agent.message.delta":
          case "agent.message.completed": {
            const key = `reply:${event.turnId}:${event.itemId}`;
            const row = keyed.get(key);
            const previous = row?.kind === "reply" ? row.text : "";
            const text = event.type === "agent.message.delta" ? previous + event.text : event.text || previous;
            if (row?.kind === "reply") row.text = text;
            else keep(key, { at, kind: "reply", text });
            break;
          }
          case "command.started":
            keep(`item:${event.turnId}:${event.itemId}`, { at, kind: "command", text: clean(event.command, 2_000) });
            break;
          case "command.exited": {
            const row = keyed.get(`item:${event.turnId}:${event.itemId}`);
            if (row?.kind === "command") row.ok = event.exitCode === 0;
            break;
          }
          case "tool.started":
            keep(`item:${event.turnId}:${event.itemId}`, { at, kind: "tool", text: clean([event.displayName, event.summary].filter(Boolean).join(": "), 2_000) });
            break;
          case "tool.completed": {
            const row = keyed.get(`item:${event.turnId}:${event.itemId}`);
            if (row?.kind === "tool") row.ok = event.status === "completed";
            else keep(`item:${event.turnId}:${event.itemId}`, { at, kind: "tool", text: clean(event.displayName, 2_000), ok: event.status === "completed" });
            break;
          }
          case "plan.updated": {
            const items = event.items.slice(0, 50).map((item) => ({ text: clean(item.text, 500), status: item.status }));
            const row = keyed.get(`plan:${event.turnId}`);
            if (row?.kind === "plan") row.items = items;
            else keep(`plan:${event.turnId}`, { at, kind: "plan", items });
            break;
          }
          case "approval.requested":
            keep(`approval:${event.requestId}`, { at, kind: "decision", text: `Asked to approve ${approvalKindText(event.request?.kind)}.` });
            break;
          case "approval.resolved": {
            const row = keyed.get(`approval:${event.requestId}`);
            const by = event.withdrawn || !event.actorName ? undefined : met(person(event.actorName, event.actorName === options.host));
            const text = event.withdrawn ? "The request was withdrawn." : event.decision === "accept" ? (event.scope === "session" ? "Approved for the session." : "Approved.") : event.decision === "decline" ? "Declined." : "Cancelled.";
            if (row?.kind === "decision") { row.text = `${row.text.replace(/\.$/, "")}: ${text.charAt(0).toLowerCase()}${text.slice(1)}`; if (by) row.by = by; }
            // A session grant answers requests that were never published.
            else if (event.scope === "session" && !event.withdrawn) keep(undefined, { at, kind: "decision", text: "Allowed by a session approval.", ...(by ? { by } : {}) });
            break;
          }
          case "input.requested":
            questions.set(event.requestId, event.questions);
            keep(`input:${event.requestId}`, { at, kind: "question", text: clean(event.questions.map((question) => question.question).join("\n"), 4_000) });
            break;
          case "input.answered": {
            const row = keyed.get(`input:${event.requestId}`);
            if (row?.kind !== "question") break;
            const asked = questions.get(event.requestId) ?? [];
            row.answer = clean(Object.entries(event.answers).map(([id, value]) => {
              const label = asked.find((question) => question.id === id)?.header;
              const answer = Array.isArray(value) ? value.join(", ") : value;
              return label && asked.length > 1 ? `${label}: ${answer}` : answer;
            }).join("\n"), 4_000);
            if (event.actorName) row.by = met(person(event.actorName, event.actorName === options.host));
            break;
          }
          case "input.cancelled": {
            const row = keyed.get(`input:${event.requestId}`);
            if (row?.kind === "question") row.answer = "No answer.";
            break;
          }
          case "turn.completed":
            if (event.status === "interrupted" || event.status === "failed") keep(undefined, { at, kind: "event", text: event.status === "failed" ? "The turn failed." : "The turn was interrupted." });
            break;
          case "agent.error":
            keep(undefined, { at, kind: "event", text: clean(`Error: ${event.message}`, 2_000) });
            break;
          case "agent.exited":
            keep(undefined, { at, kind: "event", text: `${options.agent} stopped.` });
            break;
          // Everything else stays out: reasoning, command and tool output, statuses, undo and usage events.
          default:
            break;
        }
        break;
      }
      // Room errors and anything else the transcript keeps are not part of the share.
      default:
        break;
    }
  }

  // Replies are cleaned once complete: a secret split across deltas is only found in the whole text.
  for (const row of rows) if (row.kind === "reply") row.text = clean(row.text);

  let truncated = transcript.droppedThrough > 0;
  let size = rows.reduce((total, row) => total + jsonBytes(row), 0);
  while (rows.length > 1 && size > maxShareRowsBytes) {
    size -= jsonBytes(rows.shift() as ShareRow);
    truncated = true;
  }
  const first = rows[0]?.at;
  return {
    version: 1,
    host: person(options.host, true),
    agent: options.agent.slice(0, 60),
    createdAt: options.now ?? Date.now(),
    ...(first !== undefined ? { startedAt: first } : {}),
    truncated,
    shortened,
    people,
    rows,
    ...(diff ? { diff } : {}),
  };
}

function jsonBytes(value: unknown): number { return Buffer.byteLength(JSON.stringify(value), "utf8"); }

/** An approval's kind as the share names it: never its details. */
function approvalKindText(kind: string | undefined): string {
  switch (kind) {
    case "command": return "a command";
    case "file-change": return "a file change";
    case "plan": return "a plan";
    case "permissions": return "more permissions";
    case "network": return "network access";
    case "tool": return "a tool call";
    default: return "an action";
  }
}
