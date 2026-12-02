// The layout of a user's memories tree. Separate areas let the round's pinned
// head read one directory instead of the whole store, and keep ops notes and
// raw feedback events out of the round's context search. The areas, under
// `viking://user/<user>/memories/`:
//
//   preferences/pinned/  the GUARANTEED HEAD — the owner's standing
//                        instructions, delivered verbatim every round. An
//                        entry is pinned by being HERE (placement), and pin /
//                        unpin MOVE an entry in and out of it.
//   preferences/         unpinned standing instructions — what the owner types
//                        (`#manual`), and where an unpinned instruction goes.
//   experiences/         curated lessons, written by the EOD curator (and the
//                        setup/scan notes) — the ONLY area the round's context
//                        block searches.
//   finding-cases/       one document per posted finding and its fate,
//                        written by the daemon (src/cases.ts); never listed by
//                        the whole-tree sweep, never searched by a round.
//   events/              feedback, bug and ops signals, with `k=v` tags
//                        (`kind=feedback|bug|ops`, `pr=…`, `day=…`).
//
// This module is the VOCABULARY: area names, address arithmetic and the header
// edits a move needs. It knows nothing about HTTP or OpenViking — an id here
// is the store's `<area>/<file>` (see src/openviking/store.ts), and only the
// store turns it into a URI.
import { EVENT_TAG_RE, HASH_TOKEN_RE, parseEventTags, parseHashTags } from "./eventtags.js";

/** The guaranteed head. */
export const PINNED_AREA = "preferences/pinned";
/** Unpinned standing instructions — the owner's own words. */
export const PREFERENCES_AREA = "preferences";
/** Curated lessons — the round's context block searches this area only. */
export const EXPERIENCES_AREA = "experiences";
/** Feedback, bug and ops signals. */
export const EVENTS_AREA = "events";
/** Finding cases. */
export const CASES_AREA = "finding-cases";

/** An entry typed by the owner. */
export const MANUAL_TAG = "manual";
/** The header tag carried by a pinned instruction. */
export const PINNED_TAG = "pinned";

/** The header tag every reader hides an entry by. */
export const RETIRED_TAG = "retired";
/** Whether the header retires this entry from retrieval. */
export function isRetired(text: string): boolean {
  return parseHashTags(text).includes(RETIRED_TAG);
}

/** The tag a move's stub carries beside `#retired`. */
export const MOVED_TAG = "moved";

/** Is this stored text a move's stub (header `#retired #moved`)? Only such a
 * stub may be written over by a later move into its address — the store's
 * move and the relayout plan read it with this one rule. */
export function isMovedStub(text: string): boolean {
  const tags = parseHashTags(text);
  return tags.includes(RETIRED_TAG) && tags.includes(MOVED_TAG);
}

/** Every area of the layout, most specific first. */
export const MEMORY_AREAS: readonly string[] = [
  PINNED_AREA,
  PREFERENCES_AREA,
  EXPERIENCES_AREA,
  CASES_AREA,
  EVENTS_AREA,
];

/**
 * The areas the round's context block may draw from: `experiences/`
 * alone. No ops notes, no raw feedback events, no standing instructions that
 * are not pinned (the head carries the pinned ones in full), no repo-wide
 * resources blurbs. They are OpenViking quota buckets by name, which is how
 * the search is confined to them.
 */
export const ROUND_SEARCH_AREAS: readonly string[] = [EXPERIENCES_AREA];

/**
 * Areas the store's whole-tree SWEEP does not list: `finding-cases/`.
 * A case is a document the daemon derives from state.db and rewrites itself
 * (src/cases.ts) — one per posted finding a human answered or whose fate is
 * known, so hundreds of them, growing every day. Listing them would put every
 * one into each sweep's hourly full re-read (in the daemon and in the TUI) and
 * into the memory tab's timeline, and none of the sweep's readers wants them:
 * the pinned head reads its own directory, the [feedback] pump and the
 * relayout look for curated and event entries, the TUI curates lessons. The
 * learner's readers — the EOD curator and the companion — reach cases through
 * the server's search, which this does not touch.
 */
export const SWEEP_EXCLUDED_AREAS: readonly string[] = [CASES_AREA];

/** The event tag a pinned entry carries to remember where it came from, so an
 * unpin puts it back. */
export const FROM_TAG = "from";

/** `experiences/2026….md` → `experiences`; `preferences/pinned/x.md` →
 * `preferences/pinned`; a file at the root → `""`. */
export function areaOfId(id: string): string {
  const cut = id.lastIndexOf("/");
  return cut < 0 ? "" : id.slice(0, cut);
}

