// qcr tui — the app loop: terminal setup/teardown, poller wiring, key
// routing, repaint. Screens and logic are pure modules; this file owns the
// side effects. The board, detail and events live here; quick-message and
// the tabs plug in via AppHooks.
//
// ONE LAYOUT (AGENTS.md invariant 10): the tab on the left, the companion
// column on the right, on every frame. Nothing here may take the whole
// terminal, fold the column away or paint without it — see `sidebarWidth`
// and `repaint`, and tests/tui-fixed-layout.test.ts.
import type { WhyPayload } from "../cli.js";
import type { TuiConfig } from "../config.js";
import type { AlertBadge } from "./alerts.js";
import { prOfSession, type MessageOutcome } from "./msg.js";
import {
  boardBarHeight,
  boardKeys,
  overlayInputBox,
  piPaneSize,
  renderBoard,
  type BoardAction,
  type BoardView,
} from "./board.js";
import { barHitKey, NO_LIVE_KEYS, registeredKeys, type LiveKeys } from "./cmdbar.js";
import { decodeInputKey, decodeKey, type BoardKey } from "./keys.js";
import type { Tab } from "./tabs.js";
import { isEmptyBoardFilter, visiblePrs, type BoardFilter } from "./filters.js";
import { formatEvent, moveSelection, reselect, type EventLine } from "./model.js";
import { TripleCtrlC } from "./chord.js";
import { MOUSE_OFF, MOUSE_ON, MouseDecoder, hitTest, type MouseEvent, type Zone } from "./mouse.js";
import {
  ALT_SCREEN_OFF,
  ALT_SCREEN_ON,
  CLEAR,
  Frame,
  accentFrameRect,
  cleanCopiedBlock,
  cloneFrame,
  composeColumn,
  dropLastGrapheme,
  fit,
  sliceDisplay,
  spliceDisplay,
  stripAnsi,
} from "./paint.js";
import { ACCENT, RESET, SELECTION } from "./design.js";
import { ClipboardSink } from "./clipboard.js";
import { PiMirror } from "./pipane.js";
import { TranscriptViewer, paneSurface, surfaceSession, type PaneSurface } from "./viewer.js";
import type { ControlOutcome, ControlRequest } from "./livecontrol.js";
import type { Command } from "../commands.js";
import {
  newViewerInput,
  releaseViewerInput,
  restoreDraft,
  viewerInputKey,
  type ViewerInput,
} from "./viewerinput.js";
import { PANE_ESCAPE, isEndKey, keysToTmux } from "./termmirror.js";
import { Poller } from "./poll.js";
import { parseRoundProgress } from "@quickchatai/pi-quickreview/src/round-progress.js";
import { prUrl } from "./theme.js";
import {
  type CompanionSidebar,
  paintSidebar,
  sidebarHit,
  sidebarResizeHit,
  sidebarWidth,
} from "./sidebar.js";
import {
  eventsArgv,
  progressArgv,
  sendKeysArgv,
  whyArgv,
  type PiTerminalSession,
  type SshRunner,
} from "./remote.js";

export type { Tab } from "./tabs.js";

/**
 * One installed surface (every tab but the board, which the App renders
 * itself). The install functions in memtab / digesttab / ticketstab /
 * deploytab / metricstab / feedbacktab / scantab each build one of these over their own
 * state and register it under `AppHooks.tabs`.
 */
export interface TabHooks {
  /** The tab's frame at the INNER width — the companion column composes
   * beside it; a bare, sidebar-less string is not a type a tab can return. */
  screen: (app: App, cols: number, rows: number) => Frame;
  /** Key handling; true when the tab consumed the key. */
  key: (app: App, key: BoardKey) => boolean;
  /** Mouse click (1-based terminal coords) — rows select, [buttons] fire
   * verbs; true when consumed. */
  click?: (app: App, x: number, y: number) => boolean;
  /**
   * What the tab answers to RIGHT NOW: the bar it paints and the
   * keys it paints beside their objects. The App registers exactly this set —
   * a key outside it reaches the companion column — so a tab that paints a
   * button it will not answer is lying to the operator AND stealing the
   * keystroke. Derived from the tab's state, never a constant.
   */
  keys: (app: App) => LiveKeys;
  /**
   * The companion column has just taken the keyboard from this tab. A
   * confirmation armed on "any other key cancels" is cancelled here: the
   * keys typed next go to pi, and the tab must not wait, armed, for the
   * operator to come back and press its confirm key meaning something else.
   */
  blur?: (app: App) => void;
}

export interface AppHooks {
  /** The seven installed surfaces, by tab. The board is not here: the App owns
   * its render, its keys and its `boardKeys` (src/tui/board.ts). */
  tabs: Partial<Record<Exclude<Tab, "board">, TabHooks>>;
  // There is deliberately NO `attach` hook: the TUI has ONE layout — tab on
  // the left, companion column on the right — and nothing may take the whole
  // terminal (AGENTS.md invariant 10). The board's pi
  // pane and the companion column are the only terminals, both embedded.
  /** Open the quick-message box for the given session. */
  message?: (session: string, app: App) => void;
  /** Deliver a submitted quick-message (inject write + confirmation);
   * resolves with how the delivery ended. */
  sendMessage?: (session: string, text: string, app: App) => void | Promise<MessageOutcome>;
  /** Cancel the PR's running round and re-queue it, via the daemon's
   * `commands/` dir. The board's one write action beyond wakes — see
   * src/tui/unwedge.ts for why it exists and what bounds it. */
  unwedge?: (pr: number, app: App) => void;
  /** Send an operator control (steer, follow-up, abort-round, message) to a
   * PR's host through the operator command channel and resolve with how the
   * daemon answered. The viewer's input line and `msg.ts` ride it
   * (src/tui/livecontrol.ts). */
  liveControl?: (req: ControlRequest, app: App) => Promise<ControlOutcome>;
  /** Forward one command of the companion's tier (every operator verb, root
   * the companion boundary), already validated and authorised, down the same
   * operator route, and resolve with the daemon's answer. */
  operatorCommand?: (command: Command, app: App) => Promise<ControlOutcome>;
  /** The board's `I` — ask the companion to run its setup skill
   * (an inject into its own column, src/tui/setupentry.ts) and focus it. */
  setup?: (app: App) => void;
  /** Open a URL in the user's browser (default: xdg-open, detached). `false`
   * means it did not open it and has said why on the notice line
   * (src/tui/openurl.ts `browserOpenerFor`); callers go through
   * `App.openInBrowser`, which then claims nothing. */
  openUrl?: (url: string) => boolean | void;
  /** First-launch marker (read, write); `index.ts` keeps it at
   * `tuiHelpMarker()`. A throw from either is absorbed by run(). */
  helpSeen?: { get(): boolean; set(): void };
  /** Called after every poll and every events refresh — the ambient
   * feed writer hangs off this (daemon-owned cadence). */
  onPoll?: (app: App) => void;
  /** The companion was asked for while its startup is down — re-run
   * that startup (build/up/rollover/spawn) and focus the column on success. */
  companionEnsure?: (app: App) => Promise<void>;
  /** Start ./scripts/deploy.sh release <version> after the deploy tab has
   * engaged the daemon drain and observed a fresh zero-running-round snapshot,
   * on the VM this app reads (`deployHost(app.cfg)`, the one it drained).
   * Streams output back into the tab; the handle aborts a stuck release. */
  deployRun?: (
    app: App,
    runId: string,
    version: string,
    onData: (chunk: string) => void,
    onExit: (code: number | null) => void,
  ) => { kill(): void };
  /** Stop/start the VM app container, streamed like deployRun (S S or the
   * power button on the deploy tab). */
  powerRun?: (
    app: App,
    action: "stop" | "start",
    onData: (chunk: string) => void,
    onExit: (code: number | null) => void,
  ) => { kill(): void };
  /** Re-establish the VM ssh master on the operator's terminal (key s) —
   * the one native GCP-passphrase prompt. */
  reconnect?: (app: App) => void;
}

/**
 * Decoded verbs the BOARD owns. `handleInput` refuses them off the board —
 * see the comment at the guard.
 *
 * The membership test is "is this key advertised by the board's command bar"
 * (`boardKeys`, src/tui/board.ts), NOT "does it read the selection". Most
 * members happen to read it, but the reason they are here is that they are
 * the board's bar, they are unregistered elsewhere, and the board is where an
 * operator looks for them. Getting that reason wrong is how the next verb
 * ends up in or out by accident — a missing `unwedge` would let `u` from
 * another tab unwedge a PR nobody was looking at.
 */
const BOARD_ONLY_VERBS: ReadonlySet<string> = new Set([
  "attach",
  "enter",
  "message",
  "github",
  "events",
  "unwedge",
]);

/** The frame an UNWIRED tab paints: its notice on the first body row, at the
 * inner width, so the companion column still composes beside it. */
function placeholderFrame(cols: number, rows: number, notice: string): Frame {
  const frame = new Frame(cols, rows);
  frame.set(Math.min(1, Math.max(0, rows - 1)), fit(notice, cols));
  return frame;
}

export class App {
  readonly view: BoardView = {
    health: { kind: "unreachable", sinceS: Number.POSITIVE_INFINITY },
    // UNKNOWN until a heartbeat proves one: a default of `true` would paint a
    // DRY-RUN badge on a live installation.
    dryRun: undefined,
    events: [],
    selected: 0,
    eventsFocus: false,
    eventsScroll: 0,
    help: false,
  };
  tab: Tab = "board";
  readonly hooks: AppHooks;
  /** The companion sidebar — a right-hand column on every tab.
   * Wired by index.ts; absent in bare test harnesses (no column painted). */
  sidebar?: CompanionSidebar;
  readonly poller: Poller;
  /** Live mirror of the pi an operator is inside for the selected PR — its
   * debug round or its takeover (board's lower region). */
  readonly pi: PiMirror;
  /** The same region for a worker-hosted PR: its transcript, read-only. Which
   * of the two a PR gets is `surfaceOf` — status.json's `runtime`, no toggle. */
  readonly viewer: TranscriptViewer;
  /** Raw event rows behind view.events — the ambient feed writes these
   * verbatim, so the companion sees what the daemon logged, not our prose. */
  rawEvents: Array<{ ts: string; kind: string; pr: number | null; payload: string | null }> = [];
  private selectedPr: number | undefined;
  private detailSeq = 0;
  private progressSeq = 0;
  /** An events read is in flight: a poll that finds one lets it answer. */
  private eventsReading = false;
  /** Stale-while-revalidate detail cache: paint the last known payload
   * instantly on selection, refresh over ssh behind it. */
  private readonly detailCache = new Map<number, { payload: WhyPayload; fetched_at: number }>();
  private static readonly DETAIL_TTL_MS = 60_000;
  /** The newest `why` read started per PR (its detailSeq), until it settles.
   * Only that read may write the PR's cache entry — an older one resolving
   * late must not stamp its older payload fresh — and while it is pending a
   * poll does not stack another. Invalidation drops it, so a read begun
   * before the invalidation cannot repopulate the cache either. */
  private readonly detailPending = new Map<number, number>();
  /** When a PR's last `why` read failed: a poll does not retry it sooner than
   * DETAIL_RETRY_MS (the read reaches GitHub; a 3s retry loop against a rate
   * limit is the wrong answer). Selection and `r` are not held by it. */
  private readonly detailFailedAt = new Map<number, number>();
  private static readonly DETAIL_RETRY_MS = 15_000;
  private quitResolve: (() => void) | undefined;
  private suspended = false;
  private readonly onData = (buf: Buffer): void => this.handleInput(buf);
  private readonly onResize = (): void => this.repaint();

