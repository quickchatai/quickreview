// The curated-memory import: the archived markdown file → the store.
//
// One repeatable pass that moves the memory WORTH KEEPING out of the archived
// pi-memory MEMORY.md and into the `MemoryStore`. Both ends are the seam
// (`store.ts`): the source is a `MemorySource` (in production the read-only
// `legacy-file.ts` reader), the destination is a `MemoryStore` (in production
// the OpenViking one). Nothing in this file knows either end's mechanics.
//
// What crosses, and what deliberately does not:
//
//   * PINNED entries — the owner's standing instructions that live in the
//     region surviving injection truncation. They are written AND pinned in
//     the destination (the `pin` op, so the guaranteed head picks them up).
//   * `#manual` entries — the owner's own words, standing instructions even
//     when not pinned.
//   * Curated LEARNINGS — the EOD sweep's evidence-backed lesson entries
//     (`#eod-learning`, `#missed-finding`, `#false-positive`, `#refuted`,
//     `#wontfix-pattern`, `#repo-gotcha`, and the `#rejected-proposal`
//     records the sweep must keep honouring).
//   * OPEN `#bug` / `#feedback` threads — the operational-defect and
//     review-quality threads still in play. A thread whose HEADER carries a
//     closing tag (`#resolved`, `#fixed`, …) has served its purpose and stays
//     behind. `#bug` and the closing tags are read off the header alone (the
//     leading `#tag` run): an entry quotes human prose verbatim, and a tag in
//     that prose is text, not a verdict on the thread.
//
//   * RAW DAILY WORKING NOTES do not cross. They are recognised by absence:
//     an entry carrying none of the curated tags above is a session's
//     day-to-day scratch (what it did, what it looked at) — the noise the
//     import exists to leave behind. Recognising them positively is not
//     possible (they have no marker); recognising the curated set positively
//     is, because every curated writer tagged its entries — the EOD sweep by
//     prompt, the operator's own `add` by minting `#manual`, a machine `note`
//     by refusing untagged text at all.
//
// Best effort, NO GATE: refused writes do not abort the pass. Incomplete
// destination reads abort to preserve deduplication. That puts
// the whole burden of visibility on the LOG — so the log names every skipped
// entry with its reason and every failed write with the store's own refusal
// message, and the report carries the same data structured for a caller that
// wants to render it elsewhere.
//
// Re-running is safe: each written entry carries an `import-key:` derived
// from the source entry's own words, the destination is re-read immediately
// before every batch, and an entry whose key is already there is skipped
// rather than written again (identity is the creation precondition the seam
// can express; a store with native hash preconditions layers its own on top).
import { createHash } from "node:crypto";
import { chmod as nodeChmod, stat as nodeStat } from "node:fs/promises";
import {
  linksOf,
  normalizeTag,
  refOf,
  searchEntries,
  tagsOf,
  type MemoryEntry,
  type MemoryOp,
  type MemorySearchOptions,
  type MemorySource,
  type MemoryStore,
  type MemoryWriteResult,
} from "./store.js";
import { IMPORT_TAG, parseHashTags } from "./eventtags.js";
import {
  EVENTS_AREA,
  EXPERIENCES_AREA,
  FROM_TAG,
  PREFERENCES_AREA,
  withoutHeaderTag,
} from "./layout.js";
import { memoryTextKey } from "./textidentity.js";

export { IMPORT_TAG };

/** Marker carrying the identity of the source entry, parsed back on re-run. */
export const IMPORT_KEY_PREFIX = "import-key:";

/** OpenViking's batch-write caps at 256 operations; the seam applies ops one
 * at a time, so a "batch" here is the unit of re-read + pin resolution. */
export const DEFAULT_BATCH_SIZE = 256;

// ---- classification --------------------------------------------------------

/** Which category an entry lands in — its tags are preserved either way. */
export const IMPORT_CATEGORIES = ["pinned", "standing", "learning", "bug", "feedback"] as const;
export type ImportCategory = (typeof IMPORT_CATEGORIES)[number];

/** Why an entry stayed behind. Every skipped entry gets one, and the log
 * names the entry beside it — this is the only signal that anything missed. */
