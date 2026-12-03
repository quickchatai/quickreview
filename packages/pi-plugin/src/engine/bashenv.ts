// The model's bash environment: what one bash call of a review session gets
// from the env it is handed. A leaf (node-free, SDK-free), so the SDK host
// (pisdk.ts) and a pi extension that replaces pi's own bash tool
// (extensions/debug-round.ts, which may not reach the SDK host) apply one rule.
import { GITHUB_TOKEN_ENVS } from "../envstrip.js";

/** Names (or `PREFIX*` patterns) of the spec's env the model's bash receives by
 * default. A route adds its own through `bashEnv.allow`. */
export const DEFAULT_BASH_ENV_ALLOW: readonly string[] = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "LC_*",
  "TERM",
  "TZ",
  "TMPDIR",
];

/** What a review round's bash draws from the spec's env besides the defaults:
 * the git isolation pins and the QCR_* names the round's scripts read. An engine
 * round's main session and every lens pass have it (roundsdk.ts,
 * lens/round-lens.ts), and so does the one-shot debug pi that stands in for that
 * main session (extensions/debug-round.ts). The proc route's bash saw the whole
 * env; the API keys in it are not carried. */
export const BASH_ENV_ALLOW = ["GIT_*", "QCR_*"] as const;

/** The reviewer's: what the bot's main session's bash draws (src/engine/botsdk.ts),
 * a round's names and the session's memory identity (OPENVIKING_*, none of it a
 * secret: the key rides a 0600 file, and the model env's loader refuses the
 * prefix, src/modelenv.ts). The daemon's debug and takeover panes run that
 * session in interactive pi, and their model's bash gets the same
 * (extensions/pane-bash.ts). */
export const BOT_BASH_ENV_ALLOW = [...BASH_ENV_ALLOW, "OPENVIKING_*"] as const;

/** The session identity pi itself puts in the bash env (bash.js:137-153); the
 * tool's prompt text promises them, so they pass. */
const PI_SESSION_ENV = [
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_PROVIDER",
  "PI_MODEL",
  "PI_REASONING_LEVEL",
] as const;

export interface BashEnvOptions {
  /** Extra names (or `PREFIX*` patterns) taken from the spec's env. */
  allow?: readonly string[];
  /** Explicit values the route sets for the model's bash (a git config pin, a
   * relocator): applied after the allowlist, still subject to the token strip. */
  set?: Readonly<Record<string, string>>;
}

function allowed(name: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => (p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p));
}

/**
 * The environment of one bash call: the spec's env filtered by the allowlist,
 * pi's session identity, the route's explicit values, and never a GitHub token.
 * The process's own env is not a source: a token the host holds cannot leak
 * through here whatever the allowlist says.
 */
export function buildBashEnv(
  specEnv: Readonly<Record<string, string | undefined>>,
  piEnv: Readonly<Record<string, string | undefined>>,
  options: BashEnvOptions = {},
): Record<string, string> {
  const patterns = [...DEFAULT_BASH_ENV_ALLOW, ...(options.allow ?? [])];
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(specEnv))
    if (value !== undefined && allowed(name, patterns)) env[name] = value;
  for (const name of PI_SESSION_ENV) {
    const value = piEnv[name];
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, options.set);
  for (const name of GITHUB_TOKEN_ENVS) delete env[name];
  return env;
}
