import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { daemonHome, stackRoot, stateHome } from "../src/homes.js";
import { firstRunMarkerPath } from "../src/onboard/engine.js";
import { tuiHelpMarker, tuiStatePaths } from "../src/tui/index.js";
import { TUI_DEFAULTS } from "../src/config.js";
import { App } from "../src/tui/app.js";
import {
  deliverMessage,
  installMessageHooks,
  isValidSessionName,
  messageRoute,
} from "../src/tui/msg.js";
import {
  currentDigestFile,
  digestCatArgv,
  digestKeys,
  digestListArgv,
  digestToday,
  parseDigestList,
  renderDigestTab,
  SshDigestFetcher,
  styleDigestLine,
  type DigestState,
} from "../src/tui/digesttab.js";
import { HEADING, MUTED, WARN } from "../src/tui/design.js";
import { displayWidth, stripAnsi } from "../src/tui/paint.js";
import type { ControlRequest, ControlSender } from "../src/tui/livecontrol.js";
import type { PrRuntime, StatusSnapshot } from "../src/state.js";
import type { RemoteResult, SshRunner } from "../src/tui/remote.js";
import { learningRig, settle } from "./helpers/tui-rig.js";

const ok = (stdout: string): RemoteResult => ({ ok: true, stdout, stderr: "", code: 0 });
/** `n` numbered document lines, `line 01 …` onward. */
const longDigestBody = (n: number): string =>
  Array.from({ length: n }, (_, i) => `- line ${String(i + 1).padStart(2, "0")} of the day`).join(
    "\n",
  );
const fail = (): RemoteResult => ({ ok: false, stdout: "", stderr: "", code: 1 });

function fakeStreams() {
  const out = new EventEmitter() as any;
  let buf = "";
  out.columns = 100;
  out.rows = 24;
  out.write = (s: string) => ((buf += s), true);
  const input = new EventEmitter() as any;
  input.isTTY = false;
  input.resume = () => {};
  input.pause = () => {};
  input.setRawMode = () => {};
  return {
    out,
    input,
    written: () => buf,
    type: (s: string | Buffer) => input.emit("data", Buffer.from(s)),
  };
}

// ---- which sessions read a message --------------------------------------------

/** A control sender that records each request and answers `state`. */
function recordingControl(state: "handled" | "queued" | "refused" = "handled") {
  const sent: ControlRequest[] = [];
  const control: ControlSender = {
    async send(req, onState) {
      sent.push(req);
      onState("pending", `→ ${req.kind} #${req.pr} pending…`);
      const label =
        state === "handled"
          ? `✓ ${req.kind} #${req.pr} delivered`
          : state === "queued"
            ? `⧗ ${req.kind} #${req.pr} queued — do not re-send`
            : `✖ ${req.kind} #${req.pr} refused (x)`;
      return { state, label };
    },
  };
  return { sent, control };
}

// `main` is the daemon container's empty shell and the overseer is retired:
// no pi and no inject bridge reads either, so a message to them would sit in
// a mailbox nobody empties. MUTATION: accept "main" in isValidSessionName, or
// route a non-PR session anywhere but a refusal — this fails.
describe("quick-message targets", () => {
  it("a PR's session is the only one that reads a message", () => {
    expect(isValidSessionName("pr-5012")).toBe(true);
    for (const name of ["main", "overseer", "pr-5012; rm -rf /", "../overseer", "pr-", ""])
      expect(isValidSessionName(name), name).toBe(false);
  });

  it("a message to any other session is undelivered, says why, and writes nothing", async () => {
    const streams = fakeStreams();
    const ssh: string[][] = [];
    const app = new App(
      TUI_DEFAULTS,
      async (_h, argv) => {
        ssh.push(argv);
        return ok("");
      },
      streams.out,
      streams.input,
    );
    const { sent, control } = recordingControl();
    installMessageHooks(app, control);
    for (const session of ["main", "overseer"]) {
      const out = await app.hooks.sendMessage!(session, "look", app);
      expect(out).toEqual({
        state: "undelivered",
        label: `✖ msg ${session} undelivered (no session there reads a message — only a PR's does, pr-<n>)`,
      });
      expect(app.view.noticeLine).toBe(out?.label);
      await expect(deliverMessage(app, session, "look")).rejects.toThrow(/undelivered/);
    }
    expect(sent).toEqual([]);
    expect(ssh).toEqual([]);
  });
});

// ---- the input box flow through the App ------------------------------------

// The action channel's message verbs read the sender's LAST word: delivered,
// queued and unconfirmed resolve with their label; only a definite
// non-delivery (undelivered, no sender) rejects — a failed
// result file asks the companion to re-send, and a queued message re-sent is
// delivered twice.
// MUTATION: reject on any state but delivered — the queued case goes red.
describe("deliverMessage — the outcome the action result carries", () => {
  it("resolves on delivered or queued, rejects on definite non-delivery", async () => {
    const streams = fakeStreams();
    const app = new App(TUI_DEFAULTS, async () => ok(""), streams.out, streams.input);
    installMessageHooks(app, recordingControl("handled").control);
    await expect(deliverMessage(app, "pr-7", "hi")).resolves.toBe("✓ message #7 delivered");
    installMessageHooks(app, recordingControl("queued").control);
    await expect(deliverMessage(app, "pr-7", "hi")).resolves.toMatch(/queued .* do not re-send/);
    installMessageHooks(app, recordingControl("refused").control);
    await expect(deliverMessage(app, "pr-7", "hi")).rejects.toThrow(/refused/);
    installMessageHooks(app, {
      send: async () => {
        throw new Error("ssh died");
      },
    });
    await expect(deliverMessage(app, "pr-7", "hi")).resolves.toMatch(/unconfirmed \(ssh died\)/);
    expect(app.view.noticeLine).toContain("do not re-send");
    app.hooks.sendMessage = undefined;
    await expect(deliverMessage(app, "pr-7", "hi")).rejects.toThrow(/not wired/);
  });
});