  constructor(
    readonly cfg: TuiConfig,
    readonly ssh: SshRunner,
    private readonly out: NodeJS.WriteStream = process.stdout,
    private readonly input: NodeJS.ReadStream = process.stdin,
    hooks: Partial<AppHooks> = {},
    private readonly now: () => Date = () => new Date(),
  ) {
    this.hooks = { ...hooks, tabs: hooks.tabs ?? {} };
    this.poller = new Poller(cfg, ssh, () => this.onPoll(), now);
    this.pi = new PiMirror(
      cfg,
      ssh,
      () => {
        this.syncPiPane();
        // The session we were typing into went away — say so and hand the
        // keyboard back rather than swallowing keystrokes into nothing.
        const gone = this.view.pi?.session;
        if (this.view.piFocus && this.view.pi?.missing && gone !== undefined)
          this.blurPiPane(`pi session ${gone} is gone — keyboard back on the board`);
        this.repaint();
      },
      300,
      (pr) => this.sessionFor(pr),
    );
    this.viewer = new TranscriptViewer(cfg, ssh, () => {
      this.syncPiPane();
      this.repaint();
    });
  }

  // ---- which surface the PR pane is -----------------------------------------

  /** What the pane shows for `pr`, from the PR's `runtime` in status.json — a
   * pi terminal (`debug`, `takeover`) or, for every other runtime, the
   * transcript viewer. */
  private surfaceOf(pr: number): PaneSurface {
    return paneSurface(this.view.snapshot?.prs.find((p) => p.number === pr)?.runtime, pr);
  }

  /** The pi terminal a pane types into and captures; undefined for the viewer
   * (the bot runs no `pr-<n>` tmux session). */
  private sessionFor(pr: number): PiTerminalSession | undefined {
    return surfaceSession(this.surfaceOf(pr));
  }

  /** The PR's `runtime` in status.json, as the daemon last reported it. */
  runtimeOf(pr: number): string | undefined {
    return this.view.snapshot?.prs.find((p) => p.number === pr)?.runtime;
  }

  /** A round (or an answer) is running for the PR: the viewer's ⏎ steers it. */
  private roundRunning(pr: number): boolean {
    return this.runningRound(pr) !== undefined;
  }

  /** What is running for the PR, as a token that changes when another round
   * or answer starts — an abort confirmed for one must never reach the next.
   * Undefined: nothing runs. An answer carries no round: its token is the
   * command it serves (status.json `current_answer`), or the runtime alone
   * from an older daemon that does not name it. */
  private runningRound(pr: number): string | undefined {
    const row = this.view.snapshot?.prs.find((p) => p.number === pr);
    if (row?.runtime === "answer")
      return row.current_answer ? `answer:${row.current_answer.command_id}` : "answer";
    if (row?.runtime !== "worker") return undefined;
    const round = row.current_round;
    return round ? `${row.runtime}:r${round.round_no}@${round.started_at}` : row.runtime;
  }

  /** The viewer's input line per PR: a draft survives moving to another PR. */
  private readonly viewerInputs = new Map<number, ViewerInput>();

  private viewerInputOf(pr: number): ViewerInput {
    return this.viewerInputs.get(pr) ?? newViewerInput();
  }

  private viewerOn(pr: number | undefined): pr is number {
    return pr !== undefined && this.surfaceOf(pr).kind === "viewer";
  }

  /** Read the PR pane's source now: the transcript logs or the tmux capture.
   * An offered row has neither: nothing is read for it. */
  private refreshPane(pr: number | undefined): Promise<void> {
    if (pr === undefined || this.isOffered(pr)) return Promise.resolve();
    return this.viewerOn(pr) ? this.viewer.refresh(pr) : this.pi.refresh(pr);
  }

  /** Selection moved: read the PR pane's source behind a debounce. */
  private selectPane(pr: number | undefined): void {
    if (this.viewerOn(pr)) this.viewer.select(pr);
    else this.pi.select(pr);
  }

  private paneOffset(pr: number): number {
    return this.viewerOn(pr) ? this.viewer.offsetFor(pr) : this.pi.offsetFor(pr);
  }

  private setPaneOffset(pr: number, n: number): void {
    if (this.viewerOn(pr)) this.viewer.setOffset(pr, n);
    else this.pi.setOffset(pr, n);
  }

  // ---- the pi pane as an embedded terminal --------------------------------

  /** The session the pane types into while focused (locked at focus time). */
  private piFocusPr: number | undefined;
  /** Whether that pane was the viewer when it took the keyboard: a PR whose
   * runtime flips surface under the operator's hands gets the keyboard back. */
  private piFocusViewer = false;
  /** The pi terminal the pane mirrored when it took the keyboard (undefined
   * for the viewer). Keys are typed into THAT session: a PR whose debug round
   * became a takeover, or the reverse, has a different pi behind the same
   * pane, and keys typed at one never reach the other. */
  private piFocusSession: PiTerminalSession | undefined;
  /** While focused the capture runs far faster than the poll tick, so typing
   * echoes back at something close to terminal speed. */
  private piTimer: NodeJS.Timeout | undefined;
  private static readonly PI_FOCUS_POLL_MS = 400;

  /** Hand the keyboard to the pi pane (click, or a wheel-driven focus). */
  focusPiPane(): void {
    const pr = this.panePr();
    if (pr === undefined) return;
    if (this.view.piFocus && this.piFocusPr === pr) return;
    this.piFocusPr = pr;
    this.piFocusViewer = this.viewerOn(pr);
    this.piFocusSession = this.sessionFor(pr);
    this.view.piFocus = true;
    this.sidebar?.blur(); // one keyboard owner at a time
    this.syncPiPane();
    void this.refreshPane(pr);
    if (!this.piTimer) {
      const t = setInterval(() => {
        if (this.suspended || this.tab !== "board" || !this.view.piFocus) return;
        void this.refreshPane(this.piFocusPr);
      }, App.PI_FOCUS_POLL_MS);
      t.unref?.();
      this.piTimer = t;
    }
    this.repaint();
  }

  /** Ctrl-q, a click outside the pane, or a dead session: back to the list. */
  blurPiPane(notice?: string): void {
    if (this.piTimer) clearInterval(this.piTimer);
    this.piTimer = undefined;
    if (!this.view.piFocus) return;
    // A pending abort prompt was asked of this keyboard: it goes with it.
    const held = this.piFocusPr;
    const line = held !== undefined ? this.viewerInputs.get(held) : undefined;
    if (held !== undefined && line) this.viewerInputs.set(held, releaseViewerInput(line));
    this.view.piFocus = false;
    this.piFocusPr = undefined;
    this.piFocusSession = undefined;
    this.syncPiPane();
    if (notice !== undefined) this.view.noticeLine = notice;
    this.selectPane(this.selectedPr); // follow resumes where the list is
  }

  /** True while the pane owns the keyboard (tests + hot-reload read this). */
  piFocused(): boolean {
    return this.view.piFocus === true;
  }

  /** Forward one raw stdin chunk into the focused session, then re-capture so
   * the echo lands immediately instead of on the next tick. Typing also snaps
   * the pane back to the live tail — you cannot type into history. */
  private sendKeysToPane(buf: Buffer): void {
    const pr = this.piFocusPr;
    if (pr === undefined) return;
    const groups = keysToTmux(buf);
    if (groups.length === 0) return;
    // The terminal these keys were typed at, fixed now, not when their turn in
    // the queue comes: by then the PR's runtime may name another pi.
    const typedInto = this.piFocusSession;
    if (this.paneOffset(pr) !== 0) {
      this.setPaneOffset(pr, 0);
      this.syncPiPane();
      this.repaint();
    }
    // One queue for every keystroke into a pane: each chunk is its own ssh
    // round trip, and unqueued a slow "a" lets the Enter typed after it reach
    // tmux first and submit pi's input without it. For the same reason a
    // chunk that did not arrive drops everything queued behind it — an Enter
    // must never submit input with a hole in it — and says so; the next
    // keystroke typed once the queue has drained starts afresh.
    if (this.paneSendsQueued === 0) this.paneSendDropped = false;
    this.paneSendsQueued++;
    this.paneSendTail = this.paneSendTail
      .then(async () => {
        for (const parts of groups) {
          if (this.paneSendDropped) return;
          // Only the pi terminal the keys were typed at takes them. A PR whose
          // debug round or takeover ended under the operator's hands has none,
          // and one whose debug round became a takeover (or the reverse) has
          // a different pi behind the same pane: drop, and say so.
          const session = this.sessionFor(pr);
          if (session === undefined || typedInto === undefined) {
            this.paneSendDropped = true;
            this.notice(`✖ #${pr}: no pi terminal any more — input dropped`);
            return;
          }
          if (session !== typedInto) {
            this.paneSendDropped = true;
            this.notice(`✖ #${pr}: ${typedInto} is now ${session} — input typed at it dropped`);
            return;
          }
          const res = await this.ssh(this.cfg.ssh_host, sendKeysArgv(this.cfg, session, parts), {
            timeoutMs: 5_000,
          });
          if (!res.ok) {
            this.paneSendDropped = true;
            this.notice(
              `✖ ${session}: keys not delivered (${res.stderr.trim() || `exit ${res.code}`}) — input after them dropped`,
            );
            return;
          }
        }
      })
      .catch((err: unknown) => {
        this.paneSendDropped = true;
        this.notice(
          `✖ #${pr}: keys not delivered (${err instanceof Error ? err.message : String(err)}) — input after them dropped`,
        );
      })
      .finally(() => {
        this.paneSendsQueued--;
        void this.pi.refresh(pr);
      });
  }
  private paneSendTail: Promise<void> = Promise.resolve();
  /** Sends queued and not yet finished. */
  private paneSendsQueued = 0;
  /** A send in the current queue failed: the rest of it is not sent. */
  private paneSendDropped = false;

  /** Wheel over the pane: move its scrollback window, re-capture with history.
   * Wheeling back to the bottom returns it to the live tail. */
  private scrollPiPane(notches: number): void {
    const pr = this.panePr();
    if (pr === undefined) return;
    if (this.viewerOn(pr)) this.viewer.scroll(pr, notches);
    else this.pi.scroll(pr, notches);
    this.syncPiPane();
    this.repaint();
    void this.refreshPane(pr);
  }

  /** The PR whose session the pane is showing. While the pane has the keyboard
   * this is LOCKED — a poll that reorders the list must never redirect the
   * operator's typing to another PR's session. */
  private panePr(): number | undefined {
    return this.view.piFocus ? this.piFocusPr : this.selectedPr;
  }

  /** Point the board's pane at whatever it should be showing right now (cache
   * first, so switching back paints instantly). */
  private syncPiPane(): void {
    const pr = this.panePr();
    this.view.piPr = pr;
    this.view.pi = this.viewerOn(pr) ? this.viewer.view(pr) : this.pi.view(pr);
    // The input line exists on the viewer's pane only: a pi terminal gets
    // none (the PR-pane rule).
    this.view.viewerInput = this.viewerOn(pr)
      ? {
          ...this.viewerInputOf(pr),
          pr,
          running: this.roundRunning(pr),
          focused: this.view.piFocus === true && this.piFocusPr === pr,
        }
      : undefined;
  }

  /** Selection moved: paint the cached mirror at once, capture behind it.
   * A focused pane ignores this — follow is locked until Ctrl-q. */
  private followSelection(): void {
    this.syncPiPane();
    if (this.view.piFocus) return;
    this.selectPane(this.selectedPr);
  }

  // ---- lifecycle ---------------------------------------------------------

