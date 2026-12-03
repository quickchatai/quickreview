// The home's real reviews port (src/home/reviews.ts) over a detached-run
// registry in a temp dir, a fake `qcr` for the preview, fake process seams
// for the registry (no child is started), the review state as files and the
// daemon's status snapshot as a value: what each method asks of the reviewer
// and what it answers. No model runs and nothing is posted.
import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import {
  lastJson,
  parseRunStatus,
  reviewsPort,
  type QcrResult,
  type ReviewsPortDeps,
} from "../src/home/reviews.js";
import {
  homeReviewConfig,
  homeReviewMemory,
  realReviewsPort,
  reviewCli,
} from "../src/home/adapters.js";
import { setTomlKey } from "../src/onboard/steps/ingress.js";
import { loadOneShotConfig } from "../src/homes.js";
import { assetRoot } from "@quickchatai/pi-quickreview/src/assetroot.js";
import { detachedEntry } from "../src/reviewdetach.js";
import type { DaemonSnapshot } from "../src/home/daemonstatus.js";
import { homeForwardRequest, reviewMemoryHold } from "../src/home/memory.js";
import { stepAdapters } from "../src/home/adapters.js";
import type { StepForward } from "../src/onboard/stepforward.js";
import { CHOICE_KEYS } from "../src/onboard/choices.js";
import { REVIEW_MEMORY_URL_ENV } from "../src/tui/memoryurl.js";
import { sandboxRoot } from "../src/config.js";
import type { Known } from "../src/home/ports.js";
import type { ProcessRunner } from "../src/onboard/engine.js";

const ROOT = join(import.meta.dirname, "..");
const tmp = mkdtempSync(join(tmpdir(), "home-reviews-"));
/** A known answer's value; an unknown one fails the case with its reason. */
const value = <T>(k: Known<T>): T => {
  if (k.kind !== "known") throw new Error(`unknown: ${k.why}`);
  return k.value;
};
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const NOW = Date.parse("2026-10-26T12:00:00Z");
let n = 0;

interface Rig {
  deps: ReviewsPortDeps;
  /** What the daemon's status snapshot answers. */
  snap: DaemonSnapshot;
  qcrCalls: string[][];
  launched: Array<{ runId: string; argv: string[]; env?: Readonly<Record<string, string>> }>;
  killed: number[];
  live: Set<number>;
  posted: string[];
}

function rig(o: { qcr?: (args: readonly string[]) => Partial<QcrResult> } = {}): Rig {
  const root = join(tmp, `r${n++}`);
  const qcrCalls: string[][] = [];
  const launched: Rig["launched"] = [];
  const killed: number[] = [];
  const live = new Set<number>();
  const posted: string[] = [];
  let pid = 7000;
  let ids = 0;
  const deps: ReviewsPortDeps = {
    registry: join(root, "review", "detached"),
    reportsDir: join(root, "home", "reviews"),
    reviewHome: join(root, "review"),
    snapshot: async () => r.snap,
    qcr: async (args) => {
      qcrCalls.push([...args]);
      return { code: 0, stdout: "", stderr: "", ...o.qcr?.(args) };
    },
    detach: {
      now: () => NOW,
      sleep: async () => {},
      newId: () => `run${++ids}`,
      alive: (p) => live.has(p),
      kill: (p) => {
        killed.push(p);
        live.delete(p);
      },
      identify: (args) => {
        const repo = args[args.indexOf("--repo") + 1]!;
        return { ok: true, key: `pr:${repo}#${args[0]}`, label: `PR ${repo}#${args[0]}` };
      },
      launch: (l, env) => {
        launched.push({
          runId: l.runId,
          argv: l.argv,
          ...(env && Object.keys(env).length > 0 ? { env } : {}),
        });
        live.add(++pid);
        return { ok: true, pid };
      },
    },
    post: async (file) => {
      posted.push(file);
      return { failed: false, line: "Dry run: recorded, not posted" };
    },
    dryRun: () => true,
    now: () => NOW,
  };
  const r: Rig = { deps, snap: { kind: "none" }, qcrCalls, launched, killed, live, posted };
  return r;
}

/** A run the registry holds, as `start` and the child leave it. */
function seedRun(
  r: Rig,
  id: string,
  o: {
    repo?: string;
    pr?: number;
    startedAt?: number;
    exit?: { code: number; at?: number };
    result?: unknown;
    stoppedAt?: number;
    pid?: number | null;
    container?: string;
  },
): string {
  const dir = join(r.deps.registry, "runs", id);
  mkdirSync(dir, { recursive: true });
  const repo = o.repo ?? "acme/widgets";
  const pr = o.pr ?? 3;
  writeFileSync(
    join(dir, "run.json"),
    JSON.stringify({
      run_id: id,
      key: `pr:${repo}#${pr}`,
      label: `PR ${repo}#${pr}`,
      argv: [String(pr), "--repo", repo, "--to", "file", "--out", `/reports/pr-${pr}.md`],
      pid: o.pid === undefined ? null : o.pid,
      ...(o.container !== undefined ? { container: o.container } : {}),
      started_at: o.startedAt ?? NOW - 60_000,
    }),
  );
  if (o.result !== undefined)
    writeFileSync(join(dir, "output.jsonl"), `${JSON.stringify(o.result)}\n`);
  if (o.exit) writeFileSync(join(dir, "exit.json"), JSON.stringify(o.exit));
  if (o.stoppedAt !== undefined)
    writeFileSync(join(dir, "stopped.json"), JSON.stringify({ at: o.stoppedAt }));
  return dir;
}

