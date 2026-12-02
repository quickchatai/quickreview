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

const fixture = vi.hoisted(() => ({
  root: "",
  reviews: [] as Array<{
    id: number;
    user: string;
    body: string;
    state: string;
    commit_id: string;
  }>,
  comments: [] as Array<{
    pull_request_review_id: number;
    path: string;
    line: number;
    body: string;
  }>,
}));
vi.mock("../src/config.js", async (original) => ({
  ...(await original<typeof import("../src/config.js")>()),
  sandboxRoot: () => fixture.root,
  loadConfig: () => ({ github: { bot_login: "review-bot" } }),
}));
vi.mock("../src/wire.js", () => ({
  buildParts: () => ({
    adapter: {
      listReviewsFull: async () => fixture.reviews,
      listReviewCommentsFull: async () => fixture.comments,
      listPrFiles: async () => [],
    },
  }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fixture.reviews = [];
  fixture.comments = [];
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