  async run(initialSelection?: number): Promise<void> {
    if (initialSelection !== undefined) this.selectedPr = initialSelection;
    // From here the TUI owns the screen, and this is the FIRST thing that
    // happens: nothing external — no docker call, no network call, no
    // filesystem walk — runs before this paint.
    //
    // The first frame is already the final layout: the column's width is a
    // function of the terminal alone (`sidebarWidth`), the sidebar is wired
    // before this call, and the container merely fills a column that is
    // already the right size. Everything slow streams in behind
    // this frame and reports into that column (src/tui/startup.ts).
    this.started = true;
    this.out.write(ALT_SCREEN_ON + CLEAR + MOUSE_ON);
    if (this.input.isTTY) this.input.setRawMode(true);
    this.input.resume();
    this.input.on("data", this.onData);
    this.out.on("resize", this.onResize);
    // The first-launch key map is a convenience, and its marker is a file:
    // one that cannot be read shows the map, one that cannot be written shows
    // it again next launch — neither is ever a TUI that does not open.
    const helpSeen = this.hooks.helpSeen;
    let seen = true;
    try {
      seen = helpSeen?.get() ?? true;
    } catch {
      seen = false;
    }
    if (!seen) {
      this.view.help = true;
      try {
        helpSeen?.set();
      } catch {
        /* unwritable marker: the key map shows again next launch */
      }
    }
    this.repaint();
    // Work that had to wait for the first frame, now that it is written.
    for (const fn of this.firstFrameQueue.splice(0)) {
      try {
        fn();
      } catch {
        /* a deferred start reports itself; it never breaks the TUI's start */
      }
    }
    this.poller.start();
    await new Promise<void>((resolve) => (this.quitResolve = resolve));
    this.teardown();
  }

  private readonly firstFrameQueue: Array<() => void> = [];

  /** Run `fn` right after run() paints the first frame — at once when that
   * has happened. For work wired in phase 0 that is external (a command, a
   * spawn, a remote read) or writes a notice: nothing of the kind may precede
   * the first frame (AGENTS.md invariant 9; tests/tui-startup.test.ts). */
  whenPainted(fn: () => void): void {
    if (this.started) fn();
    else this.firstFrameQueue.push(fn);
  }

  /** Set once teardown has restored the terminal. From then on nothing may
   * write to the output stream: an async load that resolves after quit
   * (memory/proposals fetches take seconds over ssh) would otherwise paint
   * a full TUI frame onto the user's restored NORMAL screen — a ghost board
   * that looks like the TUI is still running. */
  private stopped = false;

  private teardown(): void {
    this.stopped = true;
    this.poller.stop();
    this.pi.stop();
    this.viewer.stop();
    this.sidebar?.stop();
    if (this.piTimer) clearInterval(this.piTimer);
    this.piTimer = undefined;
    this.input.off("data", this.onData);
    this.out.off("resize", this.onResize);
    if (this.input.isTTY) this.input.setRawMode(false);
    this.input.pause();
    // MOUSE_OFF, leave the alt screen, THEN clear. The clear lands
    // on the normal screen and is what makes the exit look clean rather than
    // dropping the operator back onto whatever the alt screen was hiding; it
    // also wipes any half-line a crash left behind. Order matters: clearing
    // before ALT_SCREEN_OFF would clear the screen we are about to discard.
    this.out.write(MOUSE_OFF + ALT_SCREEN_OFF + CLEAR);
  }

  quit(): void {
    this.quitResolve?.();
  }

  /** The terminal has been restored and nothing may write to it again. Public
   * so the orchestrator's real-terminal escape hatch can check it: re-entering
   * the alt screen after teardown leaves the operator staring at a blank
   * alternate screen with no TUI behind it — the trap this file exists to
   * avoid, arrived at from the other end. */
  isStopped(): boolean {
    return this.stopped;
  }

  /** Ctrl-C taps, for the two-tap exit (distinct from the three-tap kill). */
  private ctrlCTaps: number[] = [];
  private static readonly CTRL_C_EXIT_WINDOW_MS = 2_000;

  /**
   * Every route to "I want out", in one place.
   *
   * `q` asks first — quitting is cheap to redo but the confirmation is what
   * stops a stray keystroke from dropping a board you were reading. Ctrl-C
   * confirms by REPETITION instead: the second tap inside the window is the
   * answer, so the reflex still works without a prompt in the way.
   */
  requestQuit(via: "key" | "ctrl-c"): void {
    if (via === "ctrl-c") {
      const t = this.now().getTime();
      this.ctrlCTaps = [...this.ctrlCTaps.filter((x) => t - x <= App.CTRL_C_EXIT_WINDOW_MS), t];
      if (this.ctrlCTaps.length >= 2) {
        this.quit();
        return;
      }
      this.notice("press Ctrl-C again to exit");
      this.repaint();
      return;
    }
    this.view.confirmQuit = true;
    this.repaint();
  }

  /** A key while the quit prompt is up. Returns true when it consumed it. */
  private handleConfirmQuit(buf: Buffer): boolean {
    if (!this.view.confirmQuit) return false;
    const raw = buf.toString("utf8");
    // Only an explicit yes leaves. Anything else — including a second `q`,
    // which is what a repeated keystroke looks like — cancels, because the
    // prompt exists to catch exactly that.
    if (raw === "y" || raw === "Y" || raw === "\r" || raw === "\n") {
      this.view.confirmQuit = false;
      this.quit();
      return true;
    }
    this.view.confirmQuit = false;
    this.repaint();
    return true;
  }

  /** Injectable so tests never kill the runner. */
  exiter: (code: number) => void = (code) => process.exit(code);

  /** Triple-Ctrl-C hard kill: restore the terminal no matter what, then die.
   * A hung ssh/pty must never trap the user in the alt screen — closing the
   * terminal window cannot stay the only way out. */
  die(): void {
    try {
      this.suspended = false; // teardown must run even while the terminal is lent out
      this.teardown();
    } catch {
      /* a half-restored terminal still beats a trapped one */
    }
    this.exiter(130);
  }

  /** Lend the terminal out: stop painting, swallow board keys, drop our mouse
   * reporting. The ONE remaining borrower is `s` (index.ts `onRealTerminal`):
   * the GCP key-passphrase prompt has to run on the real terminal, outside the
   * alt screen. It is not a TUI surface and paints no layout of its own; the
   * board comes back exactly as it was the moment ssh returns. */
  suspend(): void {
    this.suspended = true;
    this.input.off("data", this.onData);
    this.out.write(MOUSE_OFF);
  }

  resume(): void {
    if (this.stopped) return; // a borrower returning after quit must not repaint
    this.suspended = false;
    this.input.on("data", this.onData);
    this.out.write(CLEAR + MOUSE_ON);
    void this.refreshDetail();
    void this.refreshProgress();
    void this.refreshPane(this.panePr()); // the pane caught up while attached
    this.repaint();
  }

  /** True while something other than the board owns the terminal or holds
   * unsaved user input. Used to REFUSE a remote-driven action (index.ts), so
   * it never fights the operator for the keyboard. The hot reload deliberately
   * does NOT consult it — every build reloads (see reload.ts).
   *
   * A modal counts — the help overlay (the key map) and the quit prompt: each
   * owns the NEXT keystroke as its answer, so an action's synthesized key
   * would only dismiss help or answer the prompt, and the action would read
   * as done when nothing happened. */
  isBusy(): boolean {
    return (
      this.suspended ||
      this.view.inputBox !== undefined ||
      this.view.help ||
      this.view.confirmQuit === true ||
      this.view.piFocus === true ||
      this.sidebar?.focused === true
    );
  }

  /** The PR the board is pointing at (survives a hot-reload). */
  currentPr(): number | undefined {
    return this.selectedPr;
  }

  // ---- data --------------------------------------------------------------

  private onPoll(): void {
    // A tick already in flight when the operator quits resolves AFTER
    // teardown, and this method kicks off four more remote reads. They would
    // spawn ssh against a TUI that no longer exists — the same family as the
    // `stopped` guard on `repaint` (an async load resolving after quit must
    // not touch the restored terminal), one level earlier: it must not start
    // new work either.
    if (this.stopped) return;
    const snap = this.poller.state.snapshot;
    if (snap) {
      // Invalidate cached details the snapshot proves stale (state/head moved).
      for (const pr of snap.prs) {
        const c = this.detailCache.get(pr.number);
        if (c && (c.payload.head_sha !== pr.head_sha || c.payload.state !== pr.state))
          this.invalidateDetail(pr.number);
      }
      this.view.snapshot = snap;
      this.view.dryRun = snap.dry_run;
      const sorted = visiblePrs(this.view);
      this.view.selected = reselect(sorted, this.selectedPr, this.view.selected);
      // A selected PR that closed moves the selection to the next row: what
      // belonged to it goes, as on every other route the selection moves by.
      this.pointAt(sorted[this.view.selected]?.number);
    }
    this.view.health = this.poller.health();
    void this.refreshEvents();
    if (this.detailWanted()) void this.refreshDetail();
    // Live progress is a cheap host-volume read, separate from `why` because
    // refreshing the enriched detail would call GitHub on every poll.
    if (this.tab === "board" && !this.suspended) void this.refreshProgress();
    // A PR whose runtime flipped the pane's surface under a focused keyboard
    // (a worker round ended, a debug round began) hands it back: the same
    // keys would now mean something else. So does one whose pi terminal is
    // another session now (a debug round became a takeover, or the reverse):
    // the keys would reach a pi the operator was not typing at.
    if (
      this.view.piFocus &&
      this.piFocusPr !== undefined &&
      (this.viewerOn(this.piFocusPr) !== this.piFocusViewer ||
        this.sessionFor(this.piFocusPr) !== this.piFocusSession)
    )
      this.blurPiPane(
        `#${this.piFocusPr}'s pane changed what it shows — keyboard back on the board`,
      );
    // The pane only costs an ssh while the board is the visible tab.
    this.syncPiPane();
    if (this.tab === "board" && !this.suspended) void this.refreshPane(this.panePr());
    try {
      this.hooks.onPoll?.(this);
    } catch {
      /* a throwing wrapper must never kill the poll loop */
    }
    this.repaint();
  }

  private async refreshEvents(): Promise<void> {
    // One read at a time. Starting one every tick and keeping only the newest
    // answer discarded EVERY answer while a read took longer than a tick, and
    // the strip never moved; with one in flight there is no newer read for an
    // older answer to overwrite either.
    if (this.eventsReading) return;
    this.eventsReading = true;
    let res: Awaited<ReturnType<SshRunner>>;
    try {
      res = await this.ssh(this.cfg.ssh_host, eventsArgv(this.cfg, 50));
    } finally {
      this.eventsReading = false;
    }
    if (this.stopped || !res.ok) return;
    try {
      const parsed = JSON.parse(res.stdout) as {
        events: Array<{ ts: string; kind: string; pr: number | null; payload: string | null }>;
      };
      this.rawEvents = parsed.events;
      const lines = parsed.events.map(formatEvent).reverse(); // newest first
      this.view.events = this.mergeNotices(lines);
      try {
        this.hooks.onPoll?.(this); // feed the companion the fresh tail too
      } catch {
        /* a throwing wrapper must never kill the poll loop */
      }
      this.repaint();
    } catch {
      /* keep the previous sidebar on parse failure */
    }
  }

  /** Override point to splice extra rows (e.g. quick-message pending/delivered)
   * into the events strip; the base passes lines through. */
  protected mergeNotices(lines: EventLine[]): EventLine[] {
    return lines;
  }

