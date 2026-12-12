/**
 * Cross-version e2e: the canonical scenario (scenario.ts) run between this
 * tree and the previous release (N-1), in both directions, over a real relay:
 *
 * - (A) this tree's host CLI with the N-1 RoomClient
 * - (B) the N-1 host CLI with this tree's RoomClient
 *
 * Golden fixtures show what new code makes of old frames; only running the
 * old build shows what old code makes of new frames (an old host's z.enum of
 * protocolCapabilities, an old client hashing a new approval event).
 *
 * Skipped unless MULTICODE_COMPAT_OLD_ROOT points at a checkout built with
 * `npx tsc -b packages/cli packages/room-client`; `npm run compat:cross --
 * [ref]` (scripts/compat-cross.mjs) builds one and runs this file. Each
 * direction runs on the Node relay and on the Worker under `wrangler dev`
 * (MULTICODE_COMPAT_WORKER=0 skips the Worker). MULTICODE_COMPAT_NEW_ROOT
 * replaces this tree as the new side, for checking the test against a
 * deliberately broken build.
 *
 * Steps run only where both sides have the features they need, as in the
 * captures (pause/resume needs only the host's). When the manifest's floor is
 * above the old version, or its capture is `refused-outdated`, (A) asserts the
 * old client's outdated refusal instead.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { cleanup, makeMachine, makeRepo, startRelay, spawnHost, vscodeHostArgs } from "../harness/harness.js";
import { startWorker, wranglerAvailable, type TestWorker } from "../harness/worker.js";
import { buildCapture, isSameAs, readManifest, type CaptureEntry, type FrameRecord, type WireManifest } from "./capture-wire.js";
import { allWireFeatures, loadClientRoot, type ClientRoot, type WireFeature } from "./old-client.js";
import { startRecordingProxy, type ProxyEvent } from "./recording-proxy.js";
import { fakeReply, runProcessScenario, scenarioText } from "./scenario.js";

const oldRoot = process.env.MULTICODE_COMPAT_OLD_ROOT?.trim();
const newRoot = process.env.MULTICODE_COMPAT_NEW_ROOT?.trim();
const relays = ["node", ...(process.env.MULTICODE_COMPAT_WORKER === "0" ? [] : ["worker"])] as const;
type RelayKind = (typeof relays)[number];

/** The steps both sides can run; pause/resume is the host's alone. */
function sharedFeatures(host: ClientRoot, client: ClientRoot): WireFeature[] {
  return allWireFeatures.filter((feature) => host.hostFeatures.includes(feature) && (feature === "pause-resume" || client.clientFeatures.includes(feature)));
}

function compareVersions(left: string, right: string): number {
  const parts = (version: string) => version.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parts(left), parts(right)];
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The old version's own capture: same host and client, real binaries. */
function ownCapture(manifest: WireManifest, version: string): CaptureEntry | undefined {
  return manifest.captures.find((entry): entry is CaptureEntry => !isSameAs(entry) && entry.mode === "process" && entry.appVersion === version && entry.hostVersion === undefined);
}

/** Plaintexts the client handed to `who`'s RoomClient. */
function delivered(frames: FrameRecord[], who: string): unknown[] {
  return frames.filter((frame) => frame.dir === "h2c" && frame.who === who && frame.deliver !== false).map((frame) => frame.plaintext);
}

/** The relay's side of a failed run, for the error message: connections, text controls and closes (sealed frames are only counted). */
function relayLog(events: ProxyEvent[]): string {
  const binary = new Map<string, number>();
  const lines = events.flatMap((event) => {
    const at = `${event.side} #${event.conn}`;
    if (event.kind === "binary") { binary.set(`${at} ${event.dir}`, (binary.get(`${at} ${event.dir}`) ?? 0) + 1); return []; }
    if (event.kind === "open") return [`${at} open ${event.who ?? ""}`.trimEnd()];
    if (event.kind === "text") return [`${at} ${event.dir} ${event.text.slice(0, 200)}`];
    return [`${at} closed by ${event.by}: ${event.code} ${event.reason}`];
  });
  return [...lines, ...[...binary].map(([key, count]) => `${key}: ${count} sealed frame(s)`)].map((line) => `  ${line}`).join("\n");
}

async function startRelayOf(kind: RelayKind, workers: TestWorker[]): Promise<string> {
  if (kind === "node") return (await startRelay()).url;
  const worker = await startWorker();
  workers.push(worker);
  return worker.base;
}

