// `[3] digest` — the document the EOD sweep writes, `digest/<date>.md`,
// rendered full width and read top to bottom. Its own tab because
// the operator reads it as a document rather than looking things up in it; `[`
// and `]` page to older / newer days, j/k scroll. Before the day's sweep the
// newest digest is yesterday's — it renders with a "(yesterday)" tag rather
// than pretending. "Yesterday" is a day in the `[eod]` timezone, the zone the
// sweep names its file in.
//
// The digest is a file on the VM, so "there is none" and "I could not look"
// are different facts: the fetcher's `list` is undefined when the
// listing itself failed, and the tab says so instead of showing an empty day.
import type { TuiConfig } from "../config.js";
import { DIGEST_DIR_NAME, digestFiles, zoneDateString } from "../eod.js";
import type { App } from "./app.js";
import { barHeight, paintCmdBar, type LiveKeys } from "./cmdbar.js";
import { HEADING, MUTED, RESET, modeBadge } from "./design.js";
import { emptyParts } from "./emptystate.js";
import type { BoardKey } from "./keys.js";
import type { LearningStore } from "./learning.js";
import { Frame, rule, sanitizeText, wrap } from "./paint.js";
import { dockerShArgv, type SshRunner } from "./remote.js";
import { remoteSandboxRoot, resolveLayout } from "./layout.js";
import { wrapRow } from "./viewer.js";

export function digestListArgv(cfg: TuiConfig): string[] {
  // A directory that does not exist yet is an EMPTY digest, not a failed
  // read — the sweep creates it with the first file. One that exists but
  // cannot be listed fails the exec, like a failed ssh, and the fetcher
  // reports both as undefined. So does a root that is not a sandbox root (no
  // `state/`): its missing digest/ says nothing about what the sweep wrote.
  const root = remoteSandboxRoot(cfg);
  const dir = `${root}/${DIGEST_DIR_NAME}`;
  return dockerShArgv(
    cfg,
    `[ -d '${root}/state' ] || exit 3; if [ -e '${dir}' ]; then ls '${dir}'; fi`,
  );
}

export function digestCatArgv(cfg: TuiConfig, file: string): string[] {
  return dockerShArgv(cfg, `cat '${remoteSandboxRoot(cfg)}/${DIGEST_DIR_NAME}/${file}'`);
}

/** Digest file names are `<YYYY-MM-DD>.md`; anything else is ignored. */
export function parseDigestList(stdout: string): string[] {
  return digestFiles(stdout.split("\n").map((l) => l.trim()));
}

/** A markdown heading line, its text captured. */
const DIGEST_HEADING = /^#{1,3} (.*)$/;

/** Light markdown styling: headings accent, bullets kept, everything else raw. */
export function styleDigestLine(line: string): string {
  const heading = DIGEST_HEADING.exec(line);
  return heading ? `${HEADING}${heading[1]}${RESET}` : line;
}

/** One document line as the rows it takes at `width` cells, styled. The tab
 * only scrolls vertically, so a line wider than the body is wrapped onto the
 * rows below it (continuations keep its indent) — a cut at the border would
 * hide its tail where no key reaches it. */
export function digestRows(line: string, width: number): string[] {
  const heading = DIGEST_HEADING.exec(line);
  if (heading) return wrapRow(heading[1]!, width).map((r) => `${HEADING}${r}${RESET}`);
  return wrapRow(line, width);
}

/** A status in the document's place (not listed, could not read, loading,
 * none yet) as the rows it takes at `width` cells, each in its colour. Like
 * the document's own lines it wraps rather than being cut at the border: the
 * cut-off tail of a cause is the part the operator needed. */
function statusRows({ style, text }: { style: string; text: string }, width: number): string[] {
  return wrap(text, width).map((r) => `${style}${r}${RESET}`);
}

/** When the EOD sweep runs (`[eod] time` / `timezone`) — the zone its digest
 * files are named in. */
export interface EodSchedule {
  time: string;
  timezone: string;
}

/** Today's digest date: the calendar day in the sweep's zone, or the UTC day
 * when the schedule was not handed in. */
export function digestToday(now: Date, eod?: EodSchedule): string {
  return eod ? zoneDateString(now, eod.timezone) : now.toISOString().slice(0, 10);
}

export interface DigestFetcher {
  /** The digest files, oldest first — or undefined when the listing FAILED
   * (an empty array is a real answer: nothing written yet). */
  list(): Promise<string[] | undefined>;
  read(file: string): Promise<string | undefined>;
}

export class SshDigestFetcher implements DigestFetcher {
  constructor(
    private readonly cfg: TuiConfig,
    private readonly ssh: SshRunner,
  ) {}

  async list(): Promise<string[] | undefined> {
    await resolveLayout(this.cfg, this.ssh);
    const res = await this.ssh(this.cfg.ssh_host, digestListArgv(this.cfg));
    return res.ok ? parseDigestList(res.stdout) : undefined;
  }

  async read(file: string): Promise<string | undefined> {
    const res = await this.ssh(this.cfg.ssh_host, digestCatArgv(this.cfg, file));
    return res.ok ? res.stdout : undefined;
  }
}

