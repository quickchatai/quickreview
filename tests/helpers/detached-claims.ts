// A target's claim in a detached-run registry, as src/reviewdetach.ts lays it
// out: `locks/<hash>/`, a directory holding one entry, `<run id>.json`, named
// after the run that holds it. Tests seed and read claims through this.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The claim directory of `key` in the registry at `home`. */
export function claimDir(home: string, key: string): string {
  return join(home, "locks", createHash("sha256").update(key).digest("hex").slice(0, 20));
}

/** Make `runId` the holder of `key`'s claim, over whatever claim was there. */
export function seedClaim(home: string, key: string, runId: string, at?: number): void {
  const dir = claimDir(home, key);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${runId}.json`),
    JSON.stringify({ run_id: runId, ...(at !== undefined ? { at } : {}) }),
  );
}

/** The runs holding `key`'s claim: none when it is free. */
export function claimHolders(home: string, key: string): string[] {
  try {
    return readdirSync(claimDir(home, key))
      .filter((e) => e.endsWith(".json"))
      .map((e) => e.slice(0, -".json".length));
  } catch {
    return [];
  }
}
