// The install locator — the one module that decides where an
// install's own data lives. Every reader of the live config goes through it:
// the config loader, the onboarding wizard (via its adapters), the bench, the
// TUI, the daemon's session env, and — through `scripts/install-locator.sh`,
// its shell mirror, pinned by a differential test — the posting scripts,
// mint-token and deploy.sh's pin/drift preflight. Every reader of the secrets
// goes through it the same way.
//
// The resolution itself — the homes, the config, profile and secrets lookups —
// lives in src/homes.ts (the CLI's half, re-exported from here) and the pure
// profile search in packages/pi-plugin/src/profilelookup.ts; this module adds `qcr install
// migrate` and the operator-only homes.
//
// Two homes, split by kind:
//   config home  $XDG_CONFIG_HOME/qcr/<install>/  config.toml, profiles/, secrets/,
//                                                  portrait/ (the portrait narrative)
//   state home   $XDG_STATE_HOME/qcr/<install>/   scan ledger, findings, portrait facts
//
// `<install>` is `$QCR_INSTALL`, default `default` — one name per install, so
// one PC can hold more than one. `$QCR_CONFIG` overrides the config FILE
// outright (not the home). The checkout's own `config.toml` is not read: a
// checkout that still holds one is stranded — `strandedCheckoutConfig` names
// it so a not-found can point at `qcr install migrate`, which is the only
// thing that ever opens it.
//
// A session must never move any of this: `QCR_CONFIG=` and `QCR_INSTALL=` are
// both in the bash guard's POLICY_RELOCATING_ENV, and `HOME=` /
// `XDG_CONFIG_HOME=` are refused there too. The daemon hands each session
// the path it resolved as `QCR_CONFIG` (sessions.ts), so the posting scripts
// read exactly the daemon's config rather than re-deriving one.
//
// Repo profiles live in the config home too: `<home>/profiles/<name>/`
// first, then — when `$QCR_CONFIG` names a file — `profiles/` beside that file
// (what makes the compose route work: it mounts the located config's directory,
// profiles and all, and names the config inside the mount), then the checkout's
// `profiles/` — for the generic examples (`EXAMPLE_PROFILES`) only. Any other
// profile left there is stranded, never read, and `qcr install migrate`
// moves it.
//
// Pure where it can be: every locator takes the env as a parameter (and
// `strandedCheckoutConfig` / `locateProfile` an `exists` / `isDir` probe), so
// the tests drive it with temp XDG homes and never touch the operator's own.
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  openSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { constants as fsConstants } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  CONFIG_FILE,
  configHome,
  EXAMPLE_PROFILES,
  expandHomeIn,
  installName,
  isLegacySecretsSpelling,
  legacySecretsDir,
  operatorStateHome,
  PROFILES_DIR,
  secretsHome,
  xdgBase,
  type InstallEnv,
} from "./homes.js";
import { isDirectory, isPathSegment } from "@quickchatai/pi-quickreview/src/profilelookup.js";

// The homes themselves (config, state, profiles, secrets) are resolved in
// src/homes.ts; this module re-exports them, so its importers need not know.
export * from "./homes.js";

// ---- qcr install migrate ----------------------------------------------------

/** Whether two existing paths are the same file or directory (dev + inode, so
 * a symlink or a config home that IS the checkout both count). A migrate whose
 * source is its destination has nothing to move — and must never "deduplicate"
 * the only copy by deleting it. */
