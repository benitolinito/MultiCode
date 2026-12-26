import { headerStart, redactSecrets } from "@multicode/agent-adapters";
import type { AgentPlanItem, AgentQuestion, TranscriptEntry, WorkspaceDiffFile } from "@multicode/protocol";
import { participantLabel, promptAuthorText, shortParticipantId } from "@multicode/protocol";
import type { TranscriptSnapshot } from "./transcript.js";

/**
 * A room's conversation as a read-only share (`multicode share`, `/share`):
 * built field by field from the host's transcript, never by copying a room
 * message, so nothing reaches it that this file does not name.
 *
 * Left out on purpose: the agent's reasoning, command and tool output, tool
 * arguments and previews (file contents, queries, URLs), approval details
 * (full patches and arguments), working directories, usage and cost, room
 * errors and image bytes (the transcript has none). Everything kept, names
 * included, goes through `redactShareText`.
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
  /** Everyone who prompted, stopped the agent or decided something in the rows kept, in order of appearance. */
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
  /** Replace people's names with "Host" and "Participant 1", "Participant 2"…, in the text too. */
  anonymize?: boolean;
  /** The ids the host has in the room besides "host": the VS Code windows they host from. */
  hostIds?: readonly string[];
  /** Everyone in the room, so a name that only appears in the text is replaced too when anonymizing. */
  names?: readonly string[];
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
const maxNameLength = 60;
/** Before a name whose owner's id the transcript doesn't have, where an id would be. */
const nameOnly = "name:";

