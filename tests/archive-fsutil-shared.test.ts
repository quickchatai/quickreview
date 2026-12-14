// The archive's shared predicates: one identity rule (live and recorded), one
// stability test after a read, one session-file matching rule, one quiet rmdir,
// one JSON text form.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  findBySessionFile,
  jsonText,
  removeEmptyDir,
  sameIdentity,
  sameRecordedIdentity,
  unchangedAfterRead,
} from "../src/archive/fsutil.js";
import { manifestText, type Manifest } from "../src/archive/manifest.js";

const id = { dev: 1, ino: 2, size: 10, mtimeMs: 5 };
const rec = { dev: 1, ino: 2, bytes: 10, mtime_ms: 5 };

describe("archive shared predicates", () => {
  it("a recorded identity agrees with the live rule, and an unrecorded dev or ino never matches", () => {
    expect(sameRecordedIdentity(rec, id)).toBe(sameIdentity(id, id));
    expect(sameRecordedIdentity({ ...rec, bytes: 11 }, id)).toBe(false);
    expect(sameRecordedIdentity({ ...rec, dev: null }, id)).toBe(false);
    expect(sameRecordedIdentity({ ...rec, ino: null }, id)).toBe(false);
    expect(sameRecordedIdentity(undefined, id)).toBe(false);
    expect(sameRecordedIdentity(rec, null)).toBe(false);
  });

  it("unchangedAfterRead needs the same file and exactly the bytes read", () => {
    expect(unchangedAfterRead(id, { ...id }, 10)).toBe(true);
    expect(unchangedAfterRead(id, { ...id }, 9)).toBe(false);
    expect(unchangedAfterRead(id, { ...id, mtimeMs: 6 }, 10)).toBe(false);
    expect(unchangedAfterRead(id, null, 10)).toBe(false);
  });

  it("findBySessionFile prefers the root-relative path, then the base name", () => {
    const items = ["x/a.jsonl", "y/b.jsonl"];
    const pick = (f: string) => findBySessionFile(items, (s) => s, "/root", f);
    expect(pick("/root/y/b.jsonl")).toBe("y/b.jsonl");
    expect(pick("/elsewhere/a.jsonl")).toBe("x/a.jsonl");
    expect(pick("/elsewhere/none.jsonl")).toBeUndefined();
  });

  it("removeEmptyDir removes an empty dir only", async () => {
    const d = mkdtempSync(join(tmpdir(), "qcr-rmdir-"));
    const full = join(d, "full");
    mkdirSync(full);
    writeFileSync(join(full, "f"), "x");
    expect(await removeEmptyDir(full)).toBe(false);
    expect(await removeEmptyDir(join(d, "gone"))).toBe(false);
    const empty = join(d, "empty");
    mkdirSync(empty);
    expect(await removeEmptyDir(empty)).toBe(true);
  });

  it("the manifest text is the atomic JSON writer's text", () => {
    const m = { format: 1, passes: [], entries: [] } as unknown as Manifest;
    expect(manifestText(m)).toBe(jsonText(m));
  });
});