describe("quick-message input box", () => {
  it("m opens the box, typing edits, ⏎ hands the verbatim text to the control route", async () => {
    const streams = fakeStreams();
    const sshOk: SshRunner = async () => ok("");
    const app = new App(TUI_DEFAULTS, sshOk, streams.out, streams.input);
    const sent: ControlRequest[] = [];
    installMessageHooks(app, {
      async send(req) {
        sent.push(req);
        return { state: "handled", label: `✓ ${req.kind} #${req.pr} delivered` };
      },
    });
    app.view.snapshot = {
      written_at: "",
      dry_run: true,
      prs: [{ number: 5012, state: "reviewing", title: "t", head_sha: "x", stale_recheck: 0 }],
      running_rounds: 0,
      total_spend_usd: 0,
      heartbeat: "",
    };
    const running = app.run();
    streams.type("m");
    expect(app.view.inputBox?.target).toBe("#5012 (a message to its session)");
    streams.type("hi");
    streams.type(Buffer.from("\x1b\r")); // Alt-⏎ newline
    streams.type("there");
    streams.type("\r");
    await settle();
    expect(sent).toEqual([{ kind: "message", pr: 5012, text: "hi\nthere" }]);
    expect(app.view.inputBox).toBeUndefined();
    expect(app.view.noticeLine).toBe("✓ message #5012 delivered");
    streams.type("q");
    streams.type("y"); // q asks before it quits
    await running;
  });

  // ⏎ empties the box at once. A message that definitively did not land
  // (refused, failed, no sender) comes back to retry — as the viewer's input
  // line gives its own back — while one that may have landed (queued,
  // unconfirmed) does not: a retry could deliver it twice. MUTATION: drop the
  // give-back in App.handleMessageBoxKey's ⏎ — the refused text is gone, red.
  it.each([
    ["refused", true],
    ["queued", false],
    ["handled", false],
  ] as const)("a %s message comes back to its box: %s", async (state, back) => {
    const streams = fakeStreams();
    const app = new App(TUI_DEFAULTS, async () => fail(), streams.out, streams.input);
    installMessageHooks(app, recordingControl(state).control);
    app.view.snapshot = twoPrs([7]);
    const running = app.run();
    streams.type("m");
    streams.type("look at the lock again");
    streams.type("\r");
    await settle();
    expect(app.view.inputBox).toBeUndefined();
    streams.type("m");
    expect(app.view.inputBox?.text).toBe(back ? "look at the lock again" : "");
    if (back) expect(app.view.noticeLine).toContain("refused");
    streams.type(Buffer.from("\x1b"));
    app.quit();
    await running;
  });

  it("a refusal never overwrites a draft typed since, and goes nowhere once the board moved on", async () => {
    const streams = fakeStreams();
    const app = new App(TUI_DEFAULTS, async () => fail(), streams.out, streams.input);
    let answer: (o: { state: "refused"; label: string }) => void = () => {};
    installMessageHooks(app, { send: () => new Promise((r) => (answer = r)) });
    app.view.snapshot = twoPrs([7, 8]);
    const running = app.run();
    // A new draft typed in the reopened box while the first is out: kept.
    streams.type("m");
    streams.type("first");
    streams.type("\r");
    streams.type("m");
    streams.type("second");
    answer({ state: "refused", label: "✖ message #7 refused (x)" });
    await settle();
    expect(app.view.inputBox?.text).toBe("second");
    streams.type(Buffer.from("\x1b")); // kept as #7's draft
    streams.type("j"); // board navigation drops it
    streams.type("k");
    // The board moved on before the refusal: the text belonged to #7.
    streams.type("m");
    streams.type("third");
    streams.type("\r");
    streams.type("j");
    answer({ state: "refused", label: "✖ message #7 refused (x)" });
    await settle();
    streams.type("m");
    expect(app.view.inputBox?.target).toBe("#8 (a message to its session)");
    expect(app.view.inputBox?.text).toBe("");
    streams.type(Buffer.from("\x1b"));
    app.quit();
    await running;
  });

  it("with no sender wired the message stays in the box's draft", () => {
    const streams = fakeStreams();
    const app = new App(TUI_DEFAULTS, async () => fail(), streams.out, streams.input);
    const key = (s: string): void =>
      (app as unknown as { handleInput(b: Buffer): void }).handleInput(Buffer.from(s));
    app.view.snapshot = twoPrs([7]);
    app.openMessageBox("pr-7");
    key("nobody hears this");
    key("\r");
    expect(app.view.noticeLine).toContain("sender not wired");
    app.openMessageBox("pr-7");
    expect(app.view.inputBox?.text).toBe("nobody hears this");
  });

  it("Esc cancels and preserves the draft until board navigation", async () => {
    const streams = fakeStreams();
    const app = new App(TUI_DEFAULTS, async () => fail(), streams.out, streams.input);
    installMessageHooks(app, recordingControl().control);
    app.view.snapshot = {
      written_at: "",
      dry_run: true,
      prs: [
        { number: 1, state: "reviewing", title: "a", head_sha: "x", stale_recheck: 0 },
        { number: 2, state: "reviewing", title: "b", head_sha: "x", stale_recheck: 0 },
      ],
      running_rounds: 0,
      total_spend_usd: 0,
      heartbeat: "",
    };
    const running = app.run();
    streams.type("m");
    streams.type("draft");
    streams.type(Buffer.from("\x1b")); // Esc
    expect(app.view.inputBox).toBeUndefined();
    streams.type("m"); // reopen: draft preserved
    expect(app.view.inputBox?.text).toBe("draft");
    streams.type(Buffer.from("\x1b"));
    streams.type("j"); // board navigation drops the draft
    streams.type("m");
    expect(app.view.inputBox?.text).toBe("");
    streams.type(Buffer.from("\x1b"));
    streams.type("q");
    streams.type("y"); // q asks before it quits
    await running;
  });

  const twoPrs = (numbers: number[]): StatusSnapshot => ({
    written_at: "",
    dry_run: true,
    prs: numbers.map((number) => ({
      number,
      state: "reviewing",
      title: `pr ${number}`,
      head_sha: "x",
      stale_recheck: 0,
    })),
    running_rounds: 0,
    total_spend_usd: 0,
    heartbeat: "",
  });

  // The poll moves the selection too: the selected PR closed, the board lands
  // on the next row, and nothing typed for the closed PR may follow it there.
  it("a poll that moves the selection off a closed PR never carries its draft into the next PR's box", async () => {
    const streams = fakeStreams();
    const app = new App(TUI_DEFAULTS, async () => fail(), streams.out, streams.input);
    installMessageHooks(app, recordingControl().control);
    const poll = (s: StatusSnapshot): void => {
      app.poller.state.snapshot = s;
      (app as unknown as { onPoll(): void }).onPoll();
    };
    const running = app.run();
    app.poller.stop(); // only these polls
    poll(twoPrs([1, 2]));
    expect(app.currentPr()).toBe(1);
    streams.type("m");
    streams.type("for #1 only");
    streams.type(Buffer.from("\x1b")); // Esc keeps the draft
    poll(twoPrs([2])); // #1 closed
    expect(app.currentPr()).toBe(2);
    streams.type("m");
    expect(app.view.inputBox?.target).toBe("#2 (a message to its session)");
    expect(app.view.inputBox?.text).toBe("");
    streams.type(Buffer.from("\x1b"));
    app.quit();
    await running;
  });

  // A character outside the BMP is two UTF-16 code units; Backspace takes the
  // whole character, in a message and in a tab prompt (the same box).
  // MUTATION: slice one code unit off on Backspace — red (a lone surrogate).
  it("Backspace deletes a whole character, a supplementary one included", () => {
    const streams = fakeStreams();
    const app = new App(TUI_DEFAULTS, async () => fail(), streams.out, streams.input);
    const key = (s: string): void =>
      (app as unknown as { handleInput(b: Buffer): void }).handleInput(Buffer.from(s));
    app.openMessageBox("pr-1");
    key("ok 👍");
    key("\x7f");
    expect(app.view.inputBox?.text).toBe("ok ");
    key("\x1b");
    app.promptInput("edit memory", "lesson 𝔸", () => {});
    key("\b");
    expect(app.view.inputBox?.text).toBe("lesson ");
    key("\x7f");
    expect(app.view.inputBox?.text).toBe("lesson");
  });

  // One character as the operator sees it can be several code points (a
  // skin tone, a flag, a ZWJ sequence, a combining mark): Backspace takes the
  // whole cluster, in a message and in a tab prompt. MUTATION: drop one code
  // point on Backspace in App.handleMessageBoxKey — a lone modifier or half a
  // flag is left, and this fails.
  it("Backspace deletes a whole grapheme cluster, never part of one", () => {
    const streams = fakeStreams();
    const app = new App(TUI_DEFAULTS, async () => fail(), streams.out, streams.input);
    const key = (s: string): void =>
      (app as unknown as { handleInput(b: Buffer): void }).handleInput(Buffer.from(s));
    for (const cluster of ["👍🏽", "🇵🇱", "👨‍👩‍👧", "é"]) {
      app.openMessageBox("pr-1");
      key(`ok ${cluster}`);
      key("\x7f");
      expect(app.view.inputBox?.text, cluster).toBe("ok ");
      app.view.inputBox = undefined; // closed without a draft: the next box opens empty
    }
    app.promptInput("edit memory", "lesson 🇵🇱", () => {});
    key("\b");
    expect(app.view.inputBox?.text).toBe("lesson ");
  });

  // MUTATION: restore the draft into whichever session's box opens next — red.
  it("a cancelled draft reopens only in the box of the session it was typed for", () => {
    const streams = fakeStreams();
    const app = new App(TUI_DEFAULTS, async () => fail(), streams.out, streams.input);
    const key = (s: string): void =>
      (app as unknown as { handleInput(b: Buffer): void }).handleInput(Buffer.from(s));
    app.openMessageBox("pr-1");
    key("for #1 only");
    key("\x1b");
    app.openMessageBox("pr-2");
    expect(app.view.inputBox?.text).toBe("");
    app.openMessageBox("pr-1"); // straight back, no Esc on #2's empty box
    expect(app.view.inputBox?.text).toBe("for #1 only");
  });

  // Sibling: another PR's detail starts at its top on every route the
  // selection moves by, the poll's included. MUTATION: set selectedPr in
  // onPoll without the selection bookkeeping — red.
  it("a poll that moves the selection starts the next PR's detail at its top", () => {
    const streams = fakeStreams();
    const app = new App(TUI_DEFAULTS, async () => fail(), streams.out, streams.input);
    const poll = (s: StatusSnapshot): void => {
      app.poller.state.snapshot = s;
      (app as unknown as { onPoll(): void }).onPoll();
    };
    poll(twoPrs([1, 2]));
    app.view.detailScroll = 12;
    poll(twoPrs([1, 2])); // the same PR stays selected: the operator's scroll stays
    expect(app.view.detailScroll).toBe(12);
    poll(twoPrs([2]));
    expect(app.currentPr()).toBe(2);
    expect(app.view.detailScroll).toBe(0);
  });
});