export const SKIP_REASONS = [
  /** No curated tag: a session's day-to-day working note. */
  "raw-daily-note",
  /** A session compaction handoff block, not a lesson. */
  "session-handoff",
  /** A bug/feedback thread already tagged closed. */
  "closed-thread",
  /** Another source entry with the same words was already imported. */
  "duplicate-in-source",
  /** The destination already holds this entry. */
  "already-imported",
  /** Nothing left after trimming. */
  "empty",
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

export type Classification = { keep: true; category: ImportCategory } | { keep: false; reason: SkipReason };

/**
 * The memory-layout area each category is written into. The provenance header
 * leads the entry, so the store cannot read an original `#manual` off it; the
 * area is named here instead. Pinned entries name none: their header carries
 * `#pinned`, which places them in the pinned area, and the `pin` op follows.
 */
export const IMPORT_AREAS: Readonly<Record<ImportCategory, string | undefined>> = {
  pinned: undefined,
  standing: PREFERENCES_AREA,
  learning: EXPERIENCES_AREA,
  bug: EVENTS_AREA,
  feedback: EVENTS_AREA,
};

const STANDING_TAGS = new Set(["manual"]);

const LEARNING_TAGS = new Set([
  "eod-learning",
  "learning",
  "lesson",
  "missed-finding",
  "false-positive",
  "refuted",
  "wontfix-pattern",
  "repo-gotcha",
  "rubric",
  "rejected-proposal",
]);

/** A thread that has been closed out. Exact tags — `wontfix-pattern` is a
 * LEARNING tag and must never be read as a closing `wontfix`. */
const CLOSED_TAGS = new Set(["resolved", "fixed", "closed", "done", "obsolete", "superseded", "wontfix"]);

const hasTag = (e: MemoryEntry, want: Set<string>): boolean => e.tags.some((t) => want.has(normalizeTag(t)));

const isTagged = (e: MemoryEntry, tag: string): boolean => e.tags.some((t) => normalizeTag(t) === tag);

/**
 * One entry's verdict. Order matters: what never crosses goes first (empty
 * text, session handoffs, CLOSED bug/feedback threads — even a pinned one);
 * then pinned (it decides WHERE the entry lands, not just whether), then
 * standing instructions, then the open threads, then learnings.
 */
export function classify(e: MemoryEntry): Classification {
  const text = e.text.trim();
  if (text === "") return { keep: false, reason: "empty" };
  if (/^HANDOFF\b/.test(text)) return { keep: false, reason: "session-handoff" };

  // `#bug` and the closing tags count only in the header, as the TUI's
  // auto-filer reads a defect flag (`src/tui/memory.ts` `isDefect`): a `#bug`
  // quoted in feedback prose must not become a `#bug` import header the
  // auto-filer files, and a `#fixed` in the prose must not drop an open thread.
  const header = new Set(parseHashTags(text));
  const thread = header.has("bug") ? "bug" : isTagged(e, "feedback") ? "feedback" : null;
  if (thread !== null && [...CLOSED_TAGS].some((t) => header.has(t)))
    return { keep: false, reason: "closed-thread" };

  if (e.pinned) return { keep: true, category: "pinned" };
  if (hasTag(e, STANDING_TAGS)) return { keep: true, category: "standing" };
  if (thread !== null) return { keep: true, category: thread };
  if (hasTag(e, LEARNING_TAGS)) return { keep: true, category: "learning" };
  return { keep: false, reason: "raw-daily-note" };
}

// ---- identity --------------------------------------------------------------

/**
 * Identity of a source entry = its own words. NOT its (ts, id, block)
 * address: retiring an earlier block shifts later indices and pinning
 * rewrites the batch id, so an address-keyed import would re-import half the
 * file the day after someone tidied it (`src/tui/autofile.ts` keys its
 * dedup the same way).
 */
export function importKey(text: string): string {
  return memoryTextKey(stripImportHeader(text));
}

const HEADER_RE = new RegExp(`^(?:#[\\w-]+[ \t]+)*#${IMPORT_TAG}\\b[^\\r\\n]*${IMPORT_KEY_PREFIX}\\S+[^\\r\\n]*(?:\\r?\\n|$)`);

/** Drop the provenance header from an imported entry, so its key is computed
 * over the same words the source entry had. */
function stripImportHeader(text: string): string {
  return text.replace(HEADER_RE, "");
}

/** The key a destination entry stands for: the stamped one when it came from
 * an import, otherwise the key its own words would produce (so an entry that
 * reached the store by another route is still not duplicated). The header's
 * `from=` tag is placement metadata a pin adds, not the entry's words, so it
 * is left out of the key (`#pinned` already is, by `memoryTextKey`). */
export function keyOfDestEntry(e: MemoryEntry): string {
  const stamped = new RegExp(`${IMPORT_KEY_PREFIX}(\\S+)`).exec(HEADER_RE.exec(e.text)?.[0] ?? "");
  return stamped?.[1] ?? importKey(withoutHeaderTag(e.text, FROM_TAG));
}

/**
 * The text written to the destination: a one-line provenance header (leading
 * `#tag` — machine writers must open with one) followed by the source entry
 * VERBATIM, so every original tag, link and line survives and stays
 * searchable.
 */
export function importedText(e: MemoryEntry, category: ImportCategory, key: string): string {
  // "from pi-memory" is the PROVENANCE of the source entry — the engine it was
  // written in — and stays spelled that way in already-imported entries.
  const head = `#${IMPORT_TAG} #${category} ${IMPORT_KEY_PREFIX}${key} — from pi-memory ${e.ts} [${e.id}#${e.block}]`;
  return `${head}\n${e.text.trim()}`;
}

// ---- report ----------------------------------------------------------------

/** How an entry is named in the log — address plus enough words to recognise it. */
export interface EntryRef {
  key: string;
  ts: string;
  id: string;
  block: number;
  excerpt: string;
}

export interface ImportedRecord extends EntryRef {
  category: ImportCategory;
  /** The destination's answer to the write (a refusal is an answer). */
  message: string;
}

export interface SkippedRecord extends EntryRef {
  reason: SkipReason;
}

export interface PinRecord extends EntryRef {
  ok: boolean;
  /** A pin applied to an entry a previous run had written but not pinned. */
  repaired: boolean;
  message: string;
}

export interface ArchiveResult {
  ok: boolean;
  path: string;
  /** Octal mode before/after, when the archive could read them. */
  was?: string;
  now?: string;
  message: string;
}

export interface ImportReport {
  /** Entries read out of the source. */
  sourceEntries: number;
  /** Entries the destination already held when the import started. */
  destEntriesBefore: number;
  batches: number;
  imported: ImportedRecord[];
  /** Writes the destination refused or that failed — best effort, no abort. */
  failed: ImportedRecord[];
  skipped: SkippedRecord[];
  pins: PinRecord[];
  archive?: ArchiveResult;
  /** The rendered log, line by line (also streamed to `log` as it happens). */
  lines: string[];
}

const excerptOf = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 90 ? `${flat.slice(0, 87)}…` : flat;
};

