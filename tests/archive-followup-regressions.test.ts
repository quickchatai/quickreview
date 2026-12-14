import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { renameNoReplace } from "../src/archive/fsutil.js";
import { extractPr } from "../src/archive/extract.js";
import { archivePiGlobal, piGlobalSessionsDir } from "../src/archive/piglobal.js";
import { ArchiveConn } from "../src/archive/archivedb.js";
import { archiveRow } from "../src/archive/rows.js";
import { rotateSessionFiles } from "../src/sessionjsonl.js";
import {
  line,
  manifestOf,
  prFixture,
  onArchiver,
  put,
  reopen,
  type PrFixture,
} from "./helpers/archive-pr.js";
import { rig, seedEvents, iso, T0, DAY, type Rig } from "./helpers/archive-rows.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

const race = vi.hoisted(() => ({
  noLinks: false,
  target: "",
  arrived: false,
  crashUnlink: "",
  tearCopyTo: "",
  /** Called with each path `readFile` reads. */
  onRead: null as ((path: string) => void) | null,
  /** Called with each path `fileDigestWithPrefix` has read through. */
  onDigest: null as ((path: string) => void) | null,
}));
vi.mock("../src/archive/gzfile.js", async (original) => {
  const real = await original<typeof import("../src/archive/gzfile.js")>();
  return {
    ...real,
    fileDigestWithPrefix: async (...args: Parameters<typeof real.fileDigestWithPrefix>) => {
      const digest = await real.fileDigestWithPrefix(...args);
      race.onDigest?.(String(args[0]));
      return digest;
    },
  };
});
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const arrive = async (path: unknown): Promise<void> => {
    if (path === race.target && !race.arrived) {
      race.arrived = true;
      await real.writeFile(race.target, "operator output");
    }
  };
  return {
    ...real,
    unlink: async (...args: Parameters<typeof real.unlink>) => {
      await real.unlink(...args);
      if (String(args[0]) === race.crashUnlink) {
        race.crashUnlink = "";
        throw new Error("crash after duplicate unlink");
      }
    },
    readFile: async (...args: Parameters<typeof real.readFile>) => {
      if (typeof args[0] === "string") race.onRead?.(args[0]);
      return real.readFile(...args);
    },
    link: async (...args: Parameters<typeof real.link>) => {
      if (race.noLinks) throw Object.assign(new Error("hard links unsupported"), { code: "EPERM" });
      return real.link(...args);
    },
    open: async (...args: Parameters<typeof real.open>) => {
      const fh = await real.open(...args);
      if (String(args[0]) === race.target && args[1] === "wx") await arrive(args[0]);
      return fh;
    },
    lstat: async (...args: Parameters<typeof real.lstat>) => {
      try {
        return await real.lstat(...args);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") await arrive(args[0]);
        throw error;
      }
    },
    copyFile: async (...args: Parameters<typeof real.copyFile>) => {
      await arrive(args[1]);
      if (race.tearCopyTo && String(args[1]).startsWith(race.tearCopyTo)) {
        await real.writeFile(args[1], "torn");
        throw new Error("process died mid-copy");
      }
      return real.copyFile(...args);
    },
  };
});
const roots: string[] = [];
const fixtures: PrFixture[] = [];
const databases: Rig[] = [];
afterEach(() => {
  race.noLinks = false;
  race.target = "";
  race.arrived = false;
  race.tearCopyTo = "";
  race.onRead = null;
  race.onDigest = null;
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) f.close();
  for (const r of databases.splice(0)) r.close();
  for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true });
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "qcr-archive-followup-"));
  roots.push(dir);
  return dir;
}

it("keeps output that already sits at the target during no-hard-link placement", async () => {
  const dir = scratch(),
    source = join(dir, "source"),
    target = join(dir, "target");
  writeFileSync(source, "archived bytes");
  writeFileSync(target, "operator output");
  race.noLinks = true;
  expect(await renameNoReplace(source, target)).toBe("exists");
  expect(readFileSync(target, "utf8")).toBe("operator output");
  expect(readFileSync(source, "utf8")).toBe("archived bytes");
  expect(existsSync(`${target}.place-partial`)).toBe(false);
});