  /** A poll refreshes the detail when the selection moved, or when the
   * selected PR's cache entry is gone (invalidated) or past its TTL and no
   * read for it is already in flight — a PR that stays selected must follow
   * its new rounds without the operator moving away or pressing `r`. */
  private detailWanted(): boolean {
    const pr = this.selectedPr;
    if (pr === undefined) return false;
    // A read already in flight for it answers the question — stacking another
    // each tick would bump detailSeq and starve a read slower than the poll.
    if (this.detailPending.has(pr)) return false;
    const failed = this.detailFailedAt.get(pr);
    if (failed !== undefined && Date.now() - failed < App.DETAIL_RETRY_MS) return false;
    if (this.view.detail?.pr !== pr) return true;
    const c = this.detailCache.get(pr);
    return !c || Date.now() - c.fetched_at >= App.DETAIL_TTL_MS;
  }

  /** Read the selected PR's detail. Served from cache at once; the fetch is
   * skipped while the cache is fresh, unless `force` (the operator's `r`).
   * An offered row has no detail to read — `why` would reach GitHub for a
   * pane that shows the PR list's own fields. */
  async refreshDetail(opts: { force?: boolean } = {}): Promise<void> {
    const pr = this.selectedPr;
    if (pr === undefined || this.isOffered(pr)) return;
    const cached = this.detailCache.get(pr);
    const now = Date.now();
    if (cached) {
      this.view.detail = cached.payload;
      this.repaint();
      if (!opts.force && now - cached.fetched_at < App.DETAIL_TTL_MS) return;
    }
    const seq = ++this.detailSeq;
    this.detailPending.set(pr, seq);
    const res = await this.ssh(this.cfg.ssh_host, whyArgv(this.cfg, pr));
    // Superseded (a newer read for this PR started) or invalidated meanwhile:
    // this payload may be older than what the cache should hold.
    const newest = this.detailPending.get(pr) === seq;
    if (newest) this.detailPending.delete(pr);
    if (!res.ok) {
      if (newest) this.detailFailedAt.set(pr, Date.now());
      return;
    }
    try {
      const payload = JSON.parse(res.stdout) as WhyPayload;
      if (newest) this.detailFailedAt.delete(pr);
      if (newest && payload.pr === pr)
        this.detailCache.set(payload.pr, { payload, fetched_at: Date.now() });
      if (seq !== this.detailSeq || payload.pr !== this.selectedPr) return;
      this.view.detail = payload;
      this.repaint();
    } catch {
      if (newest) this.detailFailedAt.set(pr, Date.now());
      /* stale/garbled detail keeps the loading line */
    }
  }

  private async refreshProgress(): Promise<void> {
    const pr = this.selectedPr;
    // An offered row has no round to report on.
    if (pr === undefined || this.isOffered(pr)) return;
    const seq = ++this.progressSeq;
    const res = await this.ssh(this.cfg.ssh_host, progressArgv(this.cfg, pr), { timeoutMs: 3_000 });
    if (seq !== this.progressSeq || pr !== this.selectedPr) return;
    if (!res.ok) {
      // Keep a same-PR snapshot: its age becomes the visible SILENT signal.
      // A different PR must never inherit it while its own read is pending.
      if (this.view.progress?.pr !== pr) this.view.progress = undefined;
      this.repaint();
      return;
    }
    const parsed = parseRoundProgress(res.stdout);
    this.view.progress = parsed?.pr === pr ? parsed : undefined;
    this.repaint();
  }

  /** Drop a PR's cached detail (a new verdict/round event makes it stale). */
  invalidateDetail(pr: number): void {
    this.detailCache.delete(pr);
    this.detailPending.delete(pr);
  }

  // ---- input -------------------------------------------------------------

  /**
   * Point the board at `pr` (the companion's `select_pr` action, a row click
   * and the events overlay land here). Once the board has loaded, a PR it does not list
   * (closed, or outside the filter) is refused with a notice and the
   * selection stays where it is — the highlighted row, the detail and the
   * mirrored session never point at different PRs. Before the first snapshot
   * the request is kept (a `qcr tui <pr>` deep link), and the first poll
   * settles it. False when refused.
   */
  selectPr(pr: number): boolean {
    const sorted = visiblePrs(this.view);
    if (this.view.snapshot !== undefined && !sorted.some((p) => p.number === pr)) {
      this.notice(`#${pr} is not on the board (closed, or outside the filter)`);
      return false;
    }
    this.view.selected = reselect(sorted, pr, this.view.selected);
    this.selectionMoved(pr);
    return true;
  }

  /** Point the selection at `pr`, dropping what belonged to the PR it leaves.
   * Every route that moves the selection runs this — a key, the mouse, a
   * filter, the companion, and a poll that finds the selected PR gone. */
  private pointAt(pr: number | undefined): void {
    if (pr !== this.selectedPr) {
      this.msgDraft = undefined; // a cancelled draft belongs to the PR it was typed for
      this.view.detailScroll = 0; // another PR's detail starts at its top
    }
    this.selectedPr = pr;
    // Another PR's progress is never shown, not even while this one's read is pending.
    if (this.view.progress?.pr !== pr) this.view.progress = undefined;
  }

  /** The selection now points at `pr`: everything that shows the selected PR
   * follows it — the progress panel (another PR's is never shown), the
   * detail, and the mirrored session. */
  private selectionMoved(pr: number | undefined): void {
    this.pointAt(pr);
    // An offered row (not tracked yet) has no detail, round or session to
    // read: its pane is the PR list's own fields and the way to review it.
    if (pr !== undefined && this.offeredSelected()) {
      this.syncPiPane();
      if (!this.view.piFocus) this.selectPane(undefined);
      return;
    }
    void this.refreshDetail();
    void this.refreshProgress();
    this.followSelection();
  }

  /** The wheel over the board's detail column while the detail is longer than
   * the column: read on through it, three lines a notch. False when the
   * pointer is elsewhere or the detail fits (the wheel then keeps its board
   * meaning). The geometry is the last painted frame's. */
  private scrollDetail(x: number, y: number, delta: number): boolean {
    const meta = this.lastFrame?.meta;
    const listW = meta?.["listW"];
    const bodyRows = meta?.["bodyRows"];
    const max = meta?.["detailMax"] ?? 0;
    if (listW === undefined || bodyRows === undefined || max <= 0) return false;
    if (x < listW + 3 || y < 2 || y > bodyRows + 1) return false;
    this.view.detailScroll = Math.min(Math.max(0, (this.view.detailScroll ?? 0) + delta * 3), max);
    return true;
  }

  /** Move the events overlay's scroll, clamped to its lines. */
  private scrollEvents(delta: number): void {
    this.view.eventsScroll = moveSelection(this.view.eventsScroll, delta, this.view.events.length);
  }

  /** Narrow (or, with null, clear) the board. The selection stays on the
   * same PR while it is still listed; otherwise it lands on the nearest row
   * of the new list — and the row, the detail and the mirrored session move
   * together, so the next key addresses the highlighted PR. */
  setBoardFilter(filter: BoardFilter | null): void {
    this.view.boardFilter = filter;
    const sorted = visiblePrs(this.view);
    this.view.selected = reselect(sorted, this.selectedPr, this.view.selected);
    const pr = sorted[this.view.selected]?.number;
    if (pr === this.selectedPr) return;
    this.selectionMoved(pr);
  }

  selectedSession(): string | undefined {
    const pr = this.selectedPrNumber();
    return pr === undefined ? undefined : `pr-${pr}`;
  }

  notice(text: string): void {
    this.view.noticeLine = text;
    // Before the TUI owns the screen, a notice is startup progress and prints
    // as a plain line — the companion can take minutes to build, and silence
    // there looks like a hang, and painting a frame this early would flash.
    // The alt screen hides these the
    // moment run() begins, so they never linger.
    if (!this.started) {
      this.out.write(`${text}\n`);
      return;
    }
    this.repaint();
  }

  /** The session the open input box targets; draft survives Esc. */
  private msgSession: string | undefined;
  /** The cancelled message and the session it was typed for: Esc keeps it,
   * and only that session's box gets it back. */
  private msgDraft: { session: string; text: string } | undefined;
  /** When set, the input box belongs to a tab prompt (memory edits,
   * proposal-reject reasons) — submit goes here, not to sendMessage. */
  private inputSubmit: ((text: string) => void) | undefined;

  openMessageBox(session: string): void {
    this.msgSession = session;
    this.inputSubmit = undefined;
    const pr = prOfSession(session);
    this.view.inputBox = {
      target: pr ? `#${pr} (a message to its session)` : session,
      text: this.msgDraft?.session === session ? this.msgDraft.text : "",
    };
    this.repaint();
  }

  /** A quick-message that definitively did not land (refused, failed, no
   * sender) is the session's draft again, as the viewer's input line gives
   * its own back: into the box if it is open for that session and empty, or
   * kept for the box's next opening. Never over a draft typed or kept since,
   * and never once the board has moved off the PR — navigation drops a
   * draft, and the text belonged to the PR it was typed for. */
  private giveBackMessage(session: string, text: string): void {
    const box = this.view.inputBox;
    if (box && !this.inputSubmit && this.msgSession === session) {
      if (box.text === "") box.text = text;
    } else if (this.msgDraft === undefined && this.selectedSession() === session) {
      this.msgDraft = { session, text };
    } else return;
    this.repaint();
  }

  /** Generic one-line input over the same box UI. Esc cancels (no draft). */
  promptInput(target: string, initial: string, onSubmit: (text: string) => void): void {
    this.inputSubmit = onSubmit;
    this.view.inputBox = { target, text: initial };
    this.repaint();
  }

  private handleMessageBoxKey(buf: Buffer): void {
    const box = this.view.inputBox!;
    const key = decodeInputKey(buf);
    switch (key.kind) {
      case "char":
        box.text += key.ch;
        break;
      case "backspace":
        // One character as the operator sees it, as the viewer's input line
        // does: a grapheme cluster — never half a surrogate pair, a lone
        // skin-tone modifier or half a flag.
        box.text = dropLastGrapheme(box.text);
        break;
      case "alt-enter":
        box.text += "\n";
        break;
      case "escape":
        if (this.inputSubmit)
          this.inputSubmit = undefined; // tab prompts keep no draft
        else if (this.msgSession !== undefined)
          this.msgDraft = { session: this.msgSession, text: box.text }; // preserved until board navigation
        this.view.inputBox = undefined;
        break;
      case "enter": {
        const text = box.text.trim();
        const submit = this.inputSubmit;
        const session = this.msgSession;
        this.view.inputBox = undefined;
        this.inputSubmit = undefined;
        if (submit) {
          if (text.length > 0) submit(text);
          break;
        }
        this.msgDraft = undefined;
        if (text.length > 0 && session) {
          // ⏎ emptied the box at once; a message that definitively did not
          // land comes back to retry. One that may have landed (queued,
          // unconfirmed) does not: a retry could deliver it twice.
          if (this.hooks.sendMessage)
            void Promise.resolve(this.hooks.sendMessage(session, text, this)).then(
              (outcome) => {
                if (outcome?.state === "undelivered") this.giveBackMessage(session, text);
              },
              () => {},
            );
          else {
            this.notice(`✖ msg ${session} undelivered (sender not wired)`);
            this.giveBackMessage(session, text);
          }
        }
        break;
      }
      case "quit":
        this.requestQuit(buf.toString("utf8") === "\x03" ? "ctrl-c" : "key");
        return;
      default:
        return;
    }
    this.repaint();
  }

  private openGithub(pr?: number): void {
    const n = pr ?? this.selectedPrNumber();
    if (n === undefined || !this.view.repo) return;
    this.openInBrowser(prUrl(this.view.repo, n), `opened #${n} on GitHub`);
  }

  /** Hand `url` to the operator's browser and say `opened` — unless the
   * opener did not open it, in which case its own word on why stands. */
  openInBrowser(url: string, opened = `opened ${url}`): void {
    if (this.hooks.openUrl?.(url) === false) return;
    this.notice(opened);
  }

