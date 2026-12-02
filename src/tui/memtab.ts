// `[2] memory` — the reviewer's durable store, and nothing else.
//
// The timeline on the left is newest first, pinned entries floated, grouped
// by day so "what was learned when" reads at a glance; `[` / `]` jump between
// days. The reading pane on the right shows the selected entry in full, the
// verbs painted beside it — e edit · p pin/unpin · x retire (twice) — the
// defect flags the auto-filer works from, and the memory forward's state with
// the Studio link. Proposals, tickets and the feedback inbox have their own
// surfaces (`[4] tickets`, `[7] feedback`).
//
// Pinned means placed: an entry is pinned when it sits in
// `preferences/pinned/`, the directory every round's guaranteed head reads,
// and `p` moves the selected entry there and back (the entry's id changes; its
// old address keeps a retired stub). The id in the reading pane says which
// area an entry is in; `n` writes the operator's own words into `preferences/`.
//
// Every memory mutation goes through the one MemoryStore seam
// (src/memory/store.ts — addressing and optimistic concurrency are its
// contract, and the engine behind it is none of this tab's business). A round
// carries the memory it assembled when it started, so an edit made here
// reaches an in-flight round's context only at the next round.
//
// When the store does not answer, the timeline is replaced by an explicit
// failure banner: an empty list must never be mistaken for an empty store.
import { pinnedBudget } from "../memory/store.js";
import { proposalKey } from "../setup/pins.js";
import type { App } from "./app.js";
import { barHeight, paintCmdBar, type BarButton, type LiveKeys } from "./cmdbar.js";
import {
  ACCENT,
  HEADING,
  MUTED,
  RESET,
  STRONG,
  WARN,
  button,
  modeBadge,
  sectionTitle,
  selected as selectedLine,
} from "./design.js";
import { emptyLine } from "./emptystate.js";
import { applyMemoryFilter, memoryFilterLabel } from "./filters.js";
import type { BoardKey } from "./keys.js";
import type { LearningStore } from "./learning.js";
import { forwardUsable, type ForwardStatus } from "./memforward.js";
import {
  defectEntries,
  nsId,
  refOf,
  splitNsId,
  timelineOrder,
  type MemoryEntry,
  type MemoryHealth,
} from "./memory.js";
import { hitTest, type Zone } from "./mouse.js";
import { Frame, rule, sanitizeText, truncate, wrap } from "./paint.js";
import {
  paintSplit,
  splitWidths,
  windowStart,
  zonedRow,
  type RowChunk,
  type ZonedRow,
} from "./panes.js";

export interface MemoryTabState {
  /** Ordinal into `memoryOrder(...)` — the filtered, day-grouped timeline. */
  sel: number;
  /** The selected entry's identity, so a reload that reorders the timeline
   * re-binds to the same entry and a verb never lands on a neighbour. */
  selKey?: string;
  /** Active timeline tag filter (companion `memory_filter` verb; F clears).
   * Render and verbs derive ordering through it — one list. */
  filter?: string | null;
  /** Two-keystroke retire confirmation: the entry key armed by the first x. */
  confirmRetire?: string;
  /** Lines the mouse wheel has scrolled into the selected entry's text (the
   * tickets and scan tabs' idiom: the wheel reads, j/k and the arrows
   * choose). Back to the top whenever the selection moves to another entry. */
  scroll?: number;
  /** The furthest `scroll` the last paint could use — written by the frame. */
  scrollMax?: number;
}

/** The key an entry is addressed by — the one spelling setup's pin
 * proposals use too (`proposalKey`). */
export function entryKey(e: MemoryEntry): string {
  return proposalKey(e);
}

/**
 * The entry a companion `memory_pin` action names: the TUI's own id
 * (`reviewer:preferences/pinned/x.md`) or the entry's OpenViking URI
 * (`viking://user/reviewer/memories/preferences/pinned/x.md`). Undefined when
 * the read holds no such entry.
 */
