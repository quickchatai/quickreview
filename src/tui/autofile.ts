// Defect-flag auto-filer: defect-tagged memory entries become issue-tracker
// tickets automatically. Runs PC-side in the TUI (the tracker is a local
// directory on the operator's machine — the VM cannot reach it) and writes as
// tracker actor `qcr-tui`. Disabled entirely when no tracker dir is
// configured.
//
// Dedup is a tag. Filing stamps `filed=FT-NNNN` into the entry's own
// header `k=v` run — the vocabulary of `src/memory/eventtags.ts`, mirrored onto
// OpenViking's native retrieval tags by the store — so "already filed" is a
// property of the memory the filer reads, not of a ledger it keeps on the side.
// The `Memory-key:` line stamped into each ticket is the backstop: the
// tag write is a store mutation and can be refused (stale hash, store down),
// and a refused stamp must not produce a duplicate ticket on the next tick.
// Both keys are stable across pin and across the stamp itself — `memoryKey`
// normalizes those mutations and the pin provenance header away — and a
// ticket keyed under the earlier identity rule still matches
// (`memoryKeysFiledAs`).
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { EVENT_TAG_RE, parseEventTags } from "../memory/eventtags.js";
import { earlierMemoryTextKey, memoryTextKey } from "../memory/textidentity.js";
import { withHeaderTags, withoutHeaderTag } from "../memory/layout.js";
import { claimTrackerId, effortTicketsRel, ticketHeaderLines } from "../trackerid.js";
import { refOf, type MemoryEntry, type MemoryStore } from "./memory.js";

export const MEMORY_KEY_LINE = "Memory-key:";

/** The event tag that records where a defect entry was filed. */
export const FILED_TAG = "filed";

/** Dedup key = hash of the entry's TEXT with the tokens the system itself
 * writes removed (`#pinned`, and the header's `from=…` and `filed=…` — only the header's:
 * a `filed=` word in the prose is the reporter's, and part of the defect),
 * not its (ts,id,block) address: retiring an entry shifts indices, pinning
 * rewrites the text, and the filer's own stamp rewrites it again — any of
 * those would make an already-filed defect look new and file a duplicate
 * ticket. Same words = same defect. */
export function memoryKey(e: MemoryEntry): string {
  return memoryTextKey(bookkeepingFree(e));
}

/** The text a key is computed over: the header's `filed=` and `from=` gone. */
function bookkeepingFree(e: MemoryEntry): string {
  return withoutHeaderTag(withoutHeaderTag(e.text, FILED_TAG), "from");
}

/** Every key a ticket may carry for this entry: `memoryKey`, and the key the
 * earlier identity rule gave it (a ticket filed before that rule changed
 * holds that one). A refused `filed=` stamp is then still caught by the
 * `Memory-key:` scan, whichever rule filed the ticket. */
function memoryKeysFiledAs(e: MemoryEntry): string[] {
  const now = memoryKey(e);
  const earlier = earlierMemoryTextKey(bookkeepingFree(e));
  return earlier === now ? [now] : [now, earlier];
}

/** The ticket a previous run filed this entry as, read off its own tag. */
export function filedAs(e: MemoryEntry): string | undefined {
  const value = parseEventTags(e.text)[FILED_TAG];
  return value === undefined || value === "" ? undefined : value;
}

/**
 * Insert `filed=<ticket>` into the entry's HEADER — the memory vocabulary's
 * one header editor (`withHeaderTags`), so the stamp lands where
 * `parseEventTags` reads it back and the prose keeps its own line breaks. A
 * tag appended to the body would not be readable back (and, conversely, prose
 * quoting `filed=FT-9999` can never mint one).
 */
export function withFiledTag(text: string, ticketId: string): string {
  return withHeaderTags(text, { [FILED_TAG]: ticketId });
}

/** Stamp `filed=<ticketId>` onto the entry the store holds — best-effort,
 * and only ever AFTER the ticket exists: a refused stamp leaves the
 * Memory-key backstop holding the dedup, so the worst case is that the entry
 * is re-checked, never re-filed. */
export async function stampFiled(
  store: MemoryStore,
  entry: MemoryEntry,
  ticketId: string,
): Promise<void> {
  try {
    await store.apply({ op: "edit", ...refOf(entry), text: withFiledTag(entry.text, ticketId) });
  } catch {
    /* the seam resolves refusals; only a broken transport lands here */
  }
}

export interface AutoFiled {
  ticketId: string;
  file: string;
  key: string;
}

export interface TrackerPaths {
  /** The tracker root (the local issue tracker's root directory). */
  root: string;
  effort: string; // "review-sandbox"
  parent: string; // the effort's map id, "FT-NNNN"
}

/** The effort's tickets directory, relative to the tracker root. */
export function ticketsRel(paths: TrackerPaths): string {
  return effortTicketsRel(paths.effort);
}

/** Keys already present in the effort's tickets — the dedup set. */
export function filedKeys(paths: TrackerPaths, marker = MEMORY_KEY_LINE): Set<string> {
  const literal = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const line = new RegExp(`^${literal} (.+)$`, "gm");
  const keys = new Set<string>();
  const dir = join(paths.root, ticketsRel(paths));
  if (!existsSync(dir)) return keys;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".md")) continue;
    const body = readFileSync(join(dir, f), "utf8");
    for (const m of body.matchAll(line)) keys.add(m[1]!.trim());
  }
  return keys;
}

