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
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { EVENT_TAG_RE, parseEventTags } from "../memory/eventtags.js";
import { earlierMemoryTextKey, memoryTextKey } from "../memory/textidentity.js";
import { withHeaderTags, withoutHeaderTag } from "../memory/layout.js";
import { claimTrackerId } from "../trackerid.js";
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
function ticketsRel(paths: TrackerPaths): string {
  return `efforts/${paths.effort}/tickets`;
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

Id: FT-${id}
Effort: ${paths.effort}
Type: impl
Status: open
Role: —
Category: —
Labels: review-ops, auto-filed
Assignee: —
Blocked-by: —
Parent: ${paths.parent}
Spec: —
Branch: —
PR: —
Created: ${nowIso} by qcr-tui
Updated: ${nowIso}
Claimed: —
Closed: —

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
 * poll loop.
 *
 * Two dedup guards, in this order: the entry's own `filed=` tag (checked
 * first — it survives a tracker that was rebuilt, and the tracker is scanned
 * only once an entry without one turns up), then the `Memory-key:` scan over
 * the effort's tickets. A ticket appears whole (written aside, then renamed),
 * so the scan never takes a torn one for a filing. Only after the ticket is
 * on disk is the tag written back, so a crash between the two costs a
 * re-check, never a lost ticket.
 */
export async function autofileDefects(
  paths: TrackerPaths,
  defects: MemoryEntry[],
  nowIso: string,
  store?: MemoryStore,
): Promise<AutoFiled[]> {
  const filed: AutoFiled[] = [];
  const stamps: Array<{ entry: MemoryEntry; ticketId: string }> = [];
  try {
    let seen: Set<string> | undefined;
    const ticketsDir = join(paths.root, ticketsRel(paths));
    for (const e of defects) {
      if (filedAs(e) !== undefined) continue;
      seen ??= filedKeys(paths);
      const key = memoryKey(e);
      if (memoryKeysFiledAs(e).some((k) => seen!.has(k))) continue;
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
  } catch {
    /* tracker unavailable — quietly do nothing this tick */
  }
  if (store) for (const { entry, ticketId } of stamps) await stampFiled(store, entry, ticketId);
  return filed;
}
