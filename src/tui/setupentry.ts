// Starting setup: `qcr setup` and
// the board's `I` key both focus the companion on its `setup` skill, and both
// carry out the profile commits setup asked for (src/setup/configcommit.ts).
//
// The ask travels as one inject file into the companion's own inject dir —
// the channel the rollover's day-open and the first-run interview already
// use, drained by the unmodified inject-bridge (on arrival when the companion
// runs, at its next start when it does not). It is the operator's act, taken
// with a key or a command, exactly like typing the request into the column:
// never ambient, never a synthetic turn the TUI decides to send on its own.
import { mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { configHome, stateHome, type InstallEnv } from "../install.js";
import { processProfileCommits, type CommitResult } from "../setup/configcommit.js";
import { CONTAINER } from "./companion.js";
import { todayDate } from "./rollover.js";

/** The setup skill, relative to the checkout the companion works in. */
const SETUP_SKILL = "skills/companion/setup/SKILL.md";

/** The setup skill where the container companion reads it: the checkout is
 * mounted at `/workspace`. */
export const CONTAINER_SETUP_SKILL = posix.join(CONTAINER.workspace, SETUP_SKILL);

/** What the companion reads when setup is asked for. The request is written
 * before anyone knows which companion drains it — `qcr setup` from a shell,
 * the TUI before its first bring-up chose Docker or the host — so it names
 * the skill where each reads it: the container's mount, and `repoDir`, the
 * host checkout that mount comes from (`[companion] repo_dir`), where a
 * native companion runs. Nothing translates the text on its way: the inject
 * bridge delivers it as written. */
export function setupRequestText(repoDir: string): string {
  const host = posix.join(repoDir, SETUP_SKILL);
  const where =
    host === CONTAINER_SETUP_SKILL
      ? CONTAINER_SETUP_SKILL
      : `${CONTAINER_SETUP_SKILL} in the container; ${host} when you run on the host, without Docker`;
  return [
    "The owner asked to set up this repo for review (qcr setup).",
    `Load your \`setup\` skill (${where}) and follow it from where setup stands now —`,
    "start with `setup_profile`, then tell him in two or three lines what is done, what is next, and what it costs.",
  ].join("\n");
}

/** An ask's inject file name, never a `.tmp`: the OPERATIONS day it was
 * asked in, then its UTC stamp, then `suffix`. The bridge drains oldest name
 * first, and the rollover names the day-open (and the first-run interview)
 * by the operations day (`todayDate` over `[ops] timezone`, a faked day
 * included): leading with that same day, joined by `_` (which sorts after
 * the `-` of `<day>-day-open.md`), an ask sorts after its own day's day-open
 * and before the next day's, and the UTC stamp keeps two asks of one day in
 * the order they were made, across UTC midnight and a clock change alike. */
export function companionAskName(
  now: Date,
  suffix: string,
  timeZone: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `${todayDate(now, env, timeZone)}_${now.toISOString().replace(/[:.]/g, "-")}-${suffix}.md`;
}

/** The setup request's inject file name (it sorts after the same operations
 * day's day-open). */
export function setupRequestName(
  now: Date,
  timeZone: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return companionAskName(now, "setup", timeZone, env);
}

/** Drop the setup request into the companion's host inject dir (tmp+rename:
 * the bridge must never drain a torn file). `repoDir` is the companion's host
 * checkout (`[companion] repo_dir`), `timeZone` the operations timezone
 * (`[ops] timezone`). Returns the file written — or the request already
 * waiting there: a second `I` (or `qcr setup`) before the companion drained
 * the first asks nothing new, so it queues nothing. */
export function requestSetup(opts: {
  injectDir: string;
  repoDir: string;
  timeZone: string;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): string {
  mkdirSync(opts.injectDir, { recursive: true });
  const pending = readdirSync(opts.injectDir)
    .filter((f) => !f.startsWith(".") && f.endsWith("-setup.md"))
    .sort();
  if (pending.length > 0) return join(opts.injectDir, pending[0]!);
  return writeCompanionAsk({
    injectDir: opts.injectDir,
    suffix: "setup",
    text: setupRequestText(opts.repoDir),
    timeZone: opts.timeZone,
    now: opts.now,
    env: opts.env,
  });
}

/** One operator ask into the companion's host inject dir, named by
 * `companionAskName` (the bridge drains oldest name first), written
 * tmp+rename. The same channel the setup request rides; the `[8] scan` tab's
 * promote, dismiss and delta asks use it too. Returns the file. */
export function writeCompanionAsk(opts: {
  injectDir: string;
  suffix: string;
  text: string;
  /** The operations timezone (`[ops] timezone`): the day-open's. */
  timeZone: string;
  now?: Date | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}): string {
  const name = companionAskName(opts.now ?? new Date(), opts.suffix, opts.timeZone, opts.env);
  mkdirSync(opts.injectDir, { recursive: true });
  const target = join(opts.injectDir, name);
  const tmp = join(opts.injectDir, `.${name}.tmp`);
  writeFileSync(tmp, `${opts.text}\n`);
  renameSync(tmp, target);
  return target;
}

/** Carry out the commits setup asked for, in this machine's homes;
 * `retryFailed` also re-runs the ones whose git step failed (the operator's
 * `qcr setup commit`). Total: a failure is a result, never a throw. */
export function commitRequestedProfiles(
  env: InstallEnv = process.env,
  opts: { retryFailed?: boolean } = {},
): CommitResult[] {
  try {
    return processProfileCommits({
      stateHome: stateHome(env),
      configHome: configHome(env),
      retryFailed: opts.retryFailed === true,
    });
  } catch (err) {
    return [{ id: "(all)", at: new Date().toISOString(), state: "failed", detail: String(err) }];
  }
}

/** One line per result, for a notice or the CLI. */
export function commitLine(r: CommitResult): string {
  return `profile commit ${r.id}: ${r.state}${r.sha ? ` ${r.sha.slice(0, 12)}` : ""} — ${r.detail}`;
}
