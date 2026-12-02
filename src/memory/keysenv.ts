// The operator key file's shared reading: the variable names and the
// `--env-file`-shaped parser used by onboarding (which writes the file) and the
// TUI (which reads it). scripts/companion-memory-forward.mjs mirrors this
// policy (it is standalone JS and cannot import TS). Leaf module: no imports.

/** The companion's two spellings; `OPENVIKING_API_KEY` is the companion
 * extension's own identity, never the reviewer's. */
export const COMPANION_VARS = ["OPENVIKING_API_KEY", "OPENVIKING_COMPANION_KEY"] as const;
export const REVIEWER_VAR = "OPENVIKING_REVIEWER_KEY";

/** Which env name carries each user's user key, most specific first. There is
 * deliberately no ADMIN/ROOT entry. */
export const USER_KEY_ENV: Record<"reviewer" | "companion", readonly string[]> = {
  reviewer: [REVIEWER_VAR],
  companion: [COMPANION_VARS[1], COMPANION_VARS[0]],
};

/** Parse a docker `--env-file`-shaped keys file. Only a matching quote pair is
 * stripped and an empty assignment is ignored. Values are returned to the
 * caller and never logged, printed or put on an argv. */
export function parseKeysEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2]!.trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (value !== "") out[m[1]!] = value;
  }
  return out;
}
