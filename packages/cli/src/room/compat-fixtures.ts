/**
 * Test support for the saved-room fixtures in compat-fixtures/room-state/
 * (see the README there): reads them and materializes one into a temporary
 * HOME and git repository, the way an earlier build left a paused room on
 * disk. Not part of the CLI; room-state.compat.test.ts, the capture script and
 * the e2e resume test use it.
 *
 * A fixture is templated: machine-specific values are placeholders such as
 * `{{WORKSPACE}}`, `{{CODE}}` or `{{TREE_1}}`. A placeholder that is a whole
 * JSON string is replaced by the value's JSON (so `"{{PID}}"` becomes a
 * number); one inside a string is replaced by its text. Git object IDs are
 * placeholders too: files.json says what each commit and tree held, and the
 * materializer builds them and substitutes whatever IDs result.
 */
import { createHash, createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { generateRoomCode, newReviewerSecret, type RejoinIdentity } from "@multicode/protocol";
import { sanitizeSessionId } from "@multicode/session-core";
import { prepareDirectHostedWorkspace, type DirectHostedWorkspace } from "@multicode/workspace";

export { sanitizeSessionId };

/** compat-fixtures/room-state, from src/room or dist/room alike. */
export const roomStateFixturesRoot = path.resolve(import.meta.dirname, "../../../../compat-fixtures/room-state");

export interface RoomStateFixtureMeta {
  /** apps/vscode/package.json's version when the fixture was captured. */
  appVersion: string;
  /** The commit of the build that wrote it; `dirty` when that tree had uncommitted changes. */
  writerSha: string;
  dirty?: boolean;
  scenario: string;
  /** `process`: the real host binary saved it. `in-process`: this tree's RoomHost, TurnHistory and RoomTranscript did. */
  mode: "process" | "in-process";
  /** Participants' fixed rejoin identities (Ed25519 PKCS#8 DER, base64), so a test can come back as them. */
  rejoinIdentities: Array<{ participant: string; pkcs8: string }>;
  /** What the writer's build made of it after a restore. */
  expect: { undoTarget: { turnId: string; author?: string } | null };
}

/** The git objects and checkout a fixture needs, by placeholder name. File contents are UTF-8 text. */
export interface RoomStateFixtureFiles {
  trees: Record<string, Record<string, string>>;
  /** Parents before children. */
  commits: Array<{ id: string; tree: string; parents: string[]; message: string }>;
  /** Ref name (placeholders allowed) to commit placeholder. */
  refs: Record<string, string>;
  /** The ref HEAD points at. */
  head: string;
  /** The checkout as the room left it, changes included. */
  worktree: Record<string, string>;
}

export interface RoomStateFixture {
  /** `<writerSha>-<scenario>` */
  name: string;
  /** The room-state format version, from the `v<n>` directory. */
  version: number;
  directory: string;
  meta: RoomStateFixtureMeta;
  files: RoomStateFixtureFiles;
  /** The templated files. `lease` is missing when the writer released the lease on its way out (a clean pause does). */
  templates: { state: string; pointer: string; marker: string; lease?: string };
}

const readText = (file: string) => readFile(file, "utf8");
const readOptional = (file: string) => readText(file).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });

/** Every committed fixture, oldest format first. */
export async function readRoomStateFixtures(root = roomStateFixturesRoot): Promise<RoomStateFixture[]> {
  const fixtures: RoomStateFixture[] = [];
  const versions = (await readdir(root).catch(() => [])).filter((name) => /^v\d+$/.test(name)).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  for (const versionName of versions) {
    for (const name of (await readdir(path.join(root, versionName))).sort()) {
      const directory = path.join(root, versionName, name);
      const lease = await readOptional(path.join(directory, "lease.json"));
      fixtures.push({
        name,
        version: Number(versionName.slice(1)),
        directory,
        meta: JSON.parse(await readText(path.join(directory, "meta.json"))) as RoomStateFixtureMeta,
        files: JSON.parse(await readText(path.join(directory, "files.json"))) as RoomStateFixtureFiles,
        templates: {
          state: await readText(path.join(directory, "room-state.json")),
          pointer: await readText(path.join(directory, "pointer.json")),
          marker: await readText(path.join(directory, "session-marker.json")),
          ...(lease !== undefined ? { lease } : {}),
        },
      });
    }
  }
  return fixtures;
}

/** Fill a templated JSON text. Throws on a placeholder without a value, so a fixture never half-materializes. */
function fillPlaceholders(text: string, values: Readonly<Record<string, string | number>>): string {
  return text
    .replace(/"\{\{([A-Z0-9_]+)\}\}"/g, (whole, name: string) => (name in values ? JSON.stringify(values[name]) : whole))
    .replace(/\{\{([A-Z0-9_]+)\}\}/g, (_whole, name: string) => {
      if (!(name in values)) throw new Error(`No value for placeholder {{${name}}}`);
      return JSON.stringify(String(values[name])).slice(1, -1);
    });
}