/** How old a filing lock is before it counts as a dead filer's: the
 * tracker's own edit-lock rule (10 minutes). The section it guards is
 * synchronous and takes milliseconds. */
export const FILING_LOCK_STALE_MS = 10 * 60_000;

/** `.locks/<effort>.filing` — the tracker's edit-lock primitive (the
 * `.locks/<effort>.map` shape) over one effort's auto-filing. */
function filingLockPath(paths: TrackerPaths): string {
  return join(paths.root, ".locks", `${paths.effort}.filing`);
}

/**
 * Run `section` holding the effort's filing lock; undefined when another
 * filer holds it. Every auto-filer on this side (the defect filer below, the
 * memory and curation incident tickets) scans the tickets and publishes
 * inside this section: the scan reads only published tickets, so two TUIs on
 * one tracker could otherwise both scan before either publishes and file the
 * same defect twice — the `.ids/` claim protects the number, not the key. A
 * filer that finds the lock held stands down for this tick and re-checks
 * against what the other published. A lock older than FILING_LOCK_STALE_MS is
 * a dead filer's: broken and taken, the tracker's own rule (`takeFilingLock`).
 * Throws what the tracker throws otherwise.
 */
export function withFilingLock<T>(paths: TrackerPaths, section: () => T): T | undefined {
  const release = takeFilingLock(paths);
  if (release === undefined) return undefined;
  try {
    return section();
  } finally {
    release();
  }
}

/**
 * Take the effort's filing lock: its release when this filer now holds it,
 * undefined when another does. The lock is a directory whose one entry is
 * named after the filer holding it (a token new to this call), carrying the
 * tracker's identity line — the shape of a detached review's claim
 * (src/reviewdetach.ts `claimTarget`), and for the same reason: every step is
 * atomic, so nothing frees a lock another filer has taken since it looked.
 *
 *   · Taken: the lock is prepared whole under a private name and renamed into
 *     place. The rename fails while a lock with an entry stands there (or an
 *     older build's lock FILE), so two filers never both win it; an empty
 *     lock directory (a release cut short between its two steps) is no lock,
 *     and the rename replaces it.
 *   · Released, and broken: by ownership. The holder's entry is removed by
 *     its name, which no other filer's lock holds, then the directory only
 *     while it is empty, which a lock taken since never is. A filer breaking
 *     a dead filer's lock frees it the same way, on the dead filer's behalf:
 *     of two filers that both judged it stale, the second finds the entry
 *     already gone, cannot remove the first one's fresh lock, and stands
 *     down when its own rename fails. A late release by a filer whose lock
 *     was broken removes nothing of the newer holder's.
 *   · An older build's lock is one FILE (exclusive-create). It still holds
 *     the lock while young; when stale it is unlinked, which can only ever
 *     remove a file, never a lock of this shape. (Two older builds racing
 *     over one stale file keep that build's own race.)
 */
export function takeFilingLock(paths: TrackerPaths): (() => void) | undefined {
  const lock = filingLockPath(paths);
  mkdirSync(dirname(lock), { recursive: true });
  const holder = `qcr-tui-${process.pid}-${randomBytes(6).toString("hex")}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (claimFilingLock(lock, holder)) return () => releaseFilingLock(lock, holder);
    const held = filingLockHolder(lock);
    if (held === null) continue; // released (or emptied) since: claim again
    if (Date.now() - held.mtimeMs < FILING_LOCK_STALE_MS) return undefined;
    // A dead filer's: freed on its behalf, by ownership, so only while it is
    // still that filer's lock. The next attempt reads whatever stands then.
    if (held.entry === null) {
      try {
        unlinkSync(lock); // an older build's lock FILE; a directory refuses
      } catch {
        // already broken, or a lock of this shape now
      }
    } else releaseFilingLock(lock, held.entry);
  }
  return undefined;
}

/** Prepare `holder`'s lock under a private name and rename it into place;
 * false while another lock stands. */
function claimFilingLock(lock: string, holder: string): boolean {
  const prep = join(dirname(lock), `.${basename(lock)}.${holder}`);
  mkdirSync(prep);
  try {
    writeFileSync(join(prep, holder), `qcr-tui@${holder} ${new Date().toISOString()}\n`);
    renameSync(prep, lock);
    return true;
  } catch {
    rmSync(prep, { recursive: true, force: true });
    return false;
  }
}

/** Who holds the lock and since when: its entry's name and modification
 * time, or `entry: null` for an older build's lock file (its own mtime).
 * Null when no lock stands — gone, or a directory with no entry. */
function filingLockHolder(lock: string): { entry: string | null; mtimeMs: number } | null {
  let entries: string[];
  try {
    entries = readdirSync(lock);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOTDIR") return null; // gone
    try {
      return { entry: null, mtimeMs: statSync(lock).mtimeMs };
    } catch {
      return null; // released between the calls
    }
  }
  const entry = entries[0];
  if (entry === undefined) return null;
  try {
    return { entry, mtimeMs: statSync(join(lock, entry)).mtimeMs };
  } catch {
    return null; // released between the calls
  }
}

/** Free `holder`'s lock, and only while it is `holder`'s: its entry by name,
 * then the directory only while it is empty. */
function releaseFilingLock(lock: string, holder: string): void {
  try {
    unlinkSync(join(lock, holder));
  } catch {
    return; // not this holder's lock (any more)
  }
  try {
    rmdirSync(lock);
  } catch {
    // a newer lock was taken over the emptied one
  }
}

/** Claim the next free FT id via exclusive-create of `.ids/<NNNN>` (the
 * tracker's claim-is-the-lock protocol). Returns the zero-padded number. */
export function claimNextId(root: string, ticketRelPath: (n: string) => string): string {
  return claimTrackerId(root, ticketRelPath);
}

/** The prose of an entry text — `#tags`, `k=v` tokens (the memory vocabulary's
 * one grammar) and `[[links]]` are not title material, wherever they sit. */
