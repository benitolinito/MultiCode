// Run after npm run build. A real loopback feed with scripted events and no workspace.
import { fileURLToPath } from "node:url";
import { RelayServer, loadViewerAssets } from "@multicode/relay";
import { BrowserShare } from "../packages/cli/dist/room/browser-share.js";
import { RelayTransport } from "../packages/cli/dist/room/transports.js";

const server = new RelayServer({
  logger: () => undefined,
  viewerAssets: await loadViewerAssets(fileURLToPath(new URL("../website/watch/", import.meta.url))),
});
const { port } = await server.listen({ host: "127.0.0.1", port: 0 });
const relayUrl = "ws://127.0.0.1:" + port;
const transport = new RelayTransport(relayUrl);
const { code } = await transport.open();
const share = new BrowserShare({
  code, relayUrl, host: "Ben", agent: "Codex", patches: true, people: () => ["Ben", "Luis"], label: ({ name }) => name,
  send: frame => transport.publishViewer(frame),
  onExpire: () => void stop(),
});

async function stop() {
  share.stop();
  await transport.close();
  await server.close();
}
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());

const say = (name, text) => {
  const prompt = { promptId: name, participantId: name === "Ben" ? "host" : "luis", participantName: name, text };
  share.observe({ type: "prompt.queued", prompt, position: 1 });
  share.observe({ type: name === "Ben" ? "prompt.started" : "prompt.steered", prompt });
};
const reply = (itemId, text) => share.observe({
  type: "agent.event", event: { type: "agent.message.completed", turnId: "sample", itemId, text },
});

say("Ben", "Fix duplicate messages after reconnecting.");
reply("1", "I’ll group messages by text and check the order.");
say("Luis", "Use the message ID instead. Two people can send the same text.");
share.observe({ type: "workspace.diff", diff: { text: [
  "diff --git a/messages.ts b/messages.ts",
  "--- a/messages.ts",
  "+++ b/messages.ts",
  "@@ -4,6 +4,6 @@ function reconnect() {",
  "   const all = [...current, ...incoming]",
  "   const unique = new Map(",
  "-    all.map(m => [m.text, m])",
  "+    all.map(m => [m.id, m])",
  "   )",
  "   setMessages([...unique.values()])",
  " }",
].join("\n") } });
reply("2", "I switched to message IDs. Reconnecting no longer duplicates messages, and both replies stay in order. All three tests pass.");
share.flush();
console.log("Open the sample session on this computer. The link lasts one hour. Press Ctrl+C to stop.\n" + share.url);
