// The two routes one daemon incident takes to the TUI's desktop notification,
// for tests that hold them against each other: the anomaly's wake, which the
// daemon writes into the companion inbox and the TUI pulls into its alerts dir
// (src/tui/inboxpull.ts), and status.json, which a bridge in src/tui/alerts.ts
// turns into an alert file of its own. The consumer then says how many
// desktop notifications the alerts dir makes.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AnomalyWakePolicy } from "../../src/anomalies.js";
import { CompanionInbox, type InboxItem } from "../../src/companioninbox.js";
import type { StateStore } from "../../src/state.js";
import { AlertConsumer, AlertPolicy } from "../../src/tui/alerts.js";
import { inboxAlert, inboxAlertName } from "../../src/tui/inboxpull.js";

/** The anomaly sink exactly as daemon.ts wires it: every wake-grade
 * `store.logAnomaly` becomes one item in the companion inbox under `root`. */
export function wireWakePath(
  store: StateStore,
  root: string,
): { inbox: CompanionInbox; stop: () => void } {
  const inbox = new CompanionInbox({ root });
  const policy = new AnomalyWakePolicy({ writeInbox: inbox.writer() });
  store.setAnomalySink((signal) => policy.onAnomaly(signal));
  return { inbox, stop: () => policy.stop() };
}

/** What the TUI's pull leaves in the alerts dir for every pending item: the
 * file `pullCompanionInbox` writes, from the item as the bot's reader parses
 * it. Returns the items. */
export function pullInboxAlerts(inbox: CompanionInbox, alertsDir: string): InboxItem[] {
  mkdirSync(alertsDir, { recursive: true });
  const items = inbox.list();
  for (const item of items)
    writeFileSync(join(alertsDir, inboxAlertName(item)), `${JSON.stringify(inboxAlert(item))}\n`);
  return items;
}

/** The desktop notifications one scan of the alerts dir makes (titles). */
export function desktopPopups(alertsDir: string, cooldownMin = 20): string[] {
  const notified: string[] = [];
  new AlertConsumer(alertsDir, new AlertPolicy(cooldownMin), {
    notice: () => {},
    badge: () => {},
    notify: (title) => notified.push(title),
  }).scanOnce();
  return notified;
}