const RESULT = {
  schema_version: 1,
  ok: true,
  findings: {
    P1: [{ path: "src/a.ts", line: 2, severity: "P1", title: "b is wrong", lens: "pass-x--deep" }],
    nit: [{ path: null, line: null, severity: "nit", title: "naming", lens: null }],
  },
  cost_usd: 1.11,
  report: "/reports/pr-3.md",
  post_ready: "/runs/x/out/post.json",
};

describe("preview", () => {
  it("runs the app's own `qcr review <PR> --repo R --preview --json` and reads its quote", async () => {
    const r = rig({
      qcr: () => ({
        stdout: `note: a line first\n${JSON.stringify({
          schema_version: 1,
          ok: true,
          preview: {
            estimate_usd: 1.33,
            cap_usd: 2.66,
            key: "k-123",
            lenses: ["pass-security--deep", "pass-validate--deep"],
            files: 9,
            head_sha: "abc",
          },
        })}\n`,
      }),
    });
    const port = reviewsPort(r.deps);
    expect(await port.preview("acme/widgets", 3)).toEqual({
      ok: true,
      quote: {
        estimateUsd: 1.33,
        capUsd: 2.66,
        // a reviewer from before the basis was named: its estimate was the measured one
        basis: "measured",
        model: null,
        key: "k-123",
        lenses: ["pass-security--deep", "pass-validate--deep"],
        files: 9,
        headSha: "abc",
      },
    });
    expect(r.qcrCalls).toEqual([["review", "3", "--repo", "acme/widgets", "--preview", "--json"]]);
  });

  const previewOf = (preview: Record<string, unknown>) =>
    reviewsPort(
      rig({
        qcr: () => ({ stdout: `${JSON.stringify({ schema_version: 2, ok: true, preview })}\n` }),
      }).deps,
    ).preview("acme/widgets", 3);
  const PLAN = { key: "k-9", lenses: ["pass-x--deep"], files: 2, head_sha: "abc" };

  // MUTATION: put `est === undefined` back among parsePreview's refusals
  // (src/home/reviews.ts) — a model with no estimate reads "price unknown"
  // and cannot be reviewed from the home, and this fails.
  it("reads a version-2 preview: the basis, the model, and a null estimate with its stop", async () => {
    expect(
      await previewOf({
        ...PLAN,
        model: { spec: "alpha/measured-model" },
        price_basis: "measured",
        estimate_usd: 1.5,
        cap_usd: 3,
      }),
    ).toMatchObject({
      ok: true,
      quote: { estimateUsd: 1.5, capUsd: 3, basis: "measured", model: "alpha/measured-model" },
    });
    expect(
      await previewOf({
        ...PLAN,
        model: { spec: "beta/other-model" },
        price_basis: "unmeasured",
        estimate_usd: null,
        cap_usd: 15,
      }),
    ).toMatchObject({
      ok: true,
      quote: {
        estimateUsd: null,
        capUsd: 15,
        basis: "unmeasured",
        model: "beta/other-model",
        key: "k-9",
      },
    });
    expect(
      await previewOf({
        ...PLAN,
        model: { spec: "gamma/local-model" },
        price_basis: "unpriced",
        estimate_usd: null,
        cap_usd: null,
      }),
    ).toMatchObject({ ok: true, quote: { estimateUsd: null, capUsd: null, basis: "unpriced" } });
    expect(
      await previewOf({
        ...PLAN,
        model: { spec: "beta/other-model" },
        price_basis: "repo",
        estimate_usd: 4,
        cap_usd: 8,
      }),
    ).toMatchObject({ ok: true, quote: { estimateUsd: 4, basis: "repo" } });
  });

  // MUTATION: drop the `(est === undefined) !== …` test from parsePreview —
  // a null estimate under a basis that has one is taken for a quote, and this fails.
  it("a preview with no model route, or one that contradicts itself, is no quote", async () => {
    expect(
      await previewOf({
        ...PLAN,
        model: null,
        price_basis: "unknown",
        estimate_usd: null,
        cap_usd: null,
      }),
    ).toEqual({
      ok: false,
      why: "no model credential: sign in to a model provider (qcr login), then review again",
    });
    // The preview's own refusal is the reason, with its remedy. Signing in is
    // said only where it is the cure.
    // MUTATION: answer the sign-in sentence for every `unknown` basis
    // (src/home/reviews.ts parsePreview) - a signed-in person whose models do
    // not pass the filter is told to sign in, and this fails.
    const none = {
      ...PLAN,
      model: null,
      price_basis: "unknown",
      estimate_usd: null,
      cap_usd: null,
    };
    expect(
      await previewOf({
        ...none,
        refusal: { code: "no-model", text: "pi has a credential for p. Name one: qcr model use" },
      }),
    ).toEqual({ ok: false, why: "pi has a credential for p. Name one: qcr model use" });
    expect(
      await previewOf({
        ...none,
        refusal: { code: "no-credential", text: "pi has no model credential." },
      }),
    ).toEqual({
      ok: false,
      why: "no model credential: sign in to a model provider (qcr login), then review again",
    });
    // A priced preview that names a refusal: a start would be refused, so it
    // is no quote whatever its price.
    // MUTATION: read the refusal only under an `unknown` basis again
    // (src/home/reviews.ts parsePreview) - the price is offered and the start
    // then refused, and this fails.
    expect(
      await previewOf({
        ...PLAN,
        model: { spec: "alpha/measured-model" },
        price_basis: "measured",
        estimate_usd: 1.5,
        cap_usd: 3,
        refusal: { code: "login-too-short", text: "the beta login is too short: sign in again" },
      }),
    ).toEqual({ ok: false, why: "the beta login is too short: sign in again" });
    // a basis that has an estimate, and none given
    expect(
      await previewOf({ ...PLAN, price_basis: "measured", estimate_usd: null, cap_usd: null }),
    ).toEqual({ ok: false, why: "the reviewer gave no price" });
    // no estimate and nothing that says why
    expect(await previewOf({ ...PLAN, estimate_usd: null, cap_usd: 15 })).toEqual({
      ok: false,
      why: "the reviewer gave no price",
    });
  });

  it("a refused preview says the reviewer's reason; no JSON at all says what the process said", async () => {
    const refused = rig({
      qcr: () => ({
        code: 1,
        stdout: JSON.stringify({ ok: false, errors: ["no GitHub credential found"] }),
      }),
    });
    expect(await reviewsPort(refused.deps).preview("a/b", 1)).toEqual({
      ok: false,
      why: "no GitHub credential found",
    });
    const crashed = rig({ qcr: () => ({ code: 1, stderr: "boom\nError: the module is missing" }) });
    expect(await reviewsPort(crashed.deps).preview("a/b", 1)).toEqual({
      ok: false,
      why: "Error: the module is missing",
    });
  });
});