// ---- digest tab -------------------------------------------------------------

describe("digest tab", () => {
  it("builds read-only ls/cat argv inside the container", () => {
    expect(digestListArgv(TUI_DEFAULTS).join(" ")).toContain(
      "ls '/opt/quickreview/sandbox/digest'",
    );
    expect(digestCatArgv(TUI_DEFAULTS, "2026-08-13.md").join(" ")).toContain(
      "cat '/opt/quickreview/sandbox/digest/2026-08-13.md'",
    );
  });

  it("parses and sorts the digest listing, ignoring foreign files", () => {
    expect(parseDigestList("2026-08-12.md\njunk.txt\n2026-08-13.md\n")).toEqual([
      "2026-08-12.md",
      "2026-08-13.md",
    ]);
  });

  it("a failed listing is UNDEFINED, an empty directory is an empty list — the two are different facts", async () => {
    const dead = new SshDigestFetcher(TUI_DEFAULTS, async () => fail());
    expect(await dead.list()).toBeUndefined();
    const empty = new SshDigestFetcher(TUI_DEFAULTS, async () => ok(""));
    expect(await empty.list()).toEqual([]);
  });

  it("pages older/newer through currentDigestFile", () => {
    const st: DigestState = {
      files: ["2026-08-11.md", "2026-08-12.md", "2026-08-13.md"],
      back: 0,
      scroll: 0,
    };
    expect(currentDigestFile(st)).toBe("2026-08-13.md");
    st.back = 2;
    expect(currentDigestFile(st)).toBe("2026-08-11.md");
  });

  it("offers a page key only when there is a page that way", () => {
    const files = ["2026-08-11.md", "2026-08-12.md"];
    expect(digestKeys({ files, back: 0, scroll: 0 }).bar.map((b) => b.key)).toEqual(["["]);
    expect(digestKeys({ files, back: 1, scroll: 0 }).bar.map((b) => b.key)).toEqual(["]"]);
    expect(digestKeys({ files: [], back: 0, scroll: 0 }).bar).toEqual([]);
    expect(digestKeys({ back: 0, scroll: 0 }).bar).toEqual([]);
    // No page list (a refresh in flight, or a failed listing) is no page,
    // however far back the reader was.
    expect(digestKeys({ back: 1, scroll: 0 }).bar).toEqual([]);
    expect(digestKeys({ back: 2, scroll: 0, listError: "could not list" }).bar).toEqual([]);
  });

  it("tags only the immediately preceding day as yesterday", () => {
    const render = (file: string, today: string) =>
      renderDigestTab({ files: [file], back: 0, scroll: 0, content: "x" }, true, today, 100, 24)
        .lines.map(stripAnsi)
        .join("\n");
    expect(render("2026-02-28.md", "2026-03-01")).toContain("digest 2026-02-28 (yesterday)");
    expect(render("2025-12-31.md", "2026-01-01")).toContain("digest 2025-12-31 (yesterday)");
    const old = render("2026-07-01.md", "2026-08-13");
    expect(old).toContain("digest 2026-07-01");
    expect(old).not.toContain("(yesterday)");
    expect(render("2026-08-13.md", "2026-08-13")).not.toContain("(yesterday)");
  });

  // One full-width column, with no awaiting-you panel, attach hint or click
  // zone — a document is read, not chosen from.
  it("styles headings and renders one full-width column with the yesterday tag", () => {
    expect(stripAnsi(styleDigestLine("# Reviews"))).toBe("Reviews");
    const st: DigestState = {
      files: ["2026-08-12.md"],
      back: 0,
      scroll: 0,
      content: "# Reviews\n6 PRs · 9 rounds",
    };
    const frame = renderDigestTab(st, true, "2026-08-13", 100, 24);
    const text = frame.lines.map(stripAnsi).join("\n");
    expect(text).toContain("digest 2026-08-12 (yesterday)");
    expect(text).toContain("1 days");
    expect(text).toContain("Reviews");
    expect(text).not.toContain("AWAITING YOU");
    expect(text).toContain("[3 digest]");
    expect(frame.zones).toEqual([]);
    // No interior divider: the body is one box row across the whole width.
    const body = frame.lines.map(stripAnsi)[2]!;
    expect(body.slice(1, -1)).not.toContain("│");
  });

  // A line wider than the tab is wrapped onto the rows below it, so its tail
  // is reachable by j/k — a cut at the border would hide it for good, since
  // the digest only scrolls vertically.
  it("wraps a line wider than the tab, so its tail is on screen rather than cut off", () => {
    const long = `- #5308 ${"word ".repeat(40)}TAILWORD`;
    const st: DigestState = {
      files: ["2026-08-12.md"],
      back: 0,
      scroll: 0,
      content: `# ${"Heading ".repeat(15)}HEADTAIL\n${long}\n    indented ${"x ".repeat(50)}INDENTTAIL`,
    };
    const frame = renderDigestTab(st, true, "2026-08-13", 60, 24);
    const text = frame.lines.map(stripAnsi).join("\n");
    expect(text).toContain("TAILWORD");
    expect(text).toContain("HEADTAIL");
    expect(text).toContain("INDENTTAIL");
    // Continuation rows keep the line's indent, and a heading stays a heading.
    const rows = frame.lines.map(stripAnsi);
    for (const r of rows.slice(1, -1)) expect(r).not.toContain("…"); // nothing cut at the border
    const tail = rows.find((r) => r.includes("INDENTTAIL"))!;
    expect(tail.startsWith("│     ")).toBe(true);
    const headRows = frame.lines.filter((l) => stripAnsi(l).includes("Heading"));
    expect(headRows.length).toBeGreaterThan(1);
    for (const r of headRows) expect(r).toContain(HEADING);
    for (const line of frame.lines) expect(displayWidth(line)).toBe(60);
  });

  // The status lines in the document's place are read whole too: a cause
  // cut at the border is the part of it the operator needed. MUTATION: make
  // digesttab.ts statusRows return the status as one row — the tail is cut, red.
  it.each<[string, DigestState, string]>([
    [
      "could not list",
      {
        back: 0,
        scroll: 0,
        listError: "ssh: connect to host vm port 22: Connection timed out after 30 s LISTTAIL",
      },
      "could not read — ssh: connect to host vm port 22: Connection timed out after 30 s LISTTAIL · r retries",
    ],
    [
      "could not read",
      {
        files: ["2026-08-12.md"],
        back: 0,
        scroll: 0,
        contentError: "cat: permission denied while reading the digest file READTAIL",
      },
      "could not read — cat: permission denied while reading the digest file READTAIL · r retries",
    ],
    [
      "loading",
      { files: ["2026-08-12-with-a-long-name-LOADTAIL.md"], back: 0, scroll: 0 },
      "loading 2026-08-12-with-a-long-name-LOADTAIL.md…",
    ],
    [
      "none yet",
      { files: [], back: 0, scroll: 0 },
      "none yet — the EOD sweep writes digest/<date>.md once a day, at [eod] time",
    ],
  ])("a %s status wider than the tab wraps onto the rows below, never cut", (_k, st, whole) => {
    const frame = renderDigestTab(st, false, "2026-08-13", 40, 24);
    const words = (t: string): string => t.replace(/[│\s]/g, "");
    const rows = frame.lines.slice(1, -1);
    const first = rows.findIndex((l) => stripAnsi(l).includes(whole.split(" ")[0]!));
    const painted: string[] = [];
    for (let i = first; i >= 0 && i < rows.length && words(stripAnsi(rows[i]!)) !== ""; i++)
      painted.push(rows[i]!);
    expect(painted.length).toBeGreaterThan(1); // it took more than one row
    // Every character of the status is on screen, in order: nothing was cut.
    expect(words(painted.map(stripAnsi).join(""))).toBe(words(whole));
    // Every row of it keeps the status's colour.
    const style = whole.startsWith("could not read") ? WARN : MUTED;
    for (const l of painted) expect(l).toContain(style);
    for (const line of frame.lines) expect(displayWidth(line)).toBe(40);
  });

  it("paints no carriage return or terminal control from the document", () => {
    const st: DigestState = {
      files: ["2026-08-12.md"],
      back: 0,
      scroll: 0,
      content: "# Reviews\r\nline two\x1b[2Jtail\r\n",
    };
    const painted = renderDigestTab(st, true, "2026-08-13", 100, 24).lines.join("\n");
    expect(painted).not.toContain("\r");
    expect(painted).not.toContain("\x1b[2J");
    expect(stripAnsi(painted)).toContain("line two");
  });

  it("says which of the three empties it is: not listed, could not list, none written", () => {
    const unread = stripAnsi(
      renderDigestTab({ back: 0, scroll: 0 }, false, "2026-08-13", 100, 24).lines.join("\n"),
    );
    expect(unread).toContain("digest — ── — days");
    expect(unread).toContain("not read yet — listing digest/ on the VM");
    const failed = stripAnsi(
      renderDigestTab(
        { back: 0, scroll: 0, listError: "the digest directory could not be listed over ssh" },
        false,
        "2026-08-13",
        100,
        24,
      ).lines.join("\n"),
    );
    expect(failed).toContain(
      "could not read — the digest directory could not be listed over ssh · r retries",
    );
    expect(failed).not.toContain("none yet");
    const none = stripAnsi(
      renderDigestTab({ files: [], back: 0, scroll: 0 }, false, "2026-08-13", 100, 24).lines.join(
        "\n",
      ),
    );
    expect(none).toContain("0 days");
    expect(none).toContain("none yet — the EOD sweep writes digest/<date>.md once a day");
    expect(none).not.toContain("18:00");
  });

  it("names the CONFIGURED sweep schedule, never a fixed one", () => {
    const none = stripAnsi(
      renderDigestTab({ files: [], back: 0, scroll: 0 }, false, "2026-08-13", 100, 24, {
        time: "07:30",
        timezone: "UTC",
      }).lines.join("\n"),
    );
    expect(none).toContain("the EOD sweep writes digest/<date>.md at 07:30 UTC");
    expect(none).not.toContain("Warsaw");
  });

  it("counts 'yesterday' in the sweep's zone, not in UTC", () => {
    // 00:30 in Warsaw on the 14th is still the 13th in UTC.
    const now = new Date("2026-08-13T22:30:00Z");
    const eod = { time: "18:00", timezone: "Europe/Warsaw" };
    expect(digestToday(now, eod)).toBe("2026-08-14");
    expect(digestToday(now)).toBe("2026-08-13");
    const frame = renderDigestTab(
      { files: ["2026-08-13.md"], back: 0, scroll: 0, content: "# day" },
      false,
      digestToday(now, eod),
      100,
      24,
      eod,
    );
    expect(stripAnsi(frame.lines.join("\n"))).toContain("(yesterday)");
  });

  it("an existing digest directory that cannot be listed is a failed read, not an empty one", () => {
    const script = digestListArgv(TUI_DEFAULTS).at(-1)!;
    expect(script).toBe(
      "[ -d '/opt/quickreview/sandbox/state' ] || exit 3; if [ -e '/opt/quickreview/sandbox/digest' ]; then ls '/opt/quickreview/sandbox/digest'; fi",
    );
    expect(script).not.toContain("|| true");
  });

  it("the installed tab pages with [ / ] and scrolls with j/k — and a boundary key is neither consumed nor offered", async () => {
    // A document taller than the body, so j/k have somewhere to go.
    const rig = learningRig({
      digestFetcher: {
        list: async () => ["2026-08-19.md", "2026-08-20.md"],
        read: async (f) => `# digest ${f}\n${longDigestBody(60)}`,
      },
    });
    rig.app.tab = "digest";
    const tab = rig.app.hooks.tabs.digest!;
    tab.screen(rig.app, 100, 24);
    await settle();
    expect(rig.learning.store.digest.files).toEqual(["2026-08-19.md", "2026-08-20.md"]);
    expect(stripAnsi(tab.screen(rig.app, 100, 24).render())).toContain("digest 2026-08-20.md");
    expect(tab.key(rig.app, { kind: "newer" })).toBe(false); // already on the newest
    expect(rig.app.registeredKeys().has("]")).toBe(false);
    expect(tab.key(rig.app, { kind: "older" })).toBe(true);
    await settle();
    expect(rig.learning.store.digest.back).toBe(1);
    expect(stripAnsi(tab.screen(rig.app, 100, 24).render())).toContain("digest 2026-08-19.md");
    expect(rig.app.registeredKeys().has("]")).toBe(true);
    expect(rig.app.registeredKeys().has("[")).toBe(false);
    tab.key(rig.app, { kind: "down" });
    tab.key(rig.app, { kind: "down", arrow: true });
    expect(rig.learning.store.digest.scroll).toBe(2);
    tab.key(rig.app, { kind: "up" });
    expect(rig.learning.store.digest.scroll).toBe(1);
  });

  it("a refresh from an older day offers no ] while the days are unlisted, nor after the listing fails", async () => {
    // `r` drops the page list but keeps how far back the reader was; a `]`
    // registered from `back` alone is a key pageDigest refuses, and a refused
    // printable must reach the companion column instead. MUTATION: drop the
    // `files === undefined` early return in digestKeys — this fails.
    let lists = 0;
    let release!: (files: string[] | undefined) => void;
    const rig = learningRig({
      digestFetcher: {
        list: () =>
          ++lists === 1
            ? Promise.resolve(["2026-08-19.md", "2026-08-20.md"])
            : new Promise((r) => (release = r)),
        read: async (f) => `# ${f}`,
      },
    });
    rig.app.tab = "digest";
    const tab = rig.app.hooks.tabs.digest!;
    tab.screen(rig.app, 100, 24);
    await settle();
    expect(tab.key(rig.app, { kind: "older" })).toBe(true);
    await settle();
    expect(rig.app.registeredKeys().has("]")).toBe(true);
    tab.key(rig.app, { kind: "refresh" });
    await settle(); // the listing has started and is still out
    expect(lists).toBe(2);
    expect(rig.learning.store.digest.files).toBeUndefined();
    expect(rig.learning.store.digest.back).toBe(1);
    expect(rig.app.registeredKeys().has("]")).toBe(false);
    expect(tab.key(rig.app, { kind: "newer" })).toBe(false);
    release(undefined); // the listing fails: still no page list
    await settle();
    expect(rig.learning.store.digest.listError).toBeDefined();
    expect(rig.app.registeredKeys().has("]")).toBe(false);
  });

  // Scrolling past the last page must not bank presses the frame cannot
  // show: the first ↑ after a run of ↓ at the bottom moves the page.
  it("j at the bottom of the document stops there, so the next k scrolls back at once", async () => {
    const rig = learningRig({
      digestFetcher: {
        list: async () => ["2026-08-20.md"],
        read: async () => longDigestBody(60),
      },
    });
    rig.app.tab = "digest";
    const tab = rig.app.hooks.tabs.digest!;
    tab.screen(rig.app, 100, 24);
    await settle();
    const top = stripAnsi(tab.screen(rig.app, 100, 24).render());
    expect(top).toContain("line 01 ");
    for (let i = 0; i < 200; i++) tab.key(rig.app, { kind: "down" });
    const bottom = stripAnsi(tab.screen(rig.app, 100, 24).render());
    expect(bottom).toContain("line 60 ");
    const max = rig.learning.store.digest.scroll;
    expect(max).toBeLessThan(60);
    expect(max).toBeGreaterThan(0);
    // One more ↓ at the bottom changes nothing; one ↑ moves the page.
    tab.key(rig.app, { kind: "down" });
    expect(rig.learning.store.digest.scroll).toBe(max);
    tab.key(rig.app, { kind: "up" });
    expect(rig.learning.store.digest.scroll).toBe(max - 1);
    const up = stripAnsi(tab.screen(rig.app, 100, 24).render());
    expect(up).not.toEqual(bottom);
    expect(up).not.toContain("line 60 ");
    // A taller frame that holds the whole document scrolls back to its top:
    // the stored offset follows what is painted.
    const all = stripAnsi(tab.screen(rig.app, 100, 80).render());
    expect(rig.learning.store.digest.scroll).toBe(0);
    expect(all).toContain("line 01 ");
    expect(all).toContain("line 60 ");
  });

  it("a failed CONTENT read is unreadable, never 'loading' forever — and r asks again", async () => {
    let dead = true;
    const rig = learningRig({
      digestFetcher: {
        list: async () => ["2026-08-20.md"],
        read: async (f) => (dead ? undefined : `# digest ${f}`),
      },
    });
    rig.app.tab = "digest";
    const tab = rig.app.hooks.tabs.digest!;
    tab.screen(rig.app, 100, 24);
    await settle();
    let screen = stripAnsi(tab.screen(rig.app, 100, 24).render());
    expect(screen).not.toContain("loading 2026-08-20.md");
    expect(screen).toContain("could not read — 2026-08-20.md could not be read over ssh");
    dead = false;
    tab.key(rig.app, { kind: "refresh" });
    await settle();
    screen = stripAnsi(tab.screen(rig.app, 100, 24).render());
    expect(screen).toContain("digest 2026-08-20");
    expect(screen).not.toContain("could not read");
  });

  it("a slow read for a day paged away from never lands under another day's heading", async () => {
    const pending = new Map<string, (text: string) => void>();
    const rig = learningRig({
      digestFetcher: {
        list: async () => ["2026-08-18.md", "2026-08-19.md", "2026-08-20.md"],
        read: (f) => new Promise((res) => pending.set(f, res)),
      },
    });
    rig.app.tab = "digest";
    const tab = rig.app.hooks.tabs.digest!;
    tab.screen(rig.app, 100, 24);
    await settle();
    pending.get("2026-08-20.md")!("# body of 2026-08-20");
    await settle();
    tab.key(rig.app, { kind: "older" }); // → 08-19, read A in flight
    tab.key(rig.app, { kind: "older" }); // → 08-18, read B in flight
    pending.get("2026-08-18.md")!("# body of 2026-08-18");
    await settle();
    pending.get("2026-08-19.md")!("# body of 2026-08-19"); // A lands LAST
    await settle();
    const screen = stripAnsi(tab.screen(rig.app, 100, 24).render());
    expect(screen).toContain("digest 2026-08-18");
    expect(screen).toContain("body of 2026-08-18");
    expect(screen).not.toContain("body of 2026-08-19");
  });

  it("paged away and back, a stale read of the same day never overwrites the fresh one", async () => {
    const pending: Array<[string, (text: string | undefined) => void]> = [];
    const rig = learningRig({
      digestFetcher: {
        list: async () => ["2026-08-19.md", "2026-08-20.md"],
        read: (f) => new Promise((res) => pending.push([f, res])),
      },
    });
    rig.app.tab = "digest";
    const tab = rig.app.hooks.tabs.digest!;
    tab.screen(rig.app, 100, 24);
    await settle();
    pending.shift()![1]("# body of 2026-08-20");
    await settle();
    tab.key(rig.app, { kind: "older" }); // → 08-19, read A in flight
    tab.key(rig.app, { kind: "newer" }); // → 08-20, read B in flight
    tab.key(rig.app, { kind: "older" }); // → 08-19, read C in flight
    const [a, b, c] = pending.splice(0);
    expect([a![0], b![0], c![0]]).toEqual(["2026-08-19.md", "2026-08-20.md", "2026-08-19.md"]);
    c![1]("# fresh body of 2026-08-19");
    await settle();
    a![1](undefined); // the stale read of the SAME day fails last
    b![1]("# body of 2026-08-20");
    await settle();
    const screen = stripAnsi(tab.screen(rig.app, 100, 24).render());
    expect(screen).toContain("fresh body of 2026-08-19");
    expect(screen).not.toContain("could not read");
  });

  it("a refresh that finds a newer day never shows the old day's text under its heading", async () => {
    let files = ["2026-08-19.md"];
    const pending = new Map<string, (text: string) => void>();
    const rig = learningRig({
      digestFetcher: {
        list: async () => files,
        read: (f) => new Promise((res) => pending.set(f, res)),
      },
    });
    rig.app.tab = "digest";
    const tab = rig.app.hooks.tabs.digest!;
    tab.screen(rig.app, 100, 24);
    await settle();
    pending.get("2026-08-19.md")!("# body of 2026-08-19");
    await settle();
    files = ["2026-08-19.md", "2026-08-20.md"]; // today's digest lands
    tab.key(rig.app, { kind: "refresh" });
    await settle(); // listed; today's read still in flight
    const screen = stripAnsi(tab.screen(rig.app, 100, 24).render());
    expect(screen).toContain("digest 2026-08-20");
    expect(screen).not.toContain("body of 2026-08-19");
    expect(screen).toContain("loading 2026-08-20.md");
  });

  it("the paint that asks for the listing is written before the listing starts", async () => {
    let lists = 0;
    const rig = learningRig({
      digestFetcher: {
        list: async () => ((lists += 1), ["2026-08-20.md"]),
        read: async () => "# d",
      },
    });
    rig.app.tab = "digest";
    rig.app.hooks.tabs.digest!.screen(rig.app, 100, 24);
    expect(lists).toBe(0); // nothing external inside the paint
    await settle();
    expect(lists).toBe(1);
  });

  it("a failed listing on the installed tab says so and r asks again", async () => {
    let dead = true;
    const rig = learningRig({
      digestFetcher: {
        list: async () => (dead ? undefined : ["2026-08-20.md"]),
        read: async () => "# d",
      },
    });
    rig.app.tab = "digest";
    const tab = rig.app.hooks.tabs.digest!;
    tab.screen(rig.app, 100, 24);
    await settle();
    expect(stripAnsi(tab.screen(rig.app, 100, 24).render())).toContain("could not read");
    dead = false;
    tab.key(rig.app, { kind: "refresh" });
    await settle();
    expect(stripAnsi(tab.screen(rig.app, 100, 24).render())).toContain("digest 2026-08-20");
  });

  // An explicit reload pressed while an earlier listing is in flight is owed
  // its own listing once that one answers: the running one may predate what
  // the operator refreshed for, and its failure would otherwise latch until
  // the next `r`. MUTATION: drop `explicit` from reloadDigest's guard — red.
  it("r during a listing in flight lists again once it answers — never dropped", async () => {
    const answers: Array<(files: string[] | undefined) => void> = [];
    const rig = learningRig({
      digestFetcher: {
        list: () => new Promise((res) => answers.push(res)),
        read: async (f) => `# body of ${f}`,
      },
    });
    rig.app.tab = "digest";
    const tab = rig.app.hooks.tabs.digest!;
    tab.screen(rig.app, 100, 24); // the paint starts listing A
    await settle();
    expect(answers).toHaveLength(1);
    tab.key(rig.app, { kind: "refresh" }); // pressed while A is out
    answers.shift()!(undefined); // A fails
    await settle();
    expect(answers, "the refresh's own listing").toHaveLength(1);
    answers.shift()!(["2026-08-20.md"]);
    await settle();
    const screen = stripAnsi(tab.screen(rig.app, 100, 24).render());
    expect(screen).toContain("body of 2026-08-20.md");
    expect(screen).not.toContain("could not read");
  });
});

