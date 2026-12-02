import { renderMigrationCollisionComment } from "@quickchatai/pi-quickreview/src/migrations.js";
import { ESCALATION_TAG } from "../src/escalation.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdCompare } from "../src/cliops.js";

const fixture = vi.hoisted(() => ({
  root: "",
  github: { bot_login: "review-bot" } as Record<string, string>,
  reviews: [] as Array<{
    id: number;
    user: string;
    body: string;
    state: string;
    commit_id: string;
  }>,
  comments: [] as Array<{
    id?: number;
    pull_request_review_id: number;
    in_reply_to_id?: number | null;
    path: string;
    line: number;
    body: string;
  }>,
  /** The PR head each successive getPr answers (the last one repeats). */
  heads: ["abc"] as string[],
  files: [] as Array<{ filename: string; patch?: string }>,
}));
vi.mock("../src/config.js", async (original) => ({
  ...(await original<typeof import("../src/config.js")>()),
  sandboxRoot: () => fixture.root,
  loadConfig: () => ({ github: fixture.github }),
}));
vi.mock("../src/wire.js", () => ({
  buildParts: () => ({
    adapter: {
      listReviewsFull: async () => fixture.reviews,
      listReviewCommentsFull: async () => fixture.comments,
      getPr: async () => ({
        head_sha: fixture.heads.length > 1 ? fixture.heads.shift()! : fixture.heads[0]!,
      }),
      listPrFiles: async () => fixture.files,
    },
  }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  fixture.github = { bot_login: "review-bot" };
  fixture.reviews = [];
  fixture.comments = [];
  fixture.heads = ["abc"];
  fixture.files = [];
  if (fixture.root) rmSync(fixture.root, { recursive: true, force: true });
});

describe("cmdCompare collection", () => {
  it("fails on unattributable malformed evidence while excluding other PRs", async () => {
    fixture.root = mkdtempSync(join(tmpdir(), "qcr-cliops-compare-"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = join(fixture.root, "state", "dryrun");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "review.json"),
      JSON.stringify({
        kind: "create_review",
        method: "POST",
        path: "/repos/test/repo/pulls/501/reviews",
        pr: 501,
        body: { event: "APPROVE", body: "Looks good", comments: [] },
      }),
    );
    writeFileSync(
      join(dir, "other.json"),
      JSON.stringify({ kind: "forbidden", method: "POST", path: "?", pr: 502 }),
    );
    expect(await cmdCompare([501])).toBe(0);

    writeFileSync(join(dir, "partial.json"), '{"kind":');
    expect(await cmdCompare([501])).toBe(1);
    const report = readFileSync(join(fixture.root, "reports", "501-compare.md"), "utf8");
    expect(report).toContain("unparseable");
    expect(report).toContain("partial.json");
    expect(report).not.toContain("forbidden");
  });
});

it.each(["migration", "escalation", "ordinary"])(
  "retains the substantive review when the latest bot COMMENT is mechanical (%s)",
  async (kind) => {
    fixture.root = mkdtempSync(join(tmpdir(), "qcr-compare-baseline-"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    fixture.reviews = [
      {
        id: 1,
        user: "review-bot",
        body: "Substantive review",
        state: "CHANGES_REQUESTED",
        commit_id: "abc",
      },
      {
        id: 2,
        user: "review-bot",
        body:
          kind === "migration"
            ? renderMigrationCollisionComment({ collisions: [], base_ref: "main", base_sha: "abc" })
            : kind === "escalation"
              ? `${ESCALATION_TAG} @someone — one specific thing, not a review of this pull request.`
              : "Ordinary substantive COMMENT",
        state: "COMMENTED",
        commit_id: "abc",
      },
    ];
    fixture.comments = [
      {
        pull_request_review_id: 1,
        path: "actual-blocker.ts",
        line: 1,
        body: "blocker: the implementation always drops requests",
      },
    ];
    if (kind === "ordinary")
      fixture.comments.push({
        pull_request_review_id: 2,
        path: "new-blocker.ts",
        line: 1,
        body: "blocker: the new version always drops requests",
      });
    const directory = join(fixture.root, "state/dryrun");
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, "review.json"),
      JSON.stringify({
        kind: "create_review",
        method: "POST",
        path: "/repos/test/repo/pulls/501/reviews",
        pr: 501,
        body: { event: "APPROVE", body: "Looks good", comments: [] },
      }),
    );
    expect(await cmdCompare([501])).toBe(1);
    expect(readFileSync(join(fixture.root, "reports/501-compare.md"), "utf8")).toContain(
      kind === "ordinary" ? "new-blocker.ts" : "actual-blocker.ts",
    );
  },
);

/** One recorded sandbox review for #501 that approves with no blockers. */
function approvingSandboxRecord(): void {
  const directory = join(fixture.root, "state/dryrun");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "review.json"),
    JSON.stringify({
      kind: "create_review",
      method: "POST",
      path: "/repos/test/repo/pulls/501/reviews",
      pr: 501,
      body: { event: "APPROVE", body: "Looks good", comments: [] },
    }),
  );
}

