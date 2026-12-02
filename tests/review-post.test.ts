// `qcr review` posting to a PR (packages/pi-plugin/src/reviewpost.ts): one COMMENT review, marked,
// deduplicated. GitHub is a stub fetch; nothing is sent anywhere.

import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MutationGate, type MutationIntent } from "@quickchatai/pi-quickreview/src/gate.js";
import {
  QCR_VISIBLE_MARKER,
  assemblePostReview,
  localPostGate,
  postReviewToPr,
  securityRowsNotReturned,
  type PostRequest,
} from "@quickchatai/pi-quickreview/src/reviewpost.js";
import { postAssembled } from "@quickchatai/pi-quickreview/src/savedpost.js";
import {
  SECURITY_PASSES_UNKNOWN_LINE,
  securityPassIncompleteLine,
} from "@quickchatai/pi-quickreview/src/templates.js";
import type { PassPlanEntry } from "@quickchatai/pi-quickreview/src/types.js";
import { parseFindingMarker } from "@quickchatai/pi-quickreview/src/findingkey.js";
import { SRC_DIRS } from "./helpers/source-trees.js";
import { CORE_NAME, escapeRe } from "./helpers/source-trees.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const cfg = { review: {}, github: { bot_login: "quickreview-bot" } };
const record = (verdict: string) => ({
  verdict,
  summary: "s",
  findings: [
    {
      id: "f1",
      path: "src/a.ts",
      line: 2,
      severity: "P1",
      title: "b is wrong",
      body: "b should not be 2.",
      lens: "correctness",
      disposition: "posted",
      posted_as: "[blocker]",
    },
    {
      id: "f2",
      path: "src/a.ts",
      line: 3,
      severity: "P3",
      title: "c naming",
      body: "rename c.",
      lens: "style",
      disposition: "posted",
      posted_as: "[nit]",
    },
  ],
});

describe("assemblePostReview", () => {
  it("is always a COMMENT review, whatever the verdict says", () => {
    for (const v of ["APPROVE", "REQUEST_CHANGES", "COMMENT"]) {
      const r = assemblePostReview(record(v), { cfg, roundNo: 1, lenses: ["correctness"] });
      expect(r.event).toBe("COMMENT");
    }
  });

  it("marks every comment and the body as qcr's, with the hidden finding marker last", () => {
    const r = assemblePostReview(record("REQUEST_CHANGES"), { cfg, roundNo: 3, lenses: [] });
    expect(r.comments).toHaveLength(2);
    for (const c of r.comments) {
      expect(c.body).toContain(QCR_VISIBLE_MARKER);
      expect(c.body.trimEnd().endsWith("-->")).toBe(true);
      expect(parseFindingMarker(c.body)?.round_no).toBe(3);
    }
    expect(parseFindingMarker(r.comments[0]!.body)?.key).toBe("f1");
    expect(r.body).toContain(QCR_VISIBLE_MARKER);
  });
});

