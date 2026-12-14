// The COMMENT reviews the daemon authors itself, recognised by their bodies.
//
// The gate marks such a review with a `reviewPurpose` when it posts one
// (packages/pi-plugin/src/gate.ts `ReviewPurpose`): the migration-number
// collision remedy and the escalation note. Neither is a round's review and
// neither carries a verdict. GitHub keeps no purpose, so whatever reads the
// bot's reviews back from GitHub (`qcr compare`'s old flow, the history
// importer) tells them apart by the words they open with.
import { ESCALATION_TAG } from "./escalation.js";
import {
  MIGRATION_COMMENT_CLOSING,
  MIGRATION_COMMENT_HEADING,
} from "@quickchatai/pi-quickreview/src/migrations.js";

/** Is `body` one of the daemon's mechanically authored COMMENT notices? */
export function isMechanicalReviewBody(body: string): boolean {
  return (
    body.startsWith(`${ESCALATION_TAG} @`) ||
    (body.startsWith(`${MIGRATION_COMMENT_HEADING}\n`) && body.includes(MIGRATION_COMMENT_CLOSING))
  );
}