  /** The selected row's PR number. Public because `selectedSession()` is the
   * session-name view of the same thing and callers want either. */
  selectedPrNumber(): number | undefined {
    const sorted = visiblePrs(this.view);
    return sorted[this.view.selected]?.number;
  }

  /** Is the selected row an offered one (open on GitHub, not tracked yet)? */
  private offeredSelected(): boolean {
    return visiblePrs(this.view)[this.view.selected]?.offered === true;
  }

  /** Is `pr` an offered row? It has no detail, round or session to read, so
   * the reads that follow the selection (the poll's, `r`'s, a resume's) skip
   * it, as selecting it does. */
  private isOffered(pr: number): boolean {
    return visiblePrs(this.view).some((p) => p.number === pr && p.offered === true);
  }

  /** A PR verb on an offered row: there is no session or round to act on. */
  private refuseOffered(): boolean {
    if (!this.offeredSelected()) return false;
    this.notice(`#${this.selectedPrNumber()} is not reviewed yet — R reviews it now`);
    return true;
  }

  /** `R`: ask the daemon to review the selected PR now — the operator's
   * `review-now` command over the sealed channel, the same as
   * `qcr review-now <n>`. Any open PR of the repo, tracked or not. */
  private reviewNow(): void {
    const pr = this.selectedPrNumber();
    if (pr === undefined) {
      this.notice("select a pull request first (j/k), then R reviews it");
      return;
    }
    if (!this.hooks.operatorCommand) {
      this.notice("review now: not wired (no remote runner)");
      return;
    }
    this.notice(`asking the daemon to review #${pr} now…`);
    void this.hooks
      .operatorCommand({ command: "review-now", pr }, this)
      .then(() => this.poller.tick())
      .catch(() => {});
  }

  /** Synthesize a keypress through the normal input path — the command bar's
   * buttons and any tab code that wants "exactly what the key would do".
   *
   * A synthesized key is a VERB, a button's. While an input box owns the
   * keyboard the key would be typed into the draft (and `⏎` would submit
   * it), so it is refused, and the notice says how to get the keyboard back. */
  pressKey(key: string): void {
    if (this.view.inputBox) {
      this.notice("an input is open — ⏎ submits, Esc cancels, then the button answers");
      return;
    }
    this.handleInput(Buffer.from(key, "utf8"));
  }

  /** The installed surface under the current tab, if any (never the board). */
  private tabHooks(): TabHooks | undefined {
    return this.tab === "board" ? undefined : this.hooks.tabs[this.tab];
  }

  /**
   * What the current frame answers to: the bar the tab paints plus
   * its inline keys. ONE computation feeds the bar's hit-test, the companion
   * routing (`registeredKeys`) and the paint, so the three cannot disagree.
   * An unwired tab answers to nothing but the globals.
   */
  liveKeys(): LiveKeys {
    if (this.tab === "board") return boardKeys(this.view);
    const live = this.tabHooks()?.keys(this) ?? NO_LIVE_KEYS;
    // A live alert owns ⏎ on every tab (handleInput): a tab's own ⏎ button
    // names where ⏎ goes now, as the board's does.
    if (this.view.alertFocus !== true) return live;
    return {
      ...live,
      bar: live.bar.map((b) => (b.key === "\r" ? { ...b, label: "⏎ companion" } : b)),
    };
  }

  /** Every printable the current frame claims — the companion column gets
   * the rest. Public for the fences: a registered key must answer. */
  registeredKeys(): Set<string> {
    return registeredKeys(this.liveKeys());
  }

  private handleMouse(ev: MouseEvent): void {
    // The quit prompt is modal for the mouse as it is for the keyboard: a
    // press is its "any other key" (cancel), and nothing under the prompt —
    // a PR row, a GitHub link, the pi pane, the companion column, a tab's
    // zones — ever sees it. Wheel, drag and release are swallowed.
    if (this.view.confirmQuit) {
      if (ev.kind === "click") {
        this.view.confirmQuit = false;
        this.repaint();
      }
      // A release swallowed here still ends any gesture begun before the
      // prompt opened — never leave a seam resize armed behind it.
      if (ev.kind === "release") {
        this.sidebarResizeActive = false;
        this.selAnchor = undefined;
      }
      return;
    }
    const cols = this.out.columns ?? 80;
    // The sidebar's left seam is the ONE drag surface that is chrome rather
    // than selectable content. Everywhere else drag and release belong to the
    // rectangular copy.
    if (this.sidebar && ev.kind === "click") {
      const width = this.sidebarWidth(cols);
      if (sidebarResizeHit(ev.x, cols, width)) {
        this.sidebarResizeActive = true;
        this.selAnchor = undefined;
        this.selection = undefined;
        this.repaint();
        return;
      }
    }
    if (this.sidebarResizeActive && ev.kind === "drag") {
      this.sidebar?.resizeFromPointer(cols, ev.x);
      this.repaint();
      return;
    }
    if (this.sidebarResizeActive && ev.kind === "release") {
      this.sidebarResizeActive = false;
      this.notice(`sidebar ${this.sidebarWidth(cols)} cols`);
      return;
    }

    // Selection owns every other drag and release. A drag is never
    // a click, so nothing below sees it and no row is selected or button fired.
    if (ev.kind === "drag") {
      const anchor = this.selAnchor;
      if (!anchor) return;
      // The first motion freezes the screen and fixes the pane the drag
      // belongs to; every later motion only moves the far corner.
      if (!this.selFrame) {
        this.selFrame = this.baseFrame;
        this.selPane = this.paneRectAt(anchor.x, anchor.y);
      }
      const p = this.selPane ?? { x1: 1, y1: 1, x2: cols, y2: this.out.rows ?? 24 };
      const cx = (x: number): number => Math.max(p.x1, Math.min(p.x2, x));
      const cy = (y: number): number => Math.max(p.y1, Math.min(p.y2, y));
      this.selection = {
        x1: cx(Math.min(anchor.x, ev.x)),
        y1: cy(Math.min(anchor.y, ev.y)),
        x2: cx(Math.max(anchor.x, ev.x)),
        y2: cy(Math.max(anchor.y, ev.y)),
      };
      this.repaint();
      return;
    }
    if (ev.kind === "release") {
      // A press released with no drag between is a CLICK, and it acts now, at
      // the cell it was pressed on. Acting on the press itself fired the
      // [button] (or row, or link) a copy drag merely started from: the drag's
      // first motion arrives after the press, too late to take it back.
      const click = this.selection ? undefined : this.selAnchor;
      if (this.selection) this.copySelection();
      else this.selAnchor = undefined;
      this.selFrame = undefined;
      this.selPane = undefined;
      if (click) this.handlePointer({ kind: "click", x: click.x, y: click.y });
      return;
    }
    // A press starts a possible selection and clears the last highlight. What
    // it was — a click, or the start of a drag — is known only at release.
    if (ev.kind === "click") {
      this.selAnchor = { x: ev.x, y: ev.y };
      if (this.selection) {
        this.selection = undefined;
        this.repaint();
      }
      return;
    }
    this.handlePointer(ev);
  }

  /** A finished click (a press released in place — `handleMouse`) or a wheel
   * notch: whatever it lands on answers. */
  private handlePointer(
    ev: Extract<MouseEvent, { kind: "click" | "wheel-up" | "wheel-down" }>,
  ): void {
    const cols = this.out.columns ?? 80;
    // The command bar answers first, on every tab: a click on one of its
    // buttons IS that keypress, wherever it lands. EXCEPT while an input box
    // is open — a synthesized key would be typed into the box, and [⏎]
    // would SUBMIT the draft (a live memory edit or quick-message).
    if (ev.kind === "click" && !this.view.inputBox) {
      const rows = this.out.rows ?? 24;
      // Hit-test at the width the bar was PAINTED at — the tab's inner width
      // beside the companion column, not the terminal's. The bar wraps, so its
      // row count depends on the width: tested at the full width, a click on
      // the painted [r refresh] decoded as a nav slot one row up, and the
      // phantom slots extended into the column (terminal x is inner-frame x
      // because the tab is on the left).
      const k = barHitKey(this.tab, ev.x, ev.y, this.innerWidth(cols), rows, this.liveKeys().bar);
      if (k !== undefined) {
        // A focused pi pane would swallow the synthesized key as text.
        if (this.view.piFocus) {
          this.blurPiPane();
          this.repaint();
        }
        // So would a focused sidebar — and [⏎] would SUBMIT the draft. Blur
        // first (same rule as the pane): a bar click IS that keypress.
        if (this.sidebar?.focused) {
          this.sidebar.blur();
          this.repaint();
        }
        this.pressKey(k);
        return;
      }
      // The companion column is fixed chrome on every tab: clicking anywhere
      // in it takes the keyboard (its mirror IS the companion — there is no
      // full-screen view to open, and no collapsed state to toggle).
      if (this.sidebar) {
        const width = this.sidebarWidth(cols);
        const hit = width === 0 ? undefined : sidebarHit(ev.x, ev.y, cols, rows, width);
        if (hit !== undefined) {
          if (this.sidebar.available()) {
            this.focusCompanion();
          }
          return;
        }
        // Zellij-style spatial focus: clicking a different pane moves focus
        // there. Ctrl-q remains the keyboard-only escape hatch, not a tax on
        // mouse users who already pointed at the main TUI.
        if (this.sidebar.focused) {
          this.sidebar.blur();
          this.repaint();
        }
      }
    }
    // The wheel belongs to the companion column before any tab sees it. The
    // column is chrome on EVERY tab, so a wheel notch that the tab dispatch
    // below answers is a notch stolen from the surface the operator is
    // actually reading: scrolling the conversation while the column has focus
    // must never walk the board's selection (and drag the pi mirror away from
    // the PR being read).
    //
    // Two ways it belongs here, and they compose: the pointer is over the
    // column (focused or not — the same rule the pi pane already has), or the
    // column holds the keyboard, wherever the pointer happens to rest. Focus
    // means "this surface is the one I am working in"; the wheel is part of
    // that, not an exception to it.
    if (ev.kind === "wheel-up" || ev.kind === "wheel-down") {
      if (this.sidebar && this.wheelBelongsToSidebar(ev.x, cols)) {
        this.sidebar.scroll(ev.kind === "wheel-up" ? 1 : -1);
        this.repaint();
        return;
      }
    }
    // The KEYS overlay covers the tab, the board included (see repaint): what
    // it hides is not on screen, so a click must not reach it (a hidden [url]
    // or row would fire unseen) and the wheel must not move a hidden
    // selection. A click dismisses help, as any key does; the wheel is
    // swallowed.
    if (this.view.help) {
      if (ev.kind === "click") {
        this.view.help = false;
        this.view.helpScroll = 0;
        this.repaint();
      }
      return;
    }
    // The tab's input overlay owns its painted cells. Its renderer supplies
    // the bounds, so resize/column layout cannot expose hidden tab actions.
    if (this.view.inputBox) {
      const meta = this.lastFrame?.meta;
      const top = meta?.["inputBoxTop"];
      const bottom = meta?.["inputBoxBottom"];
      const width = meta?.["inputBoxCols"];
      if (
        top !== undefined &&
        bottom !== undefined &&
        width !== undefined &&
        ev.x >= 1 &&
        ev.x <= width &&
        ev.y >= top + 1 &&
        ev.y <= bottom + 1
      )
        return;
    }
    const tab = this.tabHooks();
    if (this.tab !== "board") {
      // An installed surface: clicks hit its own zones (rows select, buttons
      // act); the wheel is handed over as a key that says it was a wheel.
      if (ev.kind === "click") tab?.click?.(this, ev.x, ev.y);
      else tab?.key(this, { kind: ev.kind === "wheel-down" ? "down" : "up", wheel: true });
      return;
    }
    const zoneAt = (x: number, y: number): BoardAction | undefined =>
      this.lastFrame ? hitTest(this.lastFrame.zones as Zone<BoardAction>[], x, y) : undefined;
    if (ev.kind === "wheel-up" || ev.kind === "wheel-down") {
      const delta = ev.kind === "wheel-down" ? 1 : -1;
      // Pointer over the pi pane (focused or not) = that session's scrollback,
      // in place. Everything else keeps the wheel's board meaning.
      if (!this.view.eventsFocus && zoneAt(ev.x, ev.y)?.t === "pi-focus") {
        this.scrollPiPane(-delta);
        return;
      }
      // The events overlay owns the wheel while it is up; otherwise the wheel
      // moves the selection (and the mirror follows it).
      if (this.view.eventsFocus) {
        this.scrollEvents(delta);
      } else if (!this.scrollDetail(ev.x, ev.y, delta)) {
        this.moveBoardSelection(delta);
      }
      this.repaint();
      return;
    }
    const action = zoneAt(ev.x, ev.y);
    // Any click outside the pane hands the keyboard back to the board — that
    // includes clicks on nothing in particular in the list/detail region.
    const paneWasFocused = this.view.piFocus;
    if (action?.t !== "pi-focus" && paneWasFocused) {
      this.blurPiPane();
      this.repaint();
    }
    if (!action) return;
    switch (action.t) {
      case "select-pr": {
        if (this.selectedPr === action.pr) {
          // Second click on the selected row = go to its pi, the same thing
          // ⏎ does. If the pane WAS focused, the click above already handed the
          // keyboard back, and that is the whole meaning of it.
          if (paneWasFocused) return;
          // An offered row has no session: refused here as ⏎ refuses it.
          if (this.refuseOffered()) return;
          this.focusPiPane();
          this.repaint();
          return;
        }
        this.selectPr(action.pr);
        break;
      }
      case "open-github":
        this.openGithub(action.pr);
        return;
      case "event-jump":
        this.selectPr(action.pr);
        break;
      case "pi-focus":
        // Clicking the pane types into it in place — no full-screen takeover.
        this.focusPiPane();
        return;
      case "viewer-lens": {
        // A lens row of the progress panel, with the transcript viewer in the pane.
        const pr = this.selectedPr;
        if (!this.viewerOn(pr)) return;
        if (this.viewer.selectLens(pr, action.round, action.lens, action.nth)) {
          this.syncPiPane();
          this.repaint();
          void this.viewer.refresh(pr);
        } else this.notice(`${action.lens}: no transcript yet — its lens has not started logging`);
        return;
      }
      case "companion":
        // The top-bar alert badge: hand the keyboard to the companion column.
        this.openCompanion();
        return;
    }
    this.repaint();
  }