export function entryProse(text: string): string {
  return text
    .split(/\s+/)
    .filter(
      (t) => t !== "" && !t.startsWith("#") && !EVENT_TAG_RE.test(t) && !/^\[\[[^\]]*\]\]$/.test(t),
    )
    .join(" ");
}

function slugify(text: string): string {
  const words = text
    .replace(/(^|\s)#[\w-]+/g, " ") // tags are not title material
    .replace(/\[\[[^\]]*\]\]/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .slice(0, 6);
  return words.join("-") || "memory-defect";
}

export function ticketBody(
  id: string,
  e: MemoryEntry,
  paths: TrackerPaths,
  nowIso: string,
): { name: string; content: string } {
  const firstSentence = entryProse(e.text).slice(0, 110);
  const slug = slugify(firstSentence);
  const name = `FT-${id}-${slug}.md`;
  const content = `# Auto-filed defect: ${slugify(firstSentence).replace(/-/g, " ")}

${ticketHeaderLines({ id, effort: paths.effort, category: "—", labels: "review-ops, auto-filed", parent: paths.parent, actor: "qcr-tui", nowIso }).join("\n")}

## Question

The overseer flagged an operational defect in the review system (memory
entry ${e.id} @ ${e.ts}, auto-filed by the TUI). Diagnose,
fix, and resolve — or close as duplicate/stale with a note.

${MEMORY_KEY_LINE} ${memoryKey(e)}

## Flagged entry

${e.text}
`;
  return { name, content };
}

/**
 * File every unfiled defect entry; returns what was filed. Never throws — a
 * broken tracker (or an unreachable memory store) must not take down the TUI
 * poll loop; a tracker failure is handed to `onError` instead.
 *
 * Two dedup guards, in this order: the entry's own `filed=` tag (checked
 * first — it survives a tracker that was rebuilt, and the tracker is scanned
 * only once an entry without one turns up), then the `Memory-key:` scan over
 * the effort's tickets. A ticket appears whole (written aside, then renamed),
 * so the scan never takes a torn one for a filing. The scan and the
 * publish are one section under the effort's filing lock (`withFilingLock`),
 * so a second TUI on the same tracker never files the same defect again; one
 * that finds the lock held files nothing this tick. Only after the ticket is
 * on disk is the tag written back, so a crash between the two costs a
 * re-check, never a lost ticket.
 */
export async function autofileDefects(
  paths: TrackerPaths,
  defects: MemoryEntry[],
  nowIso: string,
  store?: MemoryStore,
  onError?: (err: unknown) => void,
): Promise<AutoFiled[]> {
  const filed: AutoFiled[] = [];
  const stamps: Array<{ entry: MemoryEntry; ticketId: string }> = [];
  try {
    const unfiled = defects.filter((e) => filedAs(e) === undefined);
    const ticketsDir = join(paths.root, ticketsRel(paths));
    if (unfiled.length > 0)
      withFilingLock(paths, () => {
        const seen = filedKeys(paths);
        for (const e of unfiled) {
          const key = memoryKey(e);
          if (memoryKeysFiledAs(e).some((k) => seen.has(k))) continue;
          mkdirSync(ticketsDir, { recursive: true });
          const id = claimNextId(
            paths.root,
            (n) => `${ticketsRel(paths)}/${ticketBody(n, e, paths, nowIso).name}`,
          );
          const { name, content } = ticketBody(id, e, paths, nowIso);
          const tmp = join(ticketsDir, `.${name}.tmp`);
          writeFileSync(tmp, content);
          renameSync(tmp, join(ticketsDir, name));
          seen.add(key);
          filed.push({ ticketId: `FT-${id}`, file: name, key });
          stamps.push({ entry: e, ticketId: `FT-${id}` });
        }
      });
  } catch (err) {
    // Tracker unavailable: nothing more is filed this tick, but the caller is
    // told why (a silent failure reads as "nothing new to file").
    onError?.(err);
  }
  if (store) for (const { entry, ticketId } of stamps) await stampFiled(store, entry, ticketId);
  return filed;
}