function samePath(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true;
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

export type MigrateOutcome =
  /** The checkout's config.toml is now in the config home. */
  | { kind: "moved"; from: string; to: string }
  /** The home already holds the config: done before. `inPlace` when the
   * checkout's config.toml IS that file (a config home that is the checkout,
   * or a link) — it stays, being the live config. */
  | { kind: "already"; to: string; inPlace?: true }
  /** Both hold one and they are byte-identical: the checkout copy is removed. */
  | { kind: "deduplicated"; from: string; to: string }
  /** Both hold one and they differ: nothing is touched, the operator decides. */
  | { kind: "conflict"; from: string; to: string }
  /** Neither exists: there is nothing to move (run the onboarding wizard). */
  | { kind: "nothing"; to: string }
  /** `$QCR_CONFIG` is set: the operator named the file; migrate would be a guess. */
  | { kind: "override"; path: string }
  /** A compose `.env` (`file`) mounts the checkout as the config home, and the
   * install's config home is a path Compose would not read literally
   * (`composeReadsLiterally`): the mount could never follow the move, so
   * nothing moved. */
  | { kind: "unliteral"; from: string; to: string; file: string };

/**
 * Move `<root>/config.toml` into the install's config home. Idempotent: a
 * second run finds the home populated and the checkout empty and says so. It
 * never overwrites a config it did not move — a differing pair is a conflict
 * the operator resolves by hand.
 */
export function migrateConfig(opts: { root: string; env?: InstallEnv }): MigrateOutcome {
  const env = opts.env ?? process.env;
  const override = (env.QCR_CONFIG ?? "").trim();
  if (override !== "") return { kind: "override", path: resolve(override) };
  const from = join(opts.root, CONFIG_FILE);
  const to = join(configHome(env), CONFIG_FILE);
  const inCheckout = existsSync(from);
  const inHome = existsSync(to);
  if (!inCheckout) return inHome ? { kind: "already", to } : { kind: "nothing", to };
  if (samePath(from, to)) return { kind: "already", to, inPlace: true };
  // A stack that mounts this checkout as its config home follows the move
  // (`repointComposeConfig`) — only onto a path Compose reads as written.
  const mount = checkoutConfigMount(opts.root, env);
  if (mount !== null && !composeReadsLiterally(dirname(to)))
    return { kind: "unliteral", from, to, file: mount.file };
  if (inHome) {
    if (!readFileSync(from).equals(readFileSync(to))) return { kind: "conflict", from, to };
    unlinkSync(from);
    return { kind: "deduplicated", from, to };
  }
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  // A symlinked config (often relative, `-> ./operator.toml`) would be renamed
  // as a link and resolve against the config home, where its target is not:
  // copy the bytes it points at instead, then drop the link.
  if (lstatSync(from).isSymbolicLink()) {
    copyFileSync(from, to);
    unlinkSync(from);
  } else moveFile(from, to);
  return { kind: "moved", from, to };
}

/** What `qcr install migrate` prints, and its exit code. Only a conflict fails:
 * every other outcome leaves the install in a state the locator reads. */
export function migrateReport(outcome: MigrateOutcome): { code: number; lines: string[] } {
  switch (outcome.kind) {
    case "moved":
      return {
        code: 0,
        lines: [
          `moved ${outcome.from} → ${outcome.to}`,
          "every reader now finds it there (restart a running daemon or TUI to pick it up).",
          "If this checkout tracked config.toml in git, the move shows as a deletion — the snapshot manifests already exclude the path.",
          "scripts/deploy.sh release ships the config home to the VM from there — and refuses a config left in the checkout.",
        ],
      };
    case "already":
      return {
        code: 0,
        lines: [
          outcome.inPlace
            ? `already migrated: the checkout's config.toml is ${outcome.to} itself — it stays, being the live config`
            : `already migrated: the config is ${outcome.to}; nothing in the checkout`,
        ],
      };
    case "deduplicated":
      return {
        code: 0,
        lines: [
          `${outcome.to} already held the same bytes — removed the checkout copy ${outcome.from}`,
        ],
      };
    case "conflict":
      return {
        code: 1,
        lines: [
          `refused: ${outcome.from} and ${outcome.to} both exist and differ — nothing was touched.`,
          `Keep the one you want at ${outcome.to}, delete the checkout copy, and re-run.`,
        ],
      };
    case "nothing":
      return {
        code: 0,
        lines: [
          `no config.toml in the checkout or at ${outcome.to} — nothing to move (a bare \`qcr\` writes one there when you choose a repository)`,
        ],
      };
    case "override":
      return {
        code: 0,
        lines: [
          `QCR_CONFIG names ${outcome.path} — that file is the config; migrate moves nothing while it is set`,
        ],
      };
    case "unliteral":
      return {
        code: 1,
        lines: [
          `refused: ${outcome.file} mounts the checkout as the config home (QCR_CONFIG_HOME), and ${dirname(outcome.to)} cannot be written there: ${UNLITERAL_WHY}. ` +
            `Nothing was moved — ${outcome.from} stays the stack's config. Put the install's config home (XDG_CONFIG_HOME, or QCR_CONFIG_HOME) on a path without them and re-run.`,
        ],
      };
  }
}

// ---- qcr install migrate: profiles -------------------------------------------

export type ProfileMigrateOutcome =
  | { kind: "moved"; name: string; from: string; to: string }
  | { kind: "deduplicated"; name: string; from: string; to: string }
  | { kind: "conflict"; name: string; from: string; to: string }
  /** The home's entry is the checkout's (a symlink to it, or the reverse, or
   * a home profile whose files link into the checkout's): one copy, already
   * read from the home — nothing moved, nothing removed. `to` is that home
   * entry, which may be named differently (`team -> …/profiles/shared`). */
  | { kind: "aliased"; name: string; from: string; to: string }
  /** `$QCR_CONFIG` is set: nothing moves (see migrateProfiles). */
  | { kind: "override"; name: string; path: string };

/** Relative path → bytes for every file under `dir`, and → null for every
 * directory: an empty directory is part of a profile too (a non-inheriting
 * profile's `addenda/` must exist to load, profiles.ts `mustBeDir`), so two
 * trees that differ only in one are different profiles. */
function treeFiles(dir: string): Map<string, Buffer | null> {
  const out = new Map<string, Buffer | null>();
  // Real directories on the current walk path: a link back into one of them
  // is a cycle, not a profile to descend into forever.
  const active = new Set<string>();
  const walk = (rel: string): void => {
    const real = realpathSync(join(dir, rel));
    if (active.has(real))
      throw new Error(`profile contains a directory link cycle: ${join(dir, rel)}`);
    active.add(real);
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const path = rel === "" ? entry.name : join(rel, entry.name);
      // A symlinked directory is walked like a real one (never read as a file).
      if (entry.isDirectory() || isDirectory(join(dir, path))) {
        out.set(path, null);
        walk(path);
      } else out.set(path, readFileSync(join(dir, path)));
    }
    active.delete(real);
  };
  walk("");
  return out;
}

/** Whether `child` is `parent` or lies under it (both already resolved). */
function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel));
}

/** Whether anything under `dir` is a link resolving into `target` — a home
 * profile whose files link into the checkout's depends on it, so removing the
 * checkout copy as a "duplicate" would leave the home's links dangling. A
 * linked directory is judged by where it points, not walked. */
function linksInto(dir: string, target: string): boolean {
  let realTarget: string;
  try {
    realTarget = realpathSync(target);
  } catch {
    return false;
  }
  const walk = (abs: string): boolean => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const path = join(abs, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          if (within(realTarget, realpathSync(path))) return true;
        } catch {
          // a dangling link depends on nothing that exists
        }
      } else if (entry.isDirectory() && walk(path)) return true;
    }
    return false;
  };
  return walk(dir);
}

/** The home entry, other than `name`'s own, that depends on the checkout
 * profile `from`: a link resolving into it, or a home profile whose files
 * link into it (`linksInto`). The same-name entry is the aliased check's
 * (migrateProfiles); this is the home profile that reads the checkout's under
 * ANOTHER name (`team -> <checkout>/profiles/shared`), which a move or a
 * "deduplication" of `from` would leave dangling. Null when none does. */
function homeDependent(toBase: string, name: string, from: string): string | null {
  let entries: Dirent[];
  let realFrom: string;
  try {
    entries = readdirSync(toBase, { withFileTypes: true });
    realFrom = realpathSync(from);
  } catch {
    return null;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (entry.name === name) continue;
    const path = join(toBase, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        if (within(realFrom, realpathSync(path))) return path;
      } catch {
        // a dangling link depends on nothing that exists
      }
    } else if (entry.isDirectory() && linksInto(path, from)) return path;
  }
  return null;
}

/** What a link migrate writes at `at` names for `target`: relative when both
 * lie under `base` (the config home's `profiles/`), so the link resolves
 * wherever the home is mounted — the compose route mounts it at
 * /opt/quickreview/config-home, where the host's absolute path does not
 * exist — and absolute otherwise (a referent left outside the home). */
function homeLinkTarget(base: string, at: string, target: string): string {
  return within(base, at) && within(base, target) ? relative(dirname(at), target) : target;
}

function sameTree(a: string, b: string): boolean {
  const left = treeFiles(a);
  const right = treeFiles(b);
  if (left.size !== right.size) return false;
  for (const [path, bytes] of left) {
    const other = right.get(path);
    if (other === undefined) return false;
    if (bytes === null || other === null) {
      if (bytes !== other) return false;
    } else if (!bytes.equals(other)) return false;
  }
  return true;
}

interface ProfileLinkRepair {
  profile: string;
  path: string;
  target: string;
}
interface ProfileRepairPlan {
  version: 1;
  from: string;
  to: string;
  links: ProfileLinkRepair[];
}

