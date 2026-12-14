// The two case runners (the pi child, src/setup/caserunner.ts, and the SDK
// session, packages/pi-plugin/src/scan/scanleaves.ts) admit an agent and open
// a transcript through one implementation each, in scan/caseread.ts, so a
// retention or admission change is made once.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  TRANSCRIPT_RUNS_KEPT,
  admitAgent,
  openTranscript,
} from "@quickchatai/pi-quickreview/src/scan/caseread.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qcr-caseread-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const agentText = (name: string): string => `---\nname: ${name}\ntools: read\n---\nbody`;

describe("admitAgent", () => {
  it("reads a named agent file and returns its text", () => {
    writeFileSync(join(dir, "pass-a.md"), agentText("pass-a"));
    const r = admitAgent(dir, "pass-a");
    expect(r).toMatchObject({ ok: true, built: "pass-a", text: agentText("pass-a") });
  });
  it("refuses a name that is not a plain agent name", () => {
    expect(admitAgent(dir, "../x")).toEqual({ ok: false, reason: 'not an agent name: "../x"' });
  });
  it("names a missing file and a file that is not the agent", () => {
    expect(admitAgent(dir, "pass-a")).toEqual({
      ok: false,
      reason: `no agent pass-a in ${dir}`,
    });
    writeFileSync(join(dir, "pass-a.md"), agentText("pass-b"));
    expect(admitAgent(dir, "pass-a")).toEqual({
      ok: false,
      reason: "pass-a.md is not an agent file",
    });
  });
  it("tries each candidate name in order", () => {
    writeFileSync(join(dir, "pass-b.md"), agentText("pass-b"));
    const r = admitAgent(dir, "pass-a", ["pass-a", "pass-b"]);
    expect(r).toMatchObject({ ok: true, built: "pass-b" });
  });
});

describe("openTranscript", () => {
  it("makes the empty transcript file and names it relative and absolute", () => {
    const t = openTranscript(dir, "r1/row-1");
    expect(t?.rel).toBe("r1/row-1.jsonl");
    expect(readFileSync(join(dir, "r1/row-1.jsonl"), "utf8")).toBe("");
  });
  it("prunes the oldest run directories when a new run begins", () => {
    for (let i = 0; i < TRANSCRIPT_RUNS_KEPT; i++) {
      mkdirSync(join(dir, `old${i}`));
      utimesSync(join(dir, `old${i}`), 1000 + i, 1000 + i);
    }
    openTranscript(dir, "fresh/row-1");
    const kept = openTranscript(dir, "fresh/row-2");
    expect(kept).not.toBeNull();
    expect(() => readFileSync(join(dir, "old0/x"))).toThrow();
    expect(readFileSync(join(dir, "fresh/row-2.jsonl"), "utf8")).toBe("");
    // old0 is the oldest and is gone; the newest old run stays.
    expect(() => mkdirSync(join(dir, "old0"))).not.toThrow();
    expect(() => mkdirSync(join(dir, `old${TRANSCRIPT_RUNS_KEPT - 1}`))).toThrow(/EEXIST/);
  });
  it("is null, not a throw, when the directory cannot be made", () => {
    writeFileSync(join(dir, "file"), "");
    expect(openTranscript(join(dir, "file"), "r1/x")).toBeNull();
  });
});

describe("one implementation each", () => {
  // MUTATION: put `pruneTranscripts(` or `transcriptFile(` back in either runner — this fails.
  it("neither runner opens a transcript or reads an agent file by itself", () => {
    for (const f of ["src/setup/caserunner.ts", "packages/pi-plugin/src/scan/scanleaves.ts"]) {
      const src = readFileSync(join(__dirname, "..", f), "utf8");
      expect(src, f).not.toMatch(/(?<!`)\bpruneTranscripts\(/);
      expect(src, f).not.toMatch(/(?<!`)\btranscriptFile\(/);
      expect(src, f).not.toMatch(/(?<!`)\bparseAgentFile\(/);
    }
  });
});
