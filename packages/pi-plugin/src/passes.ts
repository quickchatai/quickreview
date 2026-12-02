// The pass vocabulary — every pass the system knows, in plan order, and which
// of them a whole-repo scan may run. Its own module (its one import is pure
// data, lensplanning.ts) so config
// parsing can validate pass-name knobs (`[review] skip_lenses`,
// `[models.pass_tiers]`, `[scan] deep_lenses`) against it without an import
// cycle through dispatch.ts, which re-exports it.

import { LENS_PLANNING } from "./lensplanning.js";

/** The security family: the `pass-sec-*` lenses, in plan order. Declared
 * once, here: `ALL_PASSES` places the family by spreading this list, so a
 * member is added or renamed in one place (tests/security-family.test.ts
 * holds it equal to every `pass-sec-*` name in `ALL_PASSES`). A lens is a
 * member only when its sole concern is security, so `pass-security` (the
 * general lens the default profile keeps) and `pass-bounds` are not. */
export const SECURITY_FAMILY: readonly string[] = [
  "pass-sec-authn-coverage",
  "pass-sec-access",
  "pass-sec-privesc",
  "pass-sec-iam",
  "pass-sec-tokens",
  "pass-sec-toctou",
  "pass-sec-injection",
  "pass-sec-boundaries",
  "pass-sec-secrets-data",
  "pass-sec-supply-chain",
  "pass-sec-llm",
  "pass-sec-infra",
  "pass-sec-variant",
  "pass-sec-exploit-chain",
];

/** The state-machine family: the `pass-sm-*` lenses, in plan order. Declared
 * once, here, as the security family is (tests/state-family.test.ts holds it
 * equal to every `pass-sm-*` name in `ALL_PASSES`). Each reads a change for
 * one class of defect an IMPLICIT state machine produces — a machine nobody
 * wrote down, spread over flags, nullable fields, status values, call order
 * and stored rows. `pass-statelessness` (in-process state across replicas),
 * `pass-concurrency` (two actors interleaving) and `pass-rollout` (two
 * versions running at once) are not members: none of them asks which state
 * a thing is in. */
export const STATE_FAMILY: readonly string[] = [
  "pass-sm-states",
  "pass-sm-transitions",
  "pass-sm-exhaustive",
  "pass-sm-stuck",
  "pass-sm-events",
  "pass-sm-derived",
  "pass-sm-lifecycle",
  "pass-sm-durable",
];

/** Every pass the system knows: the lenses selectLenses can emit plus the
 * always-appended validator. addable_lenses derives from this set (∪ the
 * configured risk passes, which today are a subset of it). The lenses are the
 * keys of `LENS_PLANNING` (lensplanning.ts), in its declaration order, which
 * is the plan order — the one table that names every lens, so a lens is added
 * or renamed there and nowhere else. Its comments say why a lens is planned
 * or addable-only. The security and state-machine families
 * (`SECURITY_FAMILY`, `STATE_FAMILY` above) are held equal to their `pass-sec-*`
 * and `pass-sm-*` names in it by tests/security-family.test.ts and
 * tests/state-family.test.ts. */
export const ALL_PASSES: readonly string[] = [...Object.keys(LENS_PLANNING), "pass-validate"];


/** Named lens families — what a profile's `only`, an addendum scope or a
 * request names in place of a list of lenses that would go stale. */
export const LENS_FAMILIES: Readonly<Record<"security" | "state", readonly string[]>> = {
  security: SECURITY_FAMILY,
  state: STATE_FAMILY,
};

/** The exploit-chain lens: one row per strategy, never one row for all. */
export const CHAIN_PASS = "pass-sec-exploit-chain";

/** How a chain row searches: `delta` from the hop this change adds,
 * `forward` from a persona at an entry point, `backward` from the assets
 * worth reaching, and `compose` over this round's security leads, after the
 * discovery wave. */
export const CHAIN_STRATEGIES = ["delta", "forward", "backward", "compose"] as const;

export type ChainStrategy = (typeof CHAIN_STRATEGIES)[number];

/** The lens one part of a recorded lens field names: its first word, with a
 * `:strategy`, `#n` or `@ site` after it dropped, and the built agent's
 * `--<tier>` suffix (`pass-sec-access--deep`, round-progress.ts
 * `lensForAgent`) dropped too — a session may write the agent it launched
 * rather than the lens. No lens name contains `--`. */
export function lensToken(part: string): string {
  return (part.trim().split(/[\s:#@]+/)[0] ?? "").replace(/--.*$/, "");
}

/** Whether a recorded lens field names a security-family lens. The field is
 * what a session wrote: one lens, or several joined
 * (`pass-sec-access + pass-baseline`, `pass-sec-tokens,pass-sec-access`),
 * a chain row carries its strategy (`pass-sec-exploit-chain:delta`), and
 * either may carry the agent's tier suffix (`lensToken`).
 * `pass-security` is not a member; a caller that counts it as security
 * says so itself. */
export function isSecurityLens(lensField: string): boolean {
  return lensFieldTokens(lensField).some((t) => SECURITY_FAMILY.includes(t));
}

/** Whether a recorded lens field names a state-machine-family lens, read as
 * `isSecurityLens` reads one: joined fields, a `#n` or `@ site` after the
 * name and the agent's tier suffix all count. */
export function isStateLens(lensField: string): boolean {
  return lensFieldTokens(lensField).some((t) => STATE_FAMILY.includes(t));
}

/** The lens names a recorded lens field holds, lower-cased: the field split
 * at `+ , / & ; |` (how sessions join lenses), each part read by
 * `lensToken`. Every family test reads a field through this one split. */
export function lensFieldTokens(lensField: string): string[] {
  return lensField
    .toLowerCase()
    .split(/[+,/&;|]/)
    .map(lensToken);
}

/** Lenses the whole-repo scan never runs: each needs a diff, a PR body or a
 * mid-round session to mean anything — plus the validator, which is not a
 * lens. Everything else in `ALL_PASSES` is a deep lens a scan may run. */
export const DIFF_ONLY_LENSES: readonly string[] = [
  "pass-intent",
  "pass-claims",
  "pass-backcompat",
  "pass-rollout",
  "pass-widened",
  "pass-sweep",
  "pass-ask-human",
  "pass-validate",
];

/** The deep lenses a scan may run: stage 1 may name them in a suggestion,
 * stage 2 may run them on a row. */
export const SCAN_DEEP_LENSES: readonly string[] = ALL_PASSES.filter(
  (p) => !DIFF_ONLY_LENSES.includes(p),
);

/** The deep scan's floor lenses by default (`[scan] deep_lenses`): the ones
 * that compare code with its siblings and follow a delivery through its
 * exits — what a first look over one unit never reaches. */
export const SCAN_DEEP_FLOOR_LENSES: readonly string[] = [
  "pass-consistency",
  "pass-delivery",
  "pass-duplication",
  "pass-maintainability",
];