/** A participant's rejoin identity from its PKCS#8 DER (base64), as meta.json records it. */
export function rejoinIdentityFrom(pkcs8: string): RejoinIdentity {
  const privateKey = createPrivateKey({ key: Buffer.from(pkcs8, "base64"), format: "der", type: "pkcs8" });
  return { privateKey, publicKey: createPublicKey(privateKey) };
}

/** The key a room remembers a participant by: the raw Ed25519 public key, base64url (as `verifiedRejoinKey` gives it). */
export function rejoinKeyOf(identity: RejoinIdentity): string {
  return identity.publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64url");
}

/** Git with no system or user config and a fixed identity, so the developer's settings never shape a fixture. */
export function isolatedGitEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig-fixtures"),
    GIT_AUTHOR_NAME: "Fixture Author",
    GIT_AUTHOR_EMAIL: "author@fixtures.invalid",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_NAME: "Fixture Committer",
    GIT_COMMITTER_EMAIL: "committer@fixtures.invalid",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
}

/** Run git in `cwd`, feeding it `input`; resolves with trimmed stdout. */
export function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv, input = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", cwd, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => (code === 0 ? resolve(stdout.trim()) : reject(new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`))));
    // Git may exit before it reads stdin (or, with no input, before stdin is
    // closed): the write then fails, with EPIPE (on Windows EOF when libuv sees
    // ERROR_BROKEN_PIPE), possibly before "close". The exit code is the result.
    child.stdin.on("error", () => undefined);
    if (input) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** The pid of a child that has exited and been reaped, so no process of ours has it. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid as number;
  await once(child, "exit");
  return pid;
}

interface MaterializeOptions {
  /** Becomes the host's HOME: the room is written under `<home>/.multicode`. */
  home: string;
  /** An empty directory; the fixture's repository is created in it. */
  repo: string;
  /** Overrides for the room's values: `code`, `secret`, `RESUME_TOKEN` and so on, by placeholder name. */
  values?: Partial<Record<string, string | number>>;
}

export interface MaterializedRoom {
  workspace: string;
  dataDirectory: string;
  sessionDirectory: string;
  statePath: string;
  pointerPath: string;
  leasePath: string;
  roomId: string;
  /** The session directory's name: the room ID as the workspace package sanitizes it. */
  sessionId: string;
  code: string;
  secret: string;
  reviewerSecret: string;
  /** Every placeholder's value, git object IDs included. */
  values: Record<string, string | number>;
  /** The room state as written. */
  state: Record<string, unknown>;
}

