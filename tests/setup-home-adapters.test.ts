// The setup/scan home ports: the rooted filesystem keeps its confinement across
// symlinks, and the container's token reader says why a token file is unusable.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { stateHomeFs, tokenFileGitHubReader } from "../src/setup/adapters.js";
import { answerOutcome } from "@quickchatai/pi-quickreview/src/scan/caseread.js";
import { parseTokenEnv } from "../src/tui/ghread.js";

const tmp = mkdtempSync(join(tmpdir(), "qcr-homefs-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("the rooted home filesystem", () => {
  // MUTATION: drop the `realish` check in homeFs's resolve
  // (packages/pi-plugin/src/scan/scanfs.ts) — each of these reads or writes
  // through the link, and this fails.
  it("refuses a read or a write that leaves the home through a symlink", () => {
    const outside = join(tmp, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "secret");
    const root = join(tmp, "home");
    mkdirSync(root, { recursive: true });
    symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
    symlinkSync(outside, join(root, "dir"));
    const fs = stateHomeFs(root);
    expect(() => fs.read("link.txt")).toThrow(/leaves the state home/);
    expect(() => fs.read("dir/secret.txt")).toThrow(/leaves the state home/);
    expect(() => fs.write("dir/new.txt", "x")).toThrow(/leaves the state home/);
    expect(() => readFileSync(join(outside, "new.txt"))).toThrow();
  });

  it("still reads and writes ordinary paths, a missing one is null, and a root that does not exist yet is fine", () => {
    const root = join(tmp, "fresh", "home");
    const fs = stateHomeFs(root);
    expect(fs.read("a/b.txt")).toBeNull();
    fs.write("a/b.txt", "hello");
    expect(fs.read("a/b.txt")).toBe("hello");
  });

  it("follows a symlink that stays inside the home", () => {
    const root = join(tmp, "home2");
    mkdirSync(join(root, "real"), { recursive: true });
    symlinkSync(join(root, "real"), join(root, "alias"));
    const fs = stateHomeFs(root);
    fs.write("alias/x.txt", "in");
    expect(fs.read("real/x.txt")).toBe("in");
  });
});

describe("tokenFileGitHubReader on a token file it cannot read", () => {
  const reader = (envFile: string) =>
    tokenFileGitHubReader({
      envFile,
      fetch: (async () => new Response("{}")) as unknown as typeof fetch,
      clock: () => new Date(0),
    });

  // MUTATION: make the catch in tokenFileGitHubReader answer "is missing" for
  // every error (src/setup/adapters.ts) — the directory case fails.
  it("says missing only for an absent file, and names the cause otherwise", async () => {
    const absent = await reader(join(tmp, "nope.env")).get("/repos/a/b");
    expect(absent).toMatchObject({ ok: false, reason: expect.stringContaining("is missing") });
    const dirAsFile = join(tmp, "dir-as-file");
    mkdirSync(dirAsFile);
    const bad = await reader(dirAsFile).get("/repos/a/b");
    expect(bad).toMatchObject({ ok: false, reason: expect.stringContaining("EISDIR") });
    expect(bad.ok === false && bad.reason).not.toContain("is missing");
  });
});

describe("parseTokenEnv — the one parse of the env file", () => {
  it("reads a whole-line token and an expiry, and nothing from a token with whitespace", () => {
    expect(
      parseTokenEnv(
        "QCR_GITHUB_READ_TOKEN=ghs_ok\nQCR_GITHUB_READ_EXPIRES_AT=2026-01-01T00:00:00Z\n",
      ),
    ).toEqual({ token: "ghs_ok", expiresAt: Date.parse("2026-01-01T00:00:00Z") });
    expect(parseTokenEnv("QCR_GITHUB_READ_TOKEN=ghs a b\n").token).toBeUndefined();
    expect(parseTokenEnv("QCR_GITHUB_READ_EXPIRES_AT=soon\n").expiresAt).toBeUndefined();
  });
});

describe("answerOutcome — a clean case's translation, shared by both runners", () => {
  it("is the final text with its reads, or an honest no-answer", () => {
    expect(answerOutcome({ final: "done", reads: ["a"] }, 0.5)).toEqual({
      ok: true,
      output: "done",
      cost_usd: 0.5,
      reads: ["a"],
    });
    expect(answerOutcome({ final: "  \n", reads: [] }, null)).toEqual({
      ok: false,
      reason: "the subagent gave no answer",
      cost_usd: null,
    });
  });
});