  private readonly killChord = new TripleCtrlC();
  private readonly mouse = new MouseDecoder();

  private handleInput(buf: Buffer): void {
    if (this.killChord.feed(buf)) {
      this.die();
      return;
    }
    if (this.suspended) return;
    // In the order typed: a key that came before a click in the same read
    // acts on what was selected when it was typed, never on the clicked row.
    for (const part of this.mouse.feed(buf).parts) {
      if (this.suspended || this.stopped) return;
      if (part.kind === "mouse") this.handleMouse(part.event);
      else this.handleKeys(part.bytes);
    }
  }

  /** The key bytes of one read, mouse reports already taken out. */
  private handleKeys(buf: Buffer): void {
    if (this.view.inputBox) {
      this.handleMessageBoxKey(buf);
      return;
    }
    // The quit prompt outranks every surface, focused sidebar included: it is
    // modal, and a keystroke meant for it must never reach a pi session.
    if (this.handleConfirmQuit(buf)) return;
    const key = decodeKey(buf);

    if (this.view.help) {
      if ((key.kind === "down" || key.kind === "up") && key.arrow) {
        const max = this.lastFrame?.meta["helpMax"] ?? 0;
        const next = (this.view.helpScroll ?? 0) + (key.kind === "down" ? 1 : -1);
        this.view.helpScroll = Math.min(Math.max(0, next), max);
      } else {
        this.view.help = false;
        this.view.helpScroll = 0;
      }
      this.repaint();
      return;
    }
    // The pi pane owns the keyboard while it is focused: j/k/q/1-8/? and every
    // other board binding is just text as far as the session is concerned.
    // Ctrl-q — and only Ctrl-q — comes back to the board.
    if (this.tab === "board" && this.view.piFocus) {
      if (buf.length === 1 && buf[0] === PANE_ESCAPE) {
        this.blurPiPane();
        this.repaint();
        return;
      }
      // The transcript viewer is not a terminal: its keys are its own, and
      // nothing else goes anywhere.
      if (this.piFocusViewer && this.piFocusPr !== undefined) {
        this.handleViewerKey(buf, this.piFocusPr);
        return;
      }
      // End, while parked in scrollback, is the "back to live" key the header
      // advertises — it snaps the window to the tail instead of travelling.
      if (isEndKey(buf.toString("utf8")) && this.pi.offsetFor(this.piFocusPr) > 0) {
        this.pi.setOffset(this.piFocusPr!, 0);
        this.syncPiPane();
        this.repaint();
        void this.pi.refresh(this.piFocusPr);
        return;
      }
      this.sendKeysToPane(buf);
      return;
    }
    // A focused sidebar owns the keyboard, exactly as the pi pane does above:
    // the companion is a live terminal, so j/k/1-8/? are just text to it.
    // Ctrl-q releases — the same chord, so there is ONE way out of every
    // embedded surface; Esc belongs to pi.
    if (this.sidebar?.focused) {
      this.handleSidebarKey(buf);
      return;
    }
    const raw = buf.toString("utf8");
    // `/` always focuses the companion, on every tab — and TRAVELS.
    // It is the key that opens pi's command menu, so swallowing it as a pure
    // focus key is the worst possible choice: you press `/`, the column takes
    // the keyboard, and the menu you actually wanted never opens. Seeding it
    // makes `/` behave like every other printable — focus, then reach pi.
    if (raw === "/" && this.sidebar?.available()) {
      this.sidebarTakesKeyboard(raw);
      this.repaint();
      return;
    }
    // A live alert owns ⏎ until it is followed or dismissed, from wherever you
    // are — before any tab's own ⏎ (the scan plan's would write a start
    // request): the point of an alert is that the next thing you do is talk
    // to the companion.
    if (key.kind === "enter" && this.view.alertFocus) {
      this.openCompanion();
      return;
    }
    // Esc acknowledges a live alert from wherever you are, in one press —
    // before a tab's own Esc (the scan plan's "back") can take the key. The
    // key still goes on: the tab's Esc acts too, as the board's closes the
    // events overlay in the same press.
    if (key.kind === "escape" && this.view.alertFocus) this.view.alertFocus = false;
    // `\` is plain text for pi like any other unclaimed printable: the column
    // is always at its full width and the layout never changes shape.
    // The installed surface gets first crack at every key — including the
    // nav digits, which the metrics tab reads as TEXT inside its `# <pr> ⏎`
    // box (`keyChar` maps a tab kind back to its digit). Outside that box no
    // tab answers to a digit, so the hook returns false and the key falls
    // through to the switch below.
    if (this.tabHooks()?.key(this, key)) return;
    // An unregistered printable is a message to the companion, not a dead
    // key: focus the sidebar seeded with it (paste seeds whole). Registered
    // means "this frame answers to it" — the set is derived from
    // the bar the tab is painting right now, never from a table.
    if (
      this.sidebar?.available() &&
      raw.length > 0 &&
      !raw.includes("\x1b") &&
      raw >= " " &&
      raw !== "\x7f" && // backspace (DEL) is an edit, never draft text
      raw !== "\b" &&
      !(raw.length === 1 && this.registeredKeys().has(raw))
    ) {
      this.sidebarTakesKeyboard(raw);
      this.repaint();
      return;
    }

    // The verbs below belong to the BOARD's command bar, so they only answer
    // on the board: off it, `a` would focus the board's pi pane behind your
    // back, and `u` would unwedge a PR nobody was looking at. A verb with no
    // meaning on the current surface must do nothing; the printable
    // spellings are unregistered off the board, so they reach the companion
    // column instead of dying here. (A live alert's ⏎ was answered above.)
    if (this.tab !== "board" && BOARD_ONLY_VERBS.has(key.kind)) return;

    switch (key.kind) {
      case "quit":
        this.requestQuit(buf.toString("utf8") === "\x03" ? "ctrl-c" : "key");
        return;
      case "help":
        this.view.help = true;
        break;
      case "tab":
        this.tab = key.tab;
        break;
      case "up":
      case "down": {
        const delta = key.kind === "down" ? 1 : -1;
        if (this.view.eventsFocus) {
          this.scrollEvents(delta);
          break;
        }
        this.msgDraft = undefined; // board navigation drops a cancelled draft
        this.moveBoardSelection(delta);
        break;
      }
      case "escape":
        this.view.eventsFocus = false;
        this.view.alertFocus = false; // acknowledged: ⏎ goes back to the pi pane
        break;
      case "events":
        this.view.eventsFocus = !this.view.eventsFocus;
        this.view.eventsScroll = 0;
        break;
      case "refresh":
        void this.poller.tick();
        void this.refreshDetail({ force: true });
        void this.refreshPane(this.panePr());
        break;
      case "reconnect":
        if (this.hooks.reconnect) this.hooks.reconnect(this);
        else this.notice("reconnect not wired (test harness?)");
        void this.poller.tick();
        break;
      case "attach":
      case "enter": {
        // (A live alert's ⏎ was answered before the tab saw it.)
        // ⏎ on a PR row focuses the board's EMBEDDED pane. Nothing may take
        // the whole TUI (AGENTS.md invariant 10, the fixed layout). With no PR
        // selected there is nothing to focus, and nothing else to open.
        if (this.selectedPr !== undefined) {
          if (this.refuseOffered()) break;
          this.focusPiPane();
          this.repaint();
        }
        return;
      }
      case "github":
        this.openGithub();
        return;
      case "message": {
        const session = this.selectedSession();
        if (!session) break;
        if (this.refuseOffered()) break;
        if (this.hooks.message) this.hooks.message(session, this);
        else this.openMessageBox(session);
        break;
      }
      case "unwedge": {
        // Cancel the selected PR's running round and re-queue it. Safe
        // and recoverable by construction — the round re-dispatches through
        // the normal pump, nothing is posted and no GitHub state is touched —
        // so it acts immediately and reports through the events strip, the
        // same shape `m` uses. The harsher `restart-session` (which also kills
        // the conversation) is deliberately NOT bound to a key: it stays an
        // overseer command, where the extra deliberation is the point.
        const pr = this.selectedPrNumber();
        if (pr === undefined) break;
        if (this.refuseOffered()) break;
        if (this.hooks.unwedge) this.hooks.unwedge(pr, this);
        else this.notice("unwedge: not wired (no remote runner)");
        break;
      }
      case "older":
      case "newer":
        // `[ ]` step the viewer's streams — registered only while it is up.
        if (this.tab === "board" && this.viewerOn(this.selectedPr))
          this.stepViewerKey(this.selectedPr, key.kind === "older" ? "[" : "]");
        return;
      case "char":
        // `< >` step the viewer's rounds.
        if (
          (key.ch === "<" || key.ch === ">") &&
          this.tab === "board" &&
          this.viewerOn(this.selectedPr)
        ) {
          this.stepViewerKey(this.selectedPr, key.ch);
          return;
        }
        // F clears the board filter — the indicator promises it.
        if (key.ch === "F" && this.tab === "board" && !isEmptyBoardFilter(this.view.boardFilter)) {
          this.setBoardFilter(null);
          break;
        }
        // R reviews the selected PR now — tracked or offered.
        if (key.ch === "R" && this.tab === "board") {
          this.reviewNow();
          break;
        }
        // I starts setup — the companion takes it from there.
        if (key.ch === "I" && this.tab === "board") {
          if (this.hooks.setup) this.hooks.setup(this);
          else this.notice("setup: not wired (no companion in this TUI)");
          break;
        }
        return;
      default:
        return; // unknown keys repaint nothing
    }
    this.repaint();
  }

