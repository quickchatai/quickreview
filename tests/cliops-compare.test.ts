import { renderMigrationCollisionComment } from "@quickchatai/pi-quickreview/src/migrations.js";
import { ESCALATION_TAG } from "../src/escalation.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdCompare } from "../src/cliops.js";
import { daemonHome } from "../src/homes.js";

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
  /** The PR head each successive getPr answers (the last one repeats), and
   * the branch it targets. */
  heads: ["abc"] as string[],
  prFiles: [] as Array<{ filename: string; patch?: string }>,
  /** Files of `compare/<base>...<head>`, keyed `base...head`. */
  compared: {} as Record<string, Array<{ filename: string; patch?: string }>>,
  compareCalls: [] as string[],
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
      listPrFiles: async () => fixture.prFiles,
      getPr: async (n: number) => ({
        number: n,
        head_sha: fixture.heads.length > 1 ? fixture.heads.shift()! : fixture.heads[0]!,
        base_ref: "main",
      }),
      compareFiles: async (base: string, head: string) => {
        fixture.compareCalls.push(`${base}...${head}`);
        return fixture.compared[`${base}...${head}`] ?? [];
      },
    },
  }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fixture.github = { bot_login: "review-bot" };
  fixture.reviews = [];
  fixture.comments = [];
  fixture.heads = ["abc"];
  fixture.prFiles = [];
  fixture.compared = {};
  fixture.compareCalls = [];
  if (fixture.root) rmSync(fixture.root, { recursive: true, force: true });
});