// The one-shot route (`/qcr-review --security`, `qcr review --security`) has
// no round progress to read: its security rows that did not complete are the
// planned family rows with no entry among the outcome's returned `passes`, and
// the body carries the same fail-closed lines as the daemon's route.
describe("the one-shot route's fail-closed security lines", () => {
  const CHAIN = "pass-sec-exploit-chain";
  const planRow = (lens: string, strategy?: string): PassPlanEntry => ({
    lens,
    agent: `${lens}--deep`,
    tier: "deep",
    raisable_to: [],
    ...(strategy !== undefined ? { strategy: strategy as PassPlanEntry["strategy"] } : {}),
  });
  const PLAN = [
    planRow("pass-baseline"),
    planRow("pass-sec-access"),
    planRow("pass-sec-injection"),
    planRow(CHAIN, "delta"),
    planRow(CHAIN, "forward"),
  ];
  const outcome = (...names: Array<string | { name: string; strategy: string }>) => ({
    verdict: "COMMENT",
    passes: names.map((n) =>
      typeof n === "string" ? { name: n, findings: 0 } : { ...n, findings: 0 },
    ),
  });

  // MUTATION: return `{ state: "known", failed: [] }` from securityRowsNotReturned
  // whenever `passes` is an array — this fails.
  it("names each planned family row with no returned pass, strategy by strategy", () => {
    expect(
      securityRowsNotReturned(
        PLAN,
        outcome("pass-baseline", "pass-sec-access--deep", `${CHAIN}:delta`, "pass-validate"),
      ),
    ).toEqual({
      state: "known",
      failed: [{ lens: "pass-sec-injection" }, { lens: CHAIN, strategy: "forward" }],
    });
    expect(
      securityRowsNotReturned(
        PLAN,
        outcome(
          "pass-sec-access",
          "pass-sec-injection",
          { name: CHAIN, strategy: "forward" },
          CHAIN,
        ),
      ),
    ).toEqual({ state: "known", failed: [] });
  });

  it("names the lens once when the rows it is short of cannot be told apart", () => {
    expect(
      securityRowsNotReturned(PLAN, outcome("pass-sec-access", "pass-sec-injection", CHAIN)),
    ).toEqual({ state: "known", failed: [{ lens: CHAIN }] });
  });

  it("is unknown with no outcome or no passes array, and says nothing of a plan with no family row", () => {
    expect(securityRowsNotReturned(PLAN, undefined)).toEqual({ state: "unknown" });
    expect(securityRowsNotReturned(PLAN, { verdict: "COMMENT" })).toEqual({ state: "unknown" });
    expect(securityRowsNotReturned([planRow("pass-baseline")], undefined)).toEqual({
      state: "known",
      failed: [],
    });
  });

  // MUTATION: drop the `securityLines` step from assemblePostReview — this fails.
  it("puts the lines in the posted body, above qcr's marker, once", () => {
    const line = securityPassIncompleteLine("pass-sec-injection");
    const r = assemblePostReview(record("COMMENT"), {
      cfg,
      roundNo: 1,
      lenses: [],
      security: { state: "known", failed: [{ lens: "pass-sec-injection" }] },
    });
    expect(r.body).toContain(line);
    expect(r.body.indexOf(line)).toBeLessThan(r.body.indexOf(QCR_VISIBLE_MARKER));
    expect(r.body.trimEnd().endsWith(QCR_VISIBLE_MARKER)).toBe(true);
    // A line the session already wrote (here, in the summary) is not repeated.
    const said = { ...record("COMMENT"), summary: `s. ${line}` };
    const again = assemblePostReview(said, {
      cfg,
      roundNo: 1,
      lenses: [],
      summary: `s. ${line}`,
      security: { state: "known", failed: [{ lens: "pass-sec-injection" }] },
    });
    expect(again.body.split(line).length - 1).toBe(1);
    const unknown = assemblePostReview(record("COMMENT"), {
      cfg,
      roundNo: 1,
      lenses: [],
      security: { state: "unknown" },
    });
    expect(unknown.body).toContain(SECURITY_PASSES_UNKNOWN_LINE);
    const none = assemblePostReview(record("COMMENT"), { cfg, roundNo: 1, lenses: [] });
    expect(none.body).not.toMatch(/did not complete|is unknown/);
  });

  // The call site is the reader: the one-shot route hands the run's evidence
  // to the assembler. MUTATION: drop the `security:` argument from
  // reviewapi.ts's assemblePostReview call — this fails.
  it("the one-shot route passes its run's evidence to the assembler", () => {
    const api = readFileSync(join(ROOT, "packages", "pi-plugin", "src", "reviewapi.ts"), "utf8");
    expect(api).toMatch(
      /assemblePostReview\([\s\S]{0,600}?security: securityRowsNotReturned\(shot\.prompts\.passPlan, shot\.outcome\)/,
    );
  });
});

function stubGitHub(
  existing: Array<{ path: string; line: number; body: string }> = [],
  reviews: Array<{ body: string }> = [],
) {
  const calls: Array<{ method: string; url: string; body?: any; auth: string | null }> = [];
  const fetchFn = (async (u: string | URL | Request, init?: RequestInit) => {
    const url = String(u);
    const method = init?.method ?? "GET";
    calls.push({
      method,
      url,
      auth: new Headers(init?.headers).get("authorization"),
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
    });
    if (method === "GET" && url.includes("/pulls/7/comments"))
      return new Response(JSON.stringify(url.includes("page=2") ? [] : existing), { status: 200 });
    if (method === "GET" && url.includes("/pulls/7/reviews"))
      return new Response(JSON.stringify(url.includes("page=2") ? [] : reviews), { status: 200 });
    if (method === "POST" && url.endsWith("/pulls/7/reviews"))
      return new Response(JSON.stringify({ id: 99, html_url: "https://x/review/99" }), {
        status: 200,
      });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { calls, fetchFn };
}

const tmp = mkdtempSync(join(tmpdir(), "review-post-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const req = (
  fetchFn: typeof fetch,
  record_ = record("REQUEST_CHANGES"),
  gate?: MutationGate,
  dryRun = false,
): PostRequest => ({
  repo: "o/r",
  number: 7,
  headSha: "abc",
  token: "tok",
  review: assemblePostReview(record_, { cfg, roundNo: 1, lenses: [] }),
  gate:
    gate ??
    localPostGate({
      dryRun,
      dryrunDir: join(tmp, "dryrun"),
      token: "tok",
      fetchFn,
      apiBase: "https://api.test",
    }),
  fetchFn,
  apiBase: "https://api.test",
});

/** A gate that records what it is asked and executes nothing. */
function fakeGate() {
  const intents: MutationIntent[] = [];
  const gate = new MutationGate(false, join(tmp, "unused"), async (i) => {
    intents.push(i);
    return { html_url: "https://x/review/1" };
  });
  return { gate, intents };
}

describe("postReviewToPr", () => {
  it("sends one COMMENT review with the head commit, as the given token", async () => {
    const gh = stubGitHub();
    const res = await postReviewToPr(req(gh.fetchFn));
    expect(res).toMatchObject({ ok: true, posted: 2, skipped: 0 });
    const posts = gh.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.event).toBe("COMMENT");
    expect(posts[0]!.body.commit_id).toBe("abc");
    expect(posts[0]!.body.comments).toHaveLength(2);
    expect(posts[0]!.auth).toBe("Bearer tok");
  });

  it("never sends APPROVE or REQUEST_CHANGES, even for those verdicts", async () => {
    for (const v of ["APPROVE", "REQUEST_CHANGES"]) {
      const gh = stubGitHub();
      await postReviewToPr(req(gh.fetchFn, record(v)));
      for (const c of gh.calls.filter((x) => x.method === "POST"))
        expect(c.body.event).toBe("COMMENT");
    }
  });

  it("refuses a hand-built payload whose event is not COMMENT", async () => {
    const gh = stubGitHub();
    const r = req(gh.fetchFn);
    (r.review as { event: string }).event = "APPROVE";
    const res = await postReviewToPr(r);
    expect(res.ok).toBe(false);
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("deduplicates a re-post against comments already on the PR", async () => {
    const first = assemblePostReview(record("COMMENT"), { cfg, roundNo: 1, lenses: [] });
    const gh = stubGitHub(
      first.comments.map((c) => ({ path: c.path, line: c.line, body: c.body })),
    );
    const res = await postReviewToPr(req(gh.fetchFn, record("COMMENT")));
    expect(res).toMatchObject({ ok: true, posted: 0, skipped: 2 });
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("posts a finding that reuses an earlier round's key on the same line", async () => {
    const first = assemblePostReview(record("COMMENT"), { cfg, roundNo: 1, lenses: [] });
    const gh = stubGitHub(
      first.comments.map((c) => ({ path: c.path, line: c.line, body: c.body })),
    );
    const changed = record("COMMENT");
    changed.findings[0]!.title = "an unrelated defect";
    changed.findings[0]!.body = "something else entirely.";
    const r = req(gh.fetchFn, changed);
    r.review = assemblePostReview(changed, { cfg, roundNo: 2, lenses: [] });
    const res = await postReviewToPr(r);
    expect(res).toMatchObject({ ok: true, posted: 1, skipped: 1 });
  });

  // MUTATION: restore the key-only match in sameFinding (same round, key and
  // line) — this fails.
  it("posts a finding that reuses a key of the same round on the same line", async () => {
    const first = assemblePostReview(record("COMMENT"), { cfg, roundNo: 1, lenses: [] });
    const gh = stubGitHub(
      first.comments.map((c) => ({ path: c.path, line: c.line, body: c.body })),
    );
    // a second full review whose state was not kept: round 1 again, the same keys
    const again = record("COMMENT");
    again.findings[0]!.title = "an unrelated defect";
    again.findings[0]!.body = "something else entirely.";
    const res = await postReviewToPr(req(gh.fetchFn, again));
    expect(res).toMatchObject({ ok: true, posted: 1, skipped: 1 });
  });

  it("posts a new body-only finding although every inline comment is already there", async () => {
    const first = assemblePostReview(record("COMMENT"), { cfg, roundNo: 1, lenses: [] });
    const gh = stubGitHub(
      first.comments.map((c) => ({ path: c.path, line: c.line, body: c.body })),
    );
    const withBody = record("COMMENT");
    withBody.findings.push({
      id: "f3",
      path: null as unknown as string,
      line: null as unknown as number,
      severity: "P2",
      title: "a body-only finding",
      body: "applies to the whole change.",
      lens: "correctness",
      disposition: "posted",
      posted_as: "[question]",
    });
    const res = await postReviewToPr(req(gh.fetchFn, withBody));
    expect(res).toMatchObject({ ok: true, posted: 0, skipped: 2 });
    const posts = gh.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.body).toContain("a body-only finding");
    expect(posts[0]!.body.comments).toHaveLength(0);
  });

  it("does not repost a review body already on the PR when it has no inline comment", async () => {
    const bodyOnly = record("COMMENT");
    for (const f of bodyOnly.findings) (f as { inline?: boolean }).inline = false;
    const review = assemblePostReview(bodyOnly, { cfg, roundNo: 1, lenses: [] });
    expect(review.comments).toHaveLength(0);
    const gh = stubGitHub([], [{ body: review.body }]);
    const res = await postReviewToPr(req(gh.fetchFn, bodyOnly));
    expect(res).toMatchObject({ ok: true, posted: 0, url: null });
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("posts only the findings not already there", async () => {
    const first = assemblePostReview(record("COMMENT"), { cfg, roundNo: 1, lenses: [] });
    const c0 = first.comments[0]!;
    const gh = stubGitHub([{ path: c0.path, line: c0.line, body: c0.body }]);
    const res = await postReviewToPr(req(gh.fetchFn, record("COMMENT")));
    expect(res).toMatchObject({ ok: true, posted: 1, skipped: 1 });
    expect(gh.calls.find((c) => c.method === "POST")!.body.comments).toHaveLength(1);
  });

  it("posts through the gate as one create_review intent, not around it", async () => {
    const gh = stubGitHub();
    const g = fakeGate();
    const res = await postReviewToPr(req(gh.fetchFn, record("APPROVE"), g.gate));
    expect(res).toMatchObject({ ok: true, posted: 2, url: "https://x/review/1" });
    // The fake gate's executor took the write; the route sent no POST itself.
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(g.intents).toHaveLength(1);
    expect(g.intents[0]).toMatchObject({
      kind: "create_review",
      method: "POST",
      path: "/repos/o/r/pulls/7/reviews",
      pr: 7,
    });
    expect((g.intents[0]!.body as { event: string }).event).toBe("COMMENT");
  });

  it("in dry-run the gate records the review under the dryrun dir and sends nothing", async () => {
    const gh = stubGitHub();
    const res = await postReviewToPr(req(gh.fetchFn, record("COMMENT"), undefined, true));
    expect(res).toMatchObject({ ok: true, posted: 0, wouldPost: 2, url: null });
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    const recorded = (res as { recorded: string }).recorded;
    expect(recorded.startsWith(join(tmp, "dryrun"))).toBe(true);
    expect(existsSync(recorded)).toBe(true);
    const rec = JSON.parse(readFileSync(recorded, "utf8"));
    expect(rec).toMatchObject({ kind: "create_review", pr: 7, body: { event: "COMMENT" } });
    expect(rec.body.comments).toHaveLength(2);
  });

  it("reports a GitHub refusal without throwing", async () => {
    const fetchFn = (async (_u: unknown, init?: RequestInit) =>
      (init?.method ?? "GET") === "POST"
        ? new Response("nope", { status: 422 })
        : new Response("[]", { status: 200 })) as typeof fetch;
    const res = await postReviewToPr(req(fetchFn));
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toMatch(/422/);
  });
});

describe("the posting module stays out of the daemon", () => {
  it("has no fetch write of its own: the review POST is a gate intent", () => {
    const text = readFileSync(join(ROOT, "packages", "pi-plugin", "src", "reviewpost.ts"), "utf8");
    // The one fetch with a method is the gate executor's; the reads carry none.
    expect(text.match(/method:/g)?.length).toBe(2); // the intent's and the executor's
    expect(text).toMatch(/req\.gate\.execute\(/);
    expect(text).not.toMatch(/\/reviews`,\s*\{\s*method/);
  });

  // MUTATION: import reviewpost.js from any other module under src/ — this fails.
  it("only the local review route (the core's src/reviewapi.ts and src/savedpost.ts) imports it", () => {
    const importers = SRC_DIRS.flatMap((d) =>
      readdirSync(join(ROOT, d))
        .filter((f) => f.endsWith(".ts") && f !== "reviewpost.ts")
        .filter((f) =>
          new RegExp(`from "(\\./|${escapeRe(CORE_NAME)}/src/)reviewpost\\.js"`).test(
            readFileSync(join(ROOT, d, f), "utf8"),
          ),
        )
        .map((f) => `${d}/${f}`),
    );
    expect(importers.sort()).toEqual([
      "packages/pi-plugin/src/reviewapi.ts",
      "packages/pi-plugin/src/savedpost.ts",
    ]);
  });

  it("is not reachable from the daemon's files", () => {
    for (const f of ["github.ts", "daemon.ts", "wire.ts", "sessions.ts", "posting.ts"])
      expect(readFileSync(join(ROOT, "src", f), "utf8"), f).not.toMatch(/reviewpost/);
    // …nor from the core's own GitHub half, which the daemon's client re-exports.
    expect(readFileSync(join(ROOT, "packages/pi-plugin/src/githubcore.ts"), "utf8")).not.toMatch(
      /reviewpost/,
    );
  });
});

describe("postAssembled", () => {
  const github = (gh: ReturnType<typeof stubGitHub>) => ({
    fetchFn: gh.fetchFn,
    apiBase: "https://api.test",
  });
  const opts = (
    gh: ReturnType<typeof stubGitHub>,
    review: ReturnType<typeof assemblePostReview>,
  ) => ({
    repo: "o/r",
    pr: 7,
    headSha: "abc",
    credential: { ok: true as const, token: "tok" },
    review,
    skipped: 2,
    dryRun: false,
    dryrunDir: join(tmp, "dryrun"),
    github: github(gh),
  });
  // Every inline finding was the bot's already, but the review still carries a
  // fail-closed security line: it is a review of its own, not a repeat.
  // MUTATION: leave `securityLines.length` out of bodyFindings in
  // assemblePostReview — this fails.
  it("posts a security-incomplete warning although every finding was already posted", async () => {
    const none = { verdict: "COMMENT", summary: "s", findings: [] };
    const review = assemblePostReview(none, {
      cfg,
      roundNo: 1,
      lenses: [],
      security: { state: "unknown" },
    });
    expect(review.comments).toHaveLength(0);
    const gh = stubGitHub();
    const out = await postAssembled(opts(gh, review));
    expect(out.failed).toBe(false);
    const posts = gh.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.body).toContain(SECURITY_PASSES_UNKNOWN_LINE);
  });

  // MUTATION: say "Nothing posted" whenever posted is 0, whatever the url —
  // this fails.
  it("a posted review body is not reported as nothing posted", async () => {
    const review = assemblePostReview(
      { verdict: "COMMENT", summary: "s", findings: [] },
      { cfg, roundNo: 1, lenses: [], security: { state: "unknown" } },
    );
    const gh = stubGitHub();
    const out = await postAssembled(opts(gh, review));
    expect(out.line).not.toMatch(/Nothing posted/);
    expect(out.line).toMatch(/Posted the review body to PR #7/);
    expect(out.line).toContain("https://x/review/99");
  });
});