// ---- `?` help on a non-board tab ---------------------------------------------

describe("? help on a non-board tab", () => {
  const framePlain = (app: App): string =>
    ((app as unknown as { lastFrame?: { lines: string[] } }).lastFrame?.lines ?? [])
      .map(stripAnsi)
      .join("\n");

  it("paints the KEYS overlay on [3] digest, and the key that dismisses it is the one it swallows", async () => {
    const rig = learningRig();
    const running = rig.app.run();
    rig.streams.type("3");
    expect(rig.app.tab).toBe("digest");
    expect(framePlain(rig.app)).not.toContain("KEYS");
    rig.streams.type("?");
    expect(rig.app.view.help).toBe(true);
    // The bar advertises `? help` on every tab; pressing it must SHOW help —
    // a flag set with nothing painted made the next keystroke vanish unseen.
    expect(framePlain(rig.app)).toContain("KEYS");
    rig.streams.type("j");
    expect(rig.app.view.help).toBe(false);
    expect(framePlain(rig.app)).not.toContain("KEYS");
    rig.app.quit();
    await running;
  });

  it("a click while the overlay covers a tab dismisses help and never reaches the tab's hidden zones", async () => {
    const rig = learningRig();
    const running = rig.app.run();
    rig.streams.type("3");
    const tabs = (rig.app as unknown as { hooks: { tabs: Record<string, { click?: unknown }> } })
      .hooks.tabs;
    let clicks = 0;
    tabs["digest"]!.click = () => {
      clicks++;
      return true;
    };
    rig.streams.type("?");
    expect(framePlain(rig.app)).toContain("KEYS");
    rig.streams.type("\x1b[<0;10;6M\x1b[<0;10;6m");
    expect(clicks).toBe(0);
    expect(rig.app.view.help).toBe(false);
    expect(framePlain(rig.app)).not.toContain("KEYS");
    rig.streams.type("\x1b[<0;10;6M\x1b[<0;10;6m");
    expect(clicks).toBe(1);
    rig.app.quit();
    await running;
  });
});

