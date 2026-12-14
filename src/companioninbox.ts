// The companion inbox — where the bot leaves what the overseer used to be woken
// for. The overseer is retired (the owner never used it); everything that
// woke it is now an ITEM in a directory the companion's TUI pulls from:
// anomalies, the daily heartbeat, authwatch's and the login refresher's alerts,
// and the 18:00 EOD sweep.
//
//   <root>/inject/companion-inbox/<id>.json   { id, class, text, created_at }
//
// Three properties are structural:
//
//   * DURABLE. One file per item, written tmp + rename, so a reader never sees
//     half an item and a restart loses nothing. An item stays until the TUI
//     acks it (`ack`, which is a delete) — the EOD sweep therefore runs LATE
//     when the companion is off, never not at all.
//   * DEDUPED. The id is the identity: the same id written again while the
//     item is still pending is a no-op. Producers with a natural key pass it
//     (`eod-<date>`, `heartbeat-<date>`); the rest get a hash of class + text,
//     so an identical alert repeating while nobody has read it stays one item.
//   * BOUNDED. At most `INBOX_MAX_ITEMS` pending; past that the oldest
//     routine item goes first (anomaly, heartbeat), a login alert or an EOD
//     sweep only when nothing routine is left, and every eviction is logged.
//     One item's text is capped at `INBOX_MAX_TEXT_CHARS`.
//
// This module only writes files. It never schedules an agent and never
// touches GitHub (rule 9: the daemon nudges, it does not run one).
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { operatorDir } from "./homes.js";

/** What an item is, so the companion's prompt can handle each kind. */
export const INBOX_CLASSES = ["anomaly", "heartbeat", "login", "eod"] as const;
export type InboxClass = (typeof INBOX_CLASSES)[number];

/** The anomaly an item is the wake of: its kind (src/anomalies.ts) and the PR
 * it names. Machine-read: the TUI files the item's alert under the cause the
 * same incident's status.json bridge uses, so one incident notifies once. */
export interface InboxAnomaly {
  kind: string;
  pr: number | null;
}

export interface InboxItem {
  id: string;
  class: InboxClass;
  text: string;
  /** ISO-8601, the instant the item was first written. */
  created_at: string;
  /** Present on an anomaly's wake; absent on every other item and on an item
   * an older daemon wrote. */
  anomaly?: InboxAnomaly;
}

/** The producers' view: write one item, an anomaly's wake carrying its
 * `anomaly`. Resolves once it is on disk. */
export type InboxWriter = (
  message: string,
  cls: InboxClass,
  anomaly?: InboxAnomaly,
) => Promise<void>;

/** Pending items kept at most; the daemon's own volume of alerts is far below. */
export const INBOX_MAX_ITEMS = 200;

/** One item's text, in characters. An EOD sweep (the seed plus the day's
 * context and the outcomes packet) is tens of KB; this is a ceiling, not a target. */
export const INBOX_MAX_TEXT_CHARS = 400_000;

/** Classes that are evicted only when nothing routine is left to drop. */
const KEEP_CLASSES: ReadonlySet<InboxClass> = new Set(["login", "eod"]);

/** An item id is a file name on the bot and in the TUI's shell scripts: this
 * shape is all either side ever builds a path or a command from. */
export const INBOX_ID_RE = /^[a-z0-9][a-z0-9._-]{0,95}$/;
const ID_RE = INBOX_ID_RE;

/** The inbox directory relative to a root, POSIX-spelled: the TUI's runner
 * appends it to the container's root. */
export const INBOX_REL_DIR = "inject/companion-inbox";

/** The inbox directory under a root — the TUI's runner reads the same path.
 * Among the daemon's wake drop-boxes, where it keeps them (src/homes.ts
 * `operatorDir`): `<root>/${INBOX_REL_DIR}` for a checkout and the image, the
 * daemon home's for a package-manager install, never inside the package. */
export function companionInboxDir(root: string): string {
  return join(operatorDir(root, "inject"), "companion-inbox");
}

/** The anomaly kinds that mean "the model credential is failing" or is about
 * to: the owner has to sign in again or replace the key, so they carry their
 * own class. */