describe("start, status and stop over the registry", () => {
  // MUTATION: start with `--to pr`, or without the key — this fails.
  it("starts a detached run with the key, its report a file in the state home, never --to pr", async () => {
    const r = rig();
    const port = reviewsPort(r.deps);
    const s = await port.start("acme/widgets", 3, "over-limit-key");
    expect(s).toMatchObject({ ok: true, runId: "run1" });
    const report = (s as { report: string }).report;
    expect(report.startsWith(join(r.deps.reportsDir, "acme-widgets", "pr-3-"))).toBe(true);
    expect(existsSync(join(r.deps.reportsDir, "acme-widgets"))).toBe(true);
    expect(r.launched).toEqual([
      {
        runId: "run1",
        argv: [
          "3",
          "--repo",
          "acme/widgets",
          "--key",
          "over-limit-key",
          "--to",
          "file",
          "--out",
          report,
        ],
      },
    ]);
    const argv = r.launched[0]!.argv;
    expect(argv[argv.indexOf("--to") + 1]).toBe("file");
    expect(argv.filter((a) => /(^|,)pr(,|$)/.test(a))).toEqual([]);
    // the registry holds it, running, and its status names its PR and report
    const st = await port.status("run1");
    expect(st).toMatchObject({
      kind: "known",
      value: {
        runId: "run1",
        state: "running",
        repo: "acme/widgets",
        pr: 3,
        report,
        startedAt: NOW,
      },
    });
  });

  it("refuses a second start of a PR under review, with the registry's reason", async () => {
    const r = rig();
    const port = reviewsPort(r.deps);
    await port.start("acme/widgets", 3, "k");
    const again = await port.start("acme/widgets", 3, "k");
    expect(again.ok).toBe(false);
    expect(!again.ok && again.why).toMatch(/already running \(run run1\)/);
  });

  it("a finished run reads done with its findings, real cost, end and the review kept to post", async () => {
    const r = rig();
    seedRun(r, "d1", {
      exit: { code: 0, at: NOW - 1_000 },
      result: RESULT,
      startedAt: NOW - 200_000,
    });
    const v = value(await reviewsPort(r.deps).status("d1"));
    expect(v).toMatchObject({
      state: "done",
      pr: 3,
      startedAt: NOW - 200_000,
      endedAt: NOW - 1_000,
      report: "/reports/pr-3.md",
      result: {
        costUsd: 1.11,
        postFile: "/runs/x/out/post.json",
        findings: [
          {
            severity: "P1",
            path: "src/a.ts",
            line: 2,
            title: "b is wrong",
            lens: "pass-x--deep",
          },
          { severity: "nit", path: null, line: null, title: "naming", lens: null },
        ],
      },
      errors: [],
    });
  });

  // MUTATION: read only the result's `findings` in parseRunStatus
  // (src/home/reviews.ts) - a re-review that found nothing new reads clean
  // while its earlier findings are still open, and this fails.
  it("a re-review's findings are its new ones and the earlier ones still open", async () => {
    const r = rig();
    const open = {
      path: "src/a.ts",
      line: 9,
      severity: "P1",
      title: "still broken",
      lens: "pass-x--deep",
      head_sha: "abc",
    };
    // a delta round that found nothing new
    seedRun(r, "d1", {
      exit: { code: 0, at: NOW - 1_000 },
      result: { ...RESULT, findings: {}, still_open: [open] },
    });
    // a head unchanged since the last review: nothing reviewed, the rest still open
    seedRun(r, "d2", {
      pr: 4,
      exit: { code: 0, at: NOW - 1_000 },
      result: {
        schema_version: 2,
        ok: true,
        unchanged: true,
        cost_usd: 0,
        still_open: [{ ...open, severity: null }],
      },
    });
    const port = reviewsPort(r.deps);
    const finding = { path: "src/a.ts", line: 9, title: "still broken", lens: "pass-x--deep" };
    expect(value(await port.status("d1")).result?.findings).toEqual([
      { ...finding, severity: "P1" },
    ]);
    expect(value(await port.status("d2")).result?.findings).toEqual([
      { ...finding, severity: "P3" },
    ]);
    const m = value(await port.latest("acme/widgets"));
    expect(m.get(3)).toMatchObject({ findings: 1, high: 1 });
    expect(m.get(4)).toMatchObject({ findings: 1, high: 0 });
  });

  it("a failed run carries why; a stopped one reads stopped; an unknown id is unknown", async () => {
    const r = rig();
    seedRun(r, "f1", {
      exit: { code: 1, at: NOW },
      result: { ok: false, errors: ["the review crashed: boom"] },
    });
    seedRun(r, "s1", { pr: 4, stoppedAt: NOW, pid: 1 });
    const port = reviewsPort(r.deps);
    expect(await port.status("f1")).toMatchObject({
      value: { state: "failed", errors: ["the review crashed: boom"] },
    });
    expect(await port.status("s1")).toMatchObject({ value: { state: "stopped", endedAt: NOW } });
    expect((await port.status("nope")).kind).toBe("unknown");
  });

  it("stop marks the run stopped and signals its group", async () => {
    const r = rig();
    const port = reviewsPort(r.deps);
    await port.start("acme/widgets", 3, "k");
    expect(await port.stop("run1")).toEqual({ ok: true });
    expect(r.killed).toEqual([7001]);
    expect(existsSync(join(r.deps.registry, "runs", "run1", "stopped.json"))).toBe(true);
    expect(await port.stop("run1")).toMatchObject({ ok: false });
  });

  // MUTATION: drop the container check from the port's stop
  // (src/home/reviews.ts) - the run is marked stopped and its lock freed
  // while its container keeps reviewing, and this fails.
  it("stop refuses a run that is a container of its own, and marks nothing", async () => {
    const r = rig();
    const dir = seedRun(r, "c1", { container: "qcr-review-c1" });
    const port = reviewsPort(r.deps);
    expect(await port.stop("c1")).toEqual({
      ok: false,
      why: "review c1 runs in its own container (qcr-review-c1): stop it on the host with `qcr review stop c1`",
    });
    expect(existsSync(join(dir, "stopped.json"))).toBe(false);
    expect(r.killed).toEqual([]);
    expect(await port.status("c1")).toMatchObject({ value: { state: "running" } });
  });

  it("runs lists the repo's runs oldest first, for re-attaching", async () => {
    const r = rig();
    seedRun(r, "a", { startedAt: NOW - 3_000, exit: { code: 0 }, result: RESULT });
    seedRun(r, "b", { startedAt: NOW - 2_000, pr: 5, pid: 42 });
    r.live.add(42);
    seedRun(r, "c", { startedAt: NOW - 1_000, repo: "other/repo" });
    const list = value(await reviewsPort(r.deps).runs("acme/widgets"));
    expect(list.map((x) => [x.runId, x.state, x.pr])).toEqual([
      ["a", "done", 3],
      ["b", "running", 5],
    ]);
  });
});