const refFor = (e: MemoryEntry, key: string): EntryRef => ({ key, ts: e.ts, id: e.id, block: e.block, excerpt: excerptOf(e.text) });

const nameOf = (r: EntryRef): string => `${r.ts} [${r.id}#${r.block}] "${r.excerpt}"`;

// ---- the import ------------------------------------------------------------

export interface ImportOptions {
  /** Where the curated memory came from — READ ONLY (production: the archived
   * markdown file through `legacy-file.ts`). */
  source: MemorySource;
  /** Where it is going. Any `MemoryStore` — the engine's implementation is
   * none of this module's business. */
  dest: MemoryStore;
  /** Ops per batch; the destination is re-read between batches. */
  batchSize?: number;
  /** Streamed log sink (the runner passes `console.log`). */
  log?: (line: string) => void;
  /** Leaves the source file in place, read-only. Injected so this module
   * never touches a filesystem the tests did not hand it. */
  archive?: () => Promise<ArchiveResult>;
}

interface Plan {
  category: ImportCategory;
  key: string;
  text: string;
  ref: EntryRef;
}

/**
 * The destination's entries — refusing an INCOMPLETE enumeration.
 *
 * Dedup reads absence as "not imported yet", so a listing that skipped an
 * entry it could not read would get that entry written a second time. A
 * store that can say what it could not read (`sweep()`, the OpenViking
 * implementation) is asked; one that cannot is taken at its `read()`.
 */
