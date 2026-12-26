import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { egressTreeFilter, SharedSensitiveFiles } from "./index.js";
import { captureTree, execFileAsync, gitOutput, initHostRepository } from "./mirror-test-support.js";

/** A checkout that tracks web/.env, with another .env in api/, which git ignores. Both are older than what follows. */
async function room() {
  const { host } = await initHostRepository("multicode-shared-sensitive-", { ".gitignore": "/api/\n/away/\n", ".gitattributes": ".env text\n" });
  for (const [folder, content] of [["web", "SHARED=1\n"], ["api", "SECRET=1\n"]] as const) {
    await mkdir(path.join(host, folder));
    await writeFile(path.join(host, folder, ".env"), content);
  }
  await execFileAsync("git", ["-C", host, "add", "-A"]);
  await execFileAsync("git", ["-C", host, "commit", "-qm", "env"]);
  const base = await gitOutput(host, ["rev-parse", "HEAD"]);
  await sleep(1_500);
  const file = path.join(host, "web", ".env");
  /** web/.env as the room would get it, and what was held back. */
  const leaves = async (consent: SharedSensitiveFiles) => {
    const withheld: string[] = [];
    const filter = egressTreeFilter({ point: "checkpoint", consent, reference: base, onWithheld: (paths) => withheld.push(...paths) });
    const tree = await filter(host, await captureTree(host));
    return { content: await gitOutput(host, ["cat-file", "blob", `${tree}:web/.env`]).catch(() => undefined), withheld, tree };
  };
  const swap = async () => {
    await rename(path.join(host, "web"), path.join(host, "away"));
    await rename(path.join(host, "api"), path.join(host, "web"));
  };
  return { host, base, file, leaves, swap };
}

describe("sensitive files the host agreed to share", () => {
  it("shares them as they are edited, replaced, deleted and made again", async () => {
    const { host, base, file, leaves } = await room();
    const consent = await SharedSensitiveFiles.start(host, base, { confirmed: true });
    await writeFile(file, "SHARED=2\n");
    expect(await leaves(consent)).toMatchObject({ content: "SHARED=2", withheld: [] });
    // As many editors save.
    await writeFile(`${file}.tmp`, "SHARED=3\n");
    await rename(`${file}.tmp`, file);
    expect(await leaves(consent)).toMatchObject({ content: "SHARED=3", withheld: [] });
    await rename(path.join(host, "web"), path.join(host, "away"));
    await rename(path.join(host, "away"), path.join(host, "web"));
    expect(await leaves(consent)).toMatchObject({ content: "SHARED=3", withheld: [] });
    await rm(file);
    expect(await leaves(consent)).toMatchObject({ content: undefined, withheld: [] });
    await writeFile(file, "SHARED=4\n");
    expect(await leaves(consent)).toMatchObject({ content: "SHARED=4", withheld: [] });
  }, 30_000);

  it("holds back another file that a moved folder brings to the name, also after a restart, until the host agrees", async () => {
    const { host, base, leaves, swap } = await room();
    const consent = await SharedSensitiveFiles.start(host, base, { confirmed: true });
    await swap();
    expect(await leaves(consent)).toMatchObject({ content: "SHARED=1", withheld: ["web/.env"] });
    expect(await leaves(consent)).toMatchObject({ content: "SHARED=1", withheld: ["web/.env"] });
    const resumed = await SharedSensitiveFiles.start(host, base, { confirmed: false, sharedIn: base });
    expect(await leaves(resumed)).toMatchObject({ content: "SHARED=1", withheld: ["web/.env"] });
    const agreed = await SharedSensitiveFiles.start(host, base, { confirmed: true });
    expect(await leaves(agreed)).toMatchObject({ content: "SECRET=1", withheld: [] });
  }, 30_000);

  it("sends what it checked, when the file is another one by the time the tree is filtered", async () => {
    const { host, base, file, leaves, swap } = await room();
    const consent = await SharedSensitiveFiles.start(host, base, { confirmed: true });
    await swap();
    const secret = await captureTree(host);
    await rename(path.join(host, "web"), path.join(host, "api"));
    await rename(path.join(host, "away"), path.join(host, "web"));
    await writeFile(file, "SHARED=2\n");
    const filter = egressTreeFilter({ point: "checkpoint", consent, reference: base });
    expect(await gitOutput(host, ["cat-file", "blob", `${await filter(host, secret)}:web/.env`])).toBe("SHARED=2");
    expect(await leaves(consent)).toMatchObject({ content: "SHARED=2" });
  }, 30_000);

  it("carries on with what the room has after a restart, line endings aside, and with changes made since", async () => {
    const { host, base, file, leaves } = await room();
    const consent = await SharedSensitiveFiles.start(host, base, { confirmed: true });
    await writeFile(file, "SHARED=2\n");
    const { tree } = await leaves(consent);
    await writeFile(file, "SHARED=2\r\n");
    await sleep(1_500);
    const resumed = await SharedSensitiveFiles.start(host, base, { confirmed: false, sharedIn: tree });
    expect(await leaves(resumed)).toMatchObject({ content: "SHARED=2", withheld: [] });
    await writeFile(file, "SHARED=3\r\n");
    expect(await leaves(resumed)).toMatchObject({ content: "SHARED=3", withheld: [] });
  }, 30_000);

  it("shares nothing new from a host that another one handed the room to", async () => {
    const { host, base, file, leaves } = await room();
    await writeFile(file, "SHARED=2\n");
    const { tree } = await leaves(await SharedSensitiveFiles.start(host, base, { confirmed: true }));
    const consent = await SharedSensitiveFiles.start(host, base, { confirmed: false, sharedIn: tree, handedOver: true });
    expect(await leaves(consent)).toMatchObject({ content: "SHARED=2", withheld: [] });
    await writeFile(file, "MINE=1\n");
    expect(await leaves(consent)).toMatchObject({ content: "SHARED=1", withheld: ["web/.env"] });
    expect(await readFile(file, "utf8")).toBe("MINE=1\n");
    const agreed = await SharedSensitiveFiles.start(host, base, { confirmed: true, sharedIn: tree, handedOver: true });
    expect(await leaves(agreed)).toMatchObject({ content: "MINE=1", withheld: [] });
  }, 30_000);
});