/** A per-name alias: the home entry is the checkout's own path or links into it. */
function isAliased(from: string, to: string): boolean {
  return samePath(from, to) || (isDirectory(to) && linksInto(to, from));
}

function profileRepairPlan(path: string, from: string, to: string): ProfileRepairPlan {
  if (!existsSync(path)) return { version: 1, from, to, links: [] };
  if (!lstatSync(path).isFile() || statSync(path).size > 1_000_000)
    throw new Error(`invalid profile repair journal ${path}: not a regular file under 1 MB`);
  const plan = JSON.parse(readFileSync(path, "utf8")) as ProfileRepairPlan;
  if (
    plan.version !== 1 ||
    plan.from !== from ||
    plan.to !== to ||
    !Array.isArray(plan.links) ||
    plan.links.some(
      (link) =>
        !link ||
        !isPathSegment(link.profile) ||
        EXAMPLE_PROFILES.includes(link.profile) ||
        typeof link.target !== "string" ||
        typeof link.path !== "string" ||
        isAbsolute(link.path) ||
        link.path.split(/[\\/]/).some((part) => part === "" || part === "." || part === ".."),
    )
  )
    throw new Error(
      `invalid profile repair journal ${path}: version, from/to bases or a link entry does not match this migration`,
    );
  return plan;
}

function saveProfileRepairPlan(path: string, plan: ProfileRepairPlan): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(plan));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    const dir = openSync(dirname(path), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

function profileLinks(root: string, profile: string): ProfileLinkRepair[] {
  if (lstatSync(root).isSymbolicLink()) return [];
  const links: ProfileLinkRepair[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
      const path = rel === "" ? entry.name : join(rel, entry.name);
      if (entry.isSymbolicLink())
        links.push({ profile, path, target: readlinkSync(join(root, path)) });
      else if (entry.isDirectory()) walk(path);
    }
  };
  walk("");
  return links;
}

function homeHoldsLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Recover link publication even when rename succeeded before interruption. */
function repairProfileLinks(plan: ProfileRepairPlan): void {
  const relocated = (profile: string): boolean =>
    !existsSync(join(plan.from, profile)) && isDirectory(join(plan.to, profile));
  for (const link of plan.links) {
    const oldAt = join(plan.from, link.profile, link.path);
    const at = join(relocated(link.profile) ? plan.to : plan.from, link.profile, link.path);
    // The snapshot walker never traversed symlinked directories. A changed
    // parent must not redirect journal replay outside the captured profile.
    let parent = join(relocated(link.profile) ? plan.to : plan.from, link.profile);
    for (const part of ["", ...link.path.split(sep).slice(0, -1)]) {
      parent = part === "" ? parent : join(parent, part);
      const st = lstatSync(parent);
      if (!st.isDirectory() || st.isSymbolicLink())
        throw new Error(`profile directory changed during migration: ${link.profile}/${link.path}`);
    }
    const was = resolve(dirname(oldAt), link.target);
    let target = was;
    for (const base of [plan.from, realpathSync(plan.from)]) {
      if (!within(base, was) || was === base) continue;
      const rel = relative(base, was);
      if (relocated(rel.split(sep)[0]!)) target = join(plan.to, rel);
    }
    // Relative links that already name the correct place retain their spelling.
    if (resolve(dirname(at), link.target) === target) continue;
    try {
      const st = lstatSync(at);
      if (!st.isSymbolicLink())
        throw new Error(`profile link changed during migration: ${link.profile}/${link.path}`);
      const current = readlinkSync(at);
      if (resolve(dirname(at), current) === target) continue;
      if (current !== link.target)
        throw new Error(`profile link changed during migration: ${link.profile}/${link.path}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const tmp = `${at}.${randomUUID()}.tmp`;
    try {
      symlinkSync(homeLinkTarget(plan.to, at, target), tmp);
      renameSync(tmp, at);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
}

/**
 * Move every install profile out of the checkout's `profiles/` into the
 * config home's — every admissible profile directory except `EXAMPLE_PROFILES`.
 * Same discipline as the config move: idempotent (a second run finds nothing
 * left to move), an identical copy already in the home just drops the
 * checkout's, and a differing one is a conflict that touches nothing.
 *
 * While `$QCR_CONFIG` is set nothing moves, exactly like the config half: the
 * compose route mounts the directory holding that file (bring-up's
 * `configMountOf`), not the config home, so a profile moved into the home
 * would vanish from the container and fail the daemon's boot. The operator
 * who named the config also decides where its profiles sit (beside it is on
 * the lookup path).
 */
export function migrateProfiles(opts: { root: string; env?: InstallEnv }): ProfileMigrateOutcome[] {
  const env = opts.env ?? process.env;
  const fromBase = join(opts.root, PROFILES_DIR);
  const toBase = join(configHome(env), PROFILES_DIR);
  if (!isDirectory(fromBase)) return [];
  // A config home that IS the checkout: its profiles are already home.
  if (samePath(fromBase, toBase)) return [];
  const outcomes: ProfileMigrateOutcome[] = [];
  const realBase = realpathSync(fromBase);
  // A link to a sibling that an earlier, interrupted run already moved into
  // the home dangles in the checkout; it still names a profile, and that
  // sibling's new place is where it now points.
  const movedSibling = (link: string): string | null => {
    let target: string;
    try {
      target = readlinkSync(link);
    } catch {
      return null;
    }
    const abs = resolve(fromBase, target);
    for (const base of [fromBase, realBase]) {
      if (!within(base, abs) || abs === base) continue;
      const moved = join(toBase, relative(base, abs));
      if (isDirectory(moved)) return moved;
    }
    return null;
  };
  const names = readdirSync(fromBase, { withFileTypes: true })
    // A symlinked profile dir counts: strandedCheckoutProfile (stat-based)
    // names it, so migrate must have an outcome for it.
    .filter(
      (e) =>
        (e.isDirectory() ||
          (e.isSymbolicLink() &&
            (isDirectory(join(fromBase, e.name)) ||
              movedSibling(join(fromBase, e.name)) !== null))) &&
        isPathSegment(e.name) &&
        !EXAMPLE_PROFILES.includes(e.name),
    )
    .map((e) => e.name)
    .sort();
  const override = (env.QCR_CONFIG ?? "").trim();
  if (override !== "") {
    return names.map((name) => ({ kind: "override", name, path: resolve(override) }));
  }
  const repairPath = join(toBase, ".qcr-profile-repair.json");
  const previousPlan = profileRepairPlan(repairPath, fromBase, toBase);
  repairProfileLinks(previousPlan);
  // Resolve all duplicate comparisons before sibling moves can dangle links.
  const equalTrees = new Map<string, boolean>();
  const conflicts = new Set<string>();
  for (const name of names) {
    const from = join(fromBase, name),
      to = join(toBase, name);
    if (
      !isDirectory(from) ||
      !existsSync(to) ||
      isAliased(from, to)
    )
      continue;
    const equal = isDirectory(to) && sameTree(from, to);
    equalTrees.set(name, equal);
    if (!equal) conflicts.add(name);
  }
  // A checkout profile the home reads under another name stays where it is
  // (reported as aliased): resolved before anything moves, while its links
  // still resolve.
  const dependents = new Map<string, string>();
  for (const name of names) {
    const from = join(fromBase, name);
    if (!isDirectory(from)) continue;
    const at = homeDependent(toBase, name, from);
    if (at !== null) dependents.set(name, at);
  }
  const linkMap = new Map(previousPlan.links.map((link) => [`${link.profile}/${link.path}`, link]));
  for (const name of names) {
    if (!isDirectory(join(fromBase, name))) continue;
    // A conflicted or depended-on profile stays in the checkout, so its links
    // to a sibling that moves are repaired like a moved profile's.
    const kept = equalTrees.get(name) === true && !dependents.has(name);
    for (const link of profileLinks(join(fromBase, name), name)) {
      // A duplicate's checkout copy is deleted and the home's stays as it is:
      // only a link the home copy holds as a link is the repair's to redirect.
      if (kept && !homeHoldsLink(join(toBase, name, link.path))) continue;
      linkMap.set(`${name}/${link.path}`, link);
    }
  }
  const repairPlan: ProfileRepairPlan = {
    version: 1,
    from: fromBase,
    to: toBase,
    links: [...linkMap.values()],
  };
  if (repairPlan.links.length > 0) saveProfileRepairPlan(repairPath, repairPlan);
  // Linked profiles resolve before anything moves, and move last: a link to a
  // sibling in the checkout (`house -> house-real`) must follow that sibling
  // into the home, not point at the spot it was just moved out of.
  const linkTargets = new Map<string, string>();
  for (const name of names) {
    const from = join(fromBase, name);
    if (!lstatSync(from).isSymbolicLink()) continue;
    const target = isDirectory(from) ? realpathSync(from) : movedSibling(from);
    if (target !== null) linkTargets.set(name, target);
  }
  const ordered = [
    ...names.filter((n) => !linkTargets.has(n)),
    ...names.filter((n) => linkTargets.has(n)),
  ];
  const linkTargetNow = (real: string): string => {
    const rel = relative(realBase, real);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || existsSync(real)) return real;
    const moved = join(toBase, rel);
    return existsSync(moved) ? moved : real;
  };
  for (const name of ordered) {
    const from = join(fromBase, name);
    const to = join(toBase, name);
    if (existsSync(to)) {
      // A dangling checkout link (its sibling already moved) has no tree to
      // compare: it is a duplicate only when the home's entry IS where it now
      // points — an earlier run re-pointed it and stopped before removing
      // this one — and a conflict otherwise.
      if (!isDirectory(from)) {
        const moved = linkTargets.get(name);
        if (moved !== undefined && samePath(to, moved)) {
          unlinkSync(from);
          outcomes.push({ kind: "deduplicated", name, from, to });
        } else {
          outcomes.push({ kind: "conflict", name, from, to });
        }
        continue;
      }
      // Per-name identity: the base-dir check does not see a home profile
      // linked to the checkout's, and "deduplicating" that deletes the only copy.
      if (isAliased(from, to)) {
        outcomes.push({ kind: "aliased", name, from, to });
        continue;
      }
      if (!isDirectory(to) || equalTrees.get(name) !== true) {
        outcomes.push({ kind: "conflict", name, from, to });
        continue;
      }
      const dependent = dependents.get(name);
      if (dependent !== undefined) {
        outcomes.push({ kind: "aliased", name, from, to: dependent });
        continue;
      }
      rmSync(from, { recursive: true });
      outcomes.push({ kind: "deduplicated", name, from, to });
      continue;
    }
    const dependent = dependents.get(name);
    if (dependent !== undefined) {
      outcomes.push({ kind: "aliased", name, from, to: dependent });
      continue;
    }
    mkdirSync(toBase, { recursive: true, mode: 0o700 });
    if (lstatSync(from).isSymbolicLink()) {
      // A linked pack stays linked: re-point from the home at its real target
      // (a relative link renamed as-is would resolve against the home) — a
      // sibling that moved into the home too is named relative to it.
      symlinkSync(
        homeLinkTarget(toBase, to, linkTargetNow(linkTargets.get(name) ?? realpathSync(from))),
        to,
      );
      unlinkSync(from);
      outcomes.push({ kind: "moved", name, from, to });
      continue;
    }
    try {
      renameSync(from, to);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
      // verbatimSymlinks: a relative link inside the profile keeps pointing
      // inside the copy, not back into the source tree removed next.
      // The copy lands under a temporary name and is renamed into place, so an
      // interrupted copy never leaves a partial profile at the destination.
      const tmp = `${to}.${randomUUID()}.tmp`;
      try {
        cpSync(from, tmp, { recursive: true, verbatimSymlinks: true });
        renameSync(tmp, to);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
      rmSync(from, { recursive: true });
    }
    outcomes.push({ kind: "moved", name, from, to });
  }
  repairProfileLinks(repairPlan);
  rmSync(repairPath, { force: true });
  return outcomes.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** What the profile half of `qcr install migrate` prints; a conflict fails. */
export function profileMigrateReport(outcomes: ProfileMigrateOutcome[]): {
  code: number;
  lines: string[];
} {
  if (outcomes.length === 0) {
    return { code: 0, lines: ["profiles: none in the checkout beyond the generic examples"] };
  }
  const lines: string[] = [];
  let code = 0;
  for (const o of outcomes) {
    switch (o.kind) {
      case "moved":
        lines.push(`moved profile ${o.name}: ${o.from} → ${o.to}`);
        break;
      case "deduplicated":
        lines.push(`profile ${o.name}: ${o.to} already held the same files — removed ${o.from}`);
        break;
      case "aliased":
        lines.push(
          `profile ${o.name}: ${o.to} is a link to ${o.from} (or the reverse, or links into it) — one copy, already read from the home; nothing moved or removed`,
        );
        break;
      case "override":
        lines.push(
          `profile ${o.name}: QCR_CONFIG names ${o.path} — migrate moves no profile while it is set ` +
            `(put it in profiles/ beside that file, or unset QCR_CONFIG and re-run)`,
        );
        break;
      case "conflict":
        code = 1;
        lines.push(
          `refused profile ${o.name}: ${o.from} and ${o.to} both exist and differ — nothing was touched. ` +
            `Keep the one you want at ${o.to}, delete the checkout copy, and re-run.`,
        );
        break;
    }
  }
  if (outcomes.some((o) => o.kind === "moved" || o.kind === "deduplicated")) {
    lines.push(
      "A moved profile tracked in git shows as a deletion. scripts/deploy.sh release ships the config home's " +
        "profiles/ to the VM with the config.",
    );
  }
  return { code, lines };
}

// ---- secrets: what only migrate and the operator read ------------------------
//
// The companion's OpenViking key file is the one credential deliberately kept
// out of the config home: that home is mounted into the reviewer container on
// the compose route and shipped to the VM, and the file
// holds the companion key review sessions must never read (rule 8). It lives
// in a sibling tree, `$XDG_CONFIG_HOME/qcr-operator/<install>/`, that nothing
// mounts or ships.

export const KEYS_FILE = "openviking-keys.env";

/** The legacy secrets dir when it still holds anything — an install that has
 * not run `qcr install migrate`. Never read; only named, so a missing
 * credential can point at the way out. Null when it is gone or empty. */
export function strandedLegacySecrets(env: InstallEnv = process.env): string | null {
  const dir = legacySecretsDir(env);
  try {
    return readdirSync(dir).length > 0 ? dir : null;
  } catch {
    return null;
  }
}

/** `$XDG_CONFIG_HOME/qcr-operator/<install>` — the operator-only credentials
 * that must never reach a container (see the header of this section). */
export function operatorHome(env: InstallEnv = process.env): string {
  return join(xdgBase(env.XDG_CONFIG_HOME, env, ".config"), "qcr-operator", installName(env));
}

/** The companion's `commands/` directory under the state home it mounts rw
 * (the companion boundary): the TUI forwards every file in it as a command of
 * the companion's tier, so it is the companion's alone — every other container
 * that mounts the state home (the scan sandbox) gets it covered. */
export const COMPANION_COMMANDS_DIR = "commands";

/** Where the host writes the companion's down-scoped, read-only GitHub token
 * as an env file (`src/tui/ghread.ts`). Mounted read-only into the
 * companion, and only this directory — never the secrets it was minted from. */
export function companionGithubDir(env: InstallEnv = process.env): string {
  return join(operatorStateHome(env), "companion-github");
}

/** The native companion's own dir (src/tui/nativecompanion.ts): its
 * conversation and the rollover's archive of it, which the container keeps on
 * its pihome volume. Per install — the user's pi agent dir is per login, and
 * one install's conversation must never become another's. */
export function companionNativeDir(env: InstallEnv = process.env): string {
  return join(operatorStateHome(env), "companion-native");
}

/** Where the host keeps the companion's read-only mirror of the live config
 * (`CompanionLifecycle.syncConfigMirror`): a copy refreshed while the
 * TUI runs, mounted as a directory so a rename-replaced config.toml is seen.
 * config.toml holds no secret values (secrets are files under `secrets/`). */
export function companionConfigMirrorDir(env: InstallEnv = process.env): string {
  return join(operatorStateHome(env), "companion-config");
}

/** Where `qcr scan start` copies the live config for a scan sandbox
 * container (src/scanbox.ts), which mounts this directory read-only: the
 * companion's mirror, kept apart so a scan never rewrites what a running
 * companion reads. */
export function scanConfigMirrorDir(env: InstallEnv = process.env): string {
  return join(operatorStateHome(env), "scan-config");
}

export type KeysFileSource = "override" | "home";

export interface LocatedKeysFile {
  path: string;
  source: KeysFileSource;
  /** `<operator home>/openviking-keys.env` — where migrate moves the file. */
  home: string;
}

/**
 * The companion's OpenViking key file (two user keys, handed to the companion
 * container by `--env-file`, so no value ever reaches an argv):
 * `$QCR_OPENVIKING_KEYS` as given, else the operator home's file — whether or
 * not it exists yet. The legacy `~/.config/quickreview-bot/` copy is never read.
 */
export function locateKeysFile(
  opts: { env?: InstallEnv & { QCR_OPENVIKING_KEYS?: string } } = {},
): LocatedKeysFile {
  const env = opts.env ?? process.env;
  const home = join(operatorHome(env), KEYS_FILE);
  const override = (env.QCR_OPENVIKING_KEYS ?? "").trim();
  if (override !== "") return { path: override, source: "override", home };
  return { path: home, source: "home", home };
}

// ---- qcr install migrate: the secrets half ----------------------------------
//
// The one place the legacy dir is opened — to empty it into the homes.

export type SecretFileOutcome =
  /** Moved, mode bits intact (0600 stays 0600). */
  | "moved"
  /** Copied, mode bits intact, and the legacy copy kept: the legacy dir
   * cannot be emptied this run (`SecretsMigration.held`), so it stays whole. */
  | "copied"
  /** Copied from the home BACK into a legacy dir that is kept whole but
   * lacked it (a run that moved it out before the dir could be kept whole):
   * `to` is the legacy path. */
  | "restored"
  /** The destination already held the same bytes: the legacy copy is removed. */
  | "deduplicated"
  /** The destination holds different bytes: both are left for the operator. */
  | "conflict"
  /** Not moved on purpose (`why` says which rule). */
  | "skipped";

export interface SecretFileResult {
  name: string;
  to: string;
  outcome: SecretFileOutcome;
  why?: string;
}

export type SecretsMigration =
  /** No legacy dir: nothing to move. */
  | { kind: "nothing"; from: string; to: string }
  /** The legacy path is a symlink (the container layout, or an operator's own
   * redirect) — never followed and emptied. */
  | { kind: "symlink"; from: string; to: string }
  /** A compose `.env` (`file`) mounts the legacy dir, and the home's path is
   * one Compose would not read literally from it (`composeReadsLiterally`):
   * nothing moved, since the mount could never follow. */
  | { kind: "unliteral"; from: string; to: string; file: string }
  | {
      kind: "done";
      from: string;
      to: string;
      files: SecretFileResult[];
      /** The entries that stay in the legacy dir with no stand-in in the home
       * (a conflict, a non-file the home lacks): while any is there, every
       * other secret is copied rather than moved, so the legacy dir still
       * holds a complete set for a compose stack that mounts it. */
      held: string[];
      /** What is still in the legacy dir afterwards; empty ⇒ it was removed. */
      remaining: string[];
    };

function moveFile(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (err) {
    // ~/.config and XDG_CONFIG_HOME on different filesystems: copy, keep the
    // mode (copyFileSync does not promise it), then remove.
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    copyKeepingMode(from, to);
    unlinkSync(from);
  }
}

/** Copy `from` to a `to` that must not exist yet, with `from`'s mode bits. */
function copyKeepingMode(from: string, to: string): void {
  const mode = statSync(from).mode & 0o7777;
  copyFileSync(from, to, fsConstants.COPYFILE_EXCL);
  chmodSync(to, mode);
}

function ensurePrivateDir(dir: string): void {
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function entryExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function isRegularFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

type SecretPlan =
  | { name: string; src: string; dest: string; isKeys: boolean; act: "skip"; why: string }
  | { name: string; src: string; dest: string; isKeys: boolean; act: "conflict" | "same" | "move" };

/**
 * Move every file in `~/.config/quickreview-bot/` into `<config home>/secrets/`
 * — except the companion key file, which goes to the operator home (it must
 * never sit where a container can read it). A rename, so mode bits travel
 * with the file; the destination dirs are created 0700. Idempotent, and it
 * never overwrites a secret it did not move: a differing pair is a conflict.
 *
 * The legacy dir may be what a compose stack mounts (`repointComposeSecrets`
 * re-points that mount only onto a home that can stand in for it), so it is
 * emptied whole or not at all: when an entry has to stay there with no
 * stand-in in the home, the other secrets are COPIED into the home and the
 * legacy dir keeps the complete set. Once the operator settles that entry, a
 * re-run moves the rest.
 */
export function migrateSecrets(
  opts: {
    env?: InstallEnv & { QCR_OPENVIKING_KEYS?: string };
    /** The compose project whose `.env` may mount the legacy dir
     * (`repointComposeSecrets`): a home it could not name is refused here,
     * before anything leaves the mounted dir. */
    root?: string;
  } = {},
): SecretsMigration {
  const env = opts.env ?? process.env;
  const from = legacySecretsDir(env);
  const to = secretsHome(env);
  let st;
  try {
    st = lstatSync(from);
  } catch {
    return { kind: "nothing", from, to };
  }
  if (st.isSymbolicLink()) return { kind: "symlink", from, to };
  if (!st.isDirectory()) return { kind: "nothing", from, to };
  const mount = opts.root === undefined ? null : legacySecretsMount(opts.root, env);
  if (mount !== null && !composeReadsLiterally(to))
    return { kind: "unliteral", from, to, file: mount.file };
  const keysPinned = (env.QCR_OPENVIKING_KEYS ?? "").trim() !== "";
  const keysHome = locateKeysFile({ env }).home;
  const plan: SecretPlan[] = readdirSync(from)
    .sort()
    .map((name): SecretPlan => {
      const src = join(from, name);
      const isKeys = name === KEYS_FILE;
      const dest = isKeys ? keysHome : join(to, name);
      const base = { name, src, dest, isKeys };
      if (!lstatSync(src).isFile()) return { ...base, act: "skip", why: "not a regular file" };
      if (isKeys && keysPinned)
        return {
          ...base,
          act: "skip",
          why: "QCR_OPENVIKING_KEYS is set — that variable names the key file",
        };
      if (!existsSync(dest)) return { ...base, act: "move" };
      // A home dir linked to the legacy one reads the SAME file here: the byte
      // compare would pass and the unlink below would delete the only copy.
      if (samePath(src, dest))
        return { ...base, act: "skip", why: `${dest} is the same file (a link) — nothing to move` };
      return { ...base, act: readFileSync(src).equals(readFileSync(dest)) ? "same" : "conflict" };
    });
  // What stays behind and leaves the home unable to stand in for the legacy
  // dir as a mount — the rule `repointComposeSecrets` holds a mount by. The
  // key file never rides the mount.
  const held = plan
    .filter((f) => !f.isKeys && (f.act === "skip" || f.act === "conflict"))
    .filter((f) => !standsIn(f.src, join(to, f.name)))
    .map((f) => f.name);
  const keepWhole = held.length > 0;
  const kept = `kept in ${from} too: ${held.join(", ")} stays there, so it keeps a complete set`;
  const files: SecretFileResult[] = [];
  for (const f of plan) {
    const { name, dest: fileTo } = f;
    switch (f.act) {
      case "skip":
        files.push({ name, to: fileTo, outcome: "skipped", why: f.why });
        break;
      case "conflict":
        files.push({ name, to: fileTo, outcome: "conflict" });
        break;
      case "same":
        if (keepWhole && !f.isKeys) {
          files.push({
            name,
            to: fileTo,
            outcome: "skipped",
            why: `${fileTo} holds the same bytes; ${kept}`,
          });
          break;
        }
        unlinkSync(f.src);
        files.push({ name, to: fileTo, outcome: "deduplicated" });
        break;
      case "move":
        ensurePrivateDir(dirname(fileTo));
        if (keepWhole && !f.isKeys) {
          // A dangling link where the copy would go: a rename replaces it,
          // a copy never writes through it.
          if (entryExists(fileTo)) {
            files.push({
              name,
              to: fileTo,
              outcome: "skipped",
              why: `${fileTo} is a dangling link; ${kept}`,
            });
            break;
          }
          copyKeepingMode(f.src, fileTo);
          files.push({ name, to: fileTo, outcome: "copied", why: kept });
          break;
        }
        moveFile(f.src, fileTo);
        files.push({ name, to: fileTo, outcome: "moved" });
        break;
    }
  }
  // A dir kept whole holds every secret the home does — what an earlier run
  // moved out comes back as a copy, never over a file already there.
  if (keepWhole)
    for (const name of listDir(to)) {
      const back = join(from, name);
      if (name === KEYS_FILE || entryExists(back) || !isRegularFile(join(to, name))) continue;
      copyKeepingMode(join(to, name), back);
      files.push({ name, to: back, outcome: "restored", why: `${from} is kept whole` });
    }
  const remaining = readdirSync(from).sort();
  if (remaining.length === 0) rmdirSync(from);
  return { kind: "done", from, to, files, held, remaining };
}

/** What the secrets half of `qcr install migrate` prints, and its exit code.
 * Names only — a secret's value never reaches a line. */
export function secretsMigrateReport(m: SecretsMigration): { code: number; lines: string[] } {
  if (m.kind === "nothing")
    return {
      code: 0,
      lines: [`secrets: no legacy dir ${m.from} — nothing to move (the home is ${m.to})`],
    };
  if (m.kind === "symlink")
    return {
      code: 0,
      lines: [
        `secrets: ${m.from} is a symlink — left alone (point it, or [github] secrets_dir, at ${m.to} yourself)`,
      ],
    };
  if (m.kind === "unliteral")
    return {
      code: 1,
      lines: [
        `secrets: refused — ${m.file} mounts ${m.from} (QCR_SECRETS_DIR), and ${m.to} cannot be written there: ${UNLITERAL_WHY}. ` +
          "Nothing was moved. Put the install's config home (XDG_CONFIG_HOME, or QCR_CONFIG_HOME) on a path without them and re-run.",
      ],
    };
  const lines: string[] = [];
  let code = 0;
  for (const f of m.files) {
    switch (f.outcome) {
      case "moved":
        lines.push(`secrets: moved ${f.name} → ${f.to}`);
        break;
      case "copied":
        lines.push(`secrets: copied ${f.name} → ${f.to} (${f.why})`);
        break;
      case "restored":
        lines.push(
          `secrets: copied ${f.name} back to ${f.to} from ${m.to} (${f.why}, so a compose stack that mounts it finds every secret)`,
        );
        break;
      case "deduplicated":
        lines.push(`secrets: ${f.to} already held the same bytes — removed the legacy ${f.name}`);
        break;
      case "conflict":
        code = 1;
        lines.push(
          `secrets: refused ${f.name}: ${join(m.from, f.name)} and ${f.to} both exist and differ — nothing was touched; keep one and re-run`,
        );
        break;
      case "skipped":
        lines.push(`secrets: left ${f.name} in ${m.from} (${f.why})`);
        break;
    }
  }
  if (m.files.length === 0) lines.push(`secrets: ${m.from} is empty`);
  lines.push(
    m.remaining.length === 0
      ? `secrets: removed the now-empty ${m.from}; every reader finds them in ${m.to} (restart a running daemon, TUI or companion)`
      : m.held.length > 0
        ? `secrets: ${m.from} still holds ${m.remaining.join(", ")} — settle ${m.held.join(", ")} by hand and re-run; the locator's readers read ${m.to}, and a compose stack that mounts ${m.from} still finds every secret there`
        : `secrets: ${m.from} still holds ${m.remaining.join(", ")} — resolve those by hand and re-run; the locator's readers read ${m.to}`,
  );
  return { code, lines };
}

// ---- qcr install migrate: the compose route's .env --------------------------
//
// The wizard's bring-up writes the secrets dir the compose stack mounts into
// `<root>/.env` as `QCR_SECRETS_DIR` — the locator's answer at that time,
// which on an un-migrated machine is the legacy dir. Once migrate has moved
// the secrets, that line would mount a dir that is gone (Docker then creates
// it empty, as root) or half-emptied by a conflict: the daemon would boot with
// no credential. So migrate follows its own move into the one line that names
// the old dir — and touches nothing else in the file. The config is the same:
// a stack brought up while `QCR_CONFIG` named the checkout's config.toml
// mounts the checkout as `QCR_CONFIG_HOME`, and that line follows the file's
// move into the config home (`repointComposeConfig`). A home whose path
// Compose would not read literally is refused before anything moves.

/** Whether Compose reads `value` from an unquoted `.env` line as written: it
 * expands `$VAR` (`/srv/$TEAM` mounts `/srv/` with TEAM unset), treats
 * whitespace followed by `#` as a comment, and a newline ends the line. The
 * one rule bring-up (src/onboard/steps/bringup.ts) refuses a mount path by
 * before it writes one, and migrate refuses a home by before it moves what a
 * stack mounts. */
export function composeReadsLiterally(value: string): boolean {
  return !/[$\n]|\s#/.test(value);
}

const UNLITERAL_WHY =
  "Compose expands `$` and treats whitespace followed by # as a comment in a .env value, so it would mount a different directory";

/** `key`'s value on its line of a compose `.env` text, unquoted; null when
 * no line sets it. */
function composeEnvValue(text: string, key: string): string | null {
  const line = new RegExp(`^${key}=(.*)$`, "m").exec(text);
  return line ? (line[1] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2") : null;
}

/** The project `.env` at `root`: its path and text, or null when there is none. */
function composeEnvFile(root: string): { file: string; text: string } | null {
  const file = join(root, ".env");
  try {
    return { file, text: readFileSync(file, "utf8") };
  } catch {
    return null;
  }
}

/** Rewrite `key`'s one line of the `.env` to `value`, in place (mode kept,
 * renamed over) — nothing else in the file changes. */
function rewriteComposeEnvLine(
  root: string,
  env: { file: string; text: string },
  key: string,
  value: string,
): void {
  const next = env.text.replace(new RegExp(`^${key}=.*$`, "m"), () => `${key}=${value}`);
  const mode = statSync(env.file).mode & 0o7777;
  const tmp = join(root, ".env.qcr-migrate.tmp");
  writeFileSync(tmp, next, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, env.file);
}

/** The `.env` at `root` when its `QCR_SECRETS_DIR` names the legacy dir. */
function legacySecretsMount(
  root: string,
  env: InstallEnv,
): { file: string; text: string; value: string } | null {
  const found = composeEnvFile(root);
  if (found === null) return null;
  const value = composeEnvValue(found.text, "QCR_SECRETS_DIR");
  if (value === null || value === "" || !isLegacySecretsSpelling(value, env)) return null;
  return { ...found, value };
}

/** The `.env` at `root` when it mounts this checkout as the containers'
 * config home: `QCR_CONFIG_HOME` names `root` (bring-up wrote it so for a
 * `QCR_CONFIG` inside the checkout, `configMountOf`), and the file it names
 * there (`QCR_CONFIG_NAME`, default `config.toml`) is the checkout's
 * `config.toml` — the one migrateConfig moves. */
function checkoutConfigMount(
  root: string,
  env: InstallEnv,
): { file: string; text: string; value: string } | null {
  const found = composeEnvFile(root);
  if (found === null) return null;
  const value = composeEnvValue(found.text, "QCR_CONFIG_HOME");
  if (value === null || value === "") return null;
  const name = composeEnvValue(found.text, "QCR_CONFIG_NAME") || CONFIG_FILE;
  if (name !== CONFIG_FILE) return null;
  // Compose reads a relative bind source against the project dir.
  if (!samePath(resolve(root, expandHomeIn(value, env)), root)) return null;
  return { ...found, value };
}

export type ComposeConfigRepoint =
  | { kind: "none" }
  | { kind: "repointed"; file: string; from: string; to: string }
  /** The config home's path is one Compose would not read literally: the line
   * is never written with it. */
  | { kind: "unliteral"; file: string; from: string; to: string };

/**
 * The config half of the compose `.env`. A stack brought up while
 * `QCR_CONFIG` named the checkout's config.toml mounts the checkout as its
 * config home (`QCR_CONFIG_HOME=<root>`); once migrate has moved that file
 * into the install's config home, the recreated stack would mount a
 * directory without it and the daemon would refuse to boot. So the line
 * follows the move — only when the checkout no longer holds the file and
 * the home does, and never while `$QCR_CONFIG` names the config (migrate
 * moved nothing then). Nothing else in the file changes.
 */
export function repointComposeConfig(opts: {
  root: string;
  env?: InstallEnv;
}): ComposeConfigRepoint {
  const env = opts.env ?? process.env;
  if ((env.QCR_CONFIG ?? "").trim() !== "") return { kind: "none" };
  const mount = checkoutConfigMount(opts.root, env);
  if (mount === null) return { kind: "none" };
  const to = configHome(env);
  if (entryExists(join(opts.root, CONFIG_FILE)) || !isRegularFile(join(to, CONFIG_FILE)))
    return { kind: "none" };
  if (samePath(to, opts.root)) return { kind: "none" };
  if (!composeReadsLiterally(to))
    return { kind: "unliteral", file: mount.file, from: mount.value, to };
  rewriteComposeEnvLine(opts.root, mount, "QCR_CONFIG_HOME", to);
  return { kind: "repointed", file: mount.file, from: mount.value, to };
}

/** What the config half of the `.env` repoint prints, and its exit code: a
 * mount that cannot follow fails the command — the stack has no config. */
export function composeConfigRepointReport(r: ComposeConfigRepoint): {
  code: number;
  lines: string[];
} {
  switch (r.kind) {
    case "none":
      return { code: 0, lines: [] };
    case "unliteral":
      return {
        code: 1,
        lines: [
          `config: ${r.file} still mounts ${r.from} (QCR_CONFIG_HOME), which no longer holds config.toml — ${r.to} cannot be written there (${UNLITERAL_WHY}); ` +
            "put the install's config home on a path without them, then re-run migrate",
        ],
      };
    case "repointed":
      return {
        code: 0,
        lines: [
          `config: ${r.file} mounted the checkout as the config home (QCR_CONFIG_HOME=${r.from}) — it now names ${r.to}; ` +
            "recreate the compose stack (`docker compose up -d`) so the container mounts it",
        ],
      };
  }
}

export type ComposeEnvRepoint =
  | { kind: "none" }
  | { kind: "repointed"; file: string; from: string; to: string }
  /** The legacy dir still holds files the home lacks (migrate moved nothing,
   * or not everything) or holds with different bytes (a conflict migrate
   * refused): the working mount is kept. */
  | { kind: "held"; file: string; from: string; to: string; missing: string[]; differ: string[] }
  /** The home's path is one Compose would not read literally
   * (`composeReadsLiterally`): the line is never written with it. */
  | { kind: "unliteral"; file: string; from: string; to: string };

export function repointComposeSecrets(opts: { root: string; env?: InstallEnv }): ComposeEnvRepoint {
  const env = opts.env ?? process.env;
  const mount = legacySecretsMount(opts.root, env);
  if (mount === null) return { kind: "none" };
  const { file, value } = mount;
  const to = secretsHome(env);
  if (!existsSync(to)) return { kind: "none" };
  if (!composeReadsLiterally(to)) return { kind: "unliteral", file, from: value, to };
  // Repoint only onto a home that holds everything the mounted dir still
  // does, byte for byte — never swap a working mount for an empty, partial or
  // different one (a conflict migrate refused leaves the running copy in the
  // legacy dir and another in the home). The key file is exempt: it goes to
  // the operator home, never into the mount.
  const legacyDir = legacySecretsDir(env);
  let legacyNames: string[] = [];
  try {
    legacyNames = readdirSync(legacyDir);
  } catch {
    // Gone: migrate moved everything and removed it.
  }
  const mounted = legacyNames.filter((n) => n !== KEYS_FILE).sort();
  const missing = mounted.filter((n) => !existsSync(join(to, n)));
  const differ = mounted.filter(
    (n) => existsSync(join(to, n)) && !standsIn(join(legacyDir, n), join(to, n)),
  );
  if (missing.length > 0 || differ.length > 0)
    return { kind: "held", file, from: value, to, missing, differ };
  rewriteComposeEnvLine(opts.root, mount, "QCR_SECRETS_DIR", to);
  return { kind: "repointed", file, from: value, to };
}

/** Whether the home's entry `b` can stand in for the mounted one `a`: two
 * regular files must hold identical bytes; a directory must be matched by a
 * directory holding a stand-in for every entry of `a` (`model-env/` is read
 * file by file — src/modelenv.ts — so an empty or partial one is not the
 * working one); two other non-files pass; a mismatch of kinds, a missing `b`,
 * or anything unreadable, does not. The one rule both `migrateSecrets` (what
 * keeps the legacy dir whole) and `repointComposeSecrets` (what holds the
 * mount) use. */
function standsIn(a: string, b: string, depth = 0): boolean {
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    if (sa.isFile() || sb.isFile())
      return sa.isFile() && sb.isFile() && readFileSync(a).equals(readFileSync(b));
    if (sa.isDirectory() || sb.isDirectory()) {
      // A link cycle under a secrets dir is no credential layout: refused.
      if (!sa.isDirectory() || !sb.isDirectory() || depth >= 16) return false;
      return readdirSync(a).every((name) => standsIn(join(a, name), join(b, name), depth + 1));
    }
    return true;
  } catch {
    return false;
  }
}

export function composeRepointReport(r: ComposeEnvRepoint): string[] {
  if (r.kind === "unliteral")
    return [
      `secrets: ${r.file} still mounts ${r.from} (QCR_SECRETS_DIR) — left as is: ${r.to} cannot be written there (${UNLITERAL_WHY}); ` +
        "put the install's config home on a path without them, then re-run migrate",
    ];
  if (r.kind === "held") {
    const why = [
      ...(r.missing.length > 0 ? [`${r.to} lacks ${r.missing.join(", ")}`] : []),
      ...(r.differ.length > 0 ? [`${r.to} holds a different ${r.differ.join(", ")}`] : []),
    ].join("; ");
    return [
      `secrets: ${r.file} still mounts ${r.from} (QCR_SECRETS_DIR) — left as is: ${why}; ` +
        "settle them there, then re-run migrate",
    ];
  }
  return r.kind === "none"
    ? []
    : [
        `secrets: ${r.file} mounted the legacy dir (QCR_SECRETS_DIR=${r.from}) — it now names ${r.to}; ` +
          "recreate the compose stack (`docker compose up -d`) so the container mounts it",
      ];
}
