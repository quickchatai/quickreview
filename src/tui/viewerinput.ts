// The transcript viewer's input line: what the operator types under a
// worker-hosted PR's transcript (the PR-pane rule in docs/tui.md). The viewer is
// not a pi surface, so it has an input line of its own — the one exception to
// "never add a TUI-side input box", and only on the worker, answer and idle
// panes (`paneSurface`); a debug or takeover pane is a pi terminal and never
// gets one.
//
// Pure on purpose: `viewerInputKey` takes the state and one stdin chunk and
// answers with the next state and what to do (send a control, ask to confirm an
// abort, say something), so every key is testable without a screen. Painting is
// `viewerInputRow`, and the App wires both to the operator control route
// (`livecontrol.ts`).
//
//   ⏎        steers the running session while a round runs; on an idle PR it
//            sends a `message` (which carries `may_post` when the toggle is on)
//   Alt-⏎    queues a follow-up behind the running turn (a round must be running)
//   Alt-p    toggles `may_post` for the next message; shown, and reset on send
//   Ctrl-c   asks to abort the round; `y` confirms, any other key cancels. The
//            prompt is for the round it was asked about: a yes once that round
//            ended or another replaced it aborts nothing, and releasing the
//            keyboard (`releaseViewerInput`) drops the prompt
//   Ctrl-u   clears the draft; Esc clears it too, or leaves an empty line alone
//
// `[ ] < >` step the viewer's streams and rounds only while the draft is empty:
// once there is text they are text, so a message can contain brackets.
import { CONTROL_TEXT_MAX } from "../commands.js";
import { displayWidth, dropLastGrapheme, sanitizeText, truncate } from "./paint.js";
import { FG, RESET } from "./theme.js";

export interface ViewerInput {
  text: string;
  /** The next message may post (the Alt-p toggle). */
  mayPost: boolean;
  /** The abort prompt is up: the next key answers it. */
  confirmAbort: boolean;
  /** The running round the prompt asked about (the caller's token for it). */
  abortRound?: string | undefined;
}

export const newViewerInput = (): ViewerInput => ({
  text: "",
  mayPost: false,
  confirmAbort: false,
});

/** What the line asks the App to do. */
export type ViewerInputEffect =
  | { t: "none" }
  | { t: "send"; kind: "steer" | "follow-up"; text: string }
  | { t: "send"; kind: "message"; text: string; may_post: boolean }
  | { t: "abort" }
  | { t: "notice"; text: string };

export interface ViewerInputResult {
  state: ViewerInput;
  effect: ViewerInputEffect;
  /** The key was the line's. False leaves it to the viewer's own keys. */
  handled: boolean;
}

/** The viewer's navigation keys: text once there is a draft. */
const NAV_KEYS = new Set(["[", "]", "<", ">"]);

/** A byte that is not text: C0, DEL and C1 controls. */
const PRINTABLE = /[^\x00-\x1f\x7f-\x9f]/;

/**
 * One stdin chunk against the line. `running` is whether a round (or an answer)
 * is running for the PR, which decides what ⏎ is: a steer, or a message.
 * `round` names what is running (any token that changes when another round
 * starts): the abort prompt is answered for the round it was asked about.
 */
export function viewerInputKey(
  state: ViewerInput,
  raw: string,
  running: boolean,
  round?: string,
): ViewerInputResult {
  const done = (
    next: Partial<ViewerInput>,
    effect: ViewerInputEffect = { t: "none" },
  ): ViewerInputResult => ({ state: { ...state, ...next }, effect, handled: true });

  // The abort prompt owns the next key: `y` confirms, anything else is "no".
  // A yes reaches only the round that was asked about: one that ended, or was
  // replaced by a later round, is not the one the operator chose to abort.
  if (state.confirmAbort) {
    const closed = { confirmAbort: false, abortRound: undefined };
    if (raw !== "y" && raw !== "Y") return done(closed);
    if (!running || state.abortRound !== round)
      return done(closed, {
        t: "notice",
        text: "the round you asked to abort is no longer running — nothing was aborted",
      });
    return done(closed, { t: "abort" });
  }

  if (raw === "\x03") {
    if (!running)
      return done({}, { t: "notice", text: "no round is running — there is nothing to abort" });
    return done({ confirmAbort: true, abortRound: round });
  }
  if (raw === "\x1bp") return done({ mayPost: !state.mayPost });
  if (raw === "\x15" || (raw === "\x1b" && state.text !== "")) return done({ text: "" });
  if (raw === "\r" || raw === "\n") {
    const text = state.text.trim();
    if (text === "") return done({});
    // The toggle is for a message; it resets on every send, so it never rides
    // along to the next one.
    return done(
      { text: "", mayPost: false },
      running
        ? { t: "send", kind: "steer", text }
        : { t: "send", kind: "message", text, may_post: state.mayPost },
    );
  }
  if (raw === "\x1b\r" || raw === "\x1b\n") {
    const text = state.text.trim();
    if (!running)
      return done(
        {},
        { t: "notice", text: "no round is running — ⏎ sends a message to the PR instead" },
      );
    if (text === "") return done({});
    return done({ text: "", mayPost: false }, { t: "send", kind: "follow-up", text });
  }
  // One character as the operator sees it: a grapheme cluster, not a code point.
  if (raw === "\x7f" || raw === "\b") return done({ text: dropLastGrapheme(state.text) });
  if (state.text === "" && NAV_KEYS.has(raw))
    return { state, effect: { t: "none" }, handled: false };
  // Text: one key or a paste. Newlines become spaces (the line is one line);
  // every other control byte, and any escape sequence, is not text. A chunk is
  // text when it holds anything printable, wherever that starts: a paste may
  // open with a tab or a newline. A lone control key is not text.
  if (!raw.includes("\x1b") && PRINTABLE.test(raw)) {
    const add = sanitizeText(raw).replace(/\n/g, " ");
    return done({ text: (state.text + add).slice(0, CONTROL_TEXT_MAX) });
  }
  return { state, effect: { t: "none" }, handled: false };
}