// The reviews the home starts run on this machine, outside the compose
// network where the config names the memory engine by its service name. The
// home holds a memory forward open while they run (src/home/memory.ts
// `reviewMemoryHold`) and points each one at it; memory never delays one.
describe("memory for the reviews started here", () => {
  const BASE = "http://127.0.0.1:1933";
  const flush = (): Promise<void> => new Promise((res) => setImmediate(res));
  /** A forward whose opening the case settles by hand, and its stops. */
  function forward(on = true) {
    const f = {
      opens: 0,
      stops: 0,
      answer: (_: StepForward | null): void => {},
      hold: reviewMemoryHold({
        on: () => on,
        baseUrl: BASE,
        open: () => {
          f.opens++;
          return new Promise<StepForward | null>((res) => {
            f.answer = res;
          });
        },
      }),
      opened: (): StepForward => ({ started: true, detail: "opened", stop: () => f.stops++ }),
    };
    return f;
  }

  // MUTATION: launch without the hold's env in reviewsPort's start — the run
  // asks the config's memory host, which this machine cannot resolve: this fails.
  // MUTATION: await the forward's opening before the launch — the start waits
  // on memory, and never resolves here: this fails.
  it("points the run at the forward, opened beside the start and never waited for", async () => {
    const r = rig();
    const f = forward();
    const port = reviewsPort({ ...r.deps, memory: f.hold });
    // the forward is still opening when the start has launched and answered
    const s = await port.start("acme/widgets", 3, "k");
    expect(s).toMatchObject({ ok: true, runId: "run1" });
    expect(f.opens).toBe(1);
    expect(r.launched[0]!.env).toEqual({ [REVIEW_MEMORY_URL_ENV]: BASE });
    f.answer(f.opened());
    await flush();
    // A second review while the first runs shares the same forward.
    await port.start("acme/widgets", 4, "k");
    expect(f.opens).toBe(1);
    expect(r.launched[1]!.env).toEqual({ [REVIEW_MEMORY_URL_ENV]: BASE });
  });

  // MUTATION: drop the settle in reviewsPort's status — the forward the home
  // opened stays bound after its reviews are over: this fails.
  it("holds the forward while its reviews run, and closes it once none does", async () => {
    const r = rig();
    const f = forward();
    const port = reviewsPort({ ...r.deps, memory: f.hold });
    await port.start("acme/widgets", 3, "k");
    await port.start("acme/widgets", 4, "k");
    f.answer(f.opened());
    await flush();
    const [p1, p2] = [...r.live];
    await port.status("run1");
    await flush();
    expect(f.stops).toBe(0);
    r.live.delete(p1!); // the first is over, the second still runs
    await port.status("run1");
    await flush();
    expect(f.stops).toBe(0);
    r.live.delete(p2!);
    await port.status("run2");
    await flush();
    expect(f.stops).toBe(1);
    // A later review opens a forward again.
    await port.start("acme/widgets", 5, "k");
    await flush();
    expect(f.opens).toBe(2);
  });

  it("with memory off for its reviews, a run is pointed nowhere and nothing is opened", async () => {
    const r = rig();
    const f = forward(false);
    const port = reviewsPort({ ...r.deps, memory: f.hold });
    expect((await port.start("acme/widgets", 3, "k")).ok).toBe(true);
    expect(r.launched[0]!.env).toBeUndefined();
    expect(f.opens).toBe(0);
  });

  it("a forward that cannot open costs the review nothing, and the next review tries again", async () => {
    const r = rig();
    const f = forward();
    const port = reviewsPort({ ...r.deps, memory: f.hold });
    expect((await port.start("acme/widgets", 3, "k")).ok).toBe(true);
    f.answer(null); // nothing answered: the review goes without, and says so
    await flush();
    expect((await port.start("acme/widgets", 4, "k")).ok).toBe(true);
    expect(f.opens).toBe(2);
  });

  it("a start that fails holds nothing open; the home's session end closes what is held", async () => {
    const r = rig();
    const f = forward();
    const port = reviewsPort({ ...r.deps, memory: f.hold });
    await port.start("acme/widgets", 3, "k");
    f.answer(f.opened());
    await flush();
    // refused: PR 3 is under review already, and run1 still holds the forward
    expect((await port.start("acme/widgets", 3, "k")).ok).toBe(false);
    await flush();
    expect(f.stops).toBe(0);
    port.close?.();
    await flush();
    expect(f.stops).toBe(1);
  });

  // MUTATION: return true from homeReviewMemory's `on` — a review on an
  // install with memory off is pointed at a loopback port nothing answers
  // on, and a forward is opened for nothing: this fails.
  it("the real gate: memory on in the install's config and a reviewer key, else nothing", () => {
    const root = mkdtempSync(join(tmp, "gate-"));
    const secrets = join(root, "secrets");
    mkdirSync(secrets);
    const configPath = join(root, "config.toml");
    const fixture = readFileSync(join(ROOT, "tests", "fixtures", "config.toml"), "utf8");
    const base = setTomlKey(fixture, "github", "secrets_dir", secrets)!;
    // the server route with no alias: a forward has nowhere to go, so the
    // case opens nothing however the gate answers
    mkdirSync(join(root, "state", "onboarding"), { recursive: true });
    writeFileSync(
      join(root, "state", "onboarding", "checklist.json"),
      JSON.stringify({
        version: 1,
        completed_at: null,
        steps: {},
        choices: { [CHOICE_KEYS.topology]: "vm" },
      }),
    );
    const begin = () =>
      homeReviewMemory(
        { HOME: join(root, "home") },
        { root, configPath: () => configPath },
      ).begin();
    writeFileSync(configPath, base);
    expect(begin().env).toEqual({}); // no reviewer key yet
    writeFileSync(join(secrets, "openviking_reviewer_key"), "k\n");
    expect(begin().env).toEqual({ [REVIEW_MEMORY_URL_ENV]: "http://127.0.0.1:1933" });
    const off = base.replace(/(\[openviking\][\s\S]*?\n)enabled = true/, "$1enabled = false");
    expect(off).not.toBe(base);
    writeFileSync(configPath, off);
    expect(begin().env).toEqual({});
    rmSync(configPath);
    expect(begin().env).toEqual({}); // a config that cannot be read is off
  });

  // MUTATION: build the home's request without the recorded topology — the
  // server route's reviews are pointed at a local docker exec: this fails.
  it("opens the memory step's own forward for this install: the compose sidecar, or the server over ssh", () => {
    const root = mkdtempSync(join(tmp, "stack-"));
    const configPath = join(root, "config.toml");
    writeFileSync(configPath, "dry_run = true\n");
    const adapters = stepAdapters(root, () => configPath)(() => {});
    const local = homeForwardRequest(adapters, BASE);
    expect(local).toMatchObject({ baseUrl: BASE, repoRoot: sandboxRoot() });
    expect(local?.sshHost).toBeUndefined();
    const checklist = (choices: Record<string, unknown>): void => {
      mkdirSync(join(root, "state", "onboarding"), { recursive: true });
      writeFileSync(
        join(root, "state", "onboarding", "checklist.json"),
        JSON.stringify({
          version: 1,
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-01T00:00:00Z",
          completed_at: null,
          steps: {},
          choices,
        }),
      );
    };
    checklist({ [CHOICE_KEYS.topology]: "vm", [CHOICE_KEYS.sshAlias]: "review-box" });
    expect(homeForwardRequest(adapters, BASE)).toMatchObject({
      baseUrl: BASE,
      sshHost: "review-box",
    });
    // the server route with no alias recorded: nowhere to forward to
    checklist({ [CHOICE_KEYS.topology]: "vm" });
    expect(homeForwardRequest(adapters, BASE)).toBeNull();
  });
});