const LOGIN_KINDS: ReadonlySet<string> = new Set(["pi_auth_expired", "login_refresh_failed"]);

/** The inbox class an anomaly of this kind is filed under. */
export function inboxClassForAnomaly(kind: string): InboxClass {
  return LOGIN_KINDS.has(kind) ? "login" : "anomaly";
}

/** `text` cut to at most `max` characters, the cut notice included: the
 * notice's length depends on how much is cut, which depends on its length,
 * so the kept length is settled at that fixed point (the count only grows as
 * the kept part shrinks, so it settles in a pass or two). A cap too small to
 * hold the notice keeps the first `max` characters, unmarked. */
export function capInboxText(text: string, max: number): string {
  if (text.length <= max) return text;
  const notice = (kept: number) => `\n\n[truncated: ${text.length - kept} more characters]`;
  let kept = max;
  for (;;) {
    const next = max - notice(kept).length;
    if (next < 0) return text.slice(0, max);
    if (next === kept) break;
    kept = next;
  }
  return `${text.slice(0, kept)}${notice(kept)}`;
}

/** The one item a day's EOD sweep is. */
function eodItemId(date: string): string {
  return `eod-${date}`;
}

function defaultId(cls: InboxClass, text: string): string {
  return `${cls}-${createHash("sha256").update(`${cls}\n${text}`).digest("hex").slice(0, 16)}`;
}

/** `created_at` becomes part of a local file name in the TUI's pull (a stamp), so
 * only the characters an ISO-8601 instant uses are accepted: a separator or a
 * dot-dot in it must never reach a path. */
const CREATED_AT_RE = /^[0-9A-Za-z:.+-]{1,40}$/;

export function isItem(value: unknown): value is InboxItem {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    ID_RE.test(v.id) &&
    typeof v.text === "string" &&
    typeof v.created_at === "string" &&
    CREATED_AT_RE.test(v.created_at) &&
    (INBOX_CLASSES as readonly unknown[]).includes(v.class)
  );
}

/** Oldest first; equal instants by id. The bot's listing and the TUI's pull share it. */
export function compareInboxItems(a: InboxItem, b: InboxItem): number {
  return a.created_at === b.created_at
    ? a.id.localeCompare(b.id)
    : a.created_at < b.created_at
      ? -1
      : 1;
}

function isInboxAnomaly(value: unknown): value is InboxAnomaly {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.kind === "string" &&
    /^[a-z][a-z0-9_]{0,63}$/.test(v.kind) &&
    (v.pr === null || (typeof v.pr === "number" && Number.isInteger(v.pr)))
  );
}

/** One item out of its file text (what the TUI's pull reads off the bot), or
 * null when it is not an item. The same check the bot's own reader applies.
 * An `anomaly` that is not one is dropped: the item is still an item. */
export function parseInboxItem(text: string): InboxItem | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isItem(parsed)) return null;
    if (parsed.anomaly === undefined || isInboxAnomaly(parsed.anomaly)) return parsed;
    const { anomaly: _unreadable, ...item } = parsed;
    return item;
  } catch {
    return null;
  }
}

export interface CompanionInboxOptions {
  root: string;
  now?: () => Date;
  maxItems?: number;
  maxTextChars?: number;
  log?: (msg: string, extra?: unknown) => void;
}

export class CompanionInbox {
  readonly dir: string;
  private readonly now: () => Date;
  private readonly maxItems: number;
  private readonly maxTextChars: number;
  private readonly log: (msg: string, extra?: unknown) => void;

  constructor(opts: CompanionInboxOptions) {
    this.dir = companionInboxDir(opts.root);
    this.now = opts.now ?? (() => new Date());
    this.maxItems = Math.max(1, opts.maxItems ?? INBOX_MAX_ITEMS);
    this.maxTextChars = Math.max(1, opts.maxTextChars ?? INBOX_MAX_TEXT_CHARS);
    this.log = opts.log ?? (() => {});
  }