type DestEntry = MemoryEntry & { importRetired?: boolean };

async function readDestFully(dest: MemoryStore, written = 0): Promise<DestEntry[]> {
  const sweepable = dest as MemoryStore & {
    sweep?: () => Promise<{ entries: MemoryEntry[]; retired?: MemoryEntry[]; unread: string[] }>;
  };
  if (typeof sweepable.sweep !== "function") return dest.read();
  const { entries, retired = [], unread } = await sweepable.sweep();
  if (unread.length > 0) {
    // Between batches, earlier batches HAVE landed; a rerun recognises them.
    const sofar =
      written === 0
        ? "nothing written this pass"
        : `stopped after ${written} write(s) this pass (a rerun recognises them)`;
    throw new Error(
      `memory import: could not read the whole destination, so it cannot tell what is already imported — ` +
        `${sofar}; rerun once it reads cleanly (${unread.join("; ")})`,
    );
  }
  return [...entries, ...retired.map((entry) => ({ ...entry, importRetired: true }))];
}

/**
 * Run the import. Never throws on a refused or failed write — every outcome
 * lands in the report and in the log. The only way this rejects is a source
 * or destination whose `read()` throws (no transport at all, or a source
 * file that is there but cannot be read), or a destination that reports it
 * could not read part of itself (dedup against a partial listing would
 * duplicate what it missed).
 */