describe("status's live lens activity", () => {
  it("reads each lens's tool, file, count, time and line", () => {
    const s = parseRunStatus(
      {
        run_id: "r1",
        state: "running",
        target: "PR acme/widgets#3",
        started_at: NOW,
        progress: {
          lenses_started: ["pass-security--deep"],
          live: {
            round: 1,
            parent_status: "active",
            last_activity: "lens wave running",
            updated_at: "x",
            agents: [
              {
                agent: "pass-security--deep",
                status: "running",
                duration_ms: 41_000,
                tool_count: 7,
                current_tool: "read",
                current_target: "src/x.ts",
                line: "security · read src/x.ts · 7 tools · 0:41",
              },
            ],
          },
        },
      },
      [],
    );
    expect(s?.live).toEqual({
      lastActivity: "lens wave running",
      lenses: [
        {
          agent: "pass-security--deep",
          status: "running",
          toolCount: 7,
          durationMs: 41_000,
          currentTool: "read",
          currentTarget: "src/x.ts",
          line: "security · read src/x.ts · 7 tools · 0:41",
        },
      ],
    });
  });

  // A review stopped at its spend cap exits failed with `partial: true`, its
  // findings so far and what it spent. MUTATION: drop `partial` from
  // parseRunStatus's result — this fails.
  it("a run stopped at its spend cap keeps its partial findings, its cost and says partial", () => {
    const s = parseRunStatus(
      {
        run_id: "c1",
        state: "failed",
        target: "PR acme/widgets#3",
        started_at: NOW,
        ended_at: NOW + 60_000,
        result: {
          ok: false,
          partial: true,
          findings: {
            P1: [{ severity: "P1", path: "src/a.ts", line: 2, title: "b", lens: "pass-x--deep" }],
          },
          cost_usd: 2.7,
        },
      },
      [],
    );
    expect(s?.result).toEqual({
      findings: [{ severity: "P1", path: "src/a.ts", line: 2, title: "b", lens: "pass-x--deep" }],
      costUsd: 2.7,
      partial: true,
    });
    expect(s?.errors).toEqual([]);
  });

  it("finds the last JSON object a command printed", () => {
    expect(lastJson('{"a":1}\nnoise\n{"b":2}\n')).toEqual({ b: 2 });
    expect(lastJson("no json")).toBeUndefined();
  });
});