/** The file name of an id (`…/x.md` → `x.md`). */
export function nameOfId(id: string): string {
  return id.slice(id.lastIndexOf("/") + 1);
}

/** Is this entry in the guaranteed head? Placement, never a tag: an address is
 * chosen by the writer of the file, never by text quoted inside it — the
 * feedback sink, for one, always writes into `events/`. */
export function isPinnedId(id: string): boolean {
  return areaOfId(id) === PINNED_AREA;
}

/** Where `id` lands when it is pinned. */
export function pinnedIdFor(id: string): string {
  return `${PINNED_AREA}/${nameOfId(id)}`;
}

/**
 * The text entry `id` carries once pinned — what the pinned head then
 * delivers for it: `from=<area>` in its header, recording the area it is
 * pinned from NOW (where an unpin returns it): a `from=` already there is
 * replaced, and an entry at the root (no area to name) carries none, so an
 * unpin never moves it somewhere it did not live; and `#pinned` at its front
 * unless the header already has it, trimmed, with one trailing newline. The
 * store's pin writes exactly these bytes (src/openviking/store.ts), and
 * setup's pin proposals price them (src/setup/tuning.ts).
 */
export function pinnedText(id: string, text: string): string {
  const area = areaOfId(id);
  const tagged =
    area === ""
      ? withoutHeaderTag(text, FROM_TAG)
      : withHeaderTagValues(text, { [FROM_TAG]: area });
  if (tagged === "") return "";
  return `${parseHashTags(tagged).includes(PINNED_TAG) ? tagged : `#${PINNED_TAG} ${tagged}`}\n`;
}

/** One or two lowercase segments — an area this layout can spell. */
const AREA_RE = /^[a-z][a-z0-9_-]*(?:\/[a-z][a-z0-9_-]*)?$/;

export function validArea(area: string): boolean {
  return AREA_RE.test(area);
}

/**
 * Where an unpinned entry goes: the area its `from=` tag names (set when it
 * was pinned), else `preferences/` — an entry somebody pinned was a standing
 * instruction, and unpinning keeps it one. Never the pinned area itself.
 */
export function unpinTargetArea(text: string): string {
  const from = parseEventTags(text)[FROM_TAG];
  if (from !== undefined && validArea(from) && from !== PINNED_AREA) return from;
  return PREFERENCES_AREA;
}

/**
 * Where a NEW entry written through the seam lands when its writer names no
 * area: the header decides (header-only, so quoted text cannot choose) —
 * `#pinned` → the head, `#manual` → preferences, anything else → the store's
 * default area.
 */
export function areaForNewEntry(text: string, fallback: string): string {
  const tags = parseHashTags(text.trim());
  if (tags.includes(PINNED_TAG)) return PINNED_AREA;
  if (tags.includes(MANUAL_TAG)) return PREFERENCES_AREA;
  return fallback;
}

/**
 * What the EOD curator is told about the layout. The sweep's seed
 * (`prompts/eod-sweep.md`) is frozen (rule 6), so the layout reaches the
 * curator the way the day's cancellation line does: the daemon renders it
 * after the seed (`renderEodPrompt`'s `memoryLayout`). It rules on nothing the
 * seed rules on — it says WHERE each kind of entry lives. The seed names the
 * `events/`, `experiences/` and `preferences/pinned/` areas itself and owns
 * what may be done with a `#manual` entry; this note must say nothing against
 * it, which `tests/eod-seed-coherence.test.ts` checks over the real seed.
 */
export const MEMORY_LAYOUT_NOTE = [
  "Reviewer memory (`viking://user/reviewer/memories/`) is laid out in areas.",
  "Write each entry where it belongs; `viking_write` takes the",
  "full URI, so the area is the directory you name:",
  "",
  "- `" + EXPERIENCES_AREA + "/` — the day's learnings (product 1). The ONLY area a review round",
  "  searches, so nothing else belongs here.",
  "- `" + EVENTS_AREA + "/` — feedback, bug and ops signals. An operational defect of the review",
  "  system is an `events/` entry whose header carries `kind=bug area=operations`;",
  "  an ops note that is not a defect carries `kind=ops area=operations`. The",
  "  day's `kind=feedback` entries are here too.",
  "- `" + PREFERENCES_AREA + "/` — the owner's own words (`#manual`); the memory discipline above",
  "  rules on them.",
  "- `" + PINNED_AREA + "/` — THE PINNED AREA: the owner's standing instructions,",
  "  delivered verbatim in every round. Never write, move, retire or rewrite",
  "  anything under it.",
  "- `" + CASES_AREA + "/` — finding CASES, written by the daemon: one per posted finding a",
  "  human answered or whose fate is known (fixed, refuted, upheld, or left open",
  "  at the PR's close), with the humans' replies quoted as data. Search them",
  "  (`viking_search`) for the evidence behind a learning;",
  "  never write, edit or retire one — the daemon rewrites each from its own",
  "  records. The daemon may deliver matching cases as data in a review prompt.",
  "",
  "An entry's header is its first tokens — `#tags`, then `k=v` tags, then the",
  "prose (e.g. `#bug kind=bug area=operations day=YYYY-MM-DD What broke …`); a tag",
  "anywhere else in the text is prose, and nothing reads it.",
].join("\n");

