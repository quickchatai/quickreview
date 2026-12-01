// The per-pass bundle writer (docs/archiving.md §6, §7.3), on its own: every
// record's bytes come back exactly as read, and the bundle can be the first
// thing a PR's archive dir holds.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  readBundleRecords,
  verifyBundle,
  writeBundle,
  type BundleRecord,
  type BundleSource,
} from "../src/archive/bundle.js";
import { identityOf } from "../src/archive/fsutil.js";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const opts = { level: 6, bytesPerS: 1e12 };

async function source(root: string, rel: string, bytes: Buffer): Promise<BundleSource> {
  const path = join(root, rel);
  writeFileSync(path, bytes);
  return { path, cls: "round_prompts", identity: (await identityOf(path))! };
}

describe("writeBundle", () => {
  it("a UTF-8 file with a byte-order mark round-trips byte for byte", async () => {
    const root = mkdtempSync(join(tmpdir(), "qcr-bundle-"));
    roots.push(root);
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# notes\n", "utf8")]);
    const plain = Buffer.from("plain\n", "utf8");
    const sources = [await source(root, "bom.md", bom), await source(root, "plain.md", plain)];
    const dest = join(root, "archive", "pr-1", "state-x.jsonl.gz");
    const r = await writeBundle(dest, root, sources, opts);
    expect(r).toMatchObject({ kind: "ok", records: 2, bytes: bom.length + plain.length });
    const back = await readBundleRecords(dest, null, opts);
    expect(back.get("bom.md")!.data.equals(bom)).toBe(true);
    expect(back.get("bom.md")!.record.enc).toBe("utf8");
    expect(back.get("plain.md")!.data.equals(plain)).toBe(true);
  });

  it("creates the PR's archive dir when the bundle is the first thing in it", async () => {
    const root = mkdtempSync(join(tmpdir(), "qcr-bundle-"));
    roots.push(root);
    const sources = [await source(root, "a.md", Buffer.from("a\n"))];
    const dest = join(root, "archive", "pr-77", "state-p.jsonl.gz");
    const r = await writeBundle(dest, root, sources, opts);
    expect(r.kind).toBe("ok");
    expect(statSync(dest).isFile()).toBe(true);
  });

  it("a stop during the verify read propagates — it is never a verify failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "qcr-bundle-"));
    roots.push(root);
    const sources = [await source(root, "a.md", Buffer.from("a\n"))];
    const dest = join(root, "archive", "pr-78", "state-p.jsonl.gz");
    const ctrl = new AbortController();
    await expect(
      writeBundle(dest, root, sources, {
        ...opts,
        signal: ctrl.signal,
        step: (name) => {
          if (name === "partial_written") ctrl.abort();
        },
      }),
    ).rejects.toThrow();
  });
});

describe("reading a bundle", () => {
  function bundleOf(records: BundleRecord[]): string {
    const root = mkdtempSync(join(tmpdir(), "qcr-bundle-"));
    roots.push(root);
    const gz = join(root, "archive", "pr-9", "state-p.jsonl.gz");
    mkdirSync(join(gz, ".."), { recursive: true });
    writeFileSync(gz, gzipSync(records.map((r) => `${JSON.stringify(r)}\n`).join("")));
    return gz;
  }
  const sha256 = (b: string): string => createHash("sha256").update(b).digest("hex");

  it("a same_as record whose length is not its twin's does not verify", async () => {
    const gz = bundleOf([
      {
        path: "a.md",
        bytes: 2,
        mtime_ms: 1,
        sha256: sha256("a\n"),
        class: "round_prompts",
        enc: "utf8",
        content: "a\n",
      },
      {
        path: "b.md",
        bytes: 5,
        mtime_ms: 1,
        sha256: sha256("a\n"),
        class: "round_prompts",
        same_as: "a.md",
      },
    ]);
    expect(await verifyBundle(gz, null, opts)).toMatch(/b\.md: same_as a\.md, which is 2 bytes/);
    await expect(readBundleRecords(gz, null, opts)).rejects.toThrow(
      /same_as a\.md, which is 2 bytes/,
    );
  });

  it("each record's content is decoded once, the records a filtered read leaves out included", async () => {
    const root = mkdtempSync(join(tmpdir(), "qcr-bundle-"));
    roots.push(root);
    const texts = ["first record\n", "second record\n"];
    const sources = [
      await source(root, "a.md", Buffer.from(texts[0]!)),
      await source(root, "b.md", Buffer.from(texts[1]!)),
    ];
    const dest = join(root, "archive", "pr-79", "state-p.jsonl.gz");
    expect((await writeBundle(dest, root, sources, opts)).kind).toBe("ok");
    const from = vi.spyOn(Buffer, "from");
    try {
      const back = await readBundleRecords(dest, new Set(["a.md"]), opts);
      expect([...back.keys()]).toEqual(["a.md"]);
      for (const text of texts)
        expect(
          from.mock.calls.filter(([arg]) => arg === text),
          text,
        ).toHaveLength(1);
    } finally {
      from.mockRestore();
    }
  });
});