describe("the Reviewed list's sources", () => {
  it("the person's reviews: the registry's finished runs and the per-target review state", async () => {
    const r = rig();
    seedRun(r, "a", {
      pr: 3,
      startedAt: NOW - 300_000,
      exit: { code: 0, at: NOW - 100_000 },
      result: RESULT,
    });
    seedRun(r, "f", { pr: 9, exit: { code: 1 }, result: { ok: false, errors: ["x"] } });
    // a PR reviewed from a checkout: its state in the review home
    const state = join(r.deps.reviewHome, "acme--widgets--abc", "state");
    mkdirSync(state, { recursive: true });
    const round = (at: string) => ({
      round_no: 1,
      head_sha: "h",
      base_sha: "b",
      merge_base: "m",
      reviewed_at: at,
      verdict: null,
      scope: "full",
      cost_usd: 0.5,
    });
    writeFileSync(
      join(state, "s1.json"),
      JSON.stringify({
        version: 1,
        target: "pr:acme/widgets#5",
        rounds: [round("2026-10-25T10:00:00Z")],
        rows: [],
        checks: [],
      }),
    );
    writeFileSync(
      join(state, "s2.json"),
      JSON.stringify({
        version: 1,
        target: "pr:other/repo#5",
        rounds: [round("2026-10-25T10:00:00Z")],
        rows: [],
        checks: [],
      }),
    );
    writeFileSync(join(state, "junk.json"), "not json");
    const m = value(await reviewsPort(r.deps).latest("acme/widgets"));
    expect([...m.keys()].sort()).toEqual([3, 5]);
    expect(m.get(3)).toMatchObject({
      findings: 2,
      high: 1,
      by: "you",
      at: NOW - 100_000,
      tookMs: 200_000,
      costUsd: 1.11,
      report: "/reports/pr-3.md",
    });
    expect(m.get(5)).toMatchObject({
      findings: 0,
      by: "you",
      at: Date.parse("2026-10-25T10:00:00Z"),
      costUsd: 0.5,
    });
  });

  // GitHub names one repository in any case: a run the person started as
  // `--repo Acme/Widgets` reviewed this repository's PR.
  // MUTATION: compare the run's repo case-sensitively in reviewsPort's `views`
  // (src/home/reviews.ts) — this fails.
  it("a run of the repository under another spelling is this repository's", async () => {
    const r = rig();
    seedRun(r, "a", { repo: "Acme/Widgets", pr: 3, exit: { code: 0, at: NOW }, result: RESULT });
    seedRun(r, "o", { repo: "other/repo", pr: 4, exit: { code: 0, at: NOW }, result: RESULT });
    const m = value(await reviewsPort(r.deps).latest("acme/widgets"));
    expect([...m.keys()]).toEqual([3]);
  });

  it("auto-review's half: the daemon's reviewed PRs, Unknown when its status cannot be read", async () => {
    const r = rig();
    const port = reviewsPort(r.deps);
    // auto-review recorded nothing on this machine: it reviewed nothing
    expect(await port.autoRounds("acme/widgets")).toEqual({ kind: "known", value: new Map() });
    // a daemon that is off keeps its status in its volume: unknown, never "no reviews"
    r.snap = { kind: "off" };
    expect(await port.autoRounds("acme/widgets")).toEqual({
      kind: "unknown",
      why: "auto-review is off, and its reviews are read from it while it runs",
    });
    r.snap = { kind: "unknown", why: "can't read its status: no such service" };
    expect(await port.autoRounds("acme/widgets")).toEqual({
      kind: "unknown",
      why: "can't read its status: no such service",
    });
    r.snap = { kind: "text", text: "{ half" };
    expect((await port.autoRounds("acme/widgets")).kind).toBe("unknown");
    r.snap = {
      kind: "text",
      text: JSON.stringify({
        written_at: "2026-10-26T11:00:00Z",
        repo: "acme/widgets",
        prs: [
          {
            number: 3,
            state: "REVIEWED",
            rounds: 2,
            last_verdict: "COMMENT",
            last_verdict_at: "2026-10-26T09:00:00Z",
            updated_at: "2026-10-26T10:00:00Z",
          },
          { number: 4, state: "NEW", rounds: 0, last_verdict: null, last_verdict_at: null },
        ],
      }),
    };
    const m = value(await port.autoRounds("acme/widgets"));
    expect([...m.keys()]).toEqual([3]);
    // the snapshot counts rounds, not findings: those read as not known
    expect(m.get(3)).toEqual({
      findings: null,
      high: null,
      by: "auto",
      at: Date.parse("2026-10-26T09:00:00Z"),
    });
  });

  // MUTATION: drop the repository check from autoRounds (src/home/reviews.ts)
  // - another repository's PR #3 reads as this one's reviewed #3, and this fails.
  it("auto-review's verdicts are the repository's only when the daemon reviews it", async () => {
    const r = rig();
    const port = reviewsPort(r.deps);
    const prs = [
      {
        number: 3,
        rounds: 1,
        last_verdict: "COMMENT",
        last_verdict_at: "2026-10-26T09:00:00Z",
      },
    ];
    r.snap = { kind: "text", text: JSON.stringify({ repo: "other/repo", prs }) };
    expect(await port.autoRounds("acme/widgets")).toEqual({ kind: "known", value: new Map() });
    // GitHub's names are case-insensitive
    r.snap = { kind: "text", text: JSON.stringify({ repo: "Acme/Widgets", prs }) };
    expect([...value(await port.autoRounds("acme/widgets")).keys()]).toEqual([3]);
    // an older daemon names no repository: whose PRs they are is not known
    r.snap = { kind: "text", text: JSON.stringify({ prs }) };
    expect(await port.autoRounds("acme/widgets")).toEqual({
      kind: "unknown",
      why: "auto-review's status does not say which repository it reviews",
    });
  });

  // MUTATION: date an auto review by the row's `updated_at` again
  // (src/home/reviews.ts autoRounds) - a title edit after the verdict makes
  // the old verdict outrank a newer review of your own, and this fails.
  it("an auto review is dated by when its verdict's round finished, not the PR row's update", async () => {
    const r = rig();
    seedRun(r, "mine", {
      pr: 3,
      startedAt: Date.parse("2026-10-26T09:30:00Z"),
      exit: { code: 0, at: Date.parse("2026-10-26T09:40:00Z") },
      result: RESULT,
    });
    r.snap = {
      kind: "text",
      text: JSON.stringify({
        repo: "acme/widgets",
        prs: [
          {
            number: 3,
            rounds: 1,
            last_verdict: "COMMENT",
            last_verdict_at: "2026-10-26T09:00:00Z",
            // the title was edited after both reviews
            updated_at: "2026-10-26T11:00:00Z",
          },
        ],
      }),
    };
    const port = reviewsPort(r.deps);
    const auto = value(await port.autoRounds("acme/widgets")).get(3)!;
    const mine = value(await port.latest("acme/widgets")).get(3)!;
    expect(auto.at).toBe(Date.parse("2026-10-26T09:00:00Z"));
    expect(mine.at).toBeGreaterThan(auto.at);
    // a verdict with no time: when it was reviewed is not known
    r.snap = {
      kind: "text",
      text: JSON.stringify({
        repo: "acme/widgets",
        prs: [
          { number: 3, rounds: 1, last_verdict: "COMMENT", updated_at: "2026-10-26T11:00:00Z" },
        ],
      }),
    };
    expect(await port.autoRounds("acme/widgets")).toEqual({
      kind: "unknown",
      why: "auto-review's status does not say when it reviewed #3",
    });
  });

  // MUTATION: accept `rounds >= 1` again instead of a recorded verdict — this fails.
  it("a PR whose rounds are all running or failed is not reviewed yet", async () => {
    const r = rig();
    r.snap = {
      kind: "text",
      text: JSON.stringify({
        written_at: "2026-10-26T11:00:00Z",
        repo: "acme/widgets",
        prs: [
          // the first round is still running
          {
            number: 5,
            rounds: 1,
            last_verdict: null,
            current_round: { round_no: 1, status: "running" },
          },
          // its one round failed: counted, but no verdict was ever recorded
          { number: 6, rounds: 1, last_verdict: null },
          // a second round runs after a finished first: that one is a review
          {
            number: 7,
            rounds: 2,
            last_verdict: "APPROVE",
            last_verdict_at: "2026-10-26T10:00:00Z",
            current_round: { round_no: 2 },
          },
        ],
      }),
    };
    const m = value(await reviewsPort(r.deps).autoRounds("acme/widgets"));
    expect([...m.keys()]).toEqual([7]);
  });
});