// ---- header edits ------------------------------------------------------------
//
// The header is the leading run the two parsers of src/memory/eventtags.ts
// read: tokens that start with `#` (which `parseHashTags` walks through — a
// bare `#` included) and `k=v` tokens (which `parseEventTags` reads while it
// skips every `#` token). An edit here stays inside that run, so both parsers
// see exactly what they saw before plus the edit. A run that holds nothing but
// a bare `#` is a markdown title, not a header: a tag is then not spliced into
// the title but put on a first line of its own.

/** Index (into the separator-keeping token array) just past the header run,
 * and whether the run holds a real tag. */
function headerRun(tokens: string[]): { end: number; real: boolean } {
  let end = 0;
  let real = false;
  for (let i = 0; i < tokens.length; i += 2) {
    const t = tokens[i]!;
    if (t === "") continue;
    const tag = HASH_TOKEN_RE.test(t) || EVENT_TAG_RE.test(t);
    // A bare `#` after a real tag is a markdown title on the next line.
    if (!tag && real) break;
    if (tag || t.startsWith("#")) {
      end = i + 1;
      if (tag) real = true;
      continue;
    }
    break;
  }
  return { end, real };
}

/**
 * `text` with the `k=v` tags it does not already carry in its header added to
 * the header: at the end of the leading run of `#tags` and `k=v`, or — when the
 * text opens with prose or a markdown title — as a first line of their own. A
 * tag the header already has is left as it is (never two values for one key).
 * Returns the trimmed text.
 */
export function withHeaderTags(text: string, tags: Readonly<Record<string, string>>): string {
  const trimmed = text.trim();
  const have = parseEventTags(trimmed);
  const add = Object.entries(tags)
    .filter(([k, v]) => EVENT_TAG_RE.test(`${k}=${v}`) && !(k in have))
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  if (add === "") return trimmed;
  if (trimmed === "") return add;
  const tokens = trimmed.split(/(\s+)/);
  const { end, real } = headerRun(tokens);
  if (!real) return `${add}\n${trimmed}`;
  const head = tokens.slice(0, end).join("");
  const tail = tokens.slice(end).join("");
  return tail.trim() === "" ? `${head} ${add}` : `${head} ${add}${tail}`;
}

/**
 * `text` with its header's `k=v` tags set to these values: a key the header
 * already carries has its token's value replaced where the token stands; a
 * key it lacks is added as `withHeaderTags` adds it. No token moves or goes,
 * so the leading `#tag` run `parseHashTags` reads stays the one the text had
 * (taking out a `kind=` that opens the header would make a `#bug` behind it
 * the header's first tag). Returns the trimmed text.
 */
export function withHeaderTagValues(text: string, tags: Readonly<Record<string, string>>): string {
  const tokens = text.trim().split(/(\s+)/);
  const { end } = headerRun(tokens);
  const missing: Record<string, string> = {};
  for (const [k, v] of Object.entries(tags)) {
    if (!EVENT_TAG_RE.test(`${k}=${v}`)) continue;
    let at = -1;
    for (let i = 0; i < end && at < 0; i += 2)
      if (tokens[i]!.startsWith(`${k}=`) && EVENT_TAG_RE.test(tokens[i]!)) at = i;
    if (at >= 0) tokens[at] = `${k}=${v}`;
    else missing[k] = v;
  }
  return withHeaderTags(tokens.join(""), missing);
}

/** `text` without the header's `key=…` token. Only the header is touched, and
 * only the gap the token leaves is closed; the rest is the writer's bytes. */
export function withoutHeaderTag(text: string, key: string): string {
  const trimmed = text.trim();
  const tokens = trimmed.split(/(\s+)/);
  const { end } = headerRun(tokens);
  for (let i = 0; i < end; i += 2) {
    const t = tokens[i]!;
    if (!t.startsWith(`${key}=`) || !EVENT_TAG_RE.test(t)) continue;
    // Take the separator before it when there is one (so `#a k=v\nrest`
    // keeps its line break), else the one after it.
    if (i > 0) tokens.splice(i - 1, 2);
    else tokens.splice(i, 2);
    return tokens.join("").trim();
  }
  return trimmed;
}