export async function importMemory(opts: ImportOptions): Promise<ImportReport> {
  const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_BATCH_SIZE);
  const report: ImportReport = {
    sourceEntries: 0,
    destEntriesBefore: 0,
    batches: 0,
    imported: [],
    failed: [],
    skipped: [],
    pins: [],
    lines: [],
  };
  const say = (line: string): void => {
    report.lines.push(line);
    opts.log?.(line);
  };

  const srcEntries = await opts.source.read();
  const destEntries = await readDestFully(opts.dest);
  report.sourceEntries = srcEntries.length;
  report.destEntriesBefore = destEntries.length;

  let existing = indexByKey(destEntries);
  say(`memory import — source holds ${srcEntries.length} entries, destination holds ${destEntries.length}`);

  // ---- plan
  const plans: Plan[] = [];
  const candidates = new Map<string, { entry: MemoryEntry; category: ImportCategory }>();
  const repins: Array<{ ref: EntryRef; entry: MemoryEntry }> = [];
  const skipImported = (ref: EntryRef, category: ImportCategory, entry: DestEntry): void => {
    report.skipped.push({ ...ref, reason: "already-imported" });
    if (category === "pinned" && !entry.pinned && !entry.importRetired) repins.push({ ref, entry });
  };

  for (const e of srcEntries) {
    const verdict = classify(e);
    const key = importKey(e.text);
    const ref = refFor(e, key);
    if (!verdict.keep) {
      report.skipped.push({ ...ref, reason: verdict.reason });
      continue;
    }
    const previous = candidates.get(key);
    if (previous) {
      report.skipped.push({ ...ref, reason: "duplicate-in-source" });
      // A pin is a standing instruction even when an unpinned copy appeared first.
      if (verdict.category === "pinned") candidates.set(key, { entry: previous.entry, category: "pinned" });
      continue;
    }
    candidates.set(key, { entry: e, category: verdict.category });
  }
  for (const [key, { entry: e, category }] of candidates) {
    const ref = refFor(e, key);
    const already = existing.get(key);
    if (already) {
      skipImported(ref, category, already);
      continue;
    }
    plans.push({ category, key, text: importedText(e, category, key), ref });
  }

  report.batches = Math.ceil(plans.length / batchSize);
  say(`plan: ${plans.length} to import (${categoryCounts(plans)}), ${report.skipped.length} skipped, ${report.batches} batch(es) of ≤${batchSize}`);

  // ---- write, batch by batch
  for (let i = 0; i < plans.length; i += batchSize) {
    const batch = plans.slice(i, i + batchSize);
    const n = Math.floor(i / batchSize) + 1;

    // Creation precondition at the seam: re-read right before writing, so an
    // entry another writer (or an interrupted earlier run) has just put there
    // is recognised instead of duplicated.
    if (i > 0) existing = indexByKey(await readDestFully(opts.dest, report.imported.length));
    let ok = 0;
    let bad = 0;
    for (const plan of batch) {
      const already = existing.get(plan.key);
      if (already) {
        skipImported(plan.ref, plan.category, already);
        continue;
      }
      const area = IMPORT_AREAS[plan.category];
      const res = await applyQuietly(opts.dest, {
        op: "note",
        name: `import-${plan.key.replace(":", "-")}`,
        identity: plan.key,
        text: plan.text,
        ...(area !== undefined ? { category: area } : {}),
      });
      const record: ImportedRecord = { ...plan.ref, category: plan.category, message: res.message };
      if (res.ok && (res.existed || res.unchanged)) {
        // The server's immutable address, rather than a stale listing, decides
        // whether this process created anything. Read its current identity
        // before carrying out pin repairs; a retired copy stays retired.
        existing = indexByKey(await readDestFully(opts.dest, report.imported.length));
        const kept = existing.get(plan.key);
        if (kept) skipImported(plan.ref, plan.category, kept);
        else {
          report.failed.push({...record,message:"kept the occupied import address, but could not verify its source identity — nothing imported"});
          bad++;
        }
        continue;
      }
      if (res.ok) {
        report.imported.push(record);
        ok += 1;
      } else {
        report.failed.push(record);
        bad += 1;
      }
    }
    say(`batch ${n}/${report.batches}: ${batch.length} write(s), ${ok} ok, ${bad} failed`);

    // Pinned entries need the destination's own address, so resolve them
    // against a fresh read once the batch's writes have landed.
    const pinned = batch.filter((p) => p.category === "pinned" && report.imported.some((r) => r.key === p.key));
    if (pinned.length > 0) {
      const after = indexByKey(await opts.dest.read());
      for (const plan of pinned) {
        const landed = after.get(plan.key);
        if (!landed) {
          report.pins.push({ ...plan.ref, ok: false, repaired: false, message: "written entry not found on read-back — pin not applied" });
          continue;
        }
        // The written entry's header `#pinned` normally places it in the
        // pinned area already; the `pin` op follows regardless, so an entry a
        // destination placed elsewhere still ends up where the guaranteed
        // head reads — placement, never the tag, is what pins.
        const res = await applyQuietly(opts.dest, { op: "pin", ...refOf(landed) });
        report.pins.push({ ...plan.ref, ok: res.ok, repaired: false, message: res.message });
      }
    }
  }

  // ---- pin repairs for entries a previous run left unpinned
  for (const r of repins) {
    const res = await applyQuietly(opts.dest, { op: "pin", ...refOf(r.entry) });
    report.pins.push({ ...r.ref, ok: res.ok, repaired: true, message: res.message });
  }

  if (opts.archive) {
    report.archive = await runArchive(opts.archive);
  }

  for (const line of renderSummary(report)) say(line);
  return report;
}

/** A store that throws instead of resolving is still just an answer here —
 * the import has no abort path. */
