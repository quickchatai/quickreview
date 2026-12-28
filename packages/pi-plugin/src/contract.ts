// The versioned JSON contract of `qcr review --json` and `qcr scan --json`.
//
// Plugins and agents call qcr as a headless black box and read what it prints.
// Every `--json` payload leads with `schema_version`, so a caller can refuse a
// version it does not know before it reads another field. The versions move
// independently: schemas/review-result.v<N>.json describes the review verbs
// (`qcr review`, `start`, `status`, `stop`), schemas/scan-result.v<N>.json the
// scan verbs, schemas/setup-result.v<N>.json `qcr setup check` and `profile`.
// Adding a field keeps the version; renaming, removing or re-typing one bumps
// it, and the old schema file stays beside the new one.
//
// A host plugin asks for its whole set at once: `qcr --schema N <verb>`
// (src/schemaflag.ts) names a contract, one fixed version per family, listed
// in CONTRACTS. Bumping a family version means a new contract number; the old
// contract keeps working for as long as its family versions can still be
// printed, and a contract is never redefined.
//
// The review family is at version 2: a review on a model with no measured
// price has no estimate, so `preview.estimate_usd`, `cap_usd` and `limit_usd`
// may be null there, which version 1 could not say. The code prints version 2
// and can still print version 1 by projection (`toReviewV1`): the same object
// under the older number, legal exactly when every estimate in it is a
// number. A payload that is not is never printed as version 1: its caller is
// refused in words instead (packages/pi-plugin/src/localreview.ts
// `reviewForContract`). The other way round, a result stored under version 1
// (a detached run's, read by `status`) is restamped as version 2 only when
// its preview carries what version 2 added (`toReviewNative`); one an older
// qcr wrote does not, and its version-2 reader is refused in words too.
//
// The scan family is at version 2 as well: a scan may run with no dollar
// limit, so a started run's `cap_usd` and the threat-model preview's may be
// null there, which version 1 promised never to be. So may the ledger's
// `cost_usd`, where no finished case told its cost, and `unpriced_cases` counts
// what a sum leaves out; version 1 gets the plain sum. Nothing else moved, so
// any other payload under version 1 is the same object with the older number
// on it. The two it cannot state never reach it: a run with no dollar limit, and one on
// an engine other than pi, need ENGINE_CONTRACT, and a caller on an older
// contract is refused before anything starts (`engineContractRefusal`).
//
// A leaf: no imports, so every CLI and `qcr version` read the same numbers.

export const REVIEW_SCHEMA_VERSION = 2;
export const SCAN_SCHEMA_VERSION = 2;
/** The setup family: `qcr setup check` and `qcr setup profile`. */
export const SETUP_SCHEMA_VERSION = 1;
/** The shape of `qcr version --json` itself. */
export const VERSION_SCHEMA_VERSION = 1;

/** The review family versions the code can print: its own, and the older
 * one by projection. */
export const REVIEW_PRINTABLE_VERSIONS: readonly number[] = Object.freeze([
  1,
  REVIEW_SCHEMA_VERSION,
]);

/** The scan family versions the code can print: the same payload under
 * either number, but for the null dollar limit only version 2 can state. */
export const SCAN_PRINTABLE_VERSIONS: readonly number[] = Object.freeze([1, SCAN_SCHEMA_VERSION]);

/** One family version per payload family: what a host plugin's contract fixes. */
export interface Contract {
  readonly review: number;
  readonly scan: number;
  readonly version: number;
  /** Absent: the contract is older than the family, and its caller never
   * asks for one. */
  readonly setup?: number;
}

/** The first contract that can state an engine and a run with no limit. */
export const ENGINE_CONTRACT = 3;

/** The engines there are, for a help text. The app has the list of them
 * (src/engine/cli/adapters/), which nothing here can see and a call that names no
 * engine never loads: a test holds the two together. */
export const ENGINES_THERE = "pi (the default) or claude (Claude Code)";

/** The host-plugin contracts, by number. A contract's versions never change;
 * a bumped family version is a new entry. */
export const CONTRACTS: Readonly<Record<number, Contract>> = Object.freeze({
  1: Object.freeze({ review: 1, scan: 1, version: 1 }),
  2: Object.freeze({ review: 2, scan: 1, version: 1 }),
  [ENGINE_CONTRACT]: Object.freeze({ review: 2, scan: 2, version: 1, setup: 1 }),
});

/** The contract numbers this build prints payloads for: those whose every
 * family version is one the code can print, in ascending order. */
export function supportedContracts(): number[] {
  return Object.entries(CONTRACTS)
    .filter(
      ([, c]) =>
        REVIEW_PRINTABLE_VERSIONS.includes(c.review) &&
        SCAN_PRINTABLE_VERSIONS.includes(c.scan) &&
        c.version === VERSION_SCHEMA_VERSION &&
        (c.setup === undefined || c.setup === SETUP_SCHEMA_VERSION),
    )
    .map(([n]) => Number(n))
    .sort((a, b) => a - b);
}

