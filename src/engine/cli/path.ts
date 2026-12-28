// The PATH an engine run uses, and the engine's command found on it.
//
// `npx` puts the reviewed repository's own `node_modules/.bin` first on PATH, and
// a person may have a relative entry on theirs. Either would let the code under
// review say which program runs when a review starts `git`, `rg`, `node` or the
// engine itself. So those entries go first, before anything is looked up.
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";

/** The path with every symlink followed; as spelled when it is not there. */
export function realPath(path: string): string {
  try {
    // The native call also gives the spelling on disk, where a file system
    // takes `/Repo` and `/repo` for the same folder.
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

const within = (path: string, root: string): boolean =>
  path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);

/** A folder and every folder above it. */
function upward(folder: string): string[] {
  const out = [folder];
  for (let at = folder; dirname(at) !== at; at = dirname(at)) out.push(dirname(at));
  return out;
}

/**
 * `path` without what the reviewed code could supply. Dropped are the entries
 * that are empty or relative (they mean the folder a command runs in), that lie
 * in one of `roots` (the repository, a run's checkout), as spelled or with
 * symlinks followed, and the `node_modules/.bin` of `cwd`, of a root and of any
 * folder above them. The rest keeps its order. `dropped` holds absolute folders.
 */
export function cleanPath(o: { path: string; cwd: string; roots: readonly string[] }): {
  path: string;
  dropped: readonly string[];
} {
  const spelled = (p: string): string[] => [resolve(o.cwd, p), realPath(resolve(o.cwd, p))];
  const roots = o.roots.flatMap(spelled);
  const bins = new Set(
    [...spelled(o.cwd), ...roots].flatMap(upward).map((d) => join(d, "node_modules", ".bin")),
  );
  const theirs = (entry: string): boolean =>
    !isAbsolute(entry) ||
    spelled(entry).some((at) => bins.has(at) || roots.some((root) => within(at, root)));
  const kept: string[] = [];
  const dropped: string[] = [];
  // An empty PATH is one empty entry to `split`, and to a shell the current folder.
  for (const entry of o.path.split(delimiter))
    if (theirs(entry)) dropped.push(resolve(o.cwd, entry));
    else kept.push(entry);
  return { path: kept.join(delimiter), dropped };
}

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The command's real absolute path, resolved once: what runs later is this file,
 * whatever a link on the way there is changed to in the meantime. When only a
 * dropped entry has it, `dropped` says where, so that a refusal can.
 */
export function findCommand(
  command: string,
  on: { path: string; dropped: readonly string[] },
): { ok: true; exe: string } | { ok: false; dropped: string | null } {
  const at = (folders: readonly string[]): string | undefined =>
    folders.map((folder) => join(folder, command)).find(executable);
  const found = at(on.path.split(delimiter).filter(isAbsolute));
  if (found !== undefined) return { ok: true, exe: realPath(found) };
  return { ok: false, dropped: at(on.dropped) ?? null };
}
