// Extraction: a plain record whose stat fails for a reason other than "absent"
// is reported in `errors`, never silently skipped as a record the archive
// never had.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const stat = vi.hoisted(() => ({ failName: "" }));
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    lstat: (async (p: string, ...rest: unknown[]) => {
      if (stat.failName && String(p).endsWith(`/${stat.failName}`))
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      return (real.lstat as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof real.lstat,
  };
});

import { extractPr } from "../src/archive/extract.js";
import { archiveRow } from "../src/archive/rows.js";
import { onArchiver, prFixture, type PrFixture } from "./helpers/archive-pr.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

const open: PrFixture[] = [];
const scratch: string[] = [];
afterEach(() => {
  stat.failName = "";
  for (const f of open.splice(0)) f.close();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("extraction of the plain record", () => {
  it(
    "reports a stat failure other than ENOENT instead of skipping the file",
    async () => {
      const f = prFixture();
      open.push(f);
      const a = onArchiver(f);
      await a.tick();
      a.stop();
      expect(archiveRow(f.store, f.pr)?.state).toBe("archived");
      const d = mkdtempSync(join(tmpdir(), "qcr-extract-stat-"));
      scratch.push(d);
      stat.failName = "ledger.md";
      const r = await extractPr({
        root: f.root,
        sessionsRoot: join(f.root, "state", "pi-sessions"),
        pr: f.pr,
        to: join(d, "out"),
        bytesPerS: 200 * 1024 * 1024,
      });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(
        r.errors.some((e) => e.path === "ledger.md" && /permission denied/.test(e.error)),
      ).toBe(true);
    },
    HEAVY_TIMEOUT_MS,
  );
});