  /** The producers' seam: a function that writes one item of a class. */
  writer(): InboxWriter {
    return async (message, cls, anomaly) => {
      this.add(cls, message, anomaly ? { anomaly } : {});
    };
  }

  /** The EOD timer's seam: the day's sweep is class `eod`, id `eod-<date>`, so
   * the timer's own retries (and a restart that fires the day again) never
   * leave two sweeps for one day. */
  eodWriter(): (message: string, date?: string) => Promise<void> {
    return async (message, date) => {
      if (date === undefined) throw new Error("the EOD sweep needs its date to name its item");
      this.add("eod", message, { id: eodItemId(date) });
    };
  }

  /** The sweep of `date` is still waiting for the companion: written, and not
   * yet acked by the TUI's pull — so nobody has started curating it. The pin
   * watch holds its window on this (src/eodpinwatch.ts `sweepPending`). */
  eodPending(date: string): boolean {
    return this.read(eodItemId(date)) !== null;
  }

  /** The heartbeat's seam: class `heartbeat`, id `heartbeat-<date>`. */
  heartbeatWriter(): (message: string, date: string) => Promise<void> {
    return async (message, date) => {
      this.add("heartbeat", message, { id: `heartbeat-${date}` });
    };
  }

  /**
   * Write one item. `opts.id` names it (a producer's natural key); without it
   * the id is a hash of class and text. An id already pending is NOT rewritten
   * — the existing item is returned, so a retried producer never doubles up.
   * `opts.anomaly` marks the item as that anomaly's wake. Throws only when the
   * file cannot be written.
   */
  add(
    cls: InboxClass,
    text: string,
    opts: { id?: string; anomaly?: InboxAnomaly } = {},
  ): InboxItem {
    const id = opts.id ?? defaultId(cls, text);
    if (!ID_RE.test(id)) throw new Error(`companion inbox: invalid item id ${JSON.stringify(id)}`);
    const existing = this.read(id);
    if (existing) return existing;
    const body = capInboxText(text, this.maxTextChars);
    const item: InboxItem = {
      id,
      class: cls,
      text: body,
      created_at: this.now().toISOString(),
      ...(opts.anomaly ? { anomaly: { kind: opts.anomaly.kind, pr: opts.anomaly.pr } } : {}),
    };
    mkdirSync(this.dir, { recursive: true });
    const tmp = join(this.dir, `.${id}.${process.pid}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(item)}\n`);
    renameSync(tmp, this.path(id));
    this.enforceBound(id);
    return item;
  }

  /** Pending items, oldest first. A file that does not parse as an item is
   * skipped (never deleted: someone may be mid-repair). */
  list(): InboxItem[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return [];
    }
    const items: InboxItem[] = [];
    for (const name of names) {
      if (!name.endsWith(".json") || name.startsWith(".")) continue;
      const item = this.read(name.slice(0, -".json".length));
      if (item) items.push(item);
    }
    return items.sort(compareInboxItems);
  }

  /** The TUI's acknowledgement: the item is delivered, drop it. */
  ack(id: string): boolean {
    if (!ID_RE.test(id)) return false;
    if (!this.read(id)) return false;
    rmSync(this.path(id), { force: true });
    return true;
  }

  private path(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  private read(id: string): InboxItem | null {
    try {
      const item = parseInboxItem(readFileSync(this.path(id), "utf8"));
      return item !== null && item.id === id ? item : null;
    } catch {
      return null;
    }
  }

  /** Past the cap, drop the oldest routine item (never the one just written),
   * a login alert or an EOD sweep only when nothing routine is left. */
  private enforceBound(justWritten: string): void {
    let items = this.list();
    while (items.length > this.maxItems) {
      const candidates = items.filter((i) => i.id !== justWritten);
      const victim = candidates.find((i) => !KEEP_CLASSES.has(i.class)) ?? candidates[0];
      if (!victim) return;
      rmSync(this.path(victim.id), { force: true });
      this.log(
        `companion inbox full (${this.maxItems}): evicted ${victim.id} (${victim.class}, ${victim.created_at}) unread`,
      );
      items = items.filter((i) => i.id !== victim.id);
    }
  }
}
