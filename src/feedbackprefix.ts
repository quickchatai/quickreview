// The `[feedback]` opt-in tag, as an import-free leaf: the digest reader and
// the feedback loop both ask the same question without the digest reaching
// the loop's memory and state modules.

/** A comment opts into the loop by STARTING with the tag (case-insensitive). */
export const FEEDBACK_PREFIX_RE = /^\s*\[feedback\]/i;

export function isFeedbackBody(body: string | null | undefined): boolean {
  return typeof body === "string" && FEEDBACK_PREFIX_RE.test(body);
}