export function findMemoryEntry(
  entries: readonly MemoryEntry[],
  ref: string,
): MemoryEntry | undefined {
  const id = memoryRefId(ref);
  return entries.find((e) => e.id === id);
}

/** A companion ref as the TUI's own namespaced id (`reviewer:<area>/<file>`). */
function memoryRefId(ref: string): string {
  const m = /^viking:\/\/user\/([a-z][a-z0-9_-]*)\/memories\/(.+)$/.exec(ref.trim());
  return m ? nsId(m[1]!, m[2]!) : ref.trim();
}

/**
 * Why a ref that the last read did not find may still exist: the namespace it
 * names — or, when it names none, any namespace — was down, or had entries it
 * listed but could not read. Null when every relevant namespace was read
 * whole, so "no such entry" is a fact; null too for a
 * store that reports no health at all (a test fake).
 */
export function memoryRefUnread(health: MemoryHealth | undefined, ref: string): string | null {
  if (!health) return null;
  const user = splitNsId(memoryRefId(ref)).user;
  const relevant =
    user === "" ? health.namespaces : health.namespaces.filter((h) => h.user === user);
  const gaps = relevant
    .filter((h) => !h.ok || h.unreadable > 0 || (h.unlisted ?? 0) > 0)
    .map((h) => `${h.user}: ${h.reason ?? (h.ok ? "entries unreadable" : "unreachable")}`);
  return gaps.length === 0 ? null : gaps.join(" · ");
}

/** Narrow the timeline to a tag (null clears): the selection restarts at the
 * top, since the old ordinal may exceed the narrowed list — bound to the
 * entry it now highlights, so a reload that reorders the timeline keeps the
 * next verb on that entry rather than on whatever lands at the top. The one
 * way the filter changes from outside the tab (the companion's filter
 * verbs). */
export function setTimelineFilter(
  st: MemoryTabState,
  tag: string | null,
  entries: MemoryEntry[],
): void {
  st.filter = tag;
  st.sel = 0;
  const top = memoryOrder(entries, tag)[0];
  st.selKey = top ? entryKey(top) : undefined;
  st.scroll = 0;
}

/** The timeline ordering — render and every verb share it, so x/p/e can
 * never address an entry the filter hides. */
export function memoryOrder(
  entries: MemoryEntry[],
  filter: string | null | undefined,
): MemoryEntry[] {
  return applyMemoryFilter(timelineOrder(entries), filter);
}

/** The visible one-line form of a timeline entry. The text already leads
 * with its #tags — never re-print them as a prefix. */
export function entryLine(e: MemoryEntry, width: number, proposed = false): string {
  const text = sanitizeText(e.text).replace(/\s+/g, " ");
  // ● pinned; ☆ proposed for pinning by setup — the operator's call.
  const mark = e.pinned ? "● " : proposed ? "☆ " : "  ";
  const line = truncate(`${mark}${e.ts.slice(5, 16)} ${text}`, width);
  return e.pinned
    ? line.replace("● ", `${ACCENT}●${RESET} `)
    : proposed
      ? line.replace("☆ ", `${WARN}☆${RESET} `)
      : line;
}

export type MemoryRow =
  { kind: "group"; label: string } | { kind: "entry"; entry: MemoryEntry; index: number };

/**
 * The timeline with its group headers: the floated pinned block first, then
 * one group per day, newest first. `index` is the ordinal in the ordered list
 * the selection and the verbs use — headers are chrome and take no ordinal.
 */
export function memoryRows(ordered: MemoryEntry[]): MemoryRow[] {
  const rows: MemoryRow[] = [];
  let group: string | undefined;
  ordered.forEach((entry, index) => {
    const label = entry.pinned ? "pinned" : entry.day;
    if (label !== group) {
      rows.push({ kind: "group", label });
      group = label;
    }
    rows.push({ kind: "entry", entry, index });
  });
  return rows;
}

