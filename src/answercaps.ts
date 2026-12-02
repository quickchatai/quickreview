// The idle-PR answer worker's caps, read from `[daemon]` (kept out of
// src/config.ts: a knob needs a reader outside the parser).
import { DEFAULT_ANSWER_CAP_USD, DEFAULT_ANSWER_TIMEOUT_S, type Config } from "./config.js";

/** The answer worker's caps from `[daemon] answer_timeout_s` / `answer_cap_usd`,
 * defaults filled: the one reading every caller shares. */
export function answerCapsOf(
  daemon: Pick<Config["daemon"], "answer_timeout_s" | "answer_cap_usd">,
): { timeoutMs: number; capUsd: number } {
  return {
    timeoutMs: Math.round((daemon.answer_timeout_s ?? DEFAULT_ANSWER_TIMEOUT_S) * 1000),
    capUsd: daemon.answer_cap_usd ?? DEFAULT_ANSWER_CAP_USD,
  };
}
