import { createCipheriv, randomBytes } from "node:crypto";
import { promptAuthorText, publicRelayUrl, type RoomServerMessage, type WatchFrame } from "@multicode/protocol";
import { viewerLifetimeMs } from "@multicode/protocol/viewer";

interface Row { name: string; host?: true; kind: "prompt" | "steer" | "reply" | "review" | "result"; text: string }
interface Source {
  code: string;
  relayUrl: string;
  host: string;
  agent: string;
  patches: boolean;
  people(): string[];
  /** Someone's name as the room shows it: see participantLabel. */
  label(person: { id: string; name: string }): string;
  send(frame: WatchFrame): void;
  onExpire?(): void;
}

/** Room for a whole name (64) with the id that tells it from another, and for who edited the prompt. */
const maxAuthor = 160;

function clip(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) + "…" : value;
}

function pageFor(relay: string): URL {
  const base = new URL(relay);
  if (base.username || base.password || base.search || base.hash) throw new Error("Browser links require a plain relay address.");
  if (base.href === new URL(publicRelayUrl).href) return new URL("https://multicode.party/watch/");
  if (base.protocol !== "wss:" && !(base.protocol === "ws:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname))) {
    throw new Error("Browser guests need a secure relay (wss://) or localhost.");
  }
  base.protocol = base.protocol === "wss:" ? "https:" : "http:";
  base.pathname = base.pathname.replace(/\/?$/, "/watch/");
  return base;
}

/** Only events since this link was created. Never serialize a room message or
 * a participant object to the viewer. They can contain credentials, local
 * paths, hidden tool arguments, workspace data and private reasoning. */
export class BrowserShare {
  private readonly id = randomBytes(16).toString("base64url");
  private readonly key = randomBytes(32);
  private readonly rows = new Map<string, Row>();
  private readonly queue = new Map<string, string>();
  // The room emits prompt.queued even for immediate dispatch. Ignore a turn
  // already running at link creation and queued prompts from before it.
  private sharedTurn = false;
  private working = false;
  private shortened = false;
  private patch = "";
  private revision = 0;
  private dirty = true;
  private sentAt = 0;
  private timer: NodeJS.Timeout | undefined;
  readonly expires = Date.now() + viewerLifetimeMs;
  private readonly page: URL;

  get url(): string { return this.active ? this.page.href : ""; }

  constructor(private readonly source: Source) {
    const page = pageFor(source.relayUrl);
    page.hash = ["v1", source.code, this.id, this.key.toString("base64url")].join("/");
    this.page = page;
    this.timer = setInterval(() => this.flush(), 500).unref();
    this.flush();
  }

  get active(): boolean { return !!this.timer && Date.now() < this.expires; }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.page.hash = "";
    this.key.fill(0);
    this.rows.clear();
    this.queue.clear();
    this.working = this.sharedTurn = false;
    this.patch = "";
    this.source.send({ t: "watch", id: this.id, expires: 0 });
  }

  private author(prompt: Parameters<typeof promptAuthorText>[0]): string {
    return clip(promptAuthorText(prompt, person => this.source.label(person)), maxAuthor);
  }

  private put(id: string, row: Row): void {
    if (row.text.length > 4096) this.shortened = true;
    this.rows.set(id, { ...row, name: clip(row.name, maxAuthor), text: clip(row.text, 4096) });
    if (this.rows.size > 40) {
      this.rows.delete(this.rows.keys().next().value!);
      this.shortened = true;
    }
    this.dirty = true;
  }

  observe(message: RoomServerMessage): void {
    if (!this.active) return;
    switch (message.type) {
      case "participant.joined": case "participant.left": this.dirty = true; break;
      case "prompt.queued":
        this.queue.set(message.prompt.promptId, this.author(message.prompt));
        this.dirty = true;
        break;
      case "prompt.removed": this.queue.delete(message.promptId); this.dirty = true; break;
      case "prompt.started": case "prompt.steered": {
        const prompt = message.prompt;
        const queuedHere = this.queue.delete(prompt.promptId);
        if (message.type === "prompt.started") this.sharedTurn = queuedHere;
        if (!queuedHere) break;
        this.put("p:" + prompt.promptId, {
          kind: message.type === "prompt.steered" ? "steer" : "prompt",
          ...(prompt.participantId === "host" ? { host: true } : {}),
          name: this.author(prompt), text: prompt.text,
        });
        break;
      }
      case "workspace.diff":
        if (this.sharedTurn && this.source.patches) {
          this.patch = message.diff.text.startsWith("Unable to read workspace diff:")
            ? "Code changes are unavailable." : clip(message.diff.text, 12000);
          if (message.diff.truncated) this.patch += "\n…";
          if (message.diff.truncated || message.diff.text.length > 12000) this.shortened = true;
          this.dirty = true;
        }
        break;
      case "agent.event": {
        if (!this.sharedTurn) break;
        const event = message.event;
        const name = this.source.agent;
        switch (event.type) {
          case "turn.started": this.working = true; this.dirty = true; break;
          case "turn.completed": case "agent.exited": this.working = this.sharedTurn = false; this.dirty = true; break;
          case "agent.message.delta": case "agent.message.completed": {
            const id = "a:" + event.turnId + ":" + event.itemId;
            const previous = this.rows.get(id)?.text ?? "";
            const text = event.type === "agent.message.delta" ? previous + event.text : event.text || previous;
            this.put(id, { kind: "reply", name, text });
            break;
          }
          case "approval.requested":
            this.put("r:" + event.requestId, { kind: "review", name, text: "Waiting for a host or reviewer to decide." });
            break;
          case "approval.resolved":
            this.put("r:" + event.requestId, { kind: "result", name: event.actorName || name, text: event.withdrawn ? "Request withdrawn." : event.decision === "accept" ? "Request approved." : event.decision === "decline" && event.feedback ? "Plan sent back with changes." : "Request closed without approval." });
            break;
          case "command.exited":
            this.put("c:" + event.turnId + ":" + event.itemId, { kind: "result", name, text: event.exitCode === 0 ? "Command succeeded." : "Command stopped or failed." });
            break;
        }
      }
    }
  }

  flush(force = false): void {
    if (!this.active) {
      if (this.timer) { this.stop(); this.source.onExpire?.(); }
      return;
    }
    const now = Date.now();
    if (!force && !this.dirty && now - this.sentAt < 8_000) return;
    const snapshot = {
      version: 1, revision: ++this.revision, issued: now, expires: this.expires,
      host: clip(this.source.host, 60), agent: clip(this.source.agent, 60),
      people: this.source.people().slice(0, 32).map(name => clip(name, maxAuthor)),
      working: this.working, queued: [...this.queue.values()].slice(0, 8),
      rows: [...this.rows.values()], patch: this.patch, patches: this.source.patches, shortened: this.shortened,
    };
    // Bound the encoded bytes too, including JSON escaping and non-ASCII text.
    const encode = () => Buffer.from(JSON.stringify(snapshot));
    let plain = encode();
    while (plain.length > 45_000) {
      snapshot.shortened = true;
      if (snapshot.patch.length > 2000) snapshot.patch = clip(snapshot.patch, Math.floor(snapshot.patch.length / 2));
      else if (snapshot.rows.length > 1) {
        // Drop oldest entries in batches for large replies.
        snapshot.rows.splice(0, Math.max(1, Math.floor(snapshot.rows.length * (1 - 45_000 / plain.length))));
      }
      else { snapshot.patch = ""; snapshot.people.length = 0; snapshot.queued.length = 0; }
      plain = encode();
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from("multicode/watch/v1/" + this.source.code + "/" + this.id));
    const data = Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString("base64url");
    this.source.send({ t: "watch", id: this.id, expires: this.expires, data });
    this.sentAt = now;
    this.dirty = false;
  }
}