/** First ordinal of each group, in timeline order — what `[` / `]` step over. */
export function groupStarts(ordered: MemoryEntry[]): number[] {
  return memoryRows(ordered).flatMap((r, i, all) => {
    const next = all[i + 1];
    return r.kind === "group" && next?.kind === "entry" ? [next.index] : [];
  });
}

/** The ordinal `[` (older, +1) or `]` (newer, −1) would move to, if any. */
export function dayJump(ordered: MemoryEntry[], sel: number, dir: 1 | -1): number | undefined {
  const starts = groupStarts(ordered);
  const here = starts.filter((s) => s <= sel).length - 1;
  return starts[here + dir];
}

/** Pinned-region budget — the seam's, since setup's pin proposals price
 * against the same one. */
export { pinnedBudget };

/**
 * The worst pinned-head overrun among `entries`, if any. Each user's pinned
 * area is the head of that user's own sessions, so pins are priced per user
 * (the namespace in the TUI's id), never summed across the merged timeline;
 * and the caller passes every loaded entry, since a timeline filter narrows
 * the view, never the head.
 */
export function pinnedOverrun(entries: MemoryEntry[]): { user: string; chars: number } | undefined {
  const byUser = new Map<string, MemoryEntry[]>();
  for (const e of entries) {
    const user = splitNsId(e.id).user;
    const mine = byUser.get(user);
    if (mine) mine.push(e);
    else byUser.set(user, [e]);
  }
  let worst: { user: string; chars: number } | undefined;
  for (const [user, mine] of byUser) {
    const b = pinnedBudget(mine);
    if (b.over && (worst === undefined || b.chars > worst.chars)) worst = { user, chars: b.chars };
  }
  return worst;
}

/** Every click target on the memory tab. */
export type MemAction =
  { t: "key"; key: string } | { t: "mem"; i: number } | { t: "url"; url: string };

/**
 * The two forward rows: state, then the Studio link (clickable) or the reason
 * there is nothing to click.
 *
 * The link is only offered when the forward is up. Handing the operator a URL
 * that cannot connect — and a browser tab that fails — is worse than saying
 * plainly that the forward is down and how to bring it back.
 */
export function forwardRows(
  fwd: ForwardStatus | undefined,
  width: number,
): Array<Array<RowChunk<MemAction>>> {
  if (!fwd)
    return [
      [{ text: `${sectionTitle("MEMORY STORE")} ${MUTED}forward: starting…${RESET}` }],
      [{ text: "" }],
    ];
  const dot =
    fwd.state === "failed"
      ? `${WARN}✖${RESET}`
      : fwd.state === "off"
        ? `${MUTED}○${RESET}`
        : `${ACCENT}●${RESET}`;
  const head: Array<RowChunk<MemAction>> = [
    { text: `${sectionTitle("MEMORY STORE")} ${dot} ${fwd.state}` },
    { text: truncate(fwd.detail, Math.max(10, width - 26)), dim: true },
  ];
  const link: Array<RowChunk<MemAction>> = forwardUsable(fwd)
    ? [
        { text: button("W studio"), action: { t: "url", url: fwd.studioUrl } },
        {
          text: truncate(fwd.studioUrl, Math.max(10, width - 16)),
          action: { t: "url", url: fwd.studioUrl },
          dim: true,
        },
      ]
    : [
        {
          text: truncate(
            "no web UI while the forward is down — r retries, or install the systemd unit",
            width - 2,
          ),
          dim: true,
        },
      ];
  return [head, link];
}