it("never removes a file already at the no-hard-link staging name", async () => {
  const dir = scratch(),
    source = join(dir, "source"),
    target = join(dir, "target"),
    sibling = `${target}.place-partial`;
  writeFileSync(source, "archived bytes");
  writeFileSync(sibling, "operator output");
  race.noLinks = true;
  await expect(renameNoReplace(source, target)).rejects.toThrow(/already exists/);
  expect(readFileSync(sibling, "utf8")).toBe("operator output");
  expect(existsSync(target)).toBe(false);
  expect(readFileSync(source, "utf8")).toBe("archived bytes");
});

it("never replaces a destination written after the no-hard-link absence check", async () => {
  const dir = scratch(),
    source = join(dir, "source"),
    target = join(dir, "target");
  writeFileSync(source, "archived bytes");
  race.noLinks = true;
  race.target = target;
  expect(await renameNoReplace(source, target)).toBe("exists");
  expect(race.arrived).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("operator output");
  expect(readFileSync(source, "utf8")).toBe("archived bytes");
  expect(existsSync(`${target}.place-partial`)).toBe(false);
});

it("never shows a torn copy at the final name when the no-hard-link copy dies", async () => {
  const dir = scratch(),
    source = join(dir, "source"),
    target = join(dir, "target");
  writeFileSync(source, "archived bytes");
  race.noLinks = true;
  race.tearCopyTo = target;
  await expect(renameNoReplace(source, target)).rejects.toThrow("mid-copy");
  expect(existsSync(target)).toBe(false);
  expect(readFileSync(source, "utf8")).toBe("archived bytes");
});

it("never removes an operator file at an extraction partial-shaped name", async () => {
  const f = prFixture();
  fixtures.push(f);
  const a = onArchiver(f);
  try {
    await a.tick();
  } finally {
    a.stop();
  }
  const to = scratch();
  const operator = join(to, "manifest.json.extract-partial");
  writeFileSync(operator, "operator output");
  const result = await extractPr({
    root: f.root,
    sessionsRoot: join(f.root, "state/pi-sessions"),
    pr: f.pr,
    to,
    bytesPerS: 1e12,
  });
  expect(result.ok).toBe(true);
  expect(existsSync(operator)).toBe(true);
  expect(readFileSync(operator, "utf8")).toBe("operator output");
});

it("converges empty global-store directories after an interrupted cleanup", async () => {
  const root = scratch(),
    storeDir = join(root, "sessions"),
    empty = join(storeDir, "outer/empty");
  mkdirSync(empty, { recursive: true });
  writeFileSync(join(storeDir, "keep.txt"), "keep");
  await archivePiGlobal({
    root,
    storeDir,
    now: () => new Date(T0),
    level: 6,
    bytesPerS: 1e12,
    signal: new AbortController().signal,
    diskFor: async () => null,
    stopReason: () => null,
    verifyFailed: () => {},
    log: () => {},
    settle: true,
  });
  expect(existsSync(empty)).toBe(false);
  expect(existsSync(join(storeDir, "outer"))).toBe(false);
  expect(existsSync(storeDir)).toBe(true);
  expect(readFileSync(join(storeDir, "keep.txt"), "utf8")).toBe("keep");
});

it("refuses a later archive writer until a failed checkpoint database sync is retried", async () => {
  const r = await rig();
  databases.push(r);
  await r.adb.target("2026-09");
  seedEvents(r.store, [[iso(T0 - 40 * DAY), "webhook_event", null, {}]]);
  const failure = vi
    .spyOn(ArchiveConn.prototype, "syncDb")
    .mockRejectedValue(new Error("disk sync failed"));
  await r.mover({ checkpointWalBytes: 1 }).run();
  expect(failure).toHaveBeenCalled();
  await expect(r.adb.target("2026-09")).rejects.toThrow("disk sync failed");
  failure.mockRestore();
  await expect(r.adb.target("2026-09")).resolves.toBeDefined();
});