const redacted = "[REDACTED]";
/** Variables whose names say they hold a secret: their values are redacted wherever they appear. */
const secretName = /SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL|(?:^|_)KEY$/i;
const minimumSecretLength = 8;
/** A key or variable name that says its value is a secret: db_password, API_KEY, clientSecret, auth_token… */
// Bounded on both sides, so a long run of identifier characters (a base64 blob, say) costs little to scan.
const secretKey = String.raw`[A-Za-z0-9_.-]{0,40}(?:secret|token|passw(?:or)?d|passphrase|(?:api|account|private|access)[_-]?key|credentials?)[A-Za-z0-9_.-]{0,40}`;
/** A quote as it is written inside another string: \", \\\", '\'' or '"'"'. */
const nestedQuote = String.raw`'\\''|'"'"'|\\{1,7}["']`;
/** Quoted text, to the first quote like its opening one that isn't escaped, or else to the first quote. `name` is one no other group of the pattern has. */
const quotedText = (name: string): string => String.raw`(?:(?<${name}>${nestedQuote}|["'])(?:[^\n]*?(?<!\\)\k<${name}>|[^\n]*?\k<${name}>))`;
/** A value: quoted (spaces allowed), or a bare word. */
const secretValue = String.raw`(?:${quotedText("value")}|[^\s"',;}]{3,})`;
/** The same after a command-line flag, where only a space or a quote ends a bare word. */
const flagValue = String.raw`(?:${quotedText("value")}|[^\s"']+)`;
/** A number that is a setting rather than a secret, such as max_tokens = 4096. */
const numericSetting = (name: string, value: string) => /^[^"'A-Za-z]*$/.test(value) && !/passw|passphrase/i.test(name);
const openingQuote = new RegExp(`^(?:${nestedQuote}|["'])`);
const quotedLike = (value: string) => { const quote = openingQuote.exec(value)?.[0] ?? ""; return `${quote}${redacted}${quote}`; };

/** Command-line clients that take a password in a short flag, which means something else in other programs. */
const passwordFlags: Array<[client: RegExp, flag: RegExp]> = [
  [/\b(?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump)\b/, new RegExp(String.raw`(\s-p)${flagValue}`, "g")],
  [/\bsshpass\b/, new RegExp(String.raw`(\s-p\s?)${flagValue}`, "g")],
  [/\bredis-cli\b/, new RegExp(String.raw`(\s-a\s)${flagValue}`, "g")],
];
function redactPasswordFlags(line: string): string {
  let result = line;
  for (const [client, flag] of passwordFlags) {
    const at = result.search(client);
    if (at >= 0) result = result.slice(0, at) + result.slice(at).replace(flag, `$1${redacted}`);
  }
  return result;
}

// Prompts and patches are other people's text, up to 200,000 characters at once, and this runs in the host's own process:
// every repeat is bounded, or its matches can't overlap, so the time stays in proportion to the text.
const secretPatterns: Array<[RegExp, string | ((...groups: string[]) => string)]> = [
  // PEM private keys, through their end line (or the end of the text, when it was cut).
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, redacted],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, redacted],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, redacted],
  [/\b(?:xox[abeposr]|xapp)-[A-Za-z0-9-]{10,}/g, redacted],
  // GitLab, Hugging Face, SendGrid, Google OAuth, DigitalOcean, Shopify and PyPI.
  [/\b(?:gl(?:pat|dt|rt|ptt)-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{30,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|ya29\.[A-Za-z0-9_-]{20,}|GOCSPX-[A-Za-z0-9_-]{20,}|do[op]_v1_[a-f0-9]{64}|shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}|pypi-[A-Za-z0-9_-]{50,})/g, redacted],
  // Webhook addresses: whoever has one can post.
  [/(\bhooks\.slack\.com\/(?:services|workflows|triggers)\/)[A-Za-z0-9_/-]+/g, `$1${redacted}`],
  [/(\bdiscord(?:app)?\.com\/api\/(?:v\d{1,2}\/)?webhooks\/)[A-Za-z0-9_/-]+/g, `$1${redacted}`],
  [/\bAIza[0-9A-Za-z_-]{35}/g, redacted],
  [/\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g, redacted],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, redacted],
  // JSON Web Tokens: three base64url parts, the first a JSON header.
  [/\beyJ[A-Za-z0-9_-]{10,2000}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, redacted],
  // Credentials in a URL, scheme://user:password@host, up to the last @ before the host: a password may hold an @.
  // A long name with no password is a token.
  [/(?<=[a-z0-9]:\/\/)(?:[^\s/?#@:]*:[^\s/?#]*|[^\s/?#@:]{20,})@/gi, `${redacted}@`],
  // The signature or key in a signed link.
  [/([?&](?:key|sig|signature|x-(?:amz|goog)-signature)=)[^\s&"'#]{16,}/gi, `$1${redacted}`],
  // curl -u user:password (also --user, --proxy-user, and the end of flags run together, -su): the user stays.
  [new RegExp(String.raw`((?:^|\s)(?:-[A-Za-z]{0,8}[uU]|--user|--proxy-user)(?:\s+|=))(${nestedQuote}|["'])([^:"'\n]+):(?:[^\n]+?(?<!\\)\2|[^\n]+?\2)`, "g"), `$1$2$3:${redacted}$2`],
  [/((?:^|\s)(?:-[A-Za-z]{0,8}[uU]|--user|--proxy-user)(?:\s+|=))([^\s:"']+):[^\s"']+/g, `$1$2:${redacted}`],
  // Cookies, whole: in a header, and in curl's -b name=value (a -b without one names a file).
  [new RegExp(String.raw`(${headerStart("cookie")})[^\s"'=;]{1,200}=[^"'\n]*`, "gi"), `$1${redacted}`],
  [/((?:^|\s)(?:-b|--cookie)(?:\s+|=)(?:\\{0,7}["'])?)[^\s"'=;]{1,200}=(?:(?<=["'][^\s"'=;]{1,200}=)[^"'\n]*|[^\s"']+)/g, `$1${redacted}`],
  // Python requests: auth=("user", "password").
  [new RegExp(String.raw`(\bauth\s{0,4}=\s{0,4}\(\s{0,4}\\{0,7}(?:"[^"\n]{0,200}"|'[^'\n]{0,200}')\s{0,4},\s{0,4})(${quotedText("value")})`, "g"), (_match, start, value) => `${start}${quotedLike(value ?? "")}`],
  [/[^\n]+/g, redactPasswordFlags],
  // Command-line flags: --password=x, --password x, --token "a b", --api-key x, --registry-password x…
  [new RegExp(String.raw`(--(?:[a-z0-9]{1,20}-){0,3}(?:password|passwd|pass|token|auth-token|api[-_]?key|secret|client-secret|access[-_]?key)(?:=|\s+))(?!-)${flagValue}`, "gi"), `$1${redacted}`],
  // Assignments and keys, any case, quoted or not: export db_password=x, PASSWORD='a b', password: x, "apiKey": "x".
  [new RegExp(String.raw`(?<![A-Za-z0-9_.-])((?:${nestedQuote}|["'])?)(${secretKey})\1(\s*[=:]\s*)(${secretValue})`, "gi"), (match, quote, name, separator, value) => numericSetting(name ?? "", value ?? "") ? match : `${quote}${name}${quote}${separator}${quotedLike(value ?? "")}`],
];

/**
 * `text` with credentials replaced by [REDACTED], best effort: the values of
 * the environment's secret-looking variables, keys by their well-known shapes,
 * private keys, URL and curl credentials, Authorization and Cookie headers,
 * password flags, and secret assignments; then the workspace path as `.` and the home directory as `~`.
 */
export function redactShareText(text: string, options: Pick<ShareOptions, "environment" | "workspacePath" | "home"> = {}): string {
  const environment = options.environment ?? process.env;
  let result = redactSecrets(text, environment);
  const values = Object.entries(environment)
    .filter(([name, value]) => secretName.test(name) && typeof value === "string" && value.trim().length >= minimumSecretLength)
    .map(([, value]) => (value as string).trim())
    .sort((left, right) => right.length - left.length);
  for (const value of values) result = result.split(value).join(redacted);
  for (const [pattern, replacement] of secretPatterns) result = result.replace(pattern, replacement as string);
  // The workspace first: it is usually inside the home directory.
  for (const [prefix, shown] of [[options.workspacePath, "."], [options.home, "~"]] as const) {
    if (prefix && prefix.length > 1) result = result.replace(folderPattern(prefix), shown);
  }
  return result;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A folder's path as text may write it. Windows takes any case and either slash, JSON doubles the backslashes, and Git Bash and WSL write C: as /c and /mnt/c. */
function folderPattern(folder: string): RegExp {
  const [drive = "", ...names] = folder.split(/[\\/]+/).filter(Boolean);
  if (!/^[A-Za-z]:$/.test(drive) || !names.length) return new RegExp(escapeRegExp(folder), "g");
  const letter = drive.charAt(0);
  return new RegExp(String.raw`(?:${letter}(?::|%3A)|(?:/mnt|/cygdrive)?/${letter})${names.map((part) => String.raw`(?:\\{1,8}|/{1,2})${escapeRegExp(part)}`).join("")}`, "gi");
}

/** `value` cut to at most `limit` UTF-16 units, never between the two halves of a surrogate pair. */
export function clipText(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const last = value.charCodeAt(limit - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

/** Claude's file tools, whose summary is the display name and the file's path. */
const fileTools = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** The share of a host's transcript; see `ShareDocument` for what it leaves out. */
export function buildShareDocument(transcript: Pick<TranscriptSnapshot, "entries" | "droppedThrough">, options: ShareOptions): ShareDocument {
  let shortened = false;
  const clean = (text: string, limit = maxShareRowText): string => {
    const value = redactShareText(text, options);
    if (value.length <= limit) return value;
    shortened = true;
    return clipText(value, limit) + "…";
  };
  const name = (value: string): string => clipText(redactShareText(value, options).replace(/\s+/g, " ").trim(), maxNameLength);
  const host = name(options.host) || "Host";
  const isHost = (id: string): boolean => id === "host" || Boolean(options.hostIds?.includes(id));
  /** Everyone the transcript names, by id: who prompted, edited a prompt or stopped a turn, then who only decided something. */
  const everyone = new Map<string, string>([["host", options.host]]);
  /** The names the host goes by, one for each window they host from. */
  const hostNames = new Set([options.host]);
  /** Every name each id had: someone can come back under another one. */
  const namesOf = new Map<string, Set<string>>();
  const meet = (id: string, own: string): void => {
    if (isHost(id)) { hostNames.add(own); return; }
    everyone.set(id, own);
    namesOf.set(id, (namesOf.get(id) ?? new Set()).add(own));
  };
  /**
   * Who an event says decided. It has only the name as the room showed it (`participantLabel`): the host's alone, or a
   * name with the start of its id, which tells them from everyone of that name. A name alone stands for the one person who
   * had it, or for nobody in particular when several had it in turn.
   */
  const decider = (shown: string): string => {
    if (hostNames.has(shown)) return "host";
    const [, own = shown, short] = /^(.*) \(([0-9a-f]{8})\)$/s.exec(shown) ?? [];
    const matches = [...everyone.keys()].filter((id) => id !== "host" && namesOf.get(id)?.has(own) && (!short || id.startsWith(short)));
    return (matches.length === 1 ? matches[0] : undefined) ?? short ?? `${nameOnly}${own}`;
  };
  const entries = transcript.entries as TranscriptEntry[];
  for (const { message } of entries) {
    if (message.type === "prompt.started" || message.type === "prompt.steered") {
      for (const { participantId, participantName } of [message.prompt, ...(message.prompt.editedBy ?? [])]) meet(participantId, participantName);
    } else if (message.type === "agent.interrupt.requested") meet(message.participantId, message.name);
  }
  for (const { message } of entries) {
    if (message.type !== "agent.event" || (message.event.type !== "approval.resolved" && message.event.type !== "input.answered") || !message.event.actorName) continue;
    const shown = message.event.actorName, id = decider(shown);
    if (!everyone.has(id)) meet(id, shown.replace(id.startsWith(nameOnly) ? "" : ` (${id})`, ""));
  }
  const people = [...everyone].map(([id, own]) => ({ id, name: own, host: id === "host" }));
  const aliases = new Map<string, string>();
  const alias = (id: string): string => {
    if (!aliases.has(id)) aliases.set(id, `Participant ${aliases.size + 1}`);
    return aliases.get(id) as string;
  };
  /** Someone's name, with their id where the room would add it. */
  const labelled = (id: string): string => {
    const own = everyone.get(id) ?? "", id8 = !id.startsWith(nameOnly) && participantLabel({ participants: people }, { id, name: own }) !== own;
    return `${name(own) || "Someone"}${id8 ? ` (${shortParticipantId(id)})` : ""}`;
  };
  const person = (id: string): string => isHost(id) ? options.anonymize ? "Host" : host : options.anonymize ? alias(id) : labelled(id);

  const rows: ShareRow[] = [];
  const keyed = new Map<string, ShareRow>();
  const keep = (key: string | undefined, row: ShareRow): void => {
    rows.push(row);
    if (key) keyed.set(key, row);
  };
  /** The row of a request that was just answered. A later request can have its id, and isn't this one. */
  const settle = (key: string): ShareRow | undefined => {
    const row = keyed.get(key);
    keyed.delete(key);
    return row;
  };
  /** A tool as its name only, never its arguments; a Claude file tool's path too when it is inside the workspace. */
  const toolText = (event: { toolName: string; displayName: string; summary?: string }): string => {
    const shown = clean(event.displayName, 200);
    const prefix = `${event.displayName}: `;
    if (!fileTools.has(event.toolName) || !event.summary?.startsWith(prefix)) return shown;
    const target = redactShareText(event.summary.slice(prefix.length), options);
    return /^\.\/[^\n]{1,500}$/.test(target) && !target.split("/").includes("..") ? `${shown}: ${target.slice(2)}` : shown;
  };
  const questions = new Map<string, AgentQuestion[]>();
  let diff: ShareDocument["diff"];

  for (const entry of entries) {
    const { message, at } = entry;
    switch (message.type) {
      case "prompt.started":
      case "prompt.steered": {
        const prompt = message.prompt;
        const images = prompt.attachments?.filter((attachment) => attachment.kind === "image").length ?? 0;
        const by = promptAuthorText(prompt, ({ id }) => person(id));
        keep(undefined, { at, kind: message.type === "prompt.steered" ? "steer" : "prompt", by, ...(isHost(prompt.participantId) ? { host: true as const } : {}), text: clean(prompt.text), ...(images ? { images } : {}) });
        break;
      }
      case "agent.interrupt.requested":
        keep(undefined, { at, kind: "interrupt", by: person(message.participantId) });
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
        // Nothing that was asked before is still open.
        if (event.type === "turn.completed" || event.type === "agent.exited" || event.type === "agent.started") for (const key of keyed.keys()) if (/^(?:approval|input):/.test(key)) keyed.delete(key);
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
            keep(`item:${event.turnId}:${event.itemId}`, { at, kind: "tool", text: toolText(event) });
            break;
          case "tool.completed": {
            const row = keyed.get(`item:${event.turnId}:${event.itemId}`);
            if (row?.kind === "tool") row.ok = event.status === "completed";
            else keep(`item:${event.turnId}:${event.itemId}`, { at, kind: "tool", text: toolText(event), ok: event.status === "completed" });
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
            const row = settle(`approval:${event.requestId}`);
            const by = event.withdrawn || !event.actorName ? undefined : person(decider(event.actorName));
            // A plan sent back carries what the reviewer asked to change: room text, cleaned (and anonymized) as a prompt is.
            const feedback = !event.withdrawn && event.decision === "decline" && typeof event.feedback === "string" && event.feedback.trim() ? clean(event.feedback.trim(), 4_000) : undefined;
            const text = event.withdrawn ? "The request was withdrawn." : event.decision === "accept" ? (event.scope === "session" ? "Approved for the session." : "Approved.") : feedback ? `Sent back with changes: ${feedback}` : event.decision === "decline" ? "Declined." : "Cancelled.";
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
            const row = settle(`input:${event.requestId}`);
            if (row?.kind !== "question") break;
            const asked = questions.get(event.requestId) ?? [];
            row.answer = clean(Object.entries(event.answers).map(([id, value]) => {
              const label = asked.find((question) => question.id === id)?.header;
              const answer = Array.isArray(value) ? value.join(", ") : value;
              return label && asked.length > 1 ? `${label}: ${answer}` : answer;
            }).join("\n"), 4_000);
            if (event.actorName) row.by = person(decider(event.actorName));
            break;
          }
          case "input.cancelled": {
            const row = settle(`input:${event.requestId}`);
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
            keep(undefined, { at, kind: "event", text: "The agent stopped." });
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

  if (options.anonymize) {
    // Everyone in the room gets a pseudonym, also those who only appear in the text.
    for (const known of options.names ?? []) if (!hostNames.has(known) && ![...namesOf.values()].some((names) => names.has(known))) { everyone.set(`${nameOnly}${known}`, known); alias(`${nameOnly}${known}`); }
    // A name with its id is one person's; a name alone is the host's, or its first owner's.
    const hidden = [...aliases].flatMap(([id, pseudonym]) => [...(namesOf.get(id) ?? [everyone.get(id) ?? ""])].map((own) => [name(own), id, pseudonym] as const));
    const replace = pseudonymize([...[...hostNames].map((own) => [name(own), "Host"] as [string, string]),
      ...hidden.filter(([, id]) => !id.startsWith(nameOnly)).map(([own, id, pseudonym]) => [`${own} (${shortParticipantId(id)})`, pseudonym] as [string, string]),
      ...hidden.map(([own, , pseudonym]) => [own, pseudonym] as [string, string])]);
    for (const row of rows) {
      if ("text" in row) row.text = replace(row.text);
      if (row.kind === "question" && row.answer !== undefined) row.answer = replace(row.answer);
      if (row.kind === "plan") row.items = row.items.map((item) => ({ ...item, text: replace(item.text) }));
    }
    if (diff) diff = { ...diff, files: diff.files.map((file) => ({ ...file, path: replace(file.path) })), ...(diff.patch !== undefined ? { patch: replace(diff.patch) } : {}) };
  }

  let truncated = transcript.droppedThrough > 0;
  let size = rows.reduce((total, row) => total + jsonBytes(row), 0);
  while (rows.length > 1 && size > maxShareRowsBytes) {
    size -= jsonBytes(rows.shift() as ShareRow);
    truncated = true;
  }
  const named: string[] = [];
  for (const row of rows) {
    const by = "by" in row ? row.by : undefined;
    if (by && !named.includes(by)) named.push(by);
  }
  const first = rows[0]?.at;
  return {
    version: 1,
    host: options.anonymize ? "Host" : host,
    agent: name(options.agent) || "Agent",
    createdAt: options.now ?? Date.now(),
    ...(first !== undefined ? { startedAt: first } : {}),
    truncated,
    shortened,
    people: named,
    rows,
    ...(diff ? { diff } : {}),
  };
}

/**
 * Replaces each name, whole word and any case, with its pseudonym; a name of several words also by each word of three
 * letters or more (a first name alone), and every email address, which names someone too.
 */
function pseudonymize(names: Array<[string, string]>): (text: string) => string {
  const pairs = new Map<string, string>();
  for (const [full, pseudonym] of names) {
    const lower = full.toLowerCase();
    if (lower.length >= 2 && !pairs.has(lower)) pairs.set(lower, pseudonym);
    for (const part of lower.split(" ")) if (part.length >= 3 && !pairs.has(part)) pairs.set(part, pseudonym);
  }
  const ordered = [...pairs].sort(([left], [right]) => right.length - left.length);
  const pattern = ordered.length ? new RegExp(String.raw`(?<![\p{L}\p{N}_])(?:${ordered.map(([key]) => escapeRegExp(key)).join("|")})(?![\p{L}\p{N}_])`, "giu") : undefined;
  return (text) => {
    // Only from the start of a run of these characters: trying each one in turn would take quadratic time.
    const withoutEmail = text.replace(/(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu, "[email]");
    return pattern ? withoutEmail.replace(pattern, (match) => pairs.get(match.toLowerCase()) ?? match) : withoutEmail;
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