describe("post and dry_run", () => {
  it("post hands the saved review to the gate's poster; a failure is a refusal with its line", async () => {
    const r = rig();
    expect(await reviewsPort(r.deps).post("/p.json")).toEqual({
      ok: true,
      line: "Dry run: recorded, not posted",
    });
    expect(r.posted).toEqual(["/p.json"]);
    r.deps.post = async () => ({ failed: true, line: "Review not posted: GitHub answered 422" });
    expect(await reviewsPort(r.deps).post("/p.json")).toEqual({
      ok: false,
      why: "GitHub answered 422",
    });
  });

  it("dry_run is the install's; a config that cannot be read is unknown", async () => {
    const r = rig();
    expect(await reviewsPort(r.deps).dryRun()).toEqual({ kind: "known", value: true });
    r.deps.dryRun = () => {
      throw new Error("config.toml is not valid TOML");
    };
    expect(await reviewsPort(r.deps).dryRun()).toEqual({
      kind: "unknown",
      why: "config.toml is not valid TOML",
    });
  });
});

describe("the real port's auto-review half", () => {
  // MUTATION: read a host status.json again instead of the daemon's — this fails.
  it("reads the daemon's own snapshot inside its container, where it writes it", async () => {
    const calls: string[] = [];
    const runner: ProcessRunner = {
      run: async (cmd, args) => {
        const line = [cmd, ...args].join(" ");
        calls.push(line);
        if (args.includes("ps")) {
          const row = JSON.stringify({ Service: "daemon", State: "running" });
          return { code: 0, stdout: row, stderr: "" };
        }
        if (args.includes("exec"))
          return {
            code: 0,
            stdout: JSON.stringify({
              written_at: "2026-10-26T11:00:00Z",
              repo: "acme/widgets",
              prs: [
                {
                  number: 9,
                  rounds: 1,
                  last_verdict: "COMMENT",
                  last_verdict_at: "2026-10-26T10:00:00Z",
                },
              ],
            }),
            stderr: "",
          };
        return { code: 1, stdout: "", stderr: `unexpected: ${line}` };
      },
    };
    const port = realReviewsPort({ HOME: join(tmp, "home") }, { root: "/stack", runner });
    const m = value(await port.autoRounds("acme/widgets"));
    expect([...m.keys()]).toEqual([9]);
    expect(
      calls.some((c) =>
        c.includes("--project-directory /stack exec -T daemon cat /opt/qcr/state/status.json"),
      ),
    ).toBe(true);
  });
});

