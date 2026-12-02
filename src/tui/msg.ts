// Quick-message — deliver a typed message to a PR's session. A message to a
// PR (`pr-<n>`) goes down the operator control route (`messageRoute`): the
// bot's rounds run in workers, and nothing reads a PR's inject directory any
// more. No other session reads a message at all: the overseer is retired and
// `main` is the daemon container's empty shell — no pi and no inject bridge —
// so a message to either would sit in a mailbox nobody empties. It is refused
// as undelivered, and nothing is written. Never tmux send-keys, never GitHub,
// content verbatim — and never silent: pending → ✓ delivered / ⧗ queued /
// ? unconfirmed / ✖ undelivered on the notice line.
import type { App } from "./app.js";
import { LiveControlSender, type ControlOutcome, type ControlSender } from "./livecontrol.js";

/** The only session names a message is ever addressed to: a PR's, `pr-<n>`. */
export function isValidSessionName(name: string): boolean {
  return prOfSession(name) !== undefined;
}

/** The PR number of a `pr-<n>` session name; undefined for any other name. */
export function prOfSession(name: string): number | undefined {
  const m = /^pr-(\d+)$/.exec(name);
  return m ? Number(m[1]) : undefined;
}

/** How a sent quick-message ended: the sender's last word on it.
 * `undelivered` is a definite non-delivery (a session nothing reads, a
 * refusal). `queued`: the daemon holds it for later. `unconfirmed`: the
 * transport gave no answer that says either way. */
export interface MessageOutcome {
  state: "delivered" | "queued" | "unconfirmed" | "undelivered";
  label: string;
}

/**
 * Where a message to a PR goes, by the PR's `runtime` in status.json. The route
 * is the PR's, never the operator's choice:
 *
 *   worker, answer, idle   the operator control route (`message`), which the
 *                          daemon hands to the PR's host;
 *   debug, takeover        none: the PR's pane is a pi terminal, so the message
 *                          is typed into pi, and the operator is told to focus it;
 *   absent, or any         the control route too: the daemon knows the PR's real
 *   runtime not known      host and answers, queues or refuses with its reason,
 *                          so a runtime the TUI cannot read is never guessed at.
 *
 * There is no tmux route: the bot runs no `pr-<n>` tmux session.
 */
export type MessageRoute = "control" | "terminal";

export function messageRoute(runtime: string | undefined): MessageRoute {
  switch (runtime) {
    case "debug":
    case "takeover":
      return "terminal";
    default:
      return "control";
  }
}

/** A control outcome as the quick-message strip words it. */
function deliveryOf(outcome: ControlOutcome): MessageOutcome {
  const label = outcome.label;
  switch (outcome.state) {
    case "handled":
      return { state: "delivered", label };
    case "queued":
      return { state: "queued", label };
    case "refused":
    case "failed":
      return { state: "undelivered", label };
    default:
      return { state: "unconfirmed", label };
  }
}

export function installMessageHooks(app: App, control?: ControlSender): void {
  const c = control ?? new LiveControlSender(app.cfg, app.ssh);
  app.hooks.message = (session, theApp) => theApp.openMessageBox(session);
  app.hooks.sendMessage = async (session, text, theApp) => {
    const last = await sendMessage(c, session, text, theApp);
    theApp.notice(last.label);
    return last;
  };
}

async function sendMessage(
  c: ControlSender,
  session: string,
  text: string,
  theApp: App,
): Promise<MessageOutcome> {
  if (!isValidSessionName(session))
    return {
      state: "undelivered",
      label: `✖ msg ${session} undelivered (no session there reads a message — only a PR's does, pr-<n>)`,
    };
  const pr = prOfSession(session) as number;
  if (messageRoute(theApp.runtimeOf(pr)) === "terminal")
    return {
      state: "undelivered",
      label: `✖ msg ${session} not sent: #${pr} runs inside pi (${theApp.runtimeOf(pr)}) — focus its pane (⏎) and type in pi`,
    };
  try {
    const outcome = await c.send({ kind: "message", pr, text }, (state, label) => {
      if (state === "pending") theApp.notice(label);
    });
    return deliveryOf(outcome);
  } catch (err) {
    // A transport can throw after the write, or even after its receipt:
    // delivery is unknown, and a failed action result must not invite a
    // duplicate resend.
    return {
      state: "unconfirmed",
      label: `? msg ${session} unconfirmed (${err instanceof Error ? err.message : String(err)}) — check the session; do not re-send`,
    };
  }
}

/**
 * A quick-message sent on the companion's behalf (the action channel's
 * `msg_session`): REJECTS only on a definite
 * non-delivery (a session nothing reads, a refusal, no sender wired)
 * and otherwise resolves with the sender's label —
 * delivered, queued behind a busy session, or unconfirmed — so the action's
 * result file says what became of the message, and a message still queued
 * is never reported as a failure to be re-sent.
 */
export async function deliverMessage(app: App, session: string, text: string): Promise<string> {
  const send = app.hooks.sendMessage;
  if (!send) throw new Error(`✖ msg ${session} undelivered (sender not wired)`);
  const outcome = await send(session, text, app);
  if (!outcome) return `? msg ${session} sent, delivery unconfirmed`;
  if (outcome.state === "undelivered") throw new Error(outcome.label);
  return outcome.label;
}