/** What the memory tab answers to on this frame. */
export function memoryKeys(store: LearningStore, st: MemoryTabState): LiveKeys {
  const ordered = memoryOrder(store.entries, st.filter);
  const bar: BarButton[] = [];
  if (dayJump(ordered, st.sel, 1) !== undefined) bar.push({ key: "[", label: "[ older day" });
  if (dayJump(ordered, st.sel, -1) !== undefined) bar.push({ key: "]", label: "] newer day" });
  // `n` opens a prompt whatever the store's state (a dead store refuses the
  // write and says so); `W` opens Studio or explains why it cannot.
  bar.push({ key: "n", label: "n new" }, { key: "W", label: "W studio" });
  const inline: string[] = [];
  if (ordered[st.sel] !== undefined) inline.push("e", "p", "x");
  if (st.filter != null && st.filter !== "") inline.push("F");
  return { bar, inline };
}

export function renderMemoryTab(
  store: LearningStore,
  st: MemoryTabState,
  dryRun: boolean | undefined,
  cols: number,
  rows: number,
): Frame {
  const frame = new Frame(cols, rows);
  const ordered = memoryOrder(store.entries, st.filter);
  const selected = ordered[st.sel];
  frame.set(
    0,
    rule(cols, "┌", "┐", [
      `${HEADING}quickreview${RESET}`,
      modeBadge(dryRun),
      `memory${selected ? ` · ${selected.day}` : ""}`,
      // The banner lives in the list, but the title bar must carry it too:
      // the tab is often read at a glance from another pane.
      ...(store.memOff !== undefined
        ? [`${MUTED}○ memory off${RESET}`]
        : store.memError
          ? [`${WARN}${STRONG}✖ MEMORY UNREACHABLE${RESET}`]
          : store.memWarn
            ? [`${WARN}⚠ memory degraded${RESET}`]
            : []),
    ]),
  );
  const live = memoryKeys(store, st);
  const bodyRows = rows - 2 - barHeight("memory", cols, live.bar);
  const { leftW, rightW } = splitWidths(cols);

  const left: string[] = [];
  const leftActions: Array<MemAction | undefined> = [];
  const filterOn = st.filter != null && st.filter !== "";
  // Part of memory answered and part did not: every count is of what was
  // read (`+?`), and no empty line may claim the store — or the filter —
  // holds nothing (the feedback tab's spelling).
  const partial = store.memLoaded && !store.memError && store.memWarn !== undefined;
  const unread = partial ? "+?" : "";
  if (!store.memLoaded) left.push(emptyLine({ kind: "unread", how: "reading the store" }));
  else if (store.memOff !== undefined) {
    // Off is the route's answer, not a failure: memory is off on this host,
    // and it says why. Nothing was read, so nothing below may count.
    left.push(`${MUTED}${STRONG}○ MEMORY OFF${RESET}`);
    left.push("");
    for (const l of wrap(sanitizeText(store.memOff), leftW - 3)) left.push(`${MUTED}${l}${RESET}`);
    left.push("");
    left.push(`${MUTED}nothing below is memory — memory is off on this host.${RESET}`);
    left.push(`${MUTED}r asks the route again once it can run.${RESET}`);
  } else if (store.memError) {
    // The point of this branch: a store we cannot reach must not render as a
    // store with nothing in it. Banner, reason, and the retry key — never a
    // bare "none yet".
    left.push(`${WARN}${STRONG}✖ MEMORY UNREACHABLE${RESET}`);
    left.push("");
    for (const l of wrap(sanitizeText(store.memError), leftW - 3)) left.push(`${WARN}${l}${RESET}`);
    left.push("");
    left.push(`${MUTED}nothing below is memory — the store did not answer.${RESET}`);
    left.push(`${MUTED}r retries; verbs will refuse until it is back.${RESET}`);
  } else {
    const overrun = pinnedOverrun(store.entries);
    const budgetNote = overrun
      ? ` ${WARN}⚠ pinned ${overrun.chars}ch${overrun.user ? ` (${overrun.user})` : ""}${RESET}`
      : "";
    const fl = memoryFilterLabel(st.filter);
    const proposals = store.pinProposals.size;
    const proposalNote =
      proposals > 0
        ? ` ${WARN}☆ ${proposals} proposed pin${proposals === 1 ? "" : "s"}${RESET}`
        : "";
    left.push(
      `${sectionTitle(`MEMORY (${ordered.length}${unread})`)}${budgetNote}${proposalNote}${fl !== "" ? ` ${fl}` : ""}`,
    );
    leftActions.push(undefined);
    if (store.pinProposalsError) {
      left.push(
        `${WARN}⚠ ${truncate(sanitizeText(`pin proposals: ${store.pinProposalsError}`), leftW - 5)}${RESET}`,
      );
      leftActions.push(undefined);
    }
    if (store.memWarn) {
      left.push(`${WARN}⚠ ${truncate(sanitizeText(store.memWarn), leftW - 5)}${RESET}`);
      leftActions.push(undefined);
    }
    if (ordered.length === 0) {
      left.push(
        partial
          ? emptyLine({ kind: "unreadable", why: "part of memory did not answer — r retries" })
          : filterOn
            ? emptyLine({ kind: "filtered", what: `F clears #${st.filter}` })
            : emptyLine({ kind: "none", what: "memory holds no entries" }),
      );
      leftActions.push(undefined);
    } else {
      const all = memoryRows(ordered);
      const selRow = all.findIndex((r) => r.kind === "entry" && r.index === st.sel);
      const visible = Math.max(1, bodyRows - left.length);
      const start = windowStart(Math.max(0, selRow), all.length, visible);
      for (const row of all.slice(start, start + visible)) {
        if (row.kind === "group") {
          const label = ` ${row.label} `;
          left.push(
            `${MUTED}──${label}${"─".repeat(Math.max(0, leftW - 5 - label.length))}${RESET}`,
          );
          leftActions.push(undefined);
          continue;
        }
        const line = entryLine(row.entry, leftW - 3, store.pinProposals.has(entryKey(row.entry)));
        left.push(row.index === st.sel ? selectedLine(line) : line);
        leftActions.push({ t: "mem", i: row.index });
      }
    }
  }

  const right: Array<ZonedRow<MemAction>> = [];
  const row = (chunks: Array<RowChunk<MemAction>>, gap?: string): void => {
    right.push(zonedRow(chunks, gap));
  };
  if (selected) {
    row([
      {
        text: `${sectionTitle("ENTRY")} ${selected.ts} ${MUTED}[${selected.id}]${RESET}${selected.pinned ? ` ${ACCENT}●${RESET}pinned` : ""}`,
      },
    ]);
    row([
      { text: button("e edit"), action: { t: "key", key: "e" } },
      { text: button(selected.pinned ? "p unpin" : "p pin"), action: { t: "key", key: "p" } },
      {
        text:
          st.confirmRetire === entryKey(selected)
            ? `${WARN}${STRONG}[x CONFIRM retire]${RESET}`
            : button("x retire"),
        action: { t: "key", key: "x" },
      },
    ]);
    const why = store.pinProposals.get(entryKey(selected));
    if (why !== undefined) {
      for (const l of wrap(
        sanitizeText(`☆ setup proposes pinning this: ${why} — p pins it`),
        rightW - 3,
      ))
        row([{ text: `${WARN}${l}${RESET}` }]);
    }
    // Leave room for the defect flags and the store rows below; a long entry
    // must not bury the panel that says whether memory is reachable. The
    // rest is not lost: the wheel scrolls the entry in place (read-only).
    const detailCap = Math.max(5, bodyRows - 14);
    const wrapped = wrap(sanitizeText(selected.text), rightW - 3);
    st.scrollMax = Math.max(0, wrapped.length - detailCap);
    st.scroll = Math.max(0, Math.min(st.scroll ?? 0, st.scrollMax));
    const from = st.scroll;
    for (const l of wrapped.slice(from, from + detailCap)) row([{ text: l }]);
    if (from + detailCap < wrapped.length)
      row([
        {
          text: `… ${wrapped.length - from - detailCap} more lines — the wheel scrolls`,
          dim: true,
        },
      ]);
    row([{ text: "" }]);
  } else {
    st.scrollMax = 0;
    st.scroll = 0;
  }
  const defects =
    store.memLoaded && !store.memError && store.memOff === undefined
      ? defectEntries(store.entries)
      : undefined;
  row([
    {
      text: `${sectionTitle(`DEFECT FLAGS ${defects === undefined ? "(—)" : `(${defects.length}${unread})`}`)}${store.filedTotal > 0 ? ` ${MUTED}${store.filedTotal} auto-filed${RESET}` : ""}`,
    },
  ]);
  if (defects === undefined)
    row([{ text: emptyLine({ kind: "unread", how: "the store has not answered" }) }]);
  else if (defects.length === 0)
    row([
      {
        text: partial
          ? emptyLine({ kind: "unreadable", why: "part of memory did not answer — r retries" })
          : emptyLine({ kind: "none", what: "#bug entries are auto-filed to the tracker" }),
      },
    ]);
  for (const d of (defects ?? []).slice(0, 5)) {
    const i = ordered.findIndex((e) => entryKey(e) === entryKey(d));
    row([
      {
        // One display row: the entry text is multiline free text.
        text: truncate(
          sanitizeText(`⚑ ${d.ts.slice(5, 10)} ${d.links[0] ?? d.text.slice(0, 30)}`).replace(
            /\s+/g,
            " ",
          ),
          rightW - 2,
        ),
        action: i >= 0 ? { t: "mem", i } : undefined,
      },
    ]);
  }
  row([{ text: "" }]);
  for (const chunks of forwardRows(store.forward, rightW)) row(chunks);
  if (store.status) {
    row([{ text: "" }]);
    row([{ text: truncate(store.status, rightW - 2) }]);
  }

  paintSplit(frame, { left, leftActions, right, leftW, rightW, top: 1, bodyRows });
  paintCmdBar(frame, "memory", cols, rows, live.bar);
  frame.set(rows - 1, rule(cols, "└", "┘", []));
  return frame;
}