it("closes a new month file's connection when making the file durable fails, so a retry holds one connection for the month", async () => {
  const r = await rig();
  databases.push(r);
  const failure = vi
    .spyOn(ArchiveConn.prototype, "syncDb")
    .mockRejectedValueOnce(new Error("disk sync failed"));
  await expect(r.adb.target("2026-08")).rejects.toThrow("disk sync failed");
  const failed = failure.mock.contexts[0] as ArchiveConn;
  expect(failed.file).toBe("state-2026-08.sqlite");
  expect(failed.db.open).toBe(false);
  expect(r.adb.files().filter((f) => f.month === "2026-08")).toEqual([]);
  const next = await r.adb.target("2026-08");
  expect(next).not.toBe(failed);
  expect(next.db.open).toBe(true);
  expect(
    r.adb
      .files()
      .filter((f) => f.month === "2026-08")
      .map((f) => f.file),
  ).toEqual([next.file]);
  expect(failed.db.open).toBe(false);
});

it("finds pi's global session store in the agent dir pi reads: PI_CODING_AGENT_DIR, else ~/.pi/agent", () => {
  expect(piGlobalSessionsDir({ PI_CODING_AGENT_DIR: "/srv/pi-agent", HOME: "/home/qcr" })).toBe(
    join("/srv/pi-agent", "sessions"),
  );
  expect(piGlobalSessionsDir({ PI_CODING_AGENT_DIR: "  ", HOME: "/home/qcr" })).toBe(
    join("/home/qcr", ".pi", "agent", "sessions"),
  );
});

it.each([false, true])(
  "reconciles a duplicate removal count after an unlink/checkpoint crash (reopened=%s)",
  async (reopened) => {
    const f = prFixture();
    fixtures.push(f);
    const legacy = put(f.root, `archive/pr-${f.pr}/session.jsonl`, f.bytes.get(f.transcripts[1]!)!);
    race.crashUnlink = legacy;
    const a = onArchiver(f);
    try {
      await a.tick();
    } finally {
      a.stop();
    }
    expect(existsSync(legacy)).toBe(false);
    const total = () =>
      Number(
        (
          f.store.db
            .prepare("SELECT value FROM archive_marks WHERE name='duplicates.removed'")
            .get() as { value?: number } | undefined
        )?.value ?? 0,
      );
    if (reopened) reopen(f);
    const next = onArchiver(f);
    try {
      await next.tick();
      await next.tick();
    } finally {
      next.stop();
    }
    expect(total()).toBe(1);
  },
);

it("preserves transcript mtime when no hard links are available", async () => {
  const dir = scratch(),
    source = join(dir, "source"),
    target = join(dir, "target");
  const old = new Date("2020-01-01T00:00:00.000Z");
  writeFileSync(source, "transcript");
  utimesSync(source, old, old);
  race.noLinks = true;
  expect(await renameNoReplace(source, target)).toBe("placed");
  expect(statSync(target).mtimeMs).toBe(old.getTime());
});

const duplicatesRemoved = (f: PrFixture): number =>
  Number(
    (
      f.store.db
        .prepare("SELECT value FROM archive_marks WHERE name='duplicates.removed'")
        .get() as { value?: number } | undefined
    )?.value ?? 0,
  );

it("recovers the overseer's duplicate count when its copy's unlink succeeded and the count did not", async () => {
  const f = prFixture({ closedDaysAgo: 1 });
  fixtures.push(f);
  const born = T0 - 3_600_000;
  const ov = "state/pi-sessions/overseer";
  const original = put(f.root, `${ov}/old.jsonl`, line("old").repeat(10), born - DAY);
  put(f.root, `${ov}/current.jsonl`, line("current"), born + 60_000);
  const copy = put(f.root, "archive/overseer/2026-10-01/session.jsonl", readFileSync(original));
  put(f.root, "archive/overseer/2026-10-01/meta.json", JSON.stringify({ session_file: original }));
  race.crashUnlink = copy;
  const a = onArchiver(f, {}, { overseerBornAt: () => new Date(born) });
  try {
    await a.tick();
    expect(existsSync(copy)).toBe(false);
    expect(a.status().stores?.overseer?.outcome).toBe("failed");
    await a.tick();
    expect(duplicatesRemoved(f)).toBe(1);
    expect(a.status().totals?.duplicates_removed).toBe(1);
    await a.tick();
    expect(duplicatesRemoved(f)).toBe(1);
  } finally {
    a.stop();
  }
});

