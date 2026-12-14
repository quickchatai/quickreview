// The login file's one writer (src/loginrefresh/atomic.ts) against a short
// write: writeSync may take fewer bytes than it was handed, and what is
// renamed over auth.json must still be the whole text. A short write is forced
// by a mocked writeSync (a local file in a test tmpdir never produces one).
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const short = vi.hoisted(() => ({ max: 0 }));
vi.mock("node:fs", async (orig) => {
  const real = await orig<typeof import("node:fs")>();
  return {
    ...real,
    // At most `short.max` bytes per call, as a short write takes them.
    writeSync: (fd: number, data: string | NodeJS.ArrayBufferView, ...rest: unknown[]) => {
      if (short.max <= 0) return (real.writeSync as (...a: unknown[]) => number)(fd, data, ...rest);
      const buf =
        typeof data === "string"
          ? Buffer.from(data, "utf8")
          : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      const offset = typeof rest[0] === "number" ? rest[0] : 0;
      const length = typeof rest[1] === "number" ? rest[1] : buf.length - offset;
      return real.writeSync(fd, buf, offset, Math.min(length, short.max));
    },
  };
});

const { writeFileAtomic } = await import("../src/loginrefresh/atomic.js");

let dir = "";
afterEach(() => {
  short.max = 0;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("writeFileAtomic", () => {
  // MUTATION: write the text with one writeSync call and ignore the count it
  // returns — a short write renames a prefix of the login over auth.json as a
  // successful refresh, and this fails.
  it("writes the whole text even when each write takes only part of it", () => {
    dir = mkdtempSync(join(tmpdir(), "qcr-atomic-"));
    const target = join(dir, "auth.json");
    const text =
      JSON.stringify({ prov: { type: "oauth", access: "a".repeat(300), expires: 1 } }, null, 2) +
      "\n";
    short.max = 7;
    writeFileAtomic(target, text);
    expect(readFileSync(target, "utf8")).toBe(text);
    expect(readdirSync(dir)).toEqual(["auth.json"]); // no tmp file left behind
  });
});
