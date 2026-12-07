// Digest headline parsing is also used by onboarding, which must load without SQLite.
export const HEADLINE_MAX = 200;

/** A Markdown ATX heading: one to six `#`, then a space or the line's end. A
 * line that opens on a PR reference (`#6385 merged`) is prose. */
const ATX_HEADING = /^#{1,6}(?:[ \t]|$)/;

/** First non-empty, non-heading line, trimmed and truncated to 200 chars. */
export function digestHeadline(content: string): string | undefined {
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (ATX_HEADING.test(line)) continue;
    if (/^[-=]{3,}$/.test(line)) continue; // setext underline / rule
    return line.length > HEADLINE_MAX ? line.slice(0, HEADLINE_MAX) : line;
  }
  return undefined;
}
