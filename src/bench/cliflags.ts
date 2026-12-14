// Flag values the bench CLI (src/bench/cli.ts) reads before it touches a run
// dir: each is checked here, so a bad value stops the command before a fresh
// run clears anything.

/** `--only id,id`: the ids, each once, in the order given; undefined when the
 * flag is absent. A flag that names no id is refused: an empty selection
 * would select every case. */
export function parseOnly(present: boolean, raw: string | undefined): string[] | undefined {
  if (!present) return undefined;
  const ids = [
    ...new Set(
      (raw ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
  if (ids.length === 0)
    throw new Error(
      `--only names no case (got ${JSON.stringify(raw ?? "")}): give a comma-separated list of instance ids`,
    );
  return ids;
}

/** A positive integer flag: `fallback` when the flag is absent, refused
 * otherwise unless it is a whole number of at least 1. */
export function positiveIntFlag(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(n) || n < 1)
    throw new Error(`${name} must be a positive integer (got ${JSON.stringify(raw)})`);
  return n;
}
