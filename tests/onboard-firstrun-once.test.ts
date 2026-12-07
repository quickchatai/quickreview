// The first-run marker (state/companion/first-run.json) is written once even
// when two processes finish onboarding at the same moment: whether a marker
// is already there is the filesystem's answer at the write itself, never a
// look taken before it.
//
// The race is staged without a second process: every look at the marker says
// "absent" (node:fs `existsSync` is mocked for that one path), while the file
// is in fact there — exactly what the second of two finishing processes sees
// when the first wrote between its look and its write.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  OnboardingEngine,
  firstRunMarkerPath,
  type OnboardAdapters,
  type OnboardingStep,
} from "../src/onboard/engine.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: (p: Parameters<typeof actual.existsSync>[0]) =>
      String(p).endsWith("first-run.json") ? false : actual.existsSync(p),
  };
});

let stateDir: string;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "qcr-firstrun-"));
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

const green: OnboardingStep = {
  id: "green",
  title: "green",
  explain: "x",
  order: 1,
  run: async () => ({ ok: true, checks: [] }),
  verify: async () => ({ ok: true, checks: [] }),
};

const adapters = (): OnboardAdapters => ({
  fetch: (() => {
    throw new Error("no network in tests");
  }) as unknown as typeof fetch,
  runner: { run: async () => ({ code: 1, stdout: "", stderr: "no processes in tests" }) },
  clock: () => new Date("2026-08-30T12:00:00Z"),
  host: { nodeVersion: "v26.0.0", uid: 1000 },
  paths: { stateDir, configPath: join(dirname(stateDir), "config.toml") },
});

// MUTATION: `if (!existsSync(marker)) writeAtomic(marker, …)` in OnboardingEngine.finish — this fails.
it("a marker another process wrote after this one looked is never replaced", async () => {
  const marker = firstRunMarkerPath(stateDir);
  const theirs = `${JSON.stringify({ completed_at: "2026-08-01T00:00:00.000Z" })}\n`;
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, theirs);
  const done = await new OnboardingEngine([green], adapters()).finish();
  expect(done.ok).toBe(true);
  expect(done.ok && done.marker_written).toBe(false);
  expect(readFileSync(marker, "utf8")).toBe(theirs);
  // Nothing of the attempt is left beside it.
  expect(readdirSync(dirname(marker))).toEqual(["first-run.json"]);
});

it("with no marker there, writes it whole, once", async () => {
  const done = await new OnboardingEngine([green], adapters()).finish();
  expect(done.ok && done.marker_written).toBe(true);
  const marker = firstRunMarkerPath(stateDir);
  expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({
    completed_at: "2026-08-30T12:00:00.000Z",
  });
  expect(readdirSync(dirname(marker))).toEqual(["first-run.json"]);
});
