// Fence: every docs/ page the code names is a page in this checkout. It reads
// only the source trees and docs/, never dist/, so it sits in DOCS_SUITE
// (.github/ci/changes.mjs): a docs-only change that deletes or renames a page
// still runs it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EXTENSION_DIRS, SRC_DIRS } from "./helpers/source-trees.js";

const ROOT = join(import.meta.dirname, "..");
describe("every docs/ page the code sends a reader to is a page in this checkout", () => {
  // The trees whose comments and messages name a doc: the app's and the
  // core's sources and extensions, and the scripts.
  const TREES = [...SRC_DIRS, ...EXTENSION_DIRS, "scripts"];
  const CODE = /\.(?:[cm]?[jt]s|sh|py)$/;
  // Pages the code names that this tree does not carry, each with why. Checked
  // by set equality: an entry whose page appears, or that nothing names any
  // more, fails too.
  const UNPUBLISHED: Readonly<Record<string, string>> = {
    "docs/archiving.md":
      "the archiver's design spec, cited by section from src/archive/, src/state.ts and the TUI; it is not in " +
      "the public tree, and publishing it or rewriting the citations is the owner's call",
  };

  function codeFiles(dir: string): string[] {
    return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? e.name === "node_modules" || e.name === "dist"
          ? []
          : codeFiles(join(dir, e.name))
        : CODE.test(e.name)
          ? [join(dir, e.name)]
          : [],
    );
  }

  /** Every repo doc a source text names: a `docs/….md` path (after `/` too,
   * as in `$ROOT/docs/x.md`, never inside a longer name like `tracker-docs/`),
   * and a path built by segments, `join(ROOT, "docs", "x.md")`. */
  function namedDocs(code: string): string[] {
    const written = [...code.matchAll(/(?<![\w-])docs\/[\w./-]+\.md/g)].map((m) => m[0]);
    const joined = [...code.matchAll(/"docs"((?:\s*,\s*"[^"]+")+)/g)]
      .map((m) => ["docs", ...[...m[1]!.matchAll(/"([^"]+)"/g)].map((p) => p[1]!)].join("/"))
      .filter((path) => path.endsWith(".md"));
    return [...written, ...joined];
  }

  // MUTATION: name docs/companion-memory-access.md again in src/tui/companion.ts — this fails.
  // MUTATION: build the forward unit's Documentation= as join(ROOT, "docs", "companion-memory-access.md") — this fails.
  it("names no page that is not here, beyond the listed unpublished ones", () => {
    const namedIn = new Map<string, string[]>();
    for (const file of TREES.flatMap(codeFiles))
      for (const doc of namedDocs(readFileSync(join(ROOT, file), "utf8")))
        namedIn.set(doc, [...(namedIn.get(doc) ?? []), file]);
    // The scan reads real references: a page every route documents is among them.
    expect(namedIn.has("docs/onboarding.md")).toBe(true);
    const missing = [...namedIn.keys()].filter((doc) => !existsSync(join(ROOT, doc))).sort();
    expect(
      missing,
      missing
        .map((doc) => `${doc} (named in ${[...new Set(namedIn.get(doc))].join(", ")})`)
        .join("; "),
    ).toEqual(Object.keys(UNPUBLISHED).sort());
  });

  it("reads both spellings of a doc path, and not a longer name ending in docs/", () => {
    expect(
      namedDocs(
        'a (docs/x.md §1) $ROOT/docs/y.md join(ROOT, "docs", "sub", "z.md") /tracker-docs/t.md',
      ),
    ).toEqual(["docs/x.md", "docs/y.md", "docs/sub/z.md"]);
  });
});
