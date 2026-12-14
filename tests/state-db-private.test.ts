// state.db and its WAL files are the daemon's alone: the model's tools run as
// another uid in the state directory's group, and the database holds every
// PR's records. The store makes them 0600 when it opens them. A file another
// uid owns cannot be changed, and one that still grants the group or others
// any access is named on the store (`notPrivate`), so the daemon says so
// instead of serving it silently. chmod is the one fault injected: the files,
// their modes and the store are real.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const faults = vi.hoisted(() => ({ denied: new Set<string>() }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    chmodSync(path: string, mode: number) {
      if (faults.denied.has(path))
        throw Object.assign(new Error(`EPERM: operation not permitted, chmod '${path}'`), {
          code: "EPERM",
        });
      fs.chmodSync(path, mode);
    },
  };
});

import { StateStore } from "../src/state.js";

let dir: string;
let db: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qcr-state-private-"));
  db = join(dir, "state.db");
  faults.denied.clear();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** An empty file is an empty SQLite database; it starts readable by all. */
function seedReadable(path: string): void {
  writeFileSync(path, "");
  chmodSync(path, 0o644);
}

describe("state.db is the daemon's alone", () => {
  it("a file it can change is made 0600, and nothing is named", () => {
    seedReadable(db);
    const store = new StateStore(db);
    try {
      expect(statSync(db).mode & 0o777).toBe(0o600);
      expect(store.notPrivate).toEqual([]);
    } finally {
      store.close();
    }
  });

  // MUTATION: return nothing from ownerOnly again (swallow the chmod failure
  // and look no further) — the readable file goes unnamed and this fails.
  it("a file another uid owns that others can read is named, never served silently", () => {
    seedReadable(db);
    faults.denied.add(db);
    const store = new StateStore(db);
    try {
      expect(statSync(db).mode & 0o077).not.toBe(0);
      expect(store.notPrivate).toEqual([db]);
    } finally {
      store.close();
    }
  });

  it("a file another uid owns that is already private is nobody's concern", () => {
    writeFileSync(db, "");
    chmodSync(db, 0o600);
    faults.denied.add(db);
    const store = new StateStore(db);
    try {
      expect(store.notPrivate).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("an in-memory store has no file to name", () => {
    const store = new StateStore(":memory:");
    try {
      expect(store.notPrivate).toEqual([]);
    } finally {
      store.close();
    }
  });
});
