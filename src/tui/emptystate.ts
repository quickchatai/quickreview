// The three-way empty grammar: a list with nothing in it is one of three
// different facts, and a count is a
// claim. Every list on every surface renders one of these — never a bare
// "none", and never `(0)` for something nobody has read.
//
//   ▍SECTION (0)     none yet — <what would fill it>            empty
//   ▍SECTION (0)     none matching — <what clearing shows>      filtered-empty
//   ▍SECTION (—)     not read yet — <what would read it>        unknown, pending
//   ▍SECTION (—)     could not read — <why>                     unknown, failed
//
// `(—)` is the unknown count. This is the shared spelling, so the surfaces
// cannot each invent their own.
import { MUTED, RESET, WARN } from "./design.js";

export type Emptiness =
  | { kind: "none"; what: string }
  | { kind: "filtered"; what: string }
  | { kind: "unread"; how: string }
  | { kind: "unreadable"; why: string };

/** `(12)` for a count that was read; `(—)` for one that was not. */
export function countLabel(n: number | undefined): string {
  return n === undefined ? "(—)" : `(${n})`;
}

/** The empty's words and the colour they are painted in: muted for a real
 * emptiness, warning-coloured for a read that failed. */
export function emptyParts(e: Emptiness): { style: string; text: string } {
  switch (e.kind) {
    case "none":
      return { style: MUTED, text: `none yet — ${e.what}` };
    case "filtered":
      return { style: MUTED, text: `none matching — ${e.what}` };
    case "unread":
      return { style: MUTED, text: `not read yet — ${e.how}` };
    case "unreadable":
      return { style: WARN, text: `could not read — ${e.why}` };
  }
}

/** The one line an empty list shows, styled. */
export function emptyLine(e: Emptiness): string {
  const { style, text } = emptyParts(e);
  return `${style}${text}${RESET}`;
}
