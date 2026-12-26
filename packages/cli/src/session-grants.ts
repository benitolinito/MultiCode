import { lstatSync, readlinkSync } from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";
import { isNetworkPath } from "@multicode/agent-adapters";
import { approvalView, sessionGrantOptionId, type AgentEvent, type ApprovalDecision, type ApprovalOption, type ApprovalScope, type ResolveDecisionOptions, type SessionGrant } from "@multicode/protocol";

/*
 * "Allow this command for the session", managed by the host (owner decision, docs/design/hardening/DECISIONS.md).
 *
 * - Only the host or a reviewer grants, by accepting a request that offered it; RoomHost checks the offer remotely.
 * - A grant is one exact command in one exact directory: never a prefix or pattern. It also holds what each name in
 *   the command led to: once a file is replaced by a link to another, the command asks again.
 * - A reviewer's grant lasts as long as the role: when the host takes it away, or it lapses, their commands ask again.
 * - MultiCode answers a matching request itself with a plain accept. The agent's settings are never written, and
 *   Codex's acceptForSession is never sent, so nothing outlives this process.
 * - Grants are announced to the whole room when made and when revoked, and revoked on a mode change, an agent
 *   restart, a resumed room (they are never saved) and `/revoke-grants`.
 */

type Requested = Extract<AgentEvent, { type: "approval.requested" }>;
/** `targets`: where the directory and each name in the command lead, with links followed (commandTargets). `outside`: Claude asked to run it outside its sandbox, so a grant made inside never covers it (nor the reverse). */
type Subject = { command: string; cwd: string; targets: string[]; outside?: true };

/**
 * Programs a session grant can cover: nothing in the workspace changes what they do. Every other program is refused,
 * since package managers, test runners, build tools, interpreters and tools that load config as code run whatever the
 * repository says, and new ones appear all the time. Git is refused too: it honours the config (diff drivers, textconv,
 * gpg.program, fsmonitor) of whatever repository it discovers, and a directory holding plain HEAD, config, objects/ and
 * refs/ files is one, so the agent can plant a repository AgentPolicy's `.git` protection never sees.
 */
const grantablePrograms = new Set(["ls", "cat", "head", "tail", "wc", "grep", "rg", "pwd", "echo", "mkdir"]);
/**
 * An unquoted word of characters the shell reads as themselves; anything else (`$`, a backslash, `<`, `*`, `#`, `!`,
 * braces, `~`, and `^`, which zsh's extended globbing reads as a pattern...) is grammar.
 */
const plainWord = /^[A-Za-z0-9_./:@%+=,-]+/;
/** The only redirections read as plain, and only at the end of a command: errors sent to the output or discarded. */
const quietRedirections = ["2>&1", "2>/dev/null"];

type Word = { text: string; quoted: boolean; redirection?: true };

/**
 * The command's simple commands as words with their quotes removed, or undefined when it uses any shell grammar beyond
 * plain words, whole-word quotes, an option's value quoted to the end of its word (`--include='*.ts'`), `2>&1`,
 * `2>/dev/null`, `;`, `&&`, `||`, `|` and newlines: substitutions, expansions, other redirections, globs, escapes,
 * grouping, comments, background jobs, or any other quote inside a word.
 */
