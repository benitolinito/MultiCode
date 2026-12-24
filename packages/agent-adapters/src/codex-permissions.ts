import { lstat, readlink } from "node:fs/promises";
import path from "node:path";
import { type JsonObject, object, string } from "./json.js";
import { expandHome, maximumSymlinkHops, resolveRealTarget } from "./policy.js";

/**
 * What the paths in a Codex permission request are resolved against: the request's working directory (for relative
 * paths), the project root (the thread's working directory, which a command's own working directory need not be), the
 * home `~` names, the $TMPDIR Codex runs with, and the file-system roots (`/` on POSIX; on Windows a drive root each for
 * the drives that matter).
 */
export interface CodexPathContext { cwd: string | undefined; projectRoot: string | undefined; home: string; tmpdir: string | undefined; roots: readonly string[]; platform: NodeJS.Platform }

/** A path from a request as an absolute path: `~` and $HOME are the home, and a relative path lies under the cwd. */
function absolutePath(file: string, context: CodexPathContext): string | undefined {
  const expanded = expandHome(file, context.home);
  if (path.isAbsolute(expanded)) return path.resolve(expanded);
  return context.cwd ? path.resolve(context.cwd, expanded) : undefined;
}

/**
 * One file-system entry of a request, with its target as absolute paths (several for the whole file system on
 * Windows), or why it can't be: what such an entry opens up depends on Codex, not on anything the room could be shown.
 * A deny entry only takes access away, so it goes back as Codex sent it.
 */