  /** Do what the input line asked: send a control, or say why not. */
  private applyViewerEffect(pr: number, effect: ReturnType<typeof viewerInputKey>["effect"]): void {
    if (effect.t === "notice") {
      this.view.noticeLine = effect.text;
      return;
    }
    if (effect.t === "none") return;
    const req: ControlRequest =
      effect.t === "abort"
        ? { kind: "abort-round", pr }
        : effect.kind === "message"
          ? { kind: "message", pr, text: effect.text, may_post: effect.may_post }
          : { kind: effect.kind, pr, text: effect.text };
    // ⏎ cleared the draft at once; a send that definitively did not land
    // gives it back to retry. One that may have landed (queued, unacked)
    // does not: a retry could deliver it twice.
    const giveBack = (): void => {
      if (effect.t !== "send") return;
      this.viewerInputs.set(pr, restoreDraft(this.viewerInputOf(pr), effect.text));
      this.syncPiPane();
    };
    const send = this.hooks.liveControl;
    if (!send) {
      this.view.noticeLine = `✖ ${req.kind} #${pr} not sent (no control route wired)`;
      giveBack();
      return;
    }
    void send(req, this).then((outcome) => {
      if (outcome?.state === "refused" || outcome?.state === "failed") giveBack();
      this.repaint();
    });
  }

  /** Move the board selection through the filtered list (wheel and keys alike). */
  private moveBoardSelection(delta: number): void {
    const sorted = visiblePrs(this.view);
    this.view.selected = moveSelection(this.view.selected, delta, sorted.length);
    this.selectionMoved(sorted[this.view.selected]?.number);
  }

  /** The one binding table for viewer stepping: `[ ]` streams, `< >` rounds. */
  private stepViewerKey(pr: number, ch: "[" | "]" | "<" | ">"): void {
    const what = ch === "[" || ch === "]" ? "stream" : "round";
    this.stepViewer(pr, what, ch === "[" || ch === "<" ? -1 : 1);
  }

  /** Step the viewer's stream (`[ ]`) or round (`< >`) and read what it now shows. */
  private stepViewer(pr: number, what: "stream" | "round", dir: 1 | -1): void {
    if (what === "stream") this.viewer.stepStream(pr, dir);
    else this.viewer.stepRound(pr, dir);
    this.syncPiPane();
    this.repaint();
    void this.viewer.refresh(pr);
  }

  /**
   * Keys while the transcript viewer holds the keyboard. It is not a terminal
   * — there is no pi behind it — so nothing is forwarded, and what it does not
   * answer to is dropped. Ctrl-q (handled by the caller) releases it.
   */
  private handleViewerKey(buf: Buffer, pr: number): void {
    const raw = buf.toString("utf8");
    // The input line first: it takes text, ⏎, Alt-⏎, Alt-p and the abort
    // prompt. The navigation keys below are the line's only when it is empty.
    const round = this.runningRound(pr);
    const typed = viewerInputKey(this.viewerInputOf(pr), raw, round !== undefined, round);
    if (typed.handled) {
      this.viewerInputs.set(pr, typed.state);
      this.applyViewerEffect(pr, typed.effect);
      this.syncPiPane();
      this.repaint();
      return;
    }
    if (raw === "[" || raw === "]" || raw === "<" || raw === ">")
      return this.stepViewerKey(pr, raw);
    if (raw === "\x1b[5~") this.viewer.page(pr, 1);
    else if (raw === "\x1b[6~") this.viewer.page(pr, -1);
    else if (raw === "\x1b[A") this.viewer.setOffset(pr, this.viewer.offsetFor(pr) + 1);
    else if (raw === "\x1b[B") this.viewer.setOffset(pr, this.viewer.offsetFor(pr) - 1);
    else if (isEndKey(raw)) this.viewer.setOffset(pr, 0);
    else return;
    this.syncPiPane();
    this.repaint();
    void this.viewer.refresh(pr);
  }

  /**
   * Go to the companion (the sidebar's rows, the alert badge, an alert-armed
   * ⏎). Following an alert clears its focus — it has been acted on.
   *
   * The companion is always on screen, at full width, so "open" means take
   * the keyboard. Nothing in the TUI covers the whole terminal, and the
   * column never collapses.
   */
  openCompanion(): void {
    this.view.alertFocus = false;
    if (this.sidebar?.available()) {
      this.focusCompanion();
      return;
    }
    // Down, but a failed startup can heal: hand it to the ensure hook, which
    // re-runs the startup and focuses on success (companiontab.ts).
    if (this.hooks.companionEnsure) {
      void this.hooks.companionEnsure(this);
      return;
    }
    this.notice("companion unavailable (started with --no-companion?)");
  }

  /** Give the companion column the keyboard — taking it from the PR pane
   * first: one keyboard owner, whoever asked (a retry that heals can land
   * here after the operator focused a pane). */
  focusCompanion(): void {
    if (!this.sidebar) return;
    if (this.view.piFocus) this.blurPiPane();
    this.sidebarTakesKeyboard();
    this.repaint();
  }

  /** The one way the companion column takes the keyboard from a tab: the
   * tab hears it first (`TabHooks.blur`), so a confirmation it armed on "any
   * other key cancels" is cancelled by the keys that now go to pi — never
   * left waiting for the operator's return. */
  private sidebarTakesKeyboard(seed = ""): void {
    if (!this.sidebar?.available()) return;
    this.tabHooks()?.blur?.(this);
    this.sidebar.focus(seed);
  }

  /**
   * Keys while the companion column has focus: RAW PASSTHROUGH to pi.
   *
   * The column is an embedded terminal, exactly like the board's pi pane, and
   * that is the whole point of running pi in tmux — `/` commands, the
   * completion menu, history, multi-line editing, Ctrl-C to interrupt a turn
   * are all pi's, and they only work if pi actually receives the bytes.
   *
   * DO NOT reintroduce a TUI-side draft line here: it would be a second, worse
   * input box in front of the real one, with no `/` commands and nothing
   * clickable. The rule is in
   * docs/tui.md; `tests/tui-sidebar.test.ts` pins it.
   *
   * Ctrl-q is the ONE byte that never travels — the same release chord the pi
   * pane uses, so there is one way out of every embedded surface. Everything
   * else, including Esc and Ctrl-C, belongs to pi.
   */
  private handleSidebarKey(buf: Buffer): void {
    const sidebar = this.sidebar!;
    if (buf.length === 1 && buf[0] === PANE_ESCAPE) {
      sidebar.blur();
      this.repaint();
      return;
    }
    // Scrollback is the MIRROR's, not pi's: pi cannot scroll a pane it does
    // not know is being mirrored. PgUp always enters scrollback; PgDn is the
    // mirror's only while parked (offset > 0), otherwise it reaches pi.
    const raw = buf.toString("utf8");
    if ((raw === "\x1b[5~" || raw === "\x1b[6~") && (raw === "\x1b[5~" || sidebar.offset > 0)) {
      sidebar.scroll(raw === "\x1b[5~" ? 1 : -1);
      this.repaint();
      return;
    }
    void sidebar
      .sendKeys(buf)
      .catch((err: unknown) =>
        this.notice(`✖ ${String(err instanceof Error ? err.message : err)}`),
      );
  }

  /** The alert that last armed `alertFocus`. A folded repeat keeps the
   * consumer's `latest` object, so it updates the counters without re-arming
   * an alert the operator already acknowledged. */
  private armedAlert: AlertBadge["latest"];

  /** Alert consumer → top bar. A NEW `alert`-tier alert also grabs ⏎ (see
   * handleInput); a folded repeat of it does not. */
  setAlertBadge(badge: AlertBadge): void {
    this.view.alerts = badge;
    if (badge.latest?.tier !== "alert") {
      this.view.alertFocus = false;
      this.armedAlert = undefined;
    }
    if (badge.latest?.tier === "alert" && badge.latest !== this.armedAlert) {
      this.armedAlert = badge.latest;
      this.view.alertFocus = true;
    }
    this.repaint();
  }

  // ---- paint -------------------------------------------------------------

  private lastFrame: Frame | undefined;

  /**
   * The quit prompt, painted over the finished frame.
   *
   * Over the COMPOSED frame, not inside a renderer: it must appear on every
   * tab and over the companion column alike, and no tab should have to know
   * it exists. Three rows in the middle, so it cannot be mistaken for the
   * command bar's own `[q quit]` button.
   */
  private paintQuitPrompt(frame: Frame, cols: number, rows: number): void {
    if (!this.view.confirmQuit) return;
    const text = "  Quit qcr tui?  [y] yes   [any other key] no  ";
    const w = Math.max(2, Math.min(cols - 4, Math.max(text.length + 2, 24)));
    const x = Math.max(0, Math.floor((cols - w) / 2));
    const y = Math.max(0, Math.floor(rows / 2) - 1);
    const box = [`┌${"─".repeat(w - 2)}┐`, `│${fit(text, w - 2)}│`, `└${"─".repeat(w - 2)}┘`];
    for (let i = 0; i < box.length; i++) {
      const row = y + i;
      if (row < 0 || row >= rows) continue;
      const line = frame.lines[row] ?? "";
      // Splice by DISPLAY cells: the underlying row is full of SGR runs, and
      // slicing by code units would cut one in half and bleed colour.
      frame.set(row, spliceDisplay(line, x, box[i]!));
    }
  }

  /**
   * Does this wheel notch belong to the companion column's scrollback?
   *
   * True when the pointer is inside the column, or when the column holds the
   * keyboard and the pointer is elsewhere.
   */
  private wheelBelongsToSidebar(x: number, cols: number): boolean {
    const sb = this.sidebar;
    if (!sb) return false;
    const width = this.sidebarWidth(cols);
    if (width === 0) return false;
    if (x > cols - width && x <= cols) return true;
    return sb.focused;
  }

  /**
   * Width the companion column takes on THIS paint.
   *
   * A pure function of the terminal width and the operator's seam drag —
   * never of config, docker or the container's state: the column is part of
   * the layout whenever a sidebar exists at all, so the first frame is the final shape and nothing that
   * happens later can move it. `0` only for a harness that built no sidebar.
   */
  sidebarWidth(cols: number): number {
    if (!this.sidebar) return 0;
    return sidebarWidth(cols, { preferredWidth: this.sidebar.preferredWidth });
  }

  /** The tab's own width: everything left of the companion column, the
   * shared border cell included — the width every tab renders and lays its
   * command bar out at. */
  innerWidth(cols: number): number {
    const sw = this.sidebarWidth(cols);
    return sw === 0 ? cols : cols - sw + 1;
  }