function simpleCommands(command: string): Word[][] | undefined {
  const segments: Word[][] = [[]];
  const words = () => segments[segments.length - 1] as Word[];
  // Only these end a word; a non-breaking space, say, is part of it to the shell.
  const ends = (character: string | undefined) => character === undefined || " \t\n;|&".includes(character);
  let index = 0;
  while (index < command.length) {
    const character = command[index] as string;
    if (character === " " || character === "\t") { index += 1; continue; }
    if (command.startsWith("&&", index) || command.startsWith("||", index)) { segments.push([]); index += 2; continue; }
    if (character === "\n" || character === ";" || character === "|") { segments.push([]); index += 1; continue; }
    if (character === "'" || character === '"') {
      const end = command.indexOf(character, index + 1);
      if (end < 0 || !ends(command[end + 1])) return undefined;
      const text = command.slice(index + 1, end);
      if (character === '"' && /[$`\\!]/.test(text)) return undefined;
      words().push({ text, quoted: true });
      index = end + 1;
      continue;
    }
    const redirection = quietRedirections.find((form) => command.startsWith(form, index) && ends(command[index + form.length]));
    if (redirection) { words().push({ text: redirection, quoted: false, redirection: true }); index += redirection.length; continue; }
    const plain = plainWord.exec(command.slice(index))?.[0];
    if (!plain) return undefined;
    let end = index + plain.length, text = plain;
    const quote = command[end];
    if (plain.endsWith("=") && (quote === "'" || quote === '"')) {
      const close = command.indexOf(quote, end + 1);
      if (close < 0) return undefined;
      const value = command.slice(end + 1, close);
      if (quote === '"' && /[$`\\!]/.test(value)) return undefined;
      text += value;
      end = close + 1;
    }
    if (!ends(command[end])) return undefined;
    words().push({ text, quoted: false });
    index = end;
  }
  return segments;
}

/**
 * Whether a command may run code the repository defines, or can't be read well enough to tell. Never grantable: the agent
 * could change what it does between runs. Fails closed: only programs on a short allowlist, written as plain words, can be
 * granted; refusing a grant only means asking again.
 */
export function runsRepositoryCode(command: string): boolean {
  const segments = simpleCommands(command);
  if (!segments) return true;
  for (const words of segments) {
    const [first, ...rest] = words;
    if (!first) continue;
    // The program must be written plainly: `!`, reserved words, assignments, wrappers and paths are not on the list.
    if (first.quoted || first.redirection || !grantablePrograms.has(first.text)) return true;
    const redirected = rest.findIndex((word) => word.redirection);
    if (redirected >= 0 && rest.slice(redirected).some((word) => !word.redirection)) return true;
    const values = rest.flatMap((word) => word.redirection ? [] : [word.text]);
    // ripgrep runs a preprocessor (--pre, --pre-glob) or a hostname program given as an option.
    // A recursive search or listing that follows links reads whatever a link made after the grant leads to.
    if (followsLinks[first.text] && values.some((value) => followsLinks[first.text]?.test(value))) return true;
    if (first.text === "rg" && values.some((value) => value.startsWith("--pre") || value.startsWith("--hostname-bin"))) return true;
    // GNU wc reads the files that a list names (--files0-from, which may be shortened), and the list can change.
    if (first.text === "wc" && values.some((value) => value.startsWith("--f"))) return true;
  }
  return false;
}

/** The options with which these programs follow the links they find in a folder (BSD's `grep -S` too). */
const followsLinks: Readonly<Record<string, RegExp>> = { grep: /^-[^-]*[RS]|^--der/, rg: /^-[^-]*L|^--follow/, ls: /^-[^-]*L|^--dereference/ };

/** The parts of a path below its root; `.` and empty ones left out, and `..` kept. */
const pathParts = (target: string): string[] => target.slice(path.parse(target).root.length).split(process.platform === "win32" ? /[\\/]/ : "/").filter((part) => part && part !== ".");

const exactText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** What a link holds. Throws when it isn't text: read as text anyway, it would name another file, which could stay as it is while the real one changes. */
const readLink = (link: string): string => exactText.decode(readlinkSync(link, { encoding: "buffer" }));

/**
 * Where `target`, a path from the folder `base`, leads once every link on the way is followed; the part that doesn't exist
 * stays as written. A `..` goes up from where the link before it led, as when the system opens the path: `docs/../x` is elsewhere
 * once `docs` is a link. Throws when that can't be told, or when a link leads to another machine (isNetworkPath), which is
 * not contacted to find out.
 */
