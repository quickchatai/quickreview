import { createHash } from "node:crypto";

const keyOf = (normalized: string): string =>
  `sha1:${createHash("sha1").update(normalized, "utf8").digest("hex").slice(0, 16)}`;

/** Stable words identity. Callers strip their own provenance/header fields
 * first; pin placement and whitespace do not change the entry's words. A pin
 * writes `#pinned` into the leading run of `#tag` tokens, so only that run
 * loses it: a `#pinned` in the prose is one of the entry's words. */
export function memoryTextKey(text: string): string {
  const words = text.trim().split(/\s+/).filter((w) => w !== "");
  let head = 0;
  while (head < words.length && words[head]!.startsWith("#")) head += 1;
  return keyOf([...words.slice(0, head).filter((w) => w !== "#pinned"), ...words.slice(head)].join(" "));
}

/** The words identity under the earlier rule, which removed every standalone
 * `#pinned`, the prose's included. Keys already stamped somewhere (a ticket's
 * `Memory-key:`) were written with it, so a reader matching them checks this
 * key beside `memoryTextKey`; nothing new is keyed with it. The two differ
 * only for a text with `#pinned` in its prose. */
export function earlierMemoryTextKey(text: string): string {
  return keyOf(text.replace(/(^|\s)#pinned(?=\s|$)/g, "$1").replace(/\s+/g, " ").trim());
}
