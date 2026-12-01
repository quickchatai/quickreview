import { createHash } from "node:crypto";

/** Stable words identity. Callers strip their own provenance/header fields
 * first; pin placement and whitespace do not change the entry's words. A pin
 * writes `#pinned` into the leading run of `#tag` tokens, so only that run
 * loses it: a `#pinned` in the prose is one of the entry's words. */
export function memoryTextKey(text: string): string {
  const words = text.trim().split(/\s+/).filter((w) => w !== "");
  let head = 0;
  while (head < words.length && words[head]!.startsWith("#")) head += 1;
  const normalized = [...words.slice(0, head).filter((w) => w !== "#pinned"), ...words.slice(head)].join(" ");
  return `sha1:${createHash("sha1").update(normalized, "utf8").digest("hex").slice(0, 16)}`;
}
