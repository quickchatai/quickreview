// Findings from the October scan of src/tui/{actions,alerts}.ts, pinned at
// their seams: one metrics-window vocabulary, one atomic private policy
// store, one file-name builder, a drain notice that quotes the breaker's own
// limits, and an unreadable action request that is reported once.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { processTuiActions, METRICS_WINDOWS, type TuiDriver } from "../src/tui/actions.js";
import {
  filePolicyStore,
  maybeWriteWorkerCrashAlerts,
  type PolicyState,
} from "../src/tui/alerts.js";
import { WINDOW_LABELS, windowKeyForLabel } from "../src/tui/metricstab.js";
import { DEFAULT_BREAKER_LIMITS } from "../src/workerbreaker.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try {
      chmodSync(d, 0o700);
    } catch {
      /* gone */
    }
    rmSync(d, { recursive: true, force: true });
  }
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "oct-p136-"));
  dirs.push(d);
  return d;
};

describe("metrics windows have one vocabulary", () => {
  it("every window a request may name is a switcher label with a key", () => {
    expect([...METRICS_WINDOWS]).toEqual(WINDOW_LABELS.map((w) => w.label));
    for (const w of METRICS_WINDOWS) expect(windowKeyForLabel(w)).toBeDefined();
    expect(windowKeyForLabel("1y")).toBeUndefined();
  });
});

describe("filePolicyStore", () => {
  it("publishes a private file through a unique staging name", () => {
    const d = tmp();
    const path = join(d, "sub", "policy.json");
    const state: PolicyState = { day: "2026-12-02", causes: {} };
    filePolicyStore(path).save(state);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(d, "sub"))).toEqual(["policy.json"]);
    expect(filePolicyStore(path).load()).toEqual(state);
  });
});

describe("worker drain alert text", () => {
  it("states the breaker's own thresholds", () => {
    const d = tmp();
    const names = maybeWriteWorkerCrashAlerts(
      d,
      {
        prs: [],
        draining: true,
        draining_reason: "worker_failures",
        draining_since: "2026-12-02T10:00:00.000Z",
        draining_until: undefined,
      },
      true,
      { written: new Set() },
    );
    expect(names).toHaveLength(1);
    const body = (JSON.parse(readFileSync(join(d, names[0]!), "utf8")) as { body: string }).body;
    expect(body).toContain(
      `${DEFAULT_BREAKER_LIMITS.drainAfterPrs} PRs within ${DEFAULT_BREAKER_LIMITS.windowMs / 60_000} minutes`,
    );
  });
});

describe("processTuiActions: an unreadable request", () => {
  it("is reported once, not skipped in silence", async () => {
    if (process.getuid?.() === 0) return; // root reads anything
    const d = tmp();
    mkdirSync(d, { recursive: true });
    const f = join(d, "2026-12-02T10-00-00Z-a.json");
    writeFileSync(f, JSON.stringify({ verb: "select_pr", params: { pr: 7 } }));
    chmodSync(f, 0o000);
    const driver = {} as TuiDriver;
    const first = await processTuiActions(d, driver);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ ok: false });
    expect(first[0]!.message).toMatch(/^skipped: cannot read or archive/);
    expect(await processTuiActions(d, driver)).toEqual([]);
  });
});