function resolvedEntry(raw: unknown, context: CodexPathContext): JsonObject[] | string {
  const entry = object(raw), access = entry?.access, target = object(entry?.path), type = string(target?.type);
  if (entry && access === "deny") return [entry];
  if (access !== "read" && access !== "write") return `${JSON.stringify(access ?? null)} access`;
  const at = (files: Array<string | undefined>, what: string): JsonObject[] | string =>
    files.length && files.every(Boolean) ? files.map((file) => ({ path: { type: "path", path: file }, access })) : what;
  const file = string(target?.path);
  if (type === "path") return at([file === undefined ? undefined : absolutePath(file, context)], "a relative path");
  if (type === "glob_pattern") {
    const pattern = expandHome(string(target?.pattern) ?? "", context.home);
    // Where a pattern that starts with a wildcard, or climbs with "..", can reach isn't its literal prefix.
    if (!pattern || /^[*?[{]/.test(pattern)) return "a pattern that doesn't start with a folder";
    if (pattern.includes("..")) return 'a pattern with ".." in it';
    // Normalized like a relative one joined to the cwd, so a `~/` pattern on Windows reads D:\h\docs, not D:\h/docs.
    const absolute = path.isAbsolute(pattern) ? path.normalize(pattern) : context.cwd ? path.join(context.cwd, pattern) : undefined;
    return absolute ? [{ path: { type: "glob_pattern", pattern: absolute }, access }] : "a relative pattern";
  }
  const special = type === "special" ? object(target?.value) : undefined, kind = string(special?.kind);
  // Codex resolves the project root against the thread's working directory, not the command's (which the model picks).
  if (kind === "project_roots") return at([context.projectRoot && path.resolve(context.projectRoot, string(special?.subpath) ?? ".")], "the project folder");
  if (kind === "root") return at([...context.roots], "the whole file system");
  if (kind === "tmpdir") return at([context.tmpdir && path.isAbsolute(context.tmpdir) ? path.resolve(context.tmpdir) : undefined], "the temporary folder, with $TMPDIR not set");
  if (kind === "slash_tmp") return at([context.platform === "win32" ? undefined : "/tmp"], "/tmp");
  // `minimal` is Codex's own list of system folders; `unknown` a special path this Codex doesn't know itself.
  return kind ? `the special path "${kind.slice(0, 40)}"` : "a file-system entry MultiCode doesn't know";
}

/**
 * A permission request with every file-system target resolved to the absolute path the room is shown, the policy
 * screens and an accept grants, or why it can't be resolved (the request is then declined). Fields MultiCode can't
 * show make it unresolvable too, so a grant never carries what the room didn't see.
 */
export function resolvedPermissions(permissions: JsonObject | undefined, context: CodexPathContext): JsonObject | string {
  const resolved: JsonObject = {};
  for (const [key, value] of Object.entries(permissions ?? {})) {
    if (value === null || value === undefined) resolved[key] = value;
    else if (key === "network" && object(value)) resolved[key] = value;
    else if (key === "fileSystem") {
      const fileSystem = resolvedFileSystem(value, context);
      if (typeof fileSystem === "string") return fileSystem;
      resolved[key] = fileSystem;
    } else return `a "${key.slice(0, 40)}" permission`;
  }
  return resolved;
}

/** A request's file-system overlay with each target resolved (see resolvedPermissions), or why it can't be. */
function resolvedFileSystem(value: unknown, context: CodexPathContext): JsonObject | string {
  const fileSystem = object(value);
  if (!fileSystem) return "a file-system permission MultiCode doesn't know";
  const resolved: JsonObject = {};
  for (const [key, field] of Object.entries(fileSystem)) {
    if (field === null || field === undefined || (key === "globScanMaxDepth" && typeof field === "number")) resolved[key] = field;
    else if ((key === "read" || key === "write") && Array.isArray(field)) {
      if (!field.every((entry) => typeof entry === "string")) return "a file-system entry MultiCode doesn't know";
      const files = field.map((entry) => absolutePath(entry as string, context));
      if (!files.every(Boolean)) return "a relative path";
      resolved[key] = files;
    } else if (key === "entries" && Array.isArray(field)) {
      const entries: JsonObject[] = [];
      for (const entry of field) {
        const result = resolvedEntry(entry, context);
        if (typeof result === "string") return result;
        entries.push(...result);
      }
      resolved[key] = entries;
    } else return `a "${key.slice(0, 40)}" file-system permission`;
  }
  return resolved;
}

/** The folder a glob's literal prefix names, under which everything it can match lies. */
function globFolder(pattern: string): string {
  const wildcard = pattern.search(/[*?[{]/);
  const literal = wildcard === -1 ? pattern : pattern.slice(0, wildcard);
  return /[\\/]$/.test(literal) ? literal : path.dirname(literal);
}

/** A resolved permission request with each target replaced by what `real` gives for it (see requestedPaths), as the room is shown it. */
export function shownPermissions(permissions: JsonObject | undefined, real: ReadonlyMap<string, string>): JsonObject | undefined {
  const fileSystem = object(permissions?.fileSystem);
  if (!permissions || !fileSystem || !real.size) return permissions;
  const list = (files: unknown) => Array.isArray(files) ? files.map((file) => real.get(String(file)) ?? file) : files;
  const entries = Array.isArray(fileSystem.entries) ? fileSystem.entries.map((raw) => {
    const entry = object(raw), target = object(entry?.path), file = string(target?.path), pattern = string(target?.pattern);
    if (file) return { ...entry, path: { ...target, path: real.get(file) ?? file } };
    const folder = pattern ? globFolder(pattern) : "", led = real.get(folder);
    return led && pattern ? { ...entry, path: { ...target, pattern: path.join(led, pattern.slice(folder.length)) } } : raw;
  }) : fileSystem.entries;
  return { ...permissions, fileSystem: { ...fileSystem, read: list(fileSystem.read), write: list(fileSystem.write), entries } };
}

/**
 * Where a path a request names leads: its real path, and the links on the way, each where it really is. Throws when it
 * can't be followed, or leads to another machine than `trusted` (see resolveRealTarget).
 */
export async function followedTarget(file: string, trusted: string): Promise<{ real: string; links: string[] }> {
  const real = await resolveRealTarget(file, { trusted });
  const links: string[] = [];
  let rest = path.resolve(file);
  walk: while (links.length <= maximumSymlinkHops) {
    const { root } = path.parse(rest);
    const parts = rest.slice(root.length).split(path.sep).filter(Boolean);
    let current = root;
    for (const [index, part] of parts.entries()) {
      const next = path.join(current, part);
      const entry = await lstat(next).catch(() => undefined);
      if (!entry) break walk;
      if (entry.isSymbolicLink()) {
        links.push(next);
        rest = path.join(path.resolve(current, await readlink(next)), ...parts.slice(index + 1));
        continue walk;
      }
      current = next;
    }
    break;
  }
  return { real, links };
}

/**
 * The paths a file-system overlay asks for, with the access each needs: its targets once resolved, and for a glob the
 * folder its literal prefix names, under which everything it can match lies. None when it can't be resolved (the
 * request is declined before it is screened).
 */
export function requestedPaths(fileSystem: unknown, context: CodexPathContext): Array<{ path: string; operation: "read" | "write" }> {
  if (fileSystem === null || fileSystem === undefined) return [];
  const resolved = resolvedFileSystem(fileSystem, context);
  if (typeof resolved === "string") return [];
  const paths: Array<{ path: string; operation: "read" | "write" }> = [];
  for (const operation of ["read", "write"] as const) {
    const list = resolved[operation];
    if (Array.isArray(list)) for (const entry of list) if (typeof entry === "string") paths.push({ path: entry, operation });
  }
  for (const raw of Array.isArray(resolved.entries) ? resolved.entries : []) {
    const entry = object(raw), access = entry?.access, target = object(entry?.path);
    if (access !== "read" && access !== "write") continue;
    const file = string(target?.path), pattern = string(target?.pattern);
    if (file) paths.push({ path: file, operation: access });
    else if (pattern) paths.push({ path: globFolder(pattern), operation: access });
  }
  return paths;
}