describe("the real port's CLI", () => {
  /** The top-level directories the release image copies into the app root
   * (docker/Dockerfile's `COPY … ./<dir>` lines). */
  const imageDirs = (): string[] =>
    readFileSync(join(ROOT, "docker", "Dockerfile"), "utf8")
      .split("\n")
      .flatMap((l) => {
        const m = /^COPY (?:--from=\S+ )?\S+ \.\/([^/\s]+)/.exec(l.trim());
        return m ? [m[1]!] : [];
      });

  // MUTATION: run the reviews through join(sandboxRoot(), "bin", "qcr.js")
  // again (src/home/adapters.ts reviewCli) - the release image has no bin/,
  // so the Docker home's preview and start find no entry, and this fails.
  it("runs the bin's front door beside the app's modules, which the release image carries", () => {
    const cli = reviewCli({ HOME: "/h" }, "/state/home");
    expect(cli).toMatchObject({ execPath: process.execPath, cwd: "/state/home" });
    // the entry the detached driver runs too (`dist/src/qcrbin.js` when built)
    expect(cli.bin).toBe(detachedEntry());
    const dirs = imageDirs();
    expect(dirs).toEqual(expect.arrayContaining(["dist", "src"]));
    expect(dirs).not.toContain("bin");
    expect(dirs).toContain(relative(ROOT, cli.bin).split(sep)[0]);
  });
});

describe("the real port's config", () => {
  /** The config `qcr review` runs on, as src/reviewcli.ts loads it. */
  const reviewsOwn = (env: Record<string, string>) =>
    loadOneShotConfig({ root: assetRoot(), env, secretsOverride: env["QC_SECRETS_DIR"] }).cfg;

  // MUTATION: drop `secretsOverride` from homeReviewConfig (src/home/adapters.ts)
  // - the post resolves its credential from the default secrets dir while the
  // review read the PR from $QC_SECRETS_DIR's App, posting as another identity,
  // and this fails.
  it("posts on the secrets dir the review ran on, the wizards' override below a configured one", () => {
    const dir = mkdtempSync(join(tmp, "config-"));
    const file = join(dir, "config.toml");
    writeFileSync(file, "dry_run = true\n");
    const env = { HOME: join(dir, "home"), QCR_CONFIG: file, QC_SECRETS_DIR: "/srv/qc-secrets" };
    expect(homeReviewConfig(env).github.secrets_dir).toBe("/srv/qc-secrets");
    expect(homeReviewConfig(env).github.secrets_dir).toBe(reviewsOwn(env).github.secrets_dir);
    writeFileSync(file, 'dry_run = true\n[github]\nsecrets_dir = "/srv/configured"\n');
    expect(homeReviewConfig(env).github.secrets_dir).toBe("/srv/configured");
    expect(homeReviewConfig(env).github.secrets_dir).toBe(reviewsOwn(env).github.secrets_dir);
  });
});