/** Write a fixture's repository, room state, pointer, session marker and lease, as its writer left them. */
export async function materializeRoomStateFixture(fixture: RoomStateFixture, options: MaterializeOptions): Promise<MaterializedRoom> {
  const env = isolatedGitEnv(options.home);
  await writeFile(env.GIT_CONFIG_GLOBAL as string, "");
  const repo = options.repo;
  await runGit(repo, ["init", "--quiet", "--initial-branch=main"], env);
  const workspace = await realpath(repo);
  const gitDirectory = await realpath(path.resolve(workspace, await runGit(workspace, ["rev-parse", "--git-common-dir"], env)));
  const code = String(options.values?.CODE ?? generateRoomCode());
  const roomId = code.replace("-", "");
  // The room state lives under the room ID; the session marker under the workspace package's (lower-case) form of it.
  const sessionId = sanitizeSessionId(roomId);

  // The git objects, then the refs and the checkout.
  const hashes: Record<string, string> = {};
  const indexFile = path.join(gitDirectory, "fixture.index");
  for (const [id, entries] of Object.entries(fixture.files.trees)) {
    await rm(indexFile, { force: true });
    const indexEnv = { ...env, GIT_INDEX_FILE: indexFile };
    const lines: string[] = [];
    for (const [file, contents] of Object.entries(entries)) lines.push(`100644 blob ${await runGit(workspace, ["hash-object", "-w", "--stdin"], env, contents)}\t${file}`);
    if (lines.length) await runGit(workspace, ["update-index", "--add", "--index-info"], indexEnv, `${lines.join("\n")}\n`);
    hashes[id] = await runGit(workspace, ["write-tree"], indexEnv);
  }
  await rm(indexFile, { force: true });
  const hashOf = (id: string) => { const hash = hashes[id]; if (!hash) throw new Error(`files.json has no object ${id}`); return hash; };
  for (const commit of fixture.files.commits) {
    hashes[commit.id] = await runGit(workspace, ["commit-tree", "--no-gpg-sign", hashOf(commit.tree), ...commit.parents.flatMap((parent) => ["-p", hashOf(parent)]), "-F", "-"], env, commit.message);
  }
  for (const [ref, target] of Object.entries(fixture.files.refs)) await runGit(workspace, ["update-ref", fillPlaceholders(ref, { ROOM_ID: roomId, SESSION_ID: sessionId }), hashOf(target)], env);
  await runGit(workspace, ["symbolic-ref", "HEAD", fixture.files.head], env);
  await runGit(workspace, ["reset", "--hard", "--quiet"], env);
  for (const file of (await runGit(workspace, ["ls-files", "-z"], env)).split("\0").filter(Boolean)) {
    if (!(file in fixture.files.worktree)) await rm(path.join(workspace, file), { force: true });
  }
  for (const [file, contents] of Object.entries(fixture.files.worktree)) {
    await mkdir(path.dirname(path.join(workspace, file)), { recursive: true });
    await writeFile(path.join(workspace, file), contents);
  }

  const dataDirectory = path.join(options.home, ".multicode");
  const sessionDirectory = path.join(dataDirectory, "sessions", sessionId);
  const leasePath = path.join(gitDirectory, "multicode", "checkout-lease.json");
  const now = Date.now();
  const values: Record<string, string | number> = {
    WORKSPACE: workspace,
    HOME: options.home,
    SESSION_DIR: sessionDirectory,
    LEASE_PATH: leasePath,
    ROOM_ID: roomId,
    SESSION_ID: sessionId,
    SECRET: randomBytes(32).toString("base64url"),
    REVIEWER_SECRET: newReviewerSecret(),
    RESUME_TOKEN: randomBytes(32).toString("base64url"),
    RELAY_URL: "ws://127.0.0.1:9",
    PORT: 7337,
    PID: await deadPid(),
    ALIVE_AT: now,
    NONCE: randomBytes(32).toString("base64url"),
    CREATED_AT: new Date(now).toISOString(),
    ...Object.fromEntries(Object.entries(options.values ?? {}).filter((entry): entry is [string, string | number] => entry[1] !== undefined)),
    CODE: code,
    ...hashes,
  };

  const statePath = path.join(dataDirectory, "sessions", roomId, "room-state.json");
  const pointerPath = path.join(dataDirectory, "rooms", `${createHash("sha256").update(workspace).digest("hex")}.json`);
  const stateText = fillPlaceholders(fixture.templates.state, values);
  await mkdir(sessionDirectory, { recursive: true, mode: 0o700 });
  await mkdir(path.dirname(statePath), { recursive: true, mode: 0o700 });
  await mkdir(path.dirname(pointerPath), { recursive: true, mode: 0o700 });
  await writeFile(statePath, stateText, { mode: 0o600 });
  await writeFile(pointerPath, fillPlaceholders(fixture.templates.pointer, values), { mode: 0o600 });
  await writeFile(path.join(sessionDirectory, ".multicode-session.json"), fillPlaceholders(fixture.templates.marker, values), { mode: 0o600 });
  if (fixture.templates.lease !== undefined) {
    await mkdir(path.dirname(leasePath), { recursive: true, mode: 0o700 });
    await writeFile(leasePath, fillPlaceholders(fixture.templates.lease, values), { mode: 0o600 });
  }
  return {
    workspace,
    dataDirectory,
    sessionDirectory,
    statePath,
    pointerPath,
    leasePath,
    roomId,
    sessionId,
    code,
    secret: String(values.SECRET),
    reviewerSecret: String(values.REVIEWER_SECRET),
    values,
    state: JSON.parse(stateText) as Record<string, unknown>,
  };
}

/**
 * Host a new room's checkout with the real workspace functions, as a fresh
 * host does, and leave its lease in place (as a host that crashed would).
 * Returns the session marker and lease it wrote.
 */
export async function hostFreshWorkspace(options: { repo: string; home: string; roomId: string }): Promise<{ hosted: DirectHostedWorkspace; marker: Record<string, unknown>; lease: Record<string, unknown> }> {
  const hosted = await prepareDirectHostedWorkspace({ cwd: options.repo, roomId: options.roomId, dataDirectory: path.join(options.home, ".multicode", "sessions") });
  const marker = JSON.parse(await readText(path.join(hosted.sessionDirectory, ".multicode-session.json"))) as Record<string, unknown>;
  const lease = JSON.parse(await readText(hosted.lease.path)) as Record<string, unknown>;
  return { hosted, marker, lease };
}