/** The keyboard left the line (Ctrl-q, a click elsewhere, a surface that
 * flipped): a pending abort prompt goes with it — it was asked of the
 * keyboard that held the pane, and a later `y` must not answer it. The draft
 * and the toggle stay, as they do across PRs. */
export const releaseViewerInput = (state: ViewerInput): ViewerInput =>
  state.confirmAbort ? { ...state, confirmAbort: false, abortRound: undefined } : state;

/** A send that definitively did not land (refused, failed, no route) gives
 * its text back to retry — unless the operator has typed a new draft since,
 * which is never overwritten. */
export const restoreDraft = (state: ViewerInput, text: string): ViewerInput =>
  state.text === "" ? { ...state, text } : state;

/** What the board paints for the line. */
export interface ViewerInputView extends ViewerInput {
  /** A round is running: ⏎ steers (else it sends a message). */
  running: boolean;
  /** The pane holds the keyboard. */
  focused: boolean;
  pr: number;
}

/** The toggle as the line shows it: always visible, so a posting message is
 * never a surprise. */
export const mayPostLabel = (on: boolean): string => (on ? "post: ON" : "post: off");

/** `text` cut from the left to fit `width` cells, keeping its end (the cursor). */
function tail(text: string, width: number): string {
  let out = "";
  let w = 0;
  for (const ch of [...text].reverse()) {
    const cw = displayWidth(ch);
    if (w + cw > width) break;
    out = ch + out;
    w += cw;
  }
  return out;
}

/**
 * The line as one painted row of `width` cells. Focused it is the draft with a
 * cursor and, on the right, the may-post toggle; unfocused it says how to reach
 * it. While the abort prompt is up it is the prompt.
 */
export function viewerInputRow(view: ViewerInputView, width: number): string {
  const w = Math.max(1, width);
  if (view.confirmAbort)
    return `${FG.anomaly}${truncate(`abort the running round of #${view.pr}? y = abort · any other key cancels`, w)}${RESET}`;
  const verb = view.running ? "steer" : "message";
  if (!view.focused)
    return `${FG.dim}${truncate(`⏎ focus this pane, then type to ${verb} #${view.pr}`, w)}${RESET}`;
  const toggle = `[Alt-p ${mayPostLabel(view.mayPost)}]`;
  const right = view.mayPost ? `${FG.anomaly}${toggle}${RESET}` : `${FG.dim}${toggle}${RESET}`;
  const rightW = displayWidth(toggle);
  const prompt = `${view.running ? "steer" : "msg"} › `;
  const room = w - displayWidth(prompt) - rightW - 2;
  // Too narrow for the toggle: the end of the line, cursor included — and,
  // while posting is on, that first, since a posting message is never a
  // surprise. Off is the safe state, so the draft keeps the room.
  if (room < 4) {
    const line = `${prompt}${view.text}▌`;
    if (!view.mayPost) return tail(line, w);
    const on = mayPostLabel(true);
    const onW = displayWidth(on) + 1;
    // Narrower still: as much of the label as fits, never an ellipsis in its place.
    if (w <= onW) return `${FG.anomaly}${on.slice(0, w)}${RESET}`;
    return `${FG.anomaly}${on}${RESET} ${tail(line, w - onW)}`;
  }
  const hint = (view.running ? "⏎ steer · Alt-⏎ queue · Ctrl-c abort" : "⏎ send a message").slice(
    0,
    room,
  );
  const shown = view.text === "" ? hint : `${tail(view.text, room - 1)}▌`;
  const draft = view.text === "" ? `${FG.dim}${hint}${RESET}` : shown;
  const gap = " ".repeat(Math.max(1, room - displayWidth(shown) + 1));
  return `${FG.accent}${prompt}${RESET}${draft}${gap}${right}`;
}
