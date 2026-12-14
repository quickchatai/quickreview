// pane-bash - the model's bash in a pi that runs a review session in interactive
// mode, with the environment the reviewer's own bash has.
//
// The daemon's panes (a takeover, src/takeoverpi.ts; a bot debug round,
// src/debugroundpi.ts) and the one-shot `qcr review --debug-pi`
// (src/engine/debugpi.ts) start pi on the install's model env, which pi's
// credential lookup reads. pi's own bash hands a command that pi's whole env, so a
// provider key there would reach the model's commands. The tool built here takes
// pi's bash's place: its commands get an allowlist of that env
// (packages/pi-plugin/src/engine/bashenv.ts buildBashEnv), never a GitHub token,
// and the allowlist is the one the session it stands for has. The route names it
// in pi's env:
//
//   QCR_DEBUG_BASH_ALLOWLIST=bot   the reviewer's (BOT_BASH_ENV_ALLOW): the bot's
//                     main session's, a round's names and the session's memory
//                     identity. The daemon's two panes, which run that session
//   QCR_DEBUG_BASH_ALLOWLIST=1     a round's (BASH_ENV_ALLOW): an engine round's
//                     main session's. The one-shot debug pi. Any other value
//                     reads as this one, the narrower
//
// This file loaded is a takeover's bash (the env shim is extensions/cli/pane-bash.ts).
// The debug extension (extensions/debug-round.ts) builds its own bash here too,
// with the round's capability fd handed on to each command.
import {
  createBashToolDefinition,
  type ExtensionAPI,
  type ExtensionFactory,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  BASH_ENV_ALLOW,
  BOT_BASH_ENV_ALLOW,
  buildBashEnv,
} from "@quickchatai/pi-quickreview/src/engine/bashenv.js";
import { inheritingBashOperations } from "@quickchatai/pi-quickreview/src/engine/tooluid.js";

/** The name a route sets in pi's env to say which allowlist the model's bash gets. */
export const DEBUG_BASH_ALLOWLIST_ENV = "QCR_DEBUG_BASH_ALLOWLIST";

/** Its value for the reviewer's allowlist, the bot main session's. */
export const REVIEWER_BASH_ALLOWLIST = "bot";

/** The allowlist `env` names for the model's bash, or undefined when it names none
 * (pi's own bash, whose commands get pi's whole env). */
export function bashAllowOf(
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] | undefined {
  const value = env[DEBUG_BASH_ALLOWLIST_ENV];
  if (value === undefined || value === "") return undefined;
  return value === REVIEWER_BASH_ALLOWLIST ? BOT_BASH_ENV_ALLOW : BASH_ENV_ALLOW;
}

/** The env of one of the model's commands: what pi would hand it (pi's env and its
 * session names), filtered by `allow`, as the SDK host gives a session's bash. */
export function paneBashEnv(
  piEnv: Readonly<Record<string, string | undefined>>,
  allow: readonly string[],
): Record<string, string> {
  return buildBashEnv(piEnv, piEnv, { allow });
}

/** pi's bash, in its own place: commands run in `cwd` (the session's, when pi
 * names one), get `allow`'s part of pi's env when given, and inherit `capFd` at the
 * same number when given (the post shims read the round's capability from it). */
export function paneBashTool(o: {
  cwd: string;
  allow?: readonly string[] | undefined;
  capFd?: number | undefined;
}): ToolDefinition {
  const allow = o.allow;
  return createBashToolDefinition(o.cwd, {
    ...(o.capFd !== undefined ? { operations: inheritingBashOperations([o.capFd]) } : {}),
    ...(allow !== undefined
      ? { spawnHook: (ctx) => ({ ...ctx, env: paneBashEnv(ctx.env, allow) }) }
      : {}),
  }) as unknown as ToolDefinition;
}

/** The factory: registers the bash tool. */
export function createPaneBash(o: { cwd: string; allow: readonly string[] }): ExtensionFactory {
  return (pi: ExtensionAPI): void => {
    if (typeof pi.registerTool === "function") pi.registerTool(paneBashTool(o));
  };
}

/** The pane's bash for a pi that loaded this file by path: the allowlist `env`
 * names, and a round's when it names none, since a pi that loads this file is one
 * whose env must not reach its commands. */
export function activatePaneBash(
  pi: ExtensionAPI,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): void {
  void createPaneBash({ cwd, allow: bashAllowOf(env) ?? BASH_ENV_ALLOW })(pi);
}
