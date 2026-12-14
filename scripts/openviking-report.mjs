// Where the boot provisioning report lives and how it is fingerprinted — ONE
// definition for its writer (scripts/openviking-provision.mjs) and its reader
// (src/openviking/provisionreport.ts, which loads this file).
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

/** `<sandbox>/state/openviking/provision.json`. */
export function provisionReportPath(root) {
  return join(root, "state", "openviking", "provision.json");
}

/** The daemon's receipt for the report at `reportPath`: it holds the id of
 * the last report the daemon read, and sits beside the report. */
export function provisionAckPath(reportPath) {
  return join(dirname(reportPath), "provision.read");
}

/** A report's identity: a fingerprint of its bytes. */
export function provisionReportId(raw) {
  return `sha256:${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`;
}
