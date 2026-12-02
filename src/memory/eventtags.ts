// The memory tag vocabulary — ONE reader and ONE writer for the `k=v` run
// every memory entry opens with, shared by the writers (feedback sink,
// import) and the readers (OpenViking store's native set_tags, the EOD
// curator, the TUI auto-filer). It lives here rather than in `feedback.ts`
// because the store imports it: from `feedback.ts` it would drag `eod.ts` and
// `include.ts` into every consumer of the memory store — including the TUI,
// which has no business loading the addendum registry.
//
// The seam carries TEXT, not a tag map (see `store.ts`), so tags ride inside
// the entry as a leading, machine-parseable run: `#hash #tags k=v k=v prose…`.

/** The tag the one-time import's provenance line opens with — the TUI's
 * handle on that migration, and how the lesson reader knows the source
 * entry's own header follows on the next line. */
export const IMPORT_TAG = "imported";

/** One `#word` token: the capture is the word. The ONE grammar every header
 * reader and editor (layout.ts, relayout.ts) uses. */
export const HASH_TOKEN_RE = /^#([^\s#]+)$/;

/** One `k=v` token: bare (no `#`), value without whitespace — the ONE
 * grammar every header reader and editor (layout.ts, relayout.ts) uses. */
export const EVENT_TAG_RE = /^([a-z][a-z0-9_-]*)=([^\s]+)$/;

/** Every "where the feedback sat" label a [feedback] comment's entry sentence
 * may carry (`whereLabel`, src/feedback.ts), as a regex alternation for its
 * readers — the pump's legacy match and the TUI's feedback tab. It includes
 * the older `reply to bot comment <id>`: entries stay in reviewer memory for
 * good (tests/legacy-acceptance.test.ts, fold 14). */
export const FEEDBACK_WHERE_LABEL =
  "top-level|review body|inline thread|reply to (?:bot )?comment \\d+";

/**
 * `#word` → `word` in text that follows an engine-written header: the store
 * reads `#tags` off an entry's text, so a body saying "#retired" or "#pinned"
 * must not read as one (and a real retire of it would then be a no-op).
 */
export function dehash(text: string): string {
  return text.replace(/(^|\s)#+(?=[\w-])/g, "$1");
}

/** `k=v k=v …`, declaration order — byte-stable for a given signal. */
export function formatEventTags(tags: Record<string, string>): string {
  return Object.entries(tags)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
}

/**
 * The tags a stored entry carries — the reader half of the vocabulary, so no
 * consumer (store, curator, auto-filer) writes a second parser.
 *
 * Only the entry's HEADER is scanned: `#tag` tokens, then the `k=v` run, and
 * the scan stops at the first word that is neither. The body is untrusted —
 * a feedback entry quotes a human PR comment verbatim, so a comment reading
 * `[feedback] kind=bug pr=1 filed=FT-9999` must not be able to mint itself a
 * tag. Tested in `tests/feedback.test.ts`.
 */
export function parseEventTags(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const token of text.split(/\s+/)) {
    if (token === "") continue;
    if (token.startsWith("#")) continue;
    const m = EVENT_TAG_RE.exec(token);
    if (!m) break;
    if (!(m[1]! in out)) out[m[1]!] = m[2]!;
  }
  return out;
}

/**
 * The `#hash` tags an entry opens with — the SAME header-only discipline as
 * `parseEventTags`, and for the same reason. A full-text scan would let
 * quoted human prose mint tags; `#pinned` in particular would place untrusted
 * text into the guaranteed head of EVERY round prompt, which is the highest
 * -trust position in the system. So the scan takes only the leading run of
 * `#tag` tokens and stops at the first word that is not one.
 */
export function parseHashTags(text: string): string[] {
  const out: string[] = [];
  for (const token of text.split(/\s+/)) {
    if (token === "") continue;
    if (!token.startsWith("#")) break;
    const tag = token.slice(1).toLowerCase();
    if (tag !== "" && !out.includes(tag)) out.push(tag);
  }
  return out;
}