describe("the first-launch key map", () => {
  const framePlain = (app: App): string =>
    ((app as unknown as { lastFrame?: { lines: string[] } }).lastFrame?.lines ?? [])
      .map(stripAnsi)
      .join("\n");

  // MUTATION: call `helpSeen.set()` bare in App.run (src/tui/app.ts) — the
  // refused write rejects run() before its first frame, and this fails.
  it("a marker that cannot be written never keeps the TUI from opening", async () => {
    const rig = learningRig();
    let sets = 0;
    rig.app.hooks.helpSeen = {
      get: () => false,
      set: () => {
        sets += 1;
        throw Object.assign(
          new Error(
            "EACCES: permission denied, mkdir '/usr/lib/node_modules/@quickchatai/quickreview/state'",
          ),
          { code: "EACCES" },
        );
      },
    };
    const running = rig.app.run();
    expect(sets).toBe(1);
    expect(rig.app.view.help).toBe(true); // the key map is still shown
    expect(framePlain(rig.app)).toContain("KEYS");
    rig.streams.type("\x1b");
    expect(rig.app.view.help).toBe(false);
    rig.app.quit();
    await running;
  });

  // MUTATION: build the marker as `join(sandboxRoot(), "state", …)` again in
  // src/tui/index.ts — an installed package's marker lands inside the
  // package (a root-owned prefix refuses it), and this fails.
  it("the marker lives in the operator state dir: the daemon home for an installed package", () => {
    const env = { HOME: "/h", XDG_STATE_HOME: "/h/st" };
    const global = "/usr/lib/node_modules/@quickchatai/quickreview";
    expect(tuiHelpMarker(global, env)).toBe(join(daemonHome(env), "tui-help-shown"));
    expect(tuiHelpMarker(global, env).startsWith(global)).toBe(false);
    expect(tuiHelpMarker("/src/checkout", env)).toBe(
      join("/src/checkout", "state", "tui-help-shown"),
    );
  });
});

