// The env a worker spec may carry — one policy for every host that launches a
// round worker (the supervisor's botworker and the debug round's interactive
// pi): no GitHub credential, and no IPC name (those belong to the host).
import { GITHUB_TOKEN_ENVS } from "@quickchatai/pi-quickreview/src/envstrip.js";

/** The spec's env with GitHub token names dropped. A `QCR_IPC_*` name is a
 * bug in the spec builder and is refused through `refuse`, which must throw.
 * `owner` names who owns the IPC names in the message. */
export function sanitizedSpecEnv(
  built: Record<string, string>,
  owner: string,
  refuse: (message: string) => never,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(built)) {
    if (name.startsWith("QCR_IPC_"))
      return refuse(`the spec's env names ${name}: the IPC names are the ${owner}'s`);
    if (!(GITHUB_TOKEN_ENVS as readonly string[]).includes(name)) env[name] = value;
  }
  return env;
}
