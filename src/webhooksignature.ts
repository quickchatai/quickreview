// Webhook signatures are also used by onboarding without loading the daemon or SQLite.
import { createHmac, timingSafeEqual } from "node:crypto";

/** Constant-time `sha256=<hex>` check over the raw bytes. False on a missing
 * header, a wrong prefix, or a length mismatch (timingSafeEqual throws on
 * unequal lengths — we must not let that leak as a 500). */
export function verifySignature(raw: Buffer, header: string | undefined, secret: string): boolean {
  // An empty secret signs nothing: anyone can compute that HMAC.
  if (secret === "") return false;
  if (!header || !header.startsWith("sha256=")) return false;
  const expected = Buffer.from(signBody(raw, secret), "utf8");
  const given = Buffer.from(header, "utf8");
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

export function signBody(raw: Buffer | string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
}