// The TUI's own state files — the change register, the deploy ceremony
// journal and run logs, the evidence sweep's progress, the companion's rollover and
// alert-policy files — follow the key-map marker into the operator state
// dir: unchanged for a checkout and the image, the daemon home for an
// installed package, whose own directory a root-owned prefix refuses and an
// update replaces. Only the TUI reads them, so they are never in the state
// home, which the companion and the scan sandbox mount. The onboarding
// wizard's first-run marker is the wizard's, read where the wizard writes it:
// under the compose stack's state.
describe("the TUI's own state", () => {
  const env = { HOME: "/h", XDG_STATE_HOME: "/h/st" };
  const global = "/usr/lib/node_modules/@quickchatai/quickreview";

  it("lives in the daemon home for an installed package, and in <root>/state for a checkout", () => {
    const pkg = tuiStatePaths(global, env);
    expect(pkg.stateDir).toBe(daemonHome(env));
    expect(pkg.companionDir).toBe(join(daemonHome(env), "companion"));
    expect(pkg.stateDir.startsWith(stateHome(env))).toBe(false);
    for (const p of Object.values(pkg)) expect(p.startsWith(global), p).toBe(false);
    expect(pkg.firstRunMarker).toBe(firstRunMarkerPath(join(stackRoot(env, global), "state")));
    expect(tuiStatePaths("/src/checkout", env)).toEqual({
      stateDir: join("/src/checkout", "state"),
      companionDir: join("/src/checkout", "state", "companion"),
      firstRunMarker: firstRunMarkerPath(join("/src/checkout", "state")),
    });
  });

  // MUTATION: build any of them as `join(sandboxRoot(), "state", …)` again in
  // src/tui/index.ts, or give DurableDeployProcess no state dir of its own
  // (its default is `<root>/state`) — an installed package writes inside
  // itself, red.
  it("every writer in the TUI's wiring takes its path from there", () => {
    const src = readFileSync(join(process.cwd(), "src", "tui", "index.ts"), "utf8");
    expect(src).not.toMatch(/join\(sandboxRoot\(\),\s*"state"/);
    expect(src).toMatch(/new ChangeRegisterStore\(join\(tuiState\.stateDir, "changes"\)\)/);
    expect(src).toMatch(
      /new DurableDeployProcess\(\s*sandboxRoot\(\),\s*join\(tuiState\.stateDir, "tui-deploy-runs"\),?\s*\)/,
    );
    expect(src).toMatch(/new FileDeployCeremonyStore\(tuiState\.stateDir, deployTargetId\(cfg\)\)/);
    expect(src).toMatch(/new SweepProgressFile\(join\(tuiState\.stateDir, SWEEP_PROGRESS_FILE\)\)/);
    expect(src).toMatch(/statePath: join\(tuiState\.companionDir, "rollover\.json"\)/);
    expect(src).toMatch(/policyStatePath = join\(tuiState\.companionDir, "alert-policy\.json"\)/);
    expect(src).toMatch(/firstRunMarkerPath: tuiState\.firstRunMarker/);
  });
});

describe("input box mouse occlusion on a tab", () => {
  // A [button] on the tab is the press of its key, and while a prompt owns
  // the keyboard that key would be draft text: the edit grows a stray "p" and
  // the pin never happens. The button refuses instead, and says why.
  // MUTATION: let App.pressKey reach an open input box — red.
  it("a visible inline button clicked while a prompt is open never types into it", async () => {
    const rig = learningRig();
    const running = rig.app.run();
    try {
      rig.app.tab = "memory";
      rig.app.repaint();
      await settle(); // the store's first read
      rig.app.repaint();
      rig.streams.type("e"); // the real edit prompt, over the selected entry
      const draft = rig.app.view.inputBox?.text;
      expect(draft).toBeDefined();
      const frame = (
        rig.app as unknown as {
          lastFrame: {
            zones: Array<{ x1: number; y1: number; action: { t: string; key?: string } }>;
          };
        }
      ).lastFrame;
      const pin = frame.zones.find((z) => z.action.t === "key" && z.action.key === "p");
      expect(pin, "the [p pin] button is painted").toBeDefined();
      rig.streams.type(`\x1b[<0;${pin!.x1};${pin!.y1}M\x1b[<0;${pin!.x1};${pin!.y1}m`);
      expect(rig.app.view.inputBox?.text).toBe(draft);
      expect(rig.mem.applied).toEqual([]);
      expect(rig.app.view.noticeLine).toMatch(/⏎ submits, Esc cancels/);
      rig.streams.type("\x1b");
    } finally {
      rig.app.quit();
      await running;
    }
  });

  it.each([18, 30])(
    "does not dispatch clicks or wheels under the painted box at %s rows",
    async (rows) => {
      const rig = learningRig();
      (rig.streams.out as unknown as { rows: number }).rows = rows;
      const running = rig.app.run();
      try {
        rig.streams.type("3");
        const tab = (
          rig.app as unknown as {
            hooks: { tabs: Record<string, { click?: () => boolean; key: () => boolean }> };
          }
        ).hooks.tabs["digest"]!;
        let clicks = 0;
        let wheels = 0;
        tab.click = () => {
          clicks++;
          return true;
        };
        tab.key = () => {
          wheels++;
          return true;
        };
        rig.app.promptInput("edit visible draft", "preserve", () => {});
        const frame = (rig.app as unknown as { lastFrame: { lines: string[] } }).lastFrame;
        const target = frame.lines.findIndex((line) => stripAnsi(line).includes("MSG →"));
        expect(target).toBeGreaterThan(0);
        for (const y of [target, target + 1, target + 2, target + 3]) {
          rig.streams.type(`\x1b[<0;10;${y}M\x1b[<0;10;${y}m`);
          rig.streams.type(`\x1b[<65;10;${y}M`);
        }
        expect(clicks).toBe(0);
        expect(wheels).toBe(0);
        expect(rig.app.view.inputBox?.text).toBe("preserve");
        rig.streams.type("\x1b[<0;10;6M\x1b[<0;10;6m");
        expect(clicks).toBe(1); // visible tab content still answers
      } finally {
        rig.app.quit();
        await running;
      }
    },
  );
});

it("keeps digest failures visible after scrolling a long document", () => {
  const st: DigestState = {
    files: ["2026-08-13.md"],
    back: 0,
    scroll: 900,
    contentError: "read failed",
  };
  expect(
    renderDigestTab(st, true, "2026-08-13", 100, 24).lines.map(stripAnsi).join("\n"),
  ).toContain("read failed");
  expect(st.scroll).toBe(900); // preserve document position through failed refreshes
});

// ---- which route a message to a PR takes, by its runtime -------------------

describe("msg.ts routes a PR message by status.json runtime", () => {
  /** An App whose snapshot gives each PR a runtime; both senders record. */
  function routed(
    runtimes: Record<number, PrRuntime | undefined>,
    controlState = "handled" as const,
  ) {
    const streams = fakeStreams();
    const app = new App(TUI_DEFAULTS, async () => ok(""), streams.out, streams.input);
    const control: ControlRequest[] = [];
    const controlSender: ControlSender = {
      async send(req, onState) {
        control.push(req);
        onState("pending", `→ ${req.kind} #${req.pr} pending…`);
        const label =
          controlState === "handled"
            ? `✓ ${req.kind} #${req.pr} delivered`
            : `✖ ${req.kind} #${req.pr} refused (x)`;
        onState(controlState, label);
        return { state: controlState, label };
      },
    };
    installMessageHooks(app, controlSender);
    app.view.snapshot = {
      written_at: "",
      dry_run: true,
      prs: Object.entries(runtimes).map(([n, runtime]) => ({
        number: Number(n),
        state: "reviewing" as const,
        title: "t",
        head_sha: "x",
        stale_recheck: 0,
        ...(runtime !== undefined ? { runtime } : {}),
      })),
      running_rounds: 0,
      total_spend_usd: 0,
      heartbeat: "",
    };
    return { app, control };
  }

  it("the route is a function of the runtime alone, and there is no tmux route", () => {
    expect(messageRoute(undefined)).toBe("control");
    expect(messageRoute("tmux")).toBe("control");
    expect(messageRoute("a runtime a later daemon invents")).toBe("control");
    for (const r of ["worker", "answer", "idle"]) expect(messageRoute(r), r).toBe("control");
    for (const r of ["debug", "takeover"]) expect(messageRoute(r), r).toBe("terminal");
  });

  it("a runtime=tmux PR, and one with no runtime at all, go by the control route: the daemon decides", async () => {
    const { app, control } = routed({ 1: "tmux", 2: undefined });
    expect((await app.hooks.sendMessage!("pr-1", "hello", app))?.state).toBe("delivered");
    expect((await app.hooks.sendMessage!("pr-2", "hello", app))?.state).toBe("delivered");
    expect(control).toEqual([
      { kind: "message", pr: 1, text: "hello" },
      { kind: "message", pr: 2, text: "hello" },
    ]);
  });

  it("a runtime=worker, answer or idle PR gets `message` on the control route, not a tmux write", async () => {
    const { app, control } = routed({ 3: "worker", 4: "answer", 5: "idle" });
    for (const n of [3, 4, 5]) {
      const out = await app.hooks.sendMessage!(`pr-${n}`, `to ${n}`, app);
      expect(out).toEqual({ state: "delivered", label: `✓ message #${n} delivered` });
    }
    expect(control).toEqual([
      { kind: "message", pr: 3, text: "to 3" },
      { kind: "message", pr: 4, text: "to 4" },
      { kind: "message", pr: 5, text: "to 5" },
    ]);
    expect(control.every((c) => c.may_post === undefined)).toBe(true); // posting is the operator's explicit mark only
  });

  it("a refusal on the control route is an undelivered message", async () => {
    const { app } = routed({ 5: "idle" }, "refused" as never);
    const out = await app.hooks.sendMessage!("pr-5", "x", app);
    expect(out?.state).toBe("undelivered");
    expect(app.view.noticeLine).toContain("refused");
  });

  it("a runtime=debug or takeover PR gets no `message` and the pointer to its pi pane", async () => {
    const { app, control } = routed({ 6: "debug", 7: "takeover" });
    for (const [n, rt] of [
      [6, "debug"],
      [7, "takeover"],
    ] as const) {
      const out = await app.hooks.sendMessage!(`pr-${n}`, "hi", app);
      expect(out?.state).toBe("undelivered");
      expect(out?.label).toBe(
        `✖ msg pr-${n} not sent: #${n} runs inside pi (${rt}) — focus its pane (⏎) and type in pi`,
      );
      expect(app.view.noticeLine).toBe(out?.label);
    }
    expect(control).toEqual([]);
    await expect(deliverMessage(app, "pr-6", "hi")).rejects.toThrow(/focus its pane/);
  });

  it("the overseer and main sessions get no route at all: nothing there reads a message", async () => {
    const { app, control } = routed({ 3: "worker" });
    for (const session of ["overseer", "main"])
      expect((await app.hooks.sendMessage!(session, "hi", app))?.state).toBe("undelivered");
    expect(control).toEqual([]);
  });
});