// GitHub files every thread reply under a body-less COMMENTED review of its
// own. Taken as the latest bot review, the reply replaced the substantive
// review as the baseline and its blocker vanished from the parity gate.
// MUTATION: drop the reply-wrapper exclusion from oldReviewFetcher — this fails.
it("never takes a bot's thread-reply wrapper as the old-flow baseline", async () => {
  fixture.root = mkdtempSync(join(tmpdir(), "qcr-compare-reply-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  fixture.reviews = [
    {
      id: 1,
      user: "review-bot",
      body: "Substantive review",
      state: "CHANGES_REQUESTED",
      commit_id: "abc",
    },
    { id: 2, user: "review-bot", body: "", state: "COMMENTED", commit_id: "abc" },
  ];
  fixture.comments = [
    {
      id: 100,
      pull_request_review_id: 1,
      in_reply_to_id: null,
      path: "actual-blocker.ts",
      line: 1,
      body: "blocker: the implementation always drops requests",
    },
    {
      id: 101,
      pull_request_review_id: 2,
      in_reply_to_id: 100,
      path: "actual-blocker.ts",
      line: 1,
      body: "Thanks for the explanation, that settles it.",
    },
  ];
  approvingSandboxRecord();
  expect(await cmdCompare([501])).toBe(1);
  const report = readFileSync(join(fixture.root, "reports/501-compare.md"), "utf8");
  expect(report).toContain("actual-blocker.ts");
  expect(report).toContain("**MISSED**");
});

// Own-account mode posts as the person: the login alone proves nothing, and
// the person's own review is a human's. The reviewer's is the one carrying
// its marker or footer (identity.ts isOwnContent).
// MUTATION: filter reviews by `r.user === cfg.github.bot_login` again — this fails.
it("in own-account mode, takes the reviewer's review and never the person's own", async () => {
  fixture.root = mkdtempSync(join(tmpdir(), "qcr-compare-person-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  fixture.github = { auth: "user", bot_login: "the-person" };
  fixture.reviews = [
    {
      id: 1,
      user: "the-person",
      body: "Reviewer verdict\n\n_Automated review by `the-person` (quickreview sandbox)._",
      state: "COMMENTED",
      commit_id: "abc",
    },
    {
      id: 2,
      user: "the-person",
      body: "My own note: shipping this today.",
      state: "COMMENTED",
      commit_id: "abc",
    },
  ];
  fixture.comments = [
    {
      id: 100,
      pull_request_review_id: 1,
      in_reply_to_id: null,
      path: "actual-blocker.ts",
      line: 1,
      body: "blocker: the implementation always drops requests",
    },
  ];
  approvingSandboxRecord();
  expect(await cmdCompare([501])).toBe(1);
  const report = readFileSync(join(fixture.root, "reports/501-compare.md"), "utf8");
  expect(report).toContain("Reviewer verdict");
  expect(report).not.toContain("My own note");
  expect(report).toContain("actual-blocker.ts");
});

// Gate (c) grades the sandbox's anchors against the PR's diff only when that
// diff is the one the sandbox reviewed: read at its recorded head, and with
// the head unchanged across the read.
// MUTATION: in cmdCompare's fetchPatches, read the head once (before or after the files) — a mid-read case fails.
it.each([
  ["at the reviewed head", ["abc"], "ok"],
  ["after the head moved", ["def"], "unverified-diff"],
  ["while the head moved away mid-read", ["abc", "def"], "unverified-diff"],
  ["while the head moved onto it mid-read", ["def", "abc"], "unverified-diff"],
])("grades anchors only on the reviewed diff (%s)", async (_label, heads, want) => {
  fixture.root = mkdtempSync(join(tmpdir(), "qcr-compare-head-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  fixture.heads = [...heads];
  fixture.files = [{ filename: "a.ts", patch: "@@ -1,1 +1,2 @@\n line one\n+line two" }];
  const directory = join(fixture.root, "state/dryrun");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "review.json"),
    JSON.stringify({
      kind: "create_review",
      method: "POST",
      path: "/repos/test/repo/pulls/501/reviews",
      pr: 501,
      body: {
        event: "COMMENT",
        body: "note",
        commit_id: "abc",
        comments: [{ path: "a.ts", line: 2, body: "on the added line" }],
      },
    }),
  );
  const code = await cmdCompare([501]);
  const report = readFileSync(join(fixture.root, "reports/501-compare.md"), "utf8");
  expect(report).toContain(`| \`a.ts\` | 2 | ${want === "ok" ? "ok" : `**${want}**`} |`);
  expect(code).toBe(want === "ok" ? 0 : 1);
});

// A package-manager install's tree is read-only under a root-owned prefix and
// replaced by an update: `qcr compare` reads the dry-run records and writes
// its reports where the other operator verbs keep their state (the state
// home), as `qcr regression` does — never inside the package.
// MUTATION: put `outDir: join(root, "reports")` back in cmdCompare — this fails.
it("in a package-manager install, reads and writes under the state home, never the package", async () => {
  fixture.root = mkdtempSync(join(tmpdir(), "qcr-compare-installed-"));
  const pkg = join(fixture.root, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
  const home = join(fixture.root, "state-home");
  mkdirSync(pkg, { recursive: true });
  vi.stubEnv("QCR_STATE_HOME", home);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const installRoot = fixture.root;
  fixture.root = pkg;
  try {
    mkdirSync(join(home, "dryrun"), { recursive: true });
    writeFileSync(
      join(home, "dryrun", "review.json"),
      JSON.stringify({
        kind: "create_review",
        method: "POST",
        path: "/repos/test/repo/pulls/501/reviews",
        pr: 501,
        body: { event: "APPROVE", body: "Looks good from the state home", comments: [] },
      }),
    );
    expect(await cmdCompare([501])).toBe(0);
    expect(readFileSync(join(home, "reports", "501-compare.md"), "utf8")).toContain(
      "Looks good from the state home",
    );
    expect(existsSync(join(pkg, "reports"))).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    fixture.root = installRoot;
  }
});