describe("cmdCompare collection", () => {
  it("fails on unattributable malformed evidence while excluding other PRs", async () => {
    fixture.root = mkdtempSync(join(tmpdir(), "qcr-cliops-compare-"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    // The old flow's baseline: with none, gate (a) is unknown, never a pass.
    fixture.reviews = [
      { id: 1, user: "review-bot", body: "Looks good", state: "APPROVED", commit_id: "abc" },
    ];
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

// The release image's app root is root-owned and read-only at run time; only
// <root>/state is writable (docker/Dockerfile). A report written beside the
// code there cannot be created, so outside a checkout the reports go under
// the operator state dir, as `qcr regression`'s do (homes.ts
// `operatorReportsDir`).
// MUTATION: set outDir back to join(root, "reports") in cmdCompare — this fails.
it("writes its reports under the state dir in the release image, whose app root is read-only", async () => {
  fixture.root = mkdtempSync(join(tmpdir(), "qcr-compare-image-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubEnv("QCR_IMAGE_TOOL_UID", "65534");
  fixture.reviews = [
    { id: 1, user: "review-bot", body: "Looks good", state: "APPROVED", commit_id: "abc" },
  ];
  const dir = join(fixture.root, "state", "dryrun");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "review.json"),
    JSON.stringify({
      kind: "create_review",
      method: "POST",
      path: "/repos/test/repo/pulls/501/reviews",
      pr: 501,
      body: { event: "APPROVE", body: "Looks good", commit_id: "abc", comments: [] },
    }),
  );
  chmodSync(fixture.root, 0o555);
  try {
    expect(await cmdCompare([501])).toBe(0);
  } finally {
    chmodSync(fixture.root, 0o755);
  }
  expect(readFileSync(join(fixture.root, "state", "reports", "501-compare.md"), "utf8")).toContain(
    "PR #501",
  );
  expect(existsSync(join(fixture.root, "reports"))).toBe(false);
});

// Gate (c) judges each recorded anchor against the diff of the revision the
// round reviewed (the record's `commit_id`), not the PR's head now: a PR
// that moved on since would otherwise pass a stale anchor or fail a good one.
// MUTATION: make fetchPatches read listPrFiles whatever the commit — this fails.
it("judges the recorded anchors against the reviewed revision's diff, not the PR's head now", async () => {
  fixture.root = mkdtempSync(join(tmpdir(), "qcr-compare-revision-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  fixture.reviews = [
    { id: 1, user: "review-bot", body: "Looks good", state: "APPROVED", commit_id: "old1" },
  ];
  fixture.heads = ["new2"];
  // The head now: line 2 of a.ts is context, the change moved to line 9.
  fixture.prFiles = [{ filename: "a.ts", patch: "@@ -1,3 +1,4 @@\n one\n two\n three\n+nine" }];
  // The reviewed revision: line 2 of a.ts was the added line.
  fixture.compared = {
    "main...old1": [{ filename: "a.ts", patch: "@@ -1,2 +1,3 @@\n one\n+two\n three" }],
  };
  const dir = join(fixture.root, "state", "dryrun");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "review.json"),
    JSON.stringify({
      kind: "create_review",
      method: "POST",
      path: "/repos/test/repo/pulls/501/reviews",
      pr: 501,
      body: {
        event: "COMMENT",
        commit_id: "old1",
        body: "One question.",
        comments: [{ path: "a.ts", line: 2, side: "RIGHT", body: "[question] Why two?" }],
      },
    }),
  );
  expect(await cmdCompare([501])).toBe(0);
  expect(fixture.compareCalls).toEqual(["main...old1"]);
  const report = readFileSync(join(fixture.root, "reports", "501-compare.md"), "utf8");
  expect(report).toContain("## (c) Anchor validity — PASS");
  expect(report).toContain("`old1`");
  // At the head the PR has now, the same anchor is read from the PR's files.
  fixture.heads = ["old1"];
  fixture.compareCalls = [];
  fixture.prFiles = fixture.compared["main...old1"]!;
  expect(await cmdCompare([501])).toBe(0);
  expect(fixture.compareCalls).toEqual([]);
});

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

// Gate (c) grades the sandbox's anchors only against the diff the sandbox
// reviewed: the PR's own files when they were read at its recorded head with
// the head unchanged across the read, else the reviewed revision's own diff
// (`compare/<base>...<commit>`), which no push can change. A PR's files read
// while its head moved away pin nothing, and are never graded.
// MUTATION: in reviewedRevisionFiles, read the head once (before the files) — the mid-read case fails.
it.each([
  ["at the reviewed head", ["abc"], "ok", []],
  ["while the head moved away mid-read", ["abc", "def"], "unverified-diff", []],
  ["after the head moved", ["def"], "ok", ["main...abc"]],
  ["while the head moved onto it mid-read", ["def", "abc"], "ok", ["main...abc"]],
])("grades anchors only on the reviewed diff (%s)", async (_label, heads, want, compares) => {
  fixture.root = mkdtempSync(join(tmpdir(), "qcr-compare-head-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  // The old flow's baseline: with none, gate (a) is unknown, never a pass.
  fixture.reviews = [
    { id: 1, user: "review-bot", body: "Looks good", state: "APPROVED", commit_id: "abc" },
  ];
  fixture.heads = [...heads];
  fixture.prFiles = [{ filename: "a.ts", patch: "@@ -1,1 +1,2 @@\n line one\n+line two" }];
  fixture.compared = { "main...abc": fixture.prFiles };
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
  expect(fixture.compareCalls).toEqual(compares);
});

// A package-manager install's tree is read-only under a root-owned prefix and
// replaced by an update: `qcr compare` reads the dry-run records and writes
// its reports where the other operator verbs keep their state (the daemon
// home), as `qcr regression` does — never inside the package.
// MUTATION: put `outDir: join(root, "reports")` back in cmdCompare — this fails.
it("in a package-manager install, reads and writes under the daemon home, never the package", async () => {
  fixture.root = mkdtempSync(join(tmpdir(), "qcr-compare-installed-"));
  const pkg = join(fixture.root, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
  mkdirSync(pkg, { recursive: true });
  vi.stubEnv("QCR_STATE_HOME", join(fixture.root, "state-home"));
  vi.stubEnv("XDG_STATE_HOME", join(fixture.root, "xdg-state"));
  const home = daemonHome();
  vi.spyOn(console, "log").mockImplementation(() => {});
  // The old flow's baseline: with none, gate (a) is unknown, never a pass.
  fixture.reviews = [
    { id: 1, user: "review-bot", body: "Looks good", state: "APPROVED", commit_id: "abc" },
  ];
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
