// The environment a CLI child starts with: an allowlist, so that a variable
// nobody thought of stays behind. That matters for the keys (one left in a shell
// must not quietly decide who pays), for the marks an outer session of the same
// CLI leaves in its children, and most of all for the GitHub tokens.
import { GITHUB_TOKEN_ENVS } from "@quickchatai/pi-quickreview/src/envstrip.js";
import { leafEnv } from "@quickchatai/pi-quickreview/src/scan/caseread.js";
import type { Env } from "./contract.js";

/** What a scan's pi child may have and a CLI has no use for: pi's settings, our
 * own, and every provider's key. */
const NOT_FOR_A_CLI = /^(?:PI|QCR)_|_API_KEY$/;

const named = (name: string, patterns: readonly string[]): boolean =>
  patterns.some((p) => (p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p));

/**
 * `source` (the person's own environment) cut to the shared allowlist, the names
 * of `passEnv` (a name, or `PREFIX_*`) and the values the adapter sets (`own`).
 * No GitHub token is in it, whatever `passEnv` or `own` say: they go last.
 */
export function cliEnv(
  source: Env,
  passEnv: readonly string[],
  own: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(leafEnv({ ...source })))
    if (value !== undefined && !NOT_FOR_A_CLI.test(name)) env[name] = value;
  for (const [name, value] of Object.entries(source))
    if (value !== undefined && named(name, passEnv)) env[name] = value;
  Object.assign(env, own);
  for (const name of GITHUB_TOKEN_ENVS) delete env[name];
  return env;
}
