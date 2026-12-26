/**
 * `multicode receive-handoff` (hidden): the new host's side of a room handoff for a client that holds the room
 * connection itself, the VS Code extension. See `HandoffReceiveInput` in the protocol for the lines both ways. The
 * handoff itself is `multicode join`'s: the same TransferReceiver answers and gathers it, and the same HandoffTarget
 * checks this checkout and puts the room in place, saved as paused, for `multicode host --resume --resume-room-only`.
 */
import { createPrivateKey, createPublicKey } from "node:crypto";
import type { Readable } from "node:stream";
import { readLines, readTransferOffer, type HandoffReceiveInput, type HandoffReceiveOutput, type RejoinIdentity } from "@multicode/protocol";
import { conversationLine, HandoffTarget } from "./room/transfer-package.js";
import { TransferReceiver, isTransferServerMessage } from "./room/transfer-receiver.js";
import { RoomStateStore } from "./room/room-state.js";

/** The rejoin key pair from its private half, as the client sends it: PKCS#8 DER, base64url. */
export function identityFrom(privateKey: string): RejoinIdentity {
  const key = createPrivateKey({ key: Buffer.from(privateKey, "base64url"), format: "der", type: "pkcs8" });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("The handoff's rejoin key is not an Ed25519 key");
  return { privateKey: key, publicKey: createPublicKey(key) };
}

/**
 * A refusal as the person who picked the folder in VS Code reads it: HandoffTarget and the checkout checks speak to
 * someone who ran `multicode join` in a folder.
 */
export function pickedFolderRefusal(refusal: string): string {
  const topFolder = /^Run multicode join from the repository's top folder \((.+)\) to take the room over$/.exec(refusal);
  if (topFolder) return `That folder is inside the repository: choose its top folder (${topFolder[1]}) to take the room over`;
  return refusal
    .replace("or run from a clean clone of the room's repository", "or choose a clean clone of the room's repository")
    .replace("(or run from a clone of the room's repository)", "(or choose a clone of the room's repository)");
}

/**
 * Runs one handoff from `input`'s lines, writing `output`'s, in `cwd`. Resolves once it has ended (the `end` line, or
 * `refused` when this checkout can't take the room), or when `input` closes before then, which fails the handoff.
 */
export async function receiveHandoff(options: {
  input: Readable;
  output: (line: HandoffReceiveOutput) => void;
  cwd: string;
  /** The room's invite names its host's key (see HandoffTarget). */
  signed?: boolean;
  /** For tests: where the room is saved and its session kept (~/.multicode), and the Claude transcript install. */
  store?: RoomStateStore;
  dataDirectory?: string;
  install?: ConstructorParameters<typeof HandoffTarget>[0]["install"];
}): Promise<void> {
  const { output } = options;
  let ended = false;
  let resolve: () => void = () => undefined;
  const finished = new Promise<void>((settle) => { resolve = settle; });
  const finish = () => { ended = true; resolve(); };
  let receiver: TransferReceiver | undefined;
  /** The folder check under way, which runs git in `cwd`: awaited before this returns, so nothing runs there after. */
  let checking: Promise<void> = Promise.resolve();

  const start = (line: Extract<HandoffReceiveInput, { kind: "start" }>): void => {
    const read = readTransferOffer(line.offer);
    if (!read.ok) { output({ kind: "end", outcome: "failed", reason: read.reason }); finish(); return; }
    const identity = identityFrom(line.identity);
    const target = new HandoffTarget({ code: line.code, identity, cwd: options.cwd, name: line.name, ...(line.secret !== undefined ? { secret: line.secret } : {}), ...(options.signed ? { signed: true } : {}), ...(line.relay ? { relay: line.relay } : {}), store: options.store ?? new RoomStateStore(), ...(options.dataDirectory ? { dataDirectory: options.dataDirectory } : {}), ...(options.install ? { install: options.install } : {}) });
    const created: TransferReceiver = receiver = new TransferReceiver({
      code: line.code,
      identity,
      // The client sends it on its connection; one that can't says so with a `fail` line.
      send: (message) => { output({ kind: "send", message }); return true; },
      onOffer: (offer) => {
        checking = target.refusal(offer).then((refusal) => {
          if (ended) return;
          // Not declined: the person picked this folder, and may pick another for the same offer.
          if (refusal) { output({ kind: "refused", reason: pickedFolderRefusal(refusal) }); finish(); return; }
          created.accept(offer);
        }, (error: unknown) => {
          if (!ended) created.decline(`The folder couldn't be checked: ${error instanceof Error ? error.message : String(error)}`);
        });
      },
      applyPackage: (offer, plaintext) => target.applyPackage(offer, plaintext),
      applyCommit: (offer, plaintext) => target.applyCommit(offer, plaintext),
      onProgress: (phase, received, total) => output({ kind: "progress", phase, received, total }),
      onEnd: (outcome) => {
        const adopted = target.adopted;
        if (outcome.outcome === "hosting") output({ kind: "end", outcome: "hosting", branch: adopted?.branch ?? "", conversation: adopted ? conversationLine(adopted.conversation, adopted.transcript) : "" });
        else output({ kind: "end", outcome: outcome.outcome, reason: outcome.reason });
        finish();
      },
    });
    created.receive({ type: "room.transfer.offer", offer: line.offer });
    // An offer already expired by this machine's clock was declined on the spot, without asking anything.
    if (!created.active) { output({ kind: "end", outcome: "failed", reason: "The offer had already expired by this machine's clock. Check both clocks, then ask for the room again." }); finish(); }
  };

  const received = (text: string) => {
    if (ended) return;
    let line: HandoffReceiveInput;
    try { line = JSON.parse(text) as HandoffReceiveInput; } catch { return; }
    try {
      if (line.kind === "start" && !receiver) start(line);
      else if (line.kind === "message" && receiver && isTransferServerMessage(line.message)) receiver.receive(line.message);
      else if (line.kind === "fail") { receiver?.fail(String(line.reason)); if (!receiver?.active) finish(); }
    } catch (error) {
      output({ kind: "end", outcome: "failed", reason: error instanceof Error ? error.message : String(error) });
      finish();
    }
  };
  // The client went away: give up on the handoff, telling the host if the message can still get there. Putting the
  // room in place finishes either way (see TransferReceiver.fail), so this ends once it has.
  const stopReading = readLines(options.input, received, () => {
    if (ended) return;
    receiver?.fail("The window taking the room over closed");
    if (!receiver?.active) finish();
  });
  await finished;
  stopReading();
  await checking;
}