it(
  "a store's settle cut short by a waiting restore is settled again by the next pass with nothing to move",
  { timeout: HEAVY_TIMEOUT_MS },
  async () => {
    const f = prFixture();
    fixtures.push(f);
    const storeDir = join(f.root, "pihome", "sessions");
    put(f.root, "pihome/sessions/d/old.jsonl", line("o"), T0 - 2 * DAY);
    let crash = true;
    const a = onArchiver(
      f,
      {},
      {
        piGlobalDir: storeDir,
        step: (name, info) => {
          if (crash && name === "unlinked" && info.store === "pi-global")
            throw new Error("crash after the unlink");
        },
      },
    );
    const manifestPath = join(f.root, "archive", "pi-global", "manifest.json");
    const entry = () =>
      (
        JSON.parse(readFileSync(manifestPath, "utf8")) as {
          entries: Array<Record<string, unknown>>;
        }
      ).entries.find((e) => e.kind === "transcript")!;
    try {
      await a.tick();
      crash = false;
      expect(a.status().stores?.pi_global?.outcome).toBe("failed");
      expect(entry().source_removed_at).toBeUndefined();
      // The next settle opens the manifest; a restore asks for the mutex then.
      let restore: Promise<unknown> | undefined;
      race.onRead = (path) => {
        if (path === manifestPath) restore ??= a.operatorRestore(f.pr);
      };
      await a.tick();
      race.onRead = null;
      expect(restore).toBeDefined();
      await restore;
      expect(a.status().stores?.pi_global?.outcome).toBe("none");
      expect(entry().source_removed_at).toBeUndefined();
      await a.tick();
      expect(entry().source_removed_at).toEqual(expect.any(String));
    } finally {
      a.stop();
    }
  },
);

it(
  "a legacy copy whose compare outlasts the tick budget and matches nothing is archived in that pass",
  { timeout: HEAVY_TIMEOUT_MS },
  async () => {
    const f = prFixture({ legacy: line("a copy of a file nobody has any more") });
    fixtures.push(f);
    const legacy = join(f.root, "archive", `pr-${f.pr}`, "session.jsonl");
    // The rig's budget is 300 s: reading the copy through spends it.
    race.onDigest = (path) => {
      if (path === legacy) f.clock.ms += 400_000;
    };
    const a = onArchiver(f);
    try {
      await a.tick();
    } finally {
      a.stop();
    }
    expect(existsSync(legacy)).toBe(false);
    const kept = manifestOf(f).entries.find((e) => e.kind === "transcript" && e.legacy === true)!;
    expect(kept.source_removed_at).toEqual(expect.any(String));
    expect(
      gunzipSync(
        readFileSync(join(f.root, "archive", `pr-${f.pr}`, kept.archive as string)),
      ).toString(),
    ).toBe(line("a copy of a file nobody has any more"));
    expect(archiveRow(f.store, f.pr)?.state).toBe("archived");
  },
);

it(
  "the transcripts a session restart rotated aside leave with the PR — none stays live beside an archived row",
  { timeout: HEAVY_TIMEOUT_MS },
  async () => {
    const f = prFixture();
    fixtures.push(f);
    const sessionDir = join(f.root, "state", "pi-sessions", `pr-${f.pr}`);
    const moves = rotateSessionFiles(sessionDir, "20261001T000000Z");
    expect(moves).toHaveLength(f.transcripts.length);
    // The session born after the restart.
    put(
      f.root,
      `state/pi-sessions/pr-${f.pr}/2026-10-04T10-00-00_d.jsonl`,
      line("reborn"),
      T0 - 16 * DAY,
    );
    const a = onArchiver(f);
    try {
      await a.tick();
    } finally {
      a.stop();
    }
    expect(archiveRow(f.store, f.pr)?.state).toBe("archived");
    const dir = join(f.root, "archive", `pr-${f.pr}`);
    const entries = manifestOf(f).entries;
    for (const { from, to } of moves) {
      expect(existsSync(to), to).toBe(false);
      const source = to.slice(f.root.length + 1);
      const e = entries.find((x) => x.kind === "transcript" && x.source === source)!;
      expect(e, source).toMatchObject({ source_removed_at: expect.any(String) });
      expect(
        gunzipSync(readFileSync(join(dir, e.archive as string))).equals(
          f.bytes.get(from.slice(f.root.length + 1))!,
        ),
      ).toBe(true);
    }
    expect(existsSync(sessionDir)).toBe(false);
  },
);
