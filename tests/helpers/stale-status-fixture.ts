// A head where GitHub left one check-run reporting `in_progress` for good: the
// job finished, the row carries its conclusion and its `completed_at`, the
// workflow run and the check suite both read `completed`, and nothing ever
// completes the row. Counted by its status, that one check keeps the head
// pending forever: the approval is withheld, every retry reads pending again,
// and a person who asks for the review again gets no answer.
//
// The shape is a real one: a `Mark as draft` job of a workflow that runs when
// a pull request opens, beside the CI workflow's green run.
//
// GitHub's own payload shapes, so both CI readers (the adapter's `listChecks`
// and `scripts/pr-checks.sh`) read them through their real parsers.
// `STALE_STATUS_CASES` is the one case table both are driven with
// (tests/cigate.test.ts and tests/pr-checks-why.test.ts), so the two cannot
// drift while their tests still pass.

export const STALE_CHECK = "Mark as draft";
export const ON_OPEN_RUN = 4001;
const ON_OPEN_WORKFLOW = 201;
const CI_WORKFLOW = 202;
const CI_RUN = 4002;
const ON_OPEN_SUITE = 5001;
const CI_SUITE = 5002;
/** A check suite of another app: no workflow run carries it. */
const OTHER_APP_SUITE = 5003;

const cr = (
  id: number,
  name: string,
  status: string,
  conclusion: string | null,
  suite: number,
): Record<string, unknown> => ({
  id,
  name,
  status,
  conclusion,
  started_at: "2026-12-10T20:10:31Z",
  completed_at: conclusion === null ? null : "2026-12-10T20:10:37Z",
  check_suite: { id: suite },
  html_url: `h${id}`,
});

export interface StaleStatusOver {
  /** The stale row's conclusion; null: it carries none. */
  conclusion?: string | null;
  /** The suite the stale row sits in. */
  suite?: number;
}

/** The check-runs at the head: the stale row first, then green ones. */
export function staleCheckRuns(over: StaleStatusOver = {}): Array<Record<string, unknown>> {
  return [
    cr(
      41,
      STALE_CHECK,
      "in_progress",
      over.conclusion === undefined ? "success" : over.conclusion,
      over.suite ?? ON_OPEN_SUITE,
    ),
    cr(42, "comment_on_pr / configuration_comment", "completed", "success", ON_OPEN_SUITE),
    cr(43, "all_checks", "completed", "success", CI_SUITE),
  ];
}

export interface StaleRunOver {
  status?: string;
  conclusion?: string | null;
  head?: string;
}

/** The workflow runs at the head (`GET /actions/runs?head_sha=`). */
export function staleWorkflowRuns(
  head: string,
  over: StaleRunOver = {},
): Array<Record<string, unknown>> {
  return [
    {
      id: ON_OPEN_RUN,
      workflow_id: ON_OPEN_WORKFLOW,
      event: "pull_request",
      head_sha: over.head ?? head,
      status: over.status ?? "completed",
      conclusion: over.conclusion === undefined ? "success" : over.conclusion,
      created_at: "2026-12-10T20:10:29Z",
      check_suite_id: ON_OPEN_SUITE,
    },
    {
      id: CI_RUN,
      workflow_id: CI_WORKFLOW,
      event: "pull_request",
      head_sha: head,
      status: "completed",
      conclusion: "success",
      created_at: "2026-12-10T20:10:50Z",
      check_suite_id: CI_SUITE,
    },
  ];
}

/** One stale-status case, as both readers are driven with it. */
export interface StaleStatusCase {
  name: string;
  /** The workflow runs; `null`: the endpoint answers 404, as without Actions. */
  runs: (head: string) => Array<Record<string, unknown>> | null;
  checkRuns: () => Array<Record<string, unknown>>;
  /** The `total_count` the runs endpoint advertises, when it is not the truth. */
  totalCount?: number;
  want: "green" | "red" | "pending";
}

export const STALE_STATUS_CASES: readonly StaleStatusCase[] = [
  {
    name: "a check-run left in_progress with a success conclusion, its workflow run completed",
    runs: (h) => staleWorkflowRuns(h),
    checkRuns: () => staleCheckRuns(),
    want: "green",
  },
  {
    name: "the same row concluding failure: the conclusion is read, whichever it is",
    runs: (h) => staleWorkflowRuns(h),
    checkRuns: () => staleCheckRuns({ conclusion: "failure" }),
    want: "red",
  },
  {
    name: "the row carries no conclusion: nothing to read in the status's place",
    runs: (h) => staleWorkflowRuns(h),
    checkRuns: () => staleCheckRuns({ conclusion: null }),
    want: "pending",
  },
  {
    name: "its workflow run is running again (a re-run): nothing is settled",
    runs: (h) => staleWorkflowRuns(h, { status: "in_progress", conclusion: null }),
    checkRuns: () => staleCheckRuns(),
    want: "pending",
  },
  {
    name: "its workflow run is queued: nothing is settled",
    runs: (h) => staleWorkflowRuns(h, { status: "queued", conclusion: null }),
    checkRuns: () => staleCheckRuns(),
    want: "pending",
  },
  {
    name: "the runs cannot be read (404): the status counts",
    runs: () => null,
    checkRuns: () => staleCheckRuns(),
    want: "pending",
  },
  {
    name: "an inconsistent runs snapshot (total_count says more): the status counts",
    runs: (h) => staleWorkflowRuns(h),
    checkRuns: () => staleCheckRuns(),
    totalCount: 5,
    want: "pending",
  },
  {
    name: "the completed run belongs to another commit",
    runs: (h) => staleWorkflowRuns(h, { head: "1".repeat(40) }),
    checkRuns: () => staleCheckRuns(),
    want: "pending",
  },
  {
    name: "the row sits in a suite no workflow run carries (another app's check)",
    runs: (h) => staleWorkflowRuns(h),
    checkRuns: () => staleCheckRuns({ suite: OTHER_APP_SUITE }),
    want: "pending",
  },
];
