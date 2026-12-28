// The key a start must quote: a hash of everything a preview showed. A leaf
// with only a node import, shared by `qcr scan` (src/setup/scan.ts) and
// `qcr review` (packages/pi-plugin/src/localreview.ts) so neither reaches into the other.
import { createHash } from "node:crypto";

/** What a preview's key covers: change any of it and a start quoting the old
 * key is refused — the operator always saw the price of what runs. */
export function planKey(parts: unknown, hex = 16): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, hex);
}

/** What a key says of a run on an engine that goes on where it costs money and has no
 * dollar stop: on a flat plan that starts to bill ("go"), and from the first word on a
 * login that is billed, or may be. A run that ends where its plan starts to bill ("stop")
 * says nothing, so a yes to it starts neither of those. A dollar stop is in the key by
 * itself, and pi's keys have no such part. */
export const billedKey = (
  run: { engine?: unknown; whenBilled?: "stop" | "go" },
  noLimit: boolean,
): { when_billed?: "go" } =>
  run.engine !== undefined && (run.whenBilled === "go" || (noLimit && run.whenBilled !== "stop"))
    ? { when_billed: "go" }
    : {};