/** The review family version a caller reads: the one contract `contract`
 * fixes, or the code's own when the caller named none (or one this build
 * does not know, which the front door has refused before any verb ran). */
export function reviewVersionFor(contract: number | undefined): number {
  const fixed = contract === undefined ? undefined : CONTRACTS[contract]?.review;
  return fixed !== undefined && REVIEW_PRINTABLE_VERSIONS.includes(fixed)
    ? fixed
    : REVIEW_SCHEMA_VERSION;
}

/** The scan family version a caller reads, by the same rule. */
export function scanVersionFor(contract: number | undefined): number {
  const fixed = contract === undefined ? undefined : CONTRACTS[contract]?.scan;
  return fixed !== undefined && SCAN_PRINTABLE_VERSIONS.includes(fixed)
    ? fixed
    : SCAN_SCHEMA_VERSION;
}

/** Why a caller on an older contract gets no answer about this run, in the
 * words it prints: an engine other than pi, and a run with no dollar limit,
 * are things that contract has no way to say, and its reader would take the
 * silence for pi and for a stop. Null: the contract can state the run, or the
 * caller named none. */
export function engineContractRefusal(
  contract: number | undefined,
  what: "review" | "scan",
  run: { engine?: { readonly name: string } | undefined; noLimit: boolean },
): string | null {
  if (contract === undefined || contract >= ENGINE_CONTRACT) return null;
  if (run.engine === undefined && !run.noLimit) return null;
  const update = "Update the QuickReview skills (qcr plugin update)";
  return run.engine !== undefined
    ? `this ${what} would run on ${run.engine.name}, and contract ${contract} cannot say so. ${update}, or leave out --engine.`
    : `this ${what} would run with no dollar limit, and contract ${contract} cannot say so. ${update}, or run it with --spend-limit on.`;
}

/** `data` with `schema_version` first. A payload that already names its
 * version keeps it, so a nested result passed through is not restamped. */
export function withSchemaVersion(
  version: number,
  data: Record<string, unknown>,
): Record<string, unknown> {
  return { schema_version: version, ...data };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Does a review payload state every estimate it carries as a number? Its
 * own preview's, and that of the result a detached run's status wraps. */
function statesEveryEstimate(payload: Record<string, unknown>): boolean {
  const preview = payload["preview"];
  if (isObject(preview) && typeof preview["estimate_usd"] !== "number") return false;
  const result = payload["result"];
  return !isObject(result) || statesEveryEstimate(result);
}

/** `payload` (a review payload of any printable version) under `version`,
 * the wrapped result of a detached run's status included. */
function restamped(payload: Record<string, unknown>, version: number): Record<string, unknown> {
  const { schema_version: _was, ...rest } = payload;
  const result = rest["result"];
  return {
    schema_version: version,
    ...rest,
    ...(isObject(result) && "schema_version" in result
      ? { result: restamped(result, version) }
      : {}),
  };
}

/** What version 2 requires of a preview that version 1 did not: the model the
 * review runs on, the alternatives, the tiers and what the price is known from
 * (schemas/review-result.v2.json `$defs.preview.required`). */
export const V2_PREVIEW_FIELDS: readonly string[] = Object.freeze([
  "model",
  "alternatives",
  "tiers",
  "price_basis",
]);

/** Can a payload be stated under version 2? One stored under version 1 only
 * when its preview carries what version 2 added (a version-1 projection this
 * build wrote does; a result an older qcr printed does not), its own preview
 * and that of the result a detached run's status wraps. A payload of the
 * code's own version is taken as it is. */
function statesV2Preview(payload: Record<string, unknown>): boolean {
  const preview = payload["preview"];
  if (
    payload["schema_version"] === 1 &&
    isObject(preview) &&
    !V2_PREVIEW_FIELDS.every((f) => f in preview)
  )
    return false;
  const result = payload["result"];
  return !isObject(result) || statesV2Preview(result);
}

/** A review payload under the code's own version, whatever printable version
 * it was stored under. Null for one stored under version 1 whose preview lacks
 * what version 2 states of it (`V2_PREVIEW_FIELDS`): it is never restamped
 * into a version-2 payload it is not, and the caller says why in words. */
export function toReviewNative(payload: Record<string, unknown>): Record<string, unknown> | null {
  return statesV2Preview(payload) ? restamped(payload, REVIEW_SCHEMA_VERSION) : null;
}

/**
 * The version-1 projection of a review payload: the same object with
 * `schema_version: 1`. Legal exactly when every `estimate_usd` it carries is
 * a number, which is what version 1 promises its readers; null otherwise,
 * and the caller says why in words. The fields version 2 added ride along:
 * version 1 allows additions.
 */
export function toReviewV1(payload: Record<string, unknown>): Record<string, unknown> | null {
  return statesEveryEstimate(payload) ? restamped(payload, 1) : null;
}