export interface DigestState {
  /** Undefined until listed; stays undefined when the listing failed. */
  files?: string[];
  /** Why `files` is undefined after a load — the read failed, not "none". */
  listError?: string;
  /** Offset back from the newest file: 0 = latest, 1 = one older, … */
  back: number;
  content?: string;
  /** Why `content` is undefined after a read of the current file — the cat
   * failed, which is not "still loading". */
  contentError?: string;
  scroll: number;
  /** The furthest `scroll` the LAST PAINT of the document could use — its
   * rows minus the rows it had. Written by the render (a property of the
   * painted frame), read by the keys, so a press past the last page is not
   * banked into a `scroll` the frame silently clamps (the next ↑ would then
   * move nothing). Undefined until the document has been painted. */
  scrollMax?: number;
}

export function currentDigestFile(st: DigestState): string | undefined {
  const files = st.files ?? [];
  return files[files.length - 1 - st.back];
}

/** What the digest answers to: a page key only when there is a page that way.
 * Without a page list (a refresh still listing, or a listing that failed) there
 * is no page either way, whatever `back` a reader paged to before it. */
export function digestKeys(st: DigestState): LiveKeys {
  const files = st.files;
  if (files === undefined) return { bar: [], inline: [] };
  const bar = [];
  if (st.back < files.length - 1) bar.push({ key: "[", label: "[ older" });
  if (st.back > 0) bar.push({ key: "]", label: "] newer" });
  return { bar, inline: [] };
}

/** The calendar day before a `YYYY-MM-DD` date, or undefined when it is not one. */
function previousDay(day: string): string | undefined {
  const t = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(t)) return undefined;
  return new Date(t - 86_400_000).toISOString().slice(0, 10);
}

export function renderDigestTab(
  st: DigestState,
  dryRun: boolean | undefined,
  today: string,
  cols: number,
  rows: number,
  eod?: EodSchedule,
): Frame {
  const frame = new Frame(cols, rows);
  const file = currentDigestFile(st);
  const date = file?.slice(0, 10);
  const tag = date && date === previousDay(today) ? " (yesterday)" : "";
  const files = st.files;
  const count = files === undefined ? "—" : String(files.length);
  frame.set(
    0,
    rule(cols, "┌", "┐", [
      `${HEADING}quickreview${RESET}`,
      modeBadge(dryRun),
      `digest ${date ?? "—"}${tag}`,
      `${MUTED}${count} days${RESET}`,
    ]),
  );

  const live = digestKeys(st);
  const bodyRows = rows - 2 - barHeight("digest", cols, live.bar); // top bar + command bar + bottom border

  const body: string[] = [];
  const width = cols - 3; // the box's two borders and the leading space
  if (st.listError !== undefined)
    body.push(
      ...statusRows(emptyParts({ kind: "unreadable", why: `${st.listError} · r retries` }), width),
    );
  else if (files === undefined)
    body.push(
      ...statusRows(emptyParts({ kind: "unread", how: "listing digest/ on the VM" }), width),
    );
  else if (!file)
    body.push(
      ...statusRows(
        emptyParts({
          kind: "none",
          what: eod
            ? `the EOD sweep writes digest/<date>.md at ${eod.time} ${eod.timezone}`
            : "the EOD sweep writes digest/<date>.md once a day, at [eod] time",
        }),
        width,
      ),
    );
  else if (st.contentError !== undefined)
    body.push(
      ...statusRows(
        emptyParts({ kind: "unreadable", why: `${st.contentError} · r retries` }),
        width,
      ),
    );
  else if (st.content === undefined)
    body.push(...statusRows({ style: MUTED, text: `loading ${file}…` }, width));
  else {
    for (const line of sanitizeText(st.content).split("\n")) body.push(...digestRows(line, width));
    // Stored and painted offsets agree: a document that now needs fewer rows
    // (a wider frame) is scrolled back to where it is painted. Only the
    // document sets them — a status line in its place (a refresh's re-list)
    // leaves the reader's place alone.
    st.scrollMax = Math.max(0, body.length - bodyRows);
    st.scroll = Math.min(st.scroll, st.scrollMax);
  }

  const from = Math.max(0, Math.min(st.scroll, body.length - bodyRows));
  for (let r = 0; r < bodyRows; r++) {
    frame.boxRow(1 + r, [{ text: ` ${body[from + r] ?? ""}`, width: cols - 2 }]);
  }
  paintCmdBar(frame, "digest", cols, rows, live.bar);
  frame.set(rows - 1, rule(cols, "└", "┘", []));
  return frame;
}

/** Install the digest surface over the shared learning store. */
export function installDigestTab(app: App, store: LearningStore, eod?: EodSchedule): void {
  app.hooks.tabs.digest = {
    keys: () => digestKeys(store.digest),
    screen: (theApp, cols, rows) => {
      store.ensureDigest();
      return renderDigestTab(
        store.digest,
        theApp.view.dryRun,
        digestToday(store.now(), eod),
        cols,
        rows,
        eod,
      );
    },
    key: (theApp, key: BoardKey): boolean => {
      switch (key.kind) {
        // j/k AND the arrows scroll the document — there is nothing on this
        // surface to select.
        case "down":
        case "up": {
          // Bounded by the last paint, so ↓ at the bottom banks nothing.
          const st = store.digest;
          if (key.kind === "down")
            st.scroll = Math.min(st.scroll + 1, st.scrollMax ?? Number.POSITIVE_INFINITY);
          else st.scroll = Math.max(0, st.scroll - 1);
          theApp.repaint();
          return true;
        }
        case "older":
        case "newer":
          if (!store.pageDigest(key.kind === "older" ? 1 : -1)) return false;
          theApp.repaint();
          return true;
        case "refresh":
          store.reloadDigest();
          return true;
        default:
          return false;
      }
    },
  };
}