async function applyQuietly(store: MemoryStore, op: MemoryOp): Promise<MemoryWriteResult> {
  try {
    return await store.apply(op);
  } catch (err) {
    return { ok: false, message: `write failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function runArchive(archive: () => Promise<ArchiveResult>): Promise<ArchiveResult> {
  try {
    return await archive();
  } catch (err) {
    return { ok: false, path: "", message: `archive failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function indexByKey(entries: DestEntry[]): Map<string, DestEntry> {
  const byKey = new Map<string, DestEntry>();
  for (const e of entries) {
    // Under its stamped key and the key its own words produce now, so an
    // entry stamped by an earlier identity rule is still recognised.
    for (const key of [keyOfDestEntry(e), importKey(e.text)]) {
      // Keep the FIRST occurrence: pin rewrites move an entry to the head,
      // and an older duplicate is the one a repair should address.
      if (!byKey.has(key)) byKey.set(key, e);
    }
  }
  return byKey;
}

function categoryCounts(plans: Plan[]): string {
  const counts = IMPORT_CATEGORIES.map((c) => `${c} ${plans.filter((p) => p.category === c).length}`);
  return counts.join(", ");
}

// ---- the log ---------------------------------------------------------------

/**
 * The closing half of the log: what landed, what failed, and every skipped
 * entry named under its reason. Deliberately verbose — with no gate, this
 * text and the TUI memory tab are the only evidence that something was
 * missed.
 */
export function renderSummary(report: ImportReport): string[] {
  const lines: string[] = [];
  lines.push(`imported ${report.imported.length} of ${report.imported.length + report.failed.length} attempted write(s)`);

  if (report.failed.length > 0) {
    lines.push(`failed ${report.failed.length} (left behind — best effort, fix forward):`);
    for (const f of report.failed) lines.push(`  - ${nameOf(f)} → ${f.message}`);
  }

  const pinsOk = report.pins.filter((p) => p.ok);
  if (report.pins.length > 0) {
    const repaired = report.pins.filter((p) => p.repaired && p.ok).length;
    lines.push(`pinned area: ${pinsOk.length}/${report.pins.length} ok${repaired > 0 ? ` (${repaired} repaired)` : ""}`);
    for (const p of report.pins.filter((x) => !x.ok)) lines.push(`  - pin failed: ${nameOf(p)} → ${p.message}`);
  }

  lines.push(`skipped ${report.skipped.length}:`);
  for (const reason of SKIP_REASONS) {
    const group = report.skipped.filter((s) => s.reason === reason);
    if (group.length === 0) continue;
    lines.push(`  ${reason} (${group.length}):`);
    for (const s of group) lines.push(`    - ${nameOf(s)}`);
  }

  if (report.archive) lines.push(`archive: ${report.archive.message}`);
  lines.push(
    `done: ${report.imported.length} imported, ${report.failed.length} failed, ${report.skipped.length} skipped — best-effort import, no gate`,
  );
  return lines;
}

/** The whole log as one blob — for a caller that wants to write it to a file. */
export function formatImportLog(report: ImportReport): string {
  return `${report.lines.join("\n")}\n`;
}

// ---- archiving the source file ---------------------------------------------

/** The two filesystem calls archiving needs, injectable for tests. */
export interface ArchiveFs {
  /** `mode` is the whole `st_mode`, file-type bits included. */
  stat(path: string): Promise<{ mode: number }>;
  chmod(path: string, mode: number): Promise<void>;
}

const nodeArchiveFs: ArchiveFs = {
  stat: async (path) => {
    const s = await nodeStat(path);
    return { mode: s.mode };
  },
  chmod: (path, mode) => nodeChmod(path, mode),
};

const octal = (mode: number): string => `0${(mode & 0o777).toString(8)}`;

/** `st_mode`'s file-type field, and its value for a regular file. */
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;

/**
 * Leave the legacy memory file exactly where it is, read-only: every write
 * bit cleared, the read bits exactly as they were (0600 → 0400, 0644 →
 * 0444; owner read always kept) — archiving takes write away and never
 * widens who else may read. It is never deleted or moved: it is the
 * historical record, and a stray writer finding it writable would silently
 * fork memory.
 * Failure is reported, never thrown — the import has no abort path.
 */
export async function archiveReadOnly(path: string, fs: ArchiveFs = nodeArchiveFs): Promise<ArchiveResult> {
  try {
    const before = await fs.stat(path);
    // Only a regular file is the memory file: a directory (or anything else)
    // named by mistake is refused, never chmodded.
    if ((before.mode & S_IFMT) !== S_IFREG) {
      return { ok: false, path, message: `${path} NOT archived: not a regular file` };
    }
    // Owner read is kept (added if missing): the archive is the historical
    // record, and 0200 → 0000 would lock its own owner out of reading it.
    const after = (before.mode & ~0o222 & 0o777) | 0o400;
    // Already read-only AND owner-readable: nothing to change. A file with no
    // write bits but no owner read either (0000, 0044) still gets owner read.
    if ((before.mode & 0o777) === after) {
      return { ok: true, path, was: octal(before.mode), now: octal(before.mode), message: `${path} already read-only (${octal(before.mode)})` };
    }
    await fs.chmod(path, after);
    return { ok: true, path, was: octal(before.mode), now: octal(after), message: `${path} left in place, ${octal(before.mode)} → ${octal(after)} (read-only)` };
  } catch (err) {
    return { ok: false, path, message: `${path} NOT archived: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ---- a destination that only records --------------------------------------

/**
 * An in-memory `MemoryStore` — the import's dry-run destination (and a handy
 * fake in tests). It models the seam faithfully enough for the import's own
 * mechanics: `note`/`add` append an entry, `pin` sets the flag and floats the
 * entry to the head, and every addressed op checks the expected hash.
 */
export interface RecordingMemoryStore extends MemoryStore {
  ops: MemoryOp[];
  entries: MemoryEntry[];
}

export function recordingMemoryStore(seed: MemoryEntry[] = []): RecordingMemoryStore {
  const entries: MemoryEntry[] = [...seed];
  const ops: MemoryOp[] = [];
  let counter = 0;

  const hash = (text: string): string => createHash("sha1").update(text, "utf8").digest("hex").slice(0, 12);

  const make = (text: string): MemoryEntry => {
    counter += 1;
    const stamp = `2026-01-01 00:00:${String(counter % 60).padStart(2, "0")}`;
    const tags = tagsOf(text);
    return {
      id: `rec-${counter}`,
      ts: stamp,
      day: stamp.slice(0, 10),
      block: 0,
      text: text.trim(),
      tags,
      links: linksOf(text),
      pinned: tags.includes("pinned"),
      hash: hash(text.trim()),
    };
  };

  const store: RecordingMemoryStore = {
    ops,
    entries,
    read: () => Promise.resolve([...entries]),
    search: (query: string, opts?: MemorySearchOptions) => {
      return Promise.resolve(searchEntries(entries, query, opts));
    },
    apply: (op: MemoryOp) => {
      ops.push(op);
      if (op.op === "add" || op.op === "note") {
        entries.push(make(op.op === "add" && !/(^|\s)#manual(\s|$)/.test(op.text) ? `#manual ${op.text}` : op.text));
        return Promise.resolve({ ok: true, message: `ok: ${op.op}` });
      }
      const at = entries.findIndex((e) => e.id === op.id && e.ts === op.ts && e.block === op.block);
      if (at < 0) return Promise.resolve({ ok: false, message: "refused: no such entry" });
      const entry = entries[at]!;
      if (entry.hash !== op.expect) return Promise.resolve({ ok: false, message: "refused: stale view" });
      if (op.op === "retire") entries.splice(at, 1);
      if (op.op === "pin") {
        const text = /(^|\s)#pinned(\s|$)/.test(entry.text) ? entry.text : `#pinned ${entry.text}`;
        entries.splice(at, 1);
        entries.unshift({ ...entry, text, tags: [...new Set(["pinned", ...entry.tags])], pinned: true, hash: hash(text) });
      }
      if (op.op === "unpin") {
        const text = entry.text.replace(/(^|\s)#pinned(?=\s|$)/g, "$1").trim();
        entries[at] = { ...entry, text, tags: entry.tags.filter((t) => t !== "pinned"), pinned: false, hash: hash(text) };
      }
      if (op.op === "edit") {
        const tags = tagsOf(op.text);
        entries[at] = { ...entry, text: op.text.trim(), tags, links: linksOf(op.text), pinned: tags.includes("pinned"), hash: hash(op.text.trim()) };
      }
      return Promise.resolve({ ok: true, message: `ok: ${op.op}` });
    },
  };
  return store;
}