/** Install the memory surface over the shared learning store. */
export function installMemoryTab(app: App, store: LearningStore): MemoryTabState {
  const st: MemoryTabState = { sel: 0 };
  const ordered = (): MemoryEntry[] => memoryOrder(store.entries, st.filter);
  const select = (i: number): void => {
    const list = ordered();
    const was = st.selKey;
    st.sel = Math.max(0, Math.min(i, Math.max(0, list.length - 1)));
    st.selKey = list[st.sel] ? entryKey(list[st.sel]!) : undefined;
    // Another entry is read from its top; the same one keeps its place.
    if (st.selKey !== was) st.scroll = 0;
  };
  // Re-bind the selection to the same entry, not the same ordinal — a
  // refresh that reorders the timeline must not silently redirect the next
  // verb keystroke to a different entry.
  store.onLoaded((part) => {
    if (part !== "memory") return;
    const list = ordered();
    const rebound = st.selKey ? list.findIndex((e) => entryKey(e) === st.selKey) : -1;
    select(rebound >= 0 ? rebound : st.sel);
  });

  /** The last painted frame's click zones — hitTest target for clicks. */
  let lastZones: Zone<MemAction>[] = [];

  app.hooks.tabs.memory = {
    keys: () => memoryKeys(store, st),
    // The companion took the keyboard: a pending retire is "any other key".
    blur: (theApp) => {
      if (st.confirmRetire === undefined) return;
      st.confirmRetire = undefined;
      theApp.repaint();
    },
    screen: (theApp, cols, rows) => {
      store.ensureMemory();
      const frame = renderMemoryTab(store, st, theApp.view.dryRun, cols, rows);
      lastZones = frame.zones as Zone<MemAction>[];
      return frame;
    },
    // Mouse: every row and [button] on the tab is a zone; a click either
    // selects (rows) or synthesizes the verb's keystroke (buttons), so the
    // keyboard and the mouse share one state machine (retire keeps its
    // two-step confirm either way).
    click: (theApp, x, y): boolean => {
      const action = hitTest(lastZones, x, y);
      if (!action) return false;
      switch (action.t) {
        case "key":
          theApp.pressKey(action.key);
          return true;
        case "mem":
          st.confirmRetire = undefined;
          select(action.i);
          theApp.repaint();
          return true;
        case "url":
          theApp.openInBrowser(action.url);
          return true;
      }
    },
    key: (theApp, key: BoardKey): boolean => {
      const list = ordered();
      const selected = list[st.sel];
      if (!(key.kind === "char" && key.ch === "x")) st.confirmRetire = undefined;
      switch (key.kind) {
        case "down":
        case "up": {
          const delta = key.kind === "down" ? 1 : -1;
          // The wheel reads the selected entry (scrolls it, read-only); j/k
          // and the arrows choose another one.
          if (key.wheel)
            st.scroll = Math.max(0, Math.min((st.scroll ?? 0) + delta * 3, st.scrollMax ?? 0));
          else select(st.sel + delta);
          theApp.repaint();
          return true;
        }
        case "older":
        case "newer": {
          const to = dayJump(list, st.sel, key.kind === "older" ? 1 : -1);
          if (to === undefined) return false;
          select(to);
          theApp.repaint();
          return true;
        }
        case "refresh":
          store.reloadMemory();
          return true;
        case "events": {
          // `e` = edit here; the board's events overlay has no meaning on this
          // tab, and with no entry selected the key is not this tab's at all.
          if (!selected) return false;
          theApp.promptInput(
            `edit memory ${selected.id}@${selected.ts.slice(11)}`,
            selected.text,
            (text) => {
              store.verb(store.memory.apply({ op: "edit", ...refOf(selected), text }));
            },
          );
          return true;
        }
        case "char":
          switch (key.ch) {
            case "F":
              // The indicator promises it — and only while there is one.
              if (st.filter == null || st.filter === "") return false;
              st.filter = null;
              select(0);
              theApp.repaint();
              return true;
            case "W": {
              // W opens OpenViking's Studio web UI. Same target the
              // [W studio] zone clicks, so mouse and key cannot drift.
              const fwd = store.forward;
              if (!fwd || !forwardUsable(fwd)) {
                store.status =
                  `no web UI — memory forward is ${fwd?.state ?? "starting"}: ${fwd?.detail ?? ""}`.trim();
                theApp.notice(store.status);
                theApp.repaint();
                return true;
              }
              theApp.openInBrowser(fwd.studioUrl);
              return true;
            }
            case "n":
              theApp.promptInput(
                "new memory entry (#manual, lands in preferences/ — p pins it into every round)",
                "",
                (text) => {
                  store.verb(store.memory.apply({ op: "add", text }));
                },
              );
              return true;
            case "x": {
              if (!selected) return false;
              const k = entryKey(selected);
              if (st.confirmRetire === k) {
                st.confirmRetire = undefined;
                store.verb(store.memory.apply({ op: "retire", ...refOf(selected) }));
              } else {
                st.confirmRetire = k;
                store.status = `x again to retire: ${selected.text.slice(0, 40)}…`;
                theApp.repaint();
              }
              return true;
            }
            case "p":
              if (!selected) return false;
              store.verb(
                store.memory.apply({ op: selected.pinned ? "unpin" : "pin", ...refOf(selected) }),
              );
              return true;
            default:
              // A letter this tab does not claim is the operator talking to the
              // companion column — the same rule as every other tab.
              return false;
          }
        default:
          // tabs/quit/help/reconnect — and ⏎/a/m/g/u, which are the board's
          // and are refused app-side off it (BOARD_ONLY_VERBS).
          return false;
      }
    },
  };

  return st;
}