function linkTarget(target: string, base: string): string {
  const { root: baseRoot } = path.parse(base);
  /** The names to follow from the root of `from`; a rooted path without a drive is on `from`'s. */
  const named = (from: string, name: string): string[] => {
    const start = path.resolve(from, path.parse(name).root);
    done = root = path.parse(start).root;
    return [...pathParts(start), ...pathParts(name)];
  };
  let links = 0;
  let root = "", done = "";
  let left = named(base, target);
  for (let part = left.shift(); part !== undefined; part = left.shift()) {
    if (isNetworkPath(root) && root.toLowerCase() !== baseRoot.toLowerCase()) throw new Error("on another machine");
    if (part === "..") { done = path.dirname(done); continue; }
    const next = path.join(done, part);
    let link: string | undefined;
    try { link = lstatSync(next).isSymbolicLink() ? readLink(next) : undefined; }
    catch (error) {
      if (["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code ?? "")) return [next, ...left].join(path.sep);
      throw error;
    }
    if (link === undefined) { done = next; continue; }
    if ((links += 1) > 40) throw new Error("too many links");
    // Windows takes `x/..` out of a link's own text without following `x`.
    if (process.platform === "win32" && pathParts(link).some((part, index, parts) => part === ".." && index > 0 && parts[index - 1] !== "..")) throw new Error("unclear link");
    left = [...(path.parse(link).root ? named(done, link) : pathParts(link)), ...left];
  }
  return done;
}

/**
 * Where the command's directory and every name in it lead now: each word, and the value an option carries (`--file=x`,
 * `-fx`), read as a path, since only the program knows which are. Undefined when that can't be told.
 */
function commandTargets(command: string, cwd: string): string[] | undefined {
  const names = (simpleCommands(command) ?? []).flatMap((words) => words.slice(1)).flatMap(({ text, redirection }) =>
    redirection ? [] : [text, ...(text.includes("=") ? [text.slice(text.indexOf("=") + 1)] : []), ...(/^-[^-]/.test(text) ? [text.slice(2)] : [])]);
  try {
    const here = linkTarget(cwd, cwd);
    return [here, ...[...new Set(names)].flatMap((name) => {
      if (process.platform === "win32" && name.startsWith("/")) {
        // Git Bash writes D:\ as /d/; its other rooted paths are in its own install folder.
        if (!/^\/[A-Za-z](?:\/|$)/.test(name)) throw new Error("unknown root");
        name = name.replace(/^\/([A-Za-z])\/?/, "$1:/");
      }
      const target = path.resolve(cwd, name);
      if (isNetworkPath(target) && path.parse(target).root.toLowerCase() !== path.parse(cwd).root.toLowerCase()) throw new Error("on another machine");
      const led = linkTarget(name, here);
      // Windows itself takes `x/..` away before it opens a path, where Git Bash's programs follow `x` first.
      return process.platform === "win32" && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(name) ? [led, linkTarget(target, here)] : [led];
    })];
  } catch { return undefined; }
}

/**
 * What a session grant for this request would cover, or undefined when it can't have one: only a plain command (Claude's
 * Bash, Codex's commandExecution of kind "command") with a typed request, never one that widens access (writeStdin,
 * additionalPermissions, network), one AgentPolicy flagged (`details.policy`: protected or sensitive paths), one that
 * runs repository-defined code, one whose text or directory isn't exactly what the view shows, or one whose directory,
 * or what its names lead to, isn't known.
 */
export function sessionGrantSubject(event: Requested): Subject | undefined {
  const details: Record<string, unknown> = event.details && typeof event.details === "object" ? event.details : {};
  const view = approvalView(event);
  const command = view.command; // the exact text every client shows (approvalView's normalization)
  const plainCommand = event.approvalKind === "item/commandExecution/requestApproval" ? details.kind === undefined || details.kind === "command" : view.toolName === "Bash";
  if (event.request?.kind !== "command" || view.kind !== "command" || !command || !plainCommand) return undefined;
  // The view spells hidden characters out as `<U+200B>`, so its text no longer names one exact command: never grantable.
  if (view.hiddenCharacters) return undefined;
  if (details.additionalPermissions != null || details.networkApprovalContext != null || details.policy != null) return undefined;
  if (runsRepositoryCode(command)) return undefined;
  const input = details.input && typeof details.input === "object" ? details.input as Record<string, unknown> : {};
  const cwd = view.cwd;
  // The view leaves out any space at either end. The shell skips only these at a command's; a no-break space, say, is part of the last name.
  if (event.request.command?.replace(/^[ \t\n]+|[ \t\n]+$/g, "") !== command || (event.request.cwd ?? details.cwd) !== cwd) return undefined;
  const targets = cwd && path.isAbsolute(cwd) ? commandTargets(command, cwd) : undefined;
  if (!cwd || !targets) return undefined;
  return { command, cwd, targets, ...(input.dangerouslyDisableSandbox === true ? { outside: true as const } : {}) };
}

/** Canonical: the exact command text and directory, and where they lead. */
const grantKey = (subject: Subject): string => JSON.stringify([subject.command, subject.cwd, subject.targets, subject.outside ?? false]);
const where = (subject: Subject): string => ` in ${subject.cwd}`;

/** Who answers a request: a participant by the room's id for them, or the host, who has none here. */
export interface GrantActor { name: string; participantId?: string }
type Grant = Subject & { actorName: string; participantId?: string };

interface SessionGrantHost {
  /** The adapter's resolveApproval. */
  resolveApproval(requestId: string | number, decision: ApprovalDecision, options: ResolveDecisionOptions): Promise<ApprovalDecision | void>;
  /** Whether this participant still has the reviewer role (RoomHost.isReviewer). */
  isReviewer(participantId: string): boolean;
  /** Tell the whole room (and the host's terminal) about a grant or a revoke. */
  announce(text: string): void;
  warn(text: string): void;
}

/** The host's session grants: which requests offered one, the grants made, and the requests they answered. */
export class SessionGrants {
  private readonly grants = new Map<string, Grant>();
  /** Open requests that offered a grant, by request ID. */
  private readonly offered = new Map<string, Subject>();
  /** Requests settled by or for a grant, whose approval.resolved the room sees with the scope and command. */
  private readonly stamps = new Map<string, { command: string; actorName: string }>();

  constructor(private readonly host: SessionGrantHost) {}

  /** The agent's mode as the room last saw it; see `modeChanged`. */
  private mode: { current: string | undefined } | undefined;

  list(): SessionGrant[] { return [...this.grants.values()].filter((grant) => this.stands(grant)).map(({ command, cwd, actorName }) => ({ command, cwd, actorName })); }

  /** Whether whoever made the grant could still make it. */
  private stands(grant: Grant): boolean { return grant.participantId === undefined || this.host.isReviewer(grant.participantId); }

  /** Someone's roles may have changed: drops the grants of whoever is no longer a reviewer, so a role given back doesn't bring them back. */
  rolesChanged(): void {
    const lost = new Map<string | undefined, string>();
    for (const [key, grant] of this.grants) if (!this.stands(grant)) { this.grants.delete(key); lost.set(grant.participantId, grant.actorName); }
    for (const name of lost.values()) this.host.announce(`${name} is no longer a reviewer: the commands they allowed for this session ask for approval again.`);
  }

  /** The grant that covers `subject`, once those of former reviewers are gone. */
  private grantFor(subject: Subject): Grant | undefined {
    this.rolesChanged();
    return this.grants.get(grantKey(subject));
  }

  /** The agent's configuration was published: a mode other than the last one revokes every grant. */
  modeChanged(mode: string | undefined): void {
    if (this.mode && this.mode.current !== mode) this.revokeAll(`the agent's mode changed to ${mode ?? "its default"}`);
    this.mode = { current: mode };
  }

  /**
   * An adapter event on its way to the room. A request a grant covers is answered here and returns undefined: it is
   * never published, so no reviewer is alerted. A grantable one comes back offering "Allow for this session".
   */
  agentEvent(event: AgentEvent): AgentEvent | undefined {
    if (event.type === "approval.requested") {
      const subject = sessionGrantSubject(event);
      if (!subject) return event;
      const id = String(event.requestId), grant = this.grantFor(subject);
      if (grant) {
        this.stamps.set(id, { command: subject.command, actorName: grant.actorName });
        const failed = (why: string) => {
          this.stamps.delete(id);
          this.host.warn(`A session grant could not allow \`${subject.command}\`: ${why}`);
        };
        void this.host.resolveApproval(event.requestId, "accept", { actorName: grant.actorName }).then(
          (given) => { if (given && given !== "accept") failed("what it names changed meanwhile, so it was declined"); },
          (error: unknown) => failed(error instanceof Error ? error.message : String(error)));
        return undefined;
      }
      this.offered.set(id, subject);
      return withSessionOption(event, subject);
    }
    if (event.type === "approval.resolved") {
      const id = String(event.requestId), stamp = this.stamps.get(id);
      this.offered.delete(id);
      this.stamps.delete(id);
      return stamp && event.decision === "accept" && !event.withdrawn ? { ...event, scope: "session", subject: stamp.command, actorName: event.actorName ?? stamp.actorName } : event;
    }
    if (event.type === "turn.completed") this.offered.clear();
    // A restarted or new agent session starts with no grants.
    if (event.type === "agent.exited" || event.type === "agent.started") { this.offered.clear(); this.revokeAll("the agent restarted"); }
    return event;
  }

  /**
   * Answer a request as `actor`; a session scope also grants its command, once the agent took the accept. `feedback`
   * goes to the agent with a decline (a plan sent back with changes; the agent refuses it on anything else).
   */
  async resolve(requestId: string | number, decision: ApprovalDecision, { name: actorName, participantId }: GrantActor, scope?: ApprovalScope, feedback?: string): Promise<void> {
    if (scope !== "session") { await this.host.resolveApproval(requestId, decision, { actorName, ...(feedback !== undefined ? { feedback } : {}) }); return; }
    const id = String(requestId), subject = this.offered.get(id);
    if (decision !== "accept") throw new Error("Only an accept can be for the session.");
    if (!subject) throw new Error("That request can't be allowed for the session.");
    const key = grantKey(subject), grant: Grant = { ...subject, actorName, ...(participantId !== undefined ? { participantId } : {}) };
    // Granted and stamped before the call: the agent may ask again as soon as it has the accept.
    const previous = this.grants.get(key);
    this.grants.set(key, grant);
    this.stamps.set(id, { command: subject.command, actorName });
    const undo = () => {
      // Revoked meanwhile: what was there before is revoked too.
      if (this.grants.get(key) === grant) { if (previous) this.grants.set(key, previous); else this.grants.delete(key); }
      this.stamps.delete(id);
    };
    let given: ApprovalDecision | void;
    try { given = await this.host.resolveApproval(requestId, "accept", { actorName }); } catch (error) {
      undo();
      throw error;
    }
    // The agent's adapter declined it after all, and tells the room why.
    if (given && given !== "accept") { undo(); return; }
    this.host.announce(`${actorName} allowed \`${subject.command}\`${where(subject)} for this session: it runs again without asking until the host revokes it (/revoke-grants), changes mode or restarts the agent.`);
  }

  /** Drop every grant, telling the room when there were any; returns how many. */
  revokeAll(reason: string): number {
    const count = this.grants.size;
    this.grants.clear();
    if (count) this.host.announce(`Session grants revoked (${reason}): ${count === 1 ? "1 command asks" : `${count} commands ask`} for approval again.`);
    return count;
  }
}

/**
 * The request offering "Allow for this session" after its own options. A plain accept option goes first when it has
 * none, so clients that look up a button label by decision still label the plain accept "Allow".
 */
function withSessionOption(event: Requested, subject: Subject): Requested {
  const request = event.request;
  if (!request) return event;
  const options = request.options ?? [];
  const accept: ApprovalOption[] = options.some((option) => option.decision === "accept") ? [] : [{ id: "accept", decision: "accept", label: "Allow" }];
  const session: ApprovalOption = { id: sessionGrantOptionId, decision: "accept", label: "Allow for this session", description: `This exact command${where(subject)}, until the session ends or the host revokes it` };
  return { ...event, request: { ...request, options: [...options, ...accept, session] } };
}