  /** Compose the companion column onto a tab's frame. The tab was rendered at
   * the REDUCED width, so this only ever appends — no coordinate inside the
   * frame moves, and the tab renderers stay ignorant of the sidebar. */
  private withSidebar(inner: Frame, cols: number, rows: number): Frame {
    const width = this.sidebarWidth(cols);
    if (width === 0 || !this.sidebar) return inner;
    // joinSeam: the tab's right border and the column's left border are the
    // same wall, so the inner frame gives up its last cell — which is why the
    // tab is rendered one column WIDER than `cols - width` (see repaint).
    return composeColumn(inner, paintSidebar(this.sidebar.view(), width, rows), width, true);
  }

  /** Set by run(): the TUI owns the screen and may paint. */
  private started = false;

  // ---- mouse selection → clipboard -----------------------------------------
  //
  // Turning mouse reporting on takes the terminal's own selection away, so the
  // TUI owes one back. A selection is almost always made to copy it, so there
  // is no copy key and no copy mode: release IS the copy.
  //
  // RECTANGULAR, not linear. The screen is columns side by side — list next to
  // detail next to the companion — and a linear selection across a row would
  // splice text from panes the user never pointed at. A block keeps a drag
  // inside the pane it started in, which is what "select this bit of pi's
  // output" means beside the companion conversation.
  private sidebarResizeActive = false;
  private selAnchor: { x: number; y: number } | undefined;
  private selection: { x1: number; y1: number; x2: number; y2: number } | undefined;
  /** The last composed frame WITHOUT the highlight — what a drag freezes. */
  private baseFrame: Frame | undefined;
  /**
   * The screen as it was when the drag began, held until release.
   *
   * The mirrors refresh under the pointer several times a second while pi
   * streams: without the freeze the text would scroll out from under a
   * half-finished drag, and release would copy whatever had arrived in its
   * place rather than what the operator had highlighted.
   */
  private selFrame: Frame | undefined;
  /** The pane the drag started in (1-based, inclusive); the block never leaves it. */
  private selPane: { x1: number; y1: number; x2: number; y2: number } | undefined;
  /** Injectable so tests never touch the real clipboard. */
  clipboard: { write(text: string): Promise<boolean> } = new ClipboardSink();

  /** The selected block as plain text, exactly as it appears on screen. */
  selectedText(): string {
    const sel = this.selection;
    const frame = this.selFrame ?? this.baseFrame ?? this.lastFrame;
    if (!sel || !frame) return "";
    const rows: string[] = [];
    for (let y = sel.y1; y <= sel.y2; y++) {
      const line = frame.lines[y - 1];
      if (line === undefined) continue;
      // BY DISPLAY CELL, not code unit: what is copied must be what was
      // highlighted, and a single wide glyph earlier in the row would put
      // those two out of step.
      rows.push(sliceDisplay(line, sel.x1 - 1, sel.x2));
    }
    return cleanCopiedBlock(rows);
  }

  /**
   * The pane under a point, as the content rectangle a selection may cover
   * (1-based, inclusive, borders excluded).
   *
   * A rectangular block already keeps a drag in its COLUMN band, but a drag
   * that wandered a cell too far picked up the neighbour's border and first
   * letters — the board's list beside its detail, the companion column beside
   * the tab. Each pane is known from the layout, not guessed from glyphs: the
   * companion column, and on the board the list, the detail and the pi pane
   * (`frame.meta`, written by renderBoard). Any other tab is one pane.
   */
  private paneRectAt(
    x: number,
    y: number,
  ): { x1: number; y1: number; x2: number; y2: number } | undefined {
    const frame = this.baseFrame;
    if (!frame) return undefined;
    const cols = frame.cols;
    const rows = frame.rows;
    const sw = this.sidebarWidth(cols);
    // The seam: with a column, the tab's right border IS the column's left one.
    const seam = sw === 0 ? cols : this.innerWidth(cols);
    if (sw > 0 && x > seam) return { x1: seam + 1, y1: 2, x2: cols - 1, y2: rows - 1 };
    const half = { x1: 2, y1: 1, x2: seam - 1, y2: rows };
    const m = frame.meta;
    if (this.tab !== "board" || this.view.help || m["listW"] === undefined) return half;
    const listW = m["listW"];
    const bodyRows = m["bodyRows"] ?? 0;
    const piTop = m["piTop"] ?? rows; // 0-based divider row
    const piRows = m["piRows"] ?? 0;
    // Body rows are 0-based 1..bodyRows: 1-based 2..bodyRows+1.
    if (y >= 2 && y <= bodyRows + 1) {
      return x <= listW + 1
        ? { x1: 2, y1: 2, x2: listW + 1, y2: bodyRows + 1 }
        : { x1: listW + 3, y1: 2, x2: half.x2, y2: bodyRows + 1 };
    }
    // The pi pane: its header row and mirror lines, below the divider.
    if (piRows > 0 && y >= piTop + 2 && y <= piTop + piRows) {
      return { x1: 2, y1: piTop + 2, x2: half.x2, y2: piTop + piRows };
    }
    return half;
  }

  /**
   * The WHOLE last painted frame as plain text: exactly what is on
   * screen, ANSI stripped, trailing blank rows dropped. Same source as
   * `selectedText()` (the last painted frame), for the same reason: what the
   * companion is shown must be what the operator is looking at, not a re-render of
   * the model behind it.
   *
   * `undefined` before the first frame is painted. Never a fetch: this is a
   * getter over state already painted.
   */
  screenText(): string | undefined {
    const frame = this.lastFrame;
    if (!frame) return undefined;
    const rows = frame.lines.map((line) => stripAnsi(line).replace(/\s+$/, ""));
    while (rows.length > 0 && rows[rows.length - 1] === "") rows.pop();
    return rows.join("\n");
  }

  /**
   * Called at the end of every repaint, so the published view tracks
   * keystrokes and not just the 3 s poll. Installed by index.ts; the callee
   * throttles. It must never repaint (that would recurse) and never throw.
   */
  afterRepaint?: () => void;

  private copySelection(): void {
    const text = this.selectedText();
    this.selAnchor = undefined;
    if (text.length === 0) {
      this.selection = undefined;
      this.repaint();
      return;
    }
    void this.copyText(text);
    // The highlight stays until the next click, so it is visible at the moment
    // the confirmation appears — proof of WHAT was copied, not just that
    // something was.
    this.repaint();
  }

  /**
   * Put `text` on the system clipboard and say so on the notice line — the
   * ONE route for every copy the TUI makes: a released drag, and a copy made
   * inside the companion's container (`from`, e.g. pi's `/copy`), which the
   * column hands over because nothing else could deliver it (sidebar.ts
   * `onCopy`).
   */
  async copyText(text: string, from?: string): Promise<boolean> {
    if (text.length === 0) return true;
    const lines = text.split("\n").length;
    const what = `${text.length} chars${lines > 1 ? ` · ${lines} lines` : ""}`;
    try {
      const ok = await this.clipboard.write(text);
      this.notice(
        ok
          ? `✓ copied ${what}${from ? ` from ${from}` : ""}`
          : "✖ no clipboard tool (wl-copy / xclip / klipper)",
      );
      return ok;
    } catch {
      this.notice("✖ clipboard write failed");
      return false;
    }
  }

  /** Paint the selection highlight over the finished frame. */
  private paintSelection(frame: Frame, cols: number, rows: number): void {
    const sel = this.selection;
    if (!sel) return;
    for (let y = sel.y1; y <= sel.y2; y++) {
      if (y < 1 || y > rows) continue;
      const line = frame.lines[y - 1];
      if (line === undefined) continue;
      const x1 = Math.max(1, Math.min(sel.x1, cols));
      const x2 = Math.max(1, Math.min(sel.x2, cols));
      const span = sliceDisplay(line, x1 - 1, x2);
      if (span.length === 0) continue;
      frame.set(y - 1, spliceDisplay(line, x1 - 1, `${SELECTION}${span}${RESET}`));
    }
  }

  /** Fire `afterRepaint` — never let a publisher's failure reach the paint
   * path. The screen is the product; publishing it is a side effect. */
  private notifyRepaint(): void {
    try {
      this.afterRepaint?.();
    } catch {
      /* a failed publish is never worth a broken frame */
    }
  }

  repaint(): void {
    if (!this.started || this.suspended || this.stopped) return;
    const cols = this.out.columns ?? 80;
    const rows = this.out.rows ?? 24;
    // +1 when a column is shown: the tab and the column share one border, and
    // `withSidebar` drops the tab's last cell to join them (composeColumn's
    // joinSeam). Without the +1 every tab would lose a usable column.
    const sw = this.sidebarWidth(cols);
    // The companion runs in a detached tmux window, whose implicit 80×24 size
    // otherwise survives forever. Feed the exact painted rectangle back to
    // the mirror; its next refresh atomically resizes then captures the pane.
    this.sidebar?.setViewport(sw, rows);
    const inner = this.innerWidth(cols);
    const paint = (screen: Frame | undefined, fallback: string): void => {
      // An unwired tab (a harness, or a hook that failed to install) paints
      // its one-line notice INSIDE the layout, never as a bare full-width
      // string: the column is part of every frame, wired tab or not.
      // Mid-drag the screen holds still (see selFrame): repaint the frozen
      // frame with the moving highlight, and nothing new underneath it.
      const frozen = this.selFrame;
      const frame = frozen
        ? cloneFrame(frozen)
        : this.withSidebar(screen ?? placeholderFrame(inner, rows, fallback), cols, rows);
      // Zellij-style spatial focus: exactly one pane owns the accent square.
      // The sidebar and board pi are terminals; otherwise the main TUI pane
      // owns focus. Colour existing frame glyphs only, never the content.
      const mainRight = sw === 0 ? frame.cols - 1 : inner - 1;
      if (frozen) {
        // already composed and accented
      } else if (sw > 0 && this.sidebar?.focused) {
        accentFrameRect(frame, inner - 1, 0, frame.cols - 1, rows - 1, ACCENT, RESET);
      } else if (this.tab === "board" && this.view.piFocus && frame.meta["piTop"] !== undefined) {
        accentFrameRect(frame, 0, frame.meta["piTop"], mainRight, rows - 1, ACCENT, RESET);
      } else {
        accentFrameRect(frame, 0, 0, mainRight, rows - 1, ACCENT, RESET);
      }
      if (!frozen) this.baseFrame = cloneFrame(frame);
      // Selection first, prompt second: the modal must sit ON TOP of a
      // highlight, never under it.
      this.paintSelection(frame, cols, rows);
      this.paintQuitPrompt(frame, cols, rows);
      this.lastFrame = frame;
      this.out.write(frame.render());
      this.notifyRepaint();
    };
    // `?` is a global key advertised on every tab's bar, and the KEYS overlay
    // (renderBoard's help branch) is the only thing that paints it — so while
    // help is up, every tab shows it. A tab screen here would leave the flag
    // set with nothing on screen, and the next keystroke silently eaten.
    if (this.tab !== "board" && !this.view.help) {
      const screen = this.tabHooks()?.screen(this, inner, rows);
      // A prompt the tab opened types into the input box: show it there.
      if (screen && this.view.inputBox) overlayInputBox(screen, this.view.inputBox);
      paint(screen, `${this.tab} tab not wired — [1] back to board`);
      return;
    }
    this.view.now = this.now();
    // Same reason as the sidebar above: a debug round's or a takeover's pi runs
    // in a detached tmux window stuck at 80×24, so without this it wraps at 80
    // columns however wide we paint the mirror. Fed here, applied by the next capture — and
    // sized against the bar rows THIS frame's board actually paints.
    const paneSize = piPaneSize(inner, rows, boardBarHeight(this.view, inner));
    this.pi.setViewport(paneSize);
    // The viewer keeps its last pane row for the input line.
    this.viewer.setViewport(paneSize && { ...paneSize, rows: Math.max(1, paneSize.rows - 1) });
    paint(renderBoard(this.view, inner, rows), "");
  }
}