describe.skipIf(!oldRoot)("cross-version (N-1)", { timeout: 180_000 }, () => {
  let head: ClientRoot;
  let old: ClientRoot;
  let manifest: WireManifest;
  const workers: TestWorker[] = [];

  beforeAll(async () => {
    head = await loadClientRoot(newRoot || undefined);
    old = await loadClientRoot(oldRoot);
    manifest = await readManifest();
    // The feature detection must agree with what the old version's capture recorded.
    const recorded = ownCapture(manifest, old.appVersion);
    if (recorded) expect(sharedFeatures(old, old), `features detected in ${old.root} differ from the ${recorded.label} capture`).toEqual(recorded.features);
  });

  afterEach(async () => {
    await cleanup();
    await Promise.all(workers.splice(0).map(async (worker) => await worker.stop()));
  });

  const outdated = () => compareVersions(old.appVersion, manifest.floor) < 0 || ownCapture(manifest, old.appVersion)?.expect === "refused-outdated";

  async function run(direction: "A" | "B", relay: RelayKind) {
    const [host, client] = direction === "A" ? [head, old] : [old, head];
    const features = sharedFeatures(host, client);
    const label = `(${direction}) host ${host.appVersion} (${host.root}) with the ${client.appVersion} RoomClient (${client.root}) over the ${relay} relay, features [${features.join(", ")}]`;
    const relayUrl = await startRelayOf(relay, workers);
    const proxy = await startRecordingProxy(relayUrl);
    try {
      const machine = await makeMachine();
      const repo = await makeRepo(machine);
      const result = await runProcessScenario({ host, client, features, proxyUrl: proxy.url, proxyEvents: proxy.events, machine, repo })
        .catch((error: unknown) => {
          throw new Error(`${label} failed: ${error instanceof Error ? error.message : String(error)}\nRelay controls and closes seen by the proxy:\n${relayLog(proxy.events)}`, { cause: error });
        });
      const { frames } = buildCapture(result);
      // Every participant was admitted and welcomed.
      for (const who of ["Bob", "Grace", "Carol"]) {
        expect(delivered(frames, who).some((message) => (message as { type?: string }).type === "room.welcome"), `${label}: ${who}'s welcome`).toBe(true);
      }
      // The late joiner got the conversation so far.
      expect(JSON.stringify(delivered(frames, "Carol")), `${label}: Carol's history replay`).toContain(JSON.stringify(fakeReply(scenarioText.say)));
      // A client with digests sends one on Grace's approval: the host checks it when it has digests too, and an
      // older host strips it. Without one, a host that checks digests refused it (the scenario asserted that) and
      // a host without digests accepted it.
      const answer = frames.find((frame) => frame.dir === "c2h" && frame.who === "Grace" && (frame.plaintext as { type?: string }).type === "approval.resolve");
      expect(answer, `${label}: Grace's approval`).toBeDefined();
      expect(typeof (answer?.plaintext as { digest?: unknown }).digest === "string", `${label}: digest on Grace's approval`).toBe(client.clientFeatures.includes("digest"));
      // Every participant was told the room ended, and nobody was dropped before that.
      for (const [who, outcomes] of Object.entries(result.outcomes)) {
        expect(outcomes.at(-1)?.outcome, `${label}: how ${who}'s last connection ended`).toBe("fatal");
      }
    } finally {
      await proxy.close();
    }
  }

  /** Past the floor, the old client must be refused with an upgrade message, not left hanging. */
  async function refusedOutdated(relay: RelayKind) {
    const relayUrl = await startRelayOf(relay, workers);
    const machine = await makeMachine();
    const repo = await makeRepo(machine);
    const host = spawnHost(vscodeHostArgs("codex", "Hana", relayUrl), { machine, cwd: repo, cli: head.cliPath });
    const invite = await host.invite();
    const bob = old.join(invite.token, "Bob", { relayUrl });
    const message = await bob.fatal.waitFor(() => true, { what: `the ${old.appVersion} client to be refused as outdated` });
    expect(message).toMatch(/update|upgrade|outdated|newer/i);
    bob.close();
  }

  for (const relay of relays) {
    it(`(A) this tree's host with the N-1 RoomClient over the ${relay} relay`, async ({ skip }) => {
      if (relay === "worker" && !wranglerAvailable()) skip("wrangler is not installed");
      if (outdated()) await refusedOutdated(relay);
      else await run("A", relay);
    });

    it(`(B) the N-1 host with this tree's RoomClient over the ${relay} relay`, async ({ skip }) => {
      if (relay === "worker" && !wranglerAvailable()) skip("wrangler is not installed");
      await run("B", relay);
    });
  }
});
