// `[7] feedback`: the loop on one surface — the inbox and its cards, the
// proposals, the change register and its confirmed revert, the filed-ticket
// summary — and the honest empties of each.
import { describe, expect, it, vi } from "vitest";
import { memoryEntryFor } from "../src/feedback.js";
import type { MemoryEntry } from "../src/memory/store.js";
import { decodeKey } from "../src/tui/keys.js";
import {
  FEEDBACK_FOCUS_ORDER,
  feedbackEntryLine,
  feedbackInbox,
  feedbackKeys,
  feedbackPresentation,
} from "../src/tui/feedbacktab.js";
import { displayWidth, stripAnsi } from "../src/tui/paint.js";
import { IMPROVEMENTS_FAILED } from "../src/tui/proposals.js";
import { CompanionSidebar } from "../src/tui/sidebar.js";
import {
  FakeChanges,
  FakeMemory,
  changeEntry,
  learningRig,
  settle,
  type Rig,
} from "./helpers/tui-rig.js";

const memoryEntry = (text: string, ts = "2026-08-25 08:48:09"): MemoryEntry => ({
  id: `entry-${ts}`,
  ts,
  day: ts.slice(0, 10),
  block: 0,
  text,
  tags: text
    .split(/\s+/)
    .filter((token) => token.startsWith("#"))
    .map((token) => token.slice(1)),
  links: [],
  pinned: false,
  hash: `hash-${ts}`,
});

const raw = memoryEntry(
  '#feedback kind=feedback pr=5372 day=2026-08-25 signal=feedback_comment human [feedback] by pmercier on PR #5372 (reply to bot comment 3000000101, comment 3000000202): "This edge case is too unlikely to matter in production." — a review comment judged wrong',
);
const adjudication = memoryEntry(
  "#adjudication #feedback pr=5372 episode=comment-3000000202 attribution=review-defect changed=no adjudicated=2026-08-25\nAttribution: review-defect — severity exceeded reachability\nChanged: nothing",
  "2026-08-25 12:00:00",
);
const needsAttention = memoryEntry(
  "#feedback-review #feedback pr=5372 episode=comment-3000000202 status=needs-attention reviewed=2026-08-25\nReason: Exact finding cannot be mapped from the archived evidence; the owner must decide whether rarity makes it non-actionable.",
  "2026-08-25 11:00:00",
);
const actedOn = memoryEntry(
  "#feedback-action #feedback pr=5372 episode=comment-3000000202 action=landed acted=2026-08-25\nResult: commit abc123 adds reachability evidence to the finding record.",
  "2026-08-25 13:00:00",
);

/** A memory store holding exactly these entries. */
function memoryOf(entries: MemoryEntry[]): FakeMemory {
  const mem = new FakeMemory("");
  mem.read = () => Promise.resolve(entries);
  return mem;
}

const screenOf = (rig: Rig, cols = 140, rows = 44): string =>
  stripAnsi(rig.app.hooks.tabs.feedback!.screen(rig.app, cols, rows).render());
const key = (
  rig: Rig,
  k: Parameters<NonNullable<typeof rig.app.hooks.tabs.feedback>["key"]>[1],
): boolean => rig.app.hooks.tabs.feedback!.key(rig.app, k);
const bar = (rig: Rig): string[] =>
  feedbackKeys(rig.learning.store, rig.learning.feedback, rig.changes).bar.map((b) => b.key);

async function loaded(over: Parameters<typeof learningRig>[0] = {}): Promise<Rig> {
  const rig = learningRig({ mem: memoryOf([raw, adjudication]), ...over });
  rig.app.tab = "feedback";
  rig.app.hooks.tabs.feedback!.screen(rig.app, 140, 44);
  await settle();
  return rig;
}

describe("the signal, as a card", () => {
  it("generates a concrete title, summary, raw text and cautious candidate lesson", () => {
    const card = feedbackPresentation(raw, [raw]);
    expect(card).toMatchObject({
      episode: "comment-3000000202",
      processed: false,
      title: "Dispute mentions rarity",
      raw: "This edge case is too unlikely to matter in production.",
    });
    expect(card!.summary).toBe(
      'pmercier disputes a finding on #5372, and the comment mentions how rare or narrow the path is ("unlikely") — RAW FEEDBACK says which side they take.',
    );
    expect(card!.learning).toContain("reachability and impact separately");
  });

  // A keyword names what a comment talks about, never which side its author
  // takes: "not rare at all" carries the word as surely as "too rare" does.
  it.each([
    ["This is not rare at all — every deploy runs this path.", "rarity", /too rare|non-actionable/],
    [
      "The prompt injection finding is right; fix it before merge.",
      "prompt injection",
      /false positive|should be ignored/,
    ],
    ["This is no small impact: it drops customer data.", "impact", /too little|non-actionable/],
  ])("a keyword is the comment's topic, not its author's position: %s", (comment, topic, claim) => {
    const e = memoryEntry(
      `#feedback kind=feedback pr=5372 day=2026-08-25 signal=feedback_comment human [feedback] by pmercier on PR #5372 (reply to bot comment 1, comment 2): "${comment}" — a review comment judged wrong`,
    );
    const card = feedbackPresentation(e, [e])!;
    expect(card.raw).toBe(comment);
    expect(card.title).toBe(`Dispute mentions ${topic}`);
    expect(`${card.title} ${card.summary}`).not.toMatch(claim);
    expect(card.summary).toContain("RAW FEEDBACK says which side they take");
  });

  it("marks only an exact episode as processed and reads the recorded outcome", () => {
    const card = feedbackPresentation(raw, [raw, adjudication]);
    expect(card).toMatchObject({ processed: true, status: "settled" });
    expect(card!.learning).toContain("review-defect — severity exceeded reachability");
    expect(card!.learning).toContain("Changed: nothing");
  });

  it("distinguishes reviewed-but-inconclusive feedback from both unprocessed and settled", () => {
    const card = feedbackPresentation(raw, [raw, needsAttention]);
    expect(card).toMatchObject({ processed: true, status: "needs-attention" });
    expect(card!.learning).toContain("the owner must decide");
  });

  it("the inbox hides disposition records and archives acted-on signals without deleting them", () => {
    expect(feedbackInbox([raw, adjudication, needsAttention])).toEqual([raw]);
    expect(feedbackPresentation(adjudication, [raw, adjudication])).toBeUndefined();
    expect(feedbackPresentation(needsAttention, [raw, needsAttention])).toBeUndefined();
    expect(feedbackPresentation(actedOn, [raw, actedOn])).toBeUndefined();
    expect(feedbackPresentation(raw, [raw, adjudication, actedOn])).toMatchObject({
      processed: true,
      status: "acted-on",
    });
    expect(feedbackInbox([raw, adjudication, actedOn])).toEqual([]);
    expect(feedbackInbox([raw, adjudication, actedOn], true)).toEqual([raw]);
  });

  it("a hashtag QUOTED in a comment is not a tag — the signal stays in the inbox", () => {
    const quoting = memoryEntry(
      '#feedback kind=feedback pr=5372 day=2026-08-25 signal=feedback_comment human [feedback] by pmercier on PR #5372 (reply to bot comment 1, comment 2): "see the #adjudication and #feedback-action records" — a review comment judged wrong',
    );
    expect(quoting.tags).toContain("adjudication"); // the store's full-text scan
    expect(feedbackInbox([quoting])).toEqual([quoting]);
    expect(feedbackPresentation(quoting, [quoting])).toMatchObject({ status: "unprocessed" });
  });

  it("a deleted bot comment is presented as a deletion, one episode per comment", () => {
    const deleted = (id: string, ts: string): MemoryEntry =>
      memoryEntry(
        `#feedback #operations kind=feedback pr=5372 day=2026-08-25 signal=bot_comment_deleted bot comment ${id} on PR #5372 was deleted by a human — the bluntest noise verdict there is; evidence: PR #5372 — 2026-08-25`,
        ts,
      );
    const a = deleted("111", "2026-08-25 09:00:00");
    const b = deleted("222", "2026-08-25 10:00:00");
    const cardA = feedbackPresentation(a, [a, b])!;
    expect(cardA.title).toBe("Bot comment was deleted");
    expect(cardA.summary).not.toContain("challenged");
    expect(cardA.episode).toBe("deleted-comment-111");
    // A receipt for one deletion archives that one only.
    const receipt = memoryEntry(
      "#feedback-action #feedback pr=5372 episode=deleted-comment-111 action=landed acted=2026-08-25\nResult: noted.",
      "2026-08-25 11:00:00",
    );
    expect(feedbackInbox([a, b, receipt])).toEqual([b]);
  });

  it("a deleted issue comment and a deleted review comment with the same id are two episodes", () => {
    const text = (scope: string): string =>
      `#feedback #operations kind=feedback pr=5372 day=2026-08-25 signal=bot_comment_deleted${scope} bot comment 55 on PR #5372 was deleted by a human — the bluntest noise verdict there is; evidence: PR #5372 — 2026-08-25`;
    const review = memoryEntry(text(""), "2026-08-25 09:00:00");
    const issue = memoryEntry(text(" scope=issue_comment"), "2026-08-25 10:00:00");
    expect(feedbackPresentation(review, [review, issue])!.episode).toBe("deleted-comment-55");
    expect(feedbackPresentation(issue, [review, issue])!.episode).toBe("deleted-issue-comment-55");
    const receipt = memoryEntry(
      "#feedback-action #feedback pr=5372 episode=deleted-comment-55 action=landed acted=2026-08-25\nResult: noted.",
      "2026-08-25 11:00:00",
    );
    expect(feedbackInbox([review, issue, receipt])).toEqual([issue]);
  });

  // GitHub numbers issue comments, review comments and reviews in separate
  // id spaces, so one number can name three objects on one PR. An episode
  // that dropped the object type let one receipt archive all of them.
  it("a top-level comment, a review body and an inline comment with one id are three episodes", () => {
    const signal = (
      scope: "review_comment" | "issue_comment" | "review",
      ts: string,
    ): MemoryEntry =>
      memoryEntry(
        memoryEntryFor(
          {
            kind: "feedback_comment",
            pr: 5372,
            comment_id: 77,
            in_reply_to_id: scope === "review_comment" ? 76 : null,
            author: "pmercier",
            body: "[feedback] this is wrong",
            scope,
          },
          "2026-08-25",
        ),
        ts,
      );
    const inline = signal("review_comment", "2026-08-25 09:00:00");
    const top = signal("issue_comment", "2026-08-25 10:00:00");
    const body = signal("review", "2026-08-25 11:00:00");
    const all = [inline, top, body];
    expect(feedbackPresentation(inline, all)!.episode).toBe("comment-77");
    expect(feedbackPresentation(top, all)!.episode).toBe("issue-comment-77");
    expect(feedbackPresentation(body, all)!.episode).toBe("review-body-77");
    const receipt = (episode: string): MemoryEntry =>
      memoryEntry(
        `#feedback-action #feedback pr=5372 episode=${episode} action=landed acted=2026-08-25\nResult: noted.`,
        "2026-08-25 12:00:00",
      );
    // Each receipt archives its own signal and no other.
    expect(feedbackInbox([...all, receipt("comment-77")])).toEqual([body, top]);
    expect(feedbackInbox([...all, receipt("issue-comment-77")])).toEqual([body, inline]);
    expect(feedbackInbox([...all, receipt("review-body-77")])).toEqual([top, inline]);
  });

  // A memory read that answered only in part may have left a signal's
  // disposition in the part that did not answer: its card cannot say
  // UNPROCESSED, and the inbox cannot count it as such.
  it("a partial read leaves a signal with no disposition found UNKNOWN, never UNPROCESSED", async () => {
    expect(feedbackPresentation(raw, [raw], false)).toMatchObject({
      status: "unknown",
      processed: null,
    });
    // A disposition that WAS read still settles the card.
    expect(feedbackPresentation(raw, [raw, adjudication], false)).toMatchObject({
      status: "settled",
      processed: true,
    });
    const half = memoryOf([raw]);
    (half as unknown as { health: () => unknown }).health = () => ({
      ok: true,
      namespaces: [],
      warning: "reviewer: no key file",
    });
    const rig = await loaded({ mem: half });
    const screen = screenOf(rig);
    expect(screen).not.toContain("UNPROCESSED");
    expect(screen).toContain("? DISPOSITION UNKNOWN");
    expect(screen).toContain("0+1? unprocessed");
    expect(screen).toContain("2026-08-25 ? #5372");
    rig.app.quit();
  });

  // A disposition found in a partial read is not the last word: a later one
  // (an adjudication over a needs-attention mark, an action receipt over
  // either) may sit in the part that did not answer. The card says what was
  // found AND that it may be out of date; only an action receipt, which
  // nothing supersedes, stands as read. MUTATION: set `partial` only for
  // `unknown` in feedbackPresentation — settled reads as final, red.
  it("a partial read shows a settled or needs-attention signal as possibly superseded, never as final", async () => {
    for (const [found, status] of [
      [adjudication, "settled"],
      [needsAttention, "needs-attention"],
    ] as const) {
      expect(feedbackPresentation(raw, [raw, found], false), status).toMatchObject({
        status,
        processed: true,
        partial: true,
      });
      expect(feedbackPresentation(raw, [raw, found], true)?.partial, status).toBe(false);
    }
    expect(feedbackPresentation(raw, [raw, actedOn], false)?.partial).toBe(false);
    const half = memoryOf([raw, adjudication]);
    (half as unknown as { health: () => unknown }).health = () => ({
      ok: true,
      namespaces: [],
      warning: "reviewer: no key file",
    });
    const rig = await loaded({ mem: half });
    const screen = screenOf(rig);
    expect(screen).toContain("PROCESSED · SETTLED");
    expect(screen).toMatch(/SETTLED as read so far/);
    expect(screen).toContain("2026-08-25 ? #5372"); // the row's mark is not a ✓ either
    expect(screen).not.toContain("2026-08-25 ✓ #5372");
    rig.app.quit();
  });

  it("RAW FEEDBACK is the comment's FULL text when the entry carries it — not the 280-character cut", async () => {
    const body = `[feedback] First line of the complaint.\nSECONDLINE says ${"why ".repeat(90)}and ends at TAILWORD.`;
    const full = memoryEntry(
      memoryEntryFor(
        {
          kind: "feedback_comment",
          pr: 5372,
          comment_id: 3000000202,
          in_reply_to_id: 3000000101,
          author: "pmercier",
          body,
          scope: "review_comment",
        },
        "2026-08-25",
      ),
    );
    const card = feedbackPresentation(full, [full])!;
    expect(card.raw).toContain("First line of the complaint.\nSECONDLINE says");
    expect(card.raw).toContain("and ends at TAILWORD.");
    const rig = await loaded({ mem: memoryOf([full]) });
    const screen = screenOf(rig, 140, 60);
    expect(screen).toContain("SECONDLINE");
    expect(screen).toContain("TAILWORD");
    rig.app.quit();
  });

  it("the list line carries the day, the status mark and the generated title", () => {
    expect(feedbackEntryLine(raw, feedbackPresentation(raw, [raw])!, 80)).toBe(
      "  2026-08-25 ○ #5372 · Dispute mentions rarity",
    );
    expect(feedbackEntryLine(raw, feedbackPresentation(raw, [raw])!, 30)).toBe(
      "  2026-08-25 ○ #5372 · Disput…",
    );
    expect(feedbackEntryLine(raw, feedbackPresentation(raw, [raw, needsAttention])!, 80)).toContain(
      "2026-08-25 ! #5372",
    );
  });
});

describe("the surface", () => {
  it("paints the whole loop: inbox, card, proposed, changed, filed and bot PRs", async () => {
    const rig = await loaded({
      changes: new FakeChanges([
        changeEntry("a".repeat(40), "newest change"),
        changeEntry("b".repeat(40), "older change", { by: "ddddddd", at: "x" }),
      ]),
      readTickets: () => [],
    });
    rig.learning.store.reloadTickets();
    const screen = screenOf(rig);
    expect(screen).toContain("feedback ── signal ▸ adjudication ▸ proposal ▸ change ▸ revert");
    expect(screen).toContain("INBOX (1)");
    expect(screen).toContain("2026-08-25 ✓ #5372 · Dispute mentions rarity");
    expect(screen).toContain("PROCESSED · SETTLED");
    expect(screen).toContain("WHAT WE CAN LEARN");
    expect(screen).toContain("PROPOSED (1)");
    expect(screen).toContain("baseline-mergebase-2026-08-20");
    expect(screen).toContain("[A accept]");
    expect(screen).toContain("[x reject]");
    expect(screen).toContain("CHANGED (2)");
    expect(screen.indexOf("newest change")).toBeLessThan(screen.indexOf("older change"));
    expect(screen).toContain("feedback #5270");
    expect(screen).toContain("");
    expect(screen).toContain("reverted by ddddddd");
    expect(screen).toContain("FILED (0 actionable / 0 total)");
    expect(screen).toContain("[4 tickets]");
    expect(screen).toContain("BOT PRs / ISSUES (1)");
    expect(screen).toContain("PR #12 [open]");
    expect(screen).toContain("[7 feedback]");
  });

  it("every empty is one of the three grammars, never a bare count of nothing", async () => {
    const rig = learningRig({
      mem: memoryOf([]),
      changes: new FakeChanges(),
      readTickets: undefined,
      fetchProposals: () => Promise.resolve({ proposals: [], improvements: undefined }),
    });
    // Before anything loaded: every count is unknown.
    let screen = screenOf(rig);
    expect(screen).toContain("INBOX (—)");
    expect(screen).toContain("PROPOSED (—)");
    expect(screen).toContain("CHANGED (—)");
    expect(screen).toContain("FILED (—)");
    expect(screen).toContain("BOT PRs / ISSUES (—)");
    expect(screen).not.toMatch(/\(0\)/);
    await settle();
    screen = screenOf(rig);
    expect(screen).toContain("INBOX (0)");
    expect(screen).toContain("none matching — a shows archived");
    expect(screen).toContain("PROPOSED (0)");
    expect(screen).toContain("none yet — the companion authors proposals");
    expect(screen).toContain("CHANGED (—)"); // the fake register answers undefined: never scanned
    expect(screen).toContain("not read yet — the register is scanned from git log");
    expect(screen).toContain("could not read — no tracker configured");
    expect(screen).toContain("BOT PRs / ISSUES (—)");
    expect(screen).toContain("the gh query was skipped or failed");
  });

  it("a failed gh read is never a confident 'none' — both lists, or just the one that failed", async () => {
    const ghOut = { stdout: "" };
    const rig = learningRig({ fetchProposals: undefined });
    (rig.app as unknown as { ssh: unknown }).ssh = () =>
      Promise.resolve({ ok: true, stdout: ghOut.stdout, stderr: "", code: 0 });
    rig.app.view.repo = "o/r";
    ghOut.stdout = `${IMPROVEMENTS_FAILED}\n---\n${IMPROVEMENTS_FAILED}\n`;
    rig.learning.store.reloadProposals();
    await settle();
    expect(rig.learning.store.improvements).toBeUndefined();
    let screen = screenOf(rig);
    expect(screen).toContain("BOT PRs / ISSUES (—)");
    expect(screen).not.toContain("none yet — the improvement worker files them");

    ghOut.stdout = `[]\n---\n${IMPROVEMENTS_FAILED}\n`;
    rig.learning.store.reloadProposals();
    await settle();
    screen = screenOf(rig);
    expect(screen).not.toContain("none yet — the improvement worker files them");
    expect(screen).toContain("could not read — the gh issue list failed");

    ghOut.stdout = "[]\n---\n[]\n";
    rig.learning.store.reloadProposals();
    await settle();
    screen = screenOf(rig);
    expect(screen).toContain("BOT PRs / ISSUES (0)");
    expect(screen).toContain("none yet — the improvement worker files them");
  });

  it("an unreachable store says so in the inbox and never renders a count", async () => {
    const dead = memoryOf([]);
    (dead as unknown as { health: () => unknown }).health = () => ({
      ok: false,
      namespaces: [],
      error: "no answer from 127.0.0.1:1933",
    });
    const rig = await loaded({ mem: dead });
    const screen = screenOf(rig);
    expect(screen).toContain("MEMORY UNREACHABLE");
    expect(screen).toContain("INBOX (—)");
    expect(screen).not.toContain("INBOX (0)");
  });

  it("a partial memory read qualifies the inbox instead of passing for complete", async () => {
    const half = memoryOf([]);
    (half as unknown as { health: () => unknown }).health = () => ({
      ok: true,
      namespaces: [],
      warning: "reviewer: no key file",
    });
    const rig = await loaded({ mem: half });
    const screen = screenOf(rig);
    expect(screen).toContain("INBOX (0+?)");
    expect(screen).toContain("partial read — reviewer: no key file");
    expect(screen).not.toContain("INBOX (0)");
  });

  // The land skill tells the companion the first three non-blank lines of
  // PROPOSAL.md are the card the operator ratifies from.
  it("a proposal shows all three pitch lines, not only the first", async () => {
    const rig = await loaded({
      fetchProposals: () =>
        Promise.resolve({
          proposals: [
            {
              slug: "baseline-mergebase-2026-08-20",
              head: ["## Rationale", "3 refuted blockers on PRS-ONE", "EXPECTED-EFFECT fewer FPs"],
            },
          ],
          improvements: [],
        }),
    });
    const screen = screenOf(rig);
    expect(screen).toContain("## Rationale");
    expect(screen).toContain("3 refuted blockers on PRS-ONE");
    expect(screen).toContain("EXPECTED-EFFECT fewer FPs");
  });

  it("one gh list failing never presents the other's count as the PR/issue total", async () => {
    const rig = await loaded({
      fetchProposals: () =>
        Promise.resolve({
          proposals: [],
          improvements: [{ kind: "pr" as const, number: 12, title: "docs fix", state: "open" }],
          improvementsFailed: ["issue" as const],
        }),
    });
    const screen = screenOf(rig);
    expect(screen).toContain("BOT PRs / ISSUES (1+?)");
    expect(screen).not.toContain("BOT PRs / ISSUES (1)");
    expect(screen).toContain("could not read — the gh issue list failed");
  });

  it("on a 24-row terminal the card shows the human's comment", async () => {
    const rig = await loaded({ mem: memoryOf([raw]) });
    const screen = screenOf(rig, 110, 24);
    expect(screen).toContain("RAW FEEDBACK");
    expect(screen).toContain("This edge case is too unlikely");
    expect(screen).not.toMatch(/… \d+ more lines/);
  });

  /** Press `]` until `want` is on screen; every press must be a key the bar
   * offers, and the loop is bounded by what the pane can scroll. */
  const scrollTo = (rig: Rig, want: string, cols: number, rows: number): string => {
    let screen = screenOf(rig, cols, rows);
    for (let i = 0; i < 40 && !screen.includes(want); i++) {
      expect(bar(rig), `] not offered, and "${want}" is still below the fold`).toContain("]");
      expect(key(rig, decodeKey(Buffer.from("]")))).toBe(true);
      screen = screenOf(rig, cols, rows);
    }
    return screen;
  };

  it("] scrolls a long card to its last line, and [ comes back to its top", async () => {
    const body = `[feedback] First line.\n${"why ".repeat(200)}and ends at TAILWORD.`;
    const full = memoryEntry(
      memoryEntryFor(
        {
          kind: "feedback_comment",
          pr: 5372,
          comment_id: 3000000202,
          in_reply_to_id: 3000000101,
          author: "pmercier",
          body,
          scope: "review_comment",
        },
        "2026-08-25",
      ),
    );
    const rig = await loaded({ mem: memoryOf([full]) });
    expect(screenOf(rig, 110, 24)).not.toContain("TAILWORD");
    expect(bar(rig)).not.toContain("["); // at the top: nothing above to scroll to
    expect(scrollTo(rig, "TAILWORD", 110, 24)).toContain("TAILWORD");
    expect(bar(rig)).toContain("[");
    for (let i = 0; i < 40 && bar(rig).includes("["); i++) key(rig, decodeKey(Buffer.from("[")));
    expect(screenOf(rig, 110, 24)).toContain("SIGNAL");
    expect(bar(rig)).not.toContain("[");
  });

  it("LESSONS, FILED and BOT PRs / ISSUES below the fold are reachable with ]", async () => {
    const rig = await loaded();
    const first = screenOf(rig, 110, 24);
    expect(first).not.toContain("BOT PRs / ISSUES");
    const screen = scrollTo(rig, "PR #12 [open]", 110, 24);
    expect(screen).toContain("BOT PRs / ISSUES (1)");
    expect(screen).toContain("PR #12 [open]");
    // Where everything fits, the scroll keys are not offered at all.
    expect(screenOf(rig, 140, 60)).toContain("BOT PRs / ISSUES (1)");
    expect(bar(rig)).not.toContain("]");
    expect(bar(rig)).not.toContain("[");
  });

  it("renders every line at exactly cols cells", async () => {
    const rig = await loaded({ changes: new FakeChanges([changeEntry("a".repeat(40), "c")]) });
    for (const cols of [100, 141]) {
      for (const line of rig.app.hooks.tabs.feedback!.screen(rig.app, cols, 40).lines)
        expect(displayWidth(line)).toBe(cols);
    }
  });
});

describe("focus and the state-derived bar", () => {
  it("t cycles inbox → proposed → changed, and A/x/R appear only for the focused pane", async () => {
    const rig = await loaded({ changes: new FakeChanges([changeEntry("a".repeat(40), "c")]) });
    expect(rig.learning.feedback.focus).toBe("inbox");
    expect(bar(rig)).toEqual(["a", "t"]);
    key(rig, { kind: "char", ch: "t" });
    expect(rig.learning.feedback.focus).toBe("proposed");
    expect(bar(rig)).toEqual(["a", "t", "A", "x"]);
    key(rig, { kind: "char", ch: "t" });
    expect(rig.learning.feedback.focus).toBe("changed");
    expect(bar(rig)).toEqual(["a", "t", "R"]);
    key(rig, { kind: "char", ch: "t" });
    expect(rig.learning.feedback.focus).toBe(FEEDBACK_FOCUS_ORDER[0]);
  });

  it("A/x/R off their pane are neither offered nor consumed — the companion gets them", async () => {
    const rig = await loaded({ changes: new FakeChanges([changeEntry("a".repeat(40), "c")]) });
    expect(key(rig, { kind: "char", ch: "A" })).toBe(false);
    expect(key(rig, { kind: "char", ch: "x" })).toBe(false);
    expect(key(rig, { kind: "char", ch: "R" })).toBe(false);
    expect(rig.learning.feedback.armed).toBeUndefined();
  });

  it("a shows the archived signals and says which way the toggle is pointing", async () => {
    const rig = await loaded({ mem: memoryOf([raw, adjudication, actedOn]) });
    expect(screenOf(rig)).toContain("INBOX (0)");
    expect(bar(rig)).toContain("a");
    expect(key(rig, decodeKey(Buffer.from("a")))).toBe(true);
    expect(rig.learning.feedback.showArchived).toBe(true);
    const screen = screenOf(rig);
    expect(screen).toContain("INBOX (1)");
    expect(screen).toContain("ACTED ON · ARCHIVED");
    expect(
      feedbackKeys(rig.learning.store, rig.learning.feedback, rig.changes).bar.map((b) => b.label),
    ).toContain("a hide archived");
  });
});

describe("proposals", () => {
  it("A accepts and x (with reason) rejects the focused proposal", async () => {
    const accept = vi.fn().mockResolvedValue({ ok: true, message: "accepted" });
    const reject = vi.fn().mockResolvedValue({ ok: true, message: "rejected" });
    const rig = await loaded({ accept, reject });
    key(rig, { kind: "char", ch: "t" }); // focus proposed
    key(rig, { kind: "char", ch: "A" });
    await settle();
    expect(accept).toHaveBeenCalledWith(rig.app, "baseline-mergebase-2026-08-20");
    key(rig, { kind: "char", ch: "x" });
    const send = (s: string): void =>
      (rig.app as unknown as { handleInput(b: Buffer): void }).handleInput(Buffer.from(s));
    send("not evidence-backed");
    send("\r");
    await settle();
    expect(reject).toHaveBeenCalledWith(
      rig.app,
      "baseline-mergebase-2026-08-20",
      "not evidence-backed",
    );
  });

  // Each accept is several awaited git subprocesses in one shared
  // checkout; a second A while the first is running would interleave them
  // (the first commit sweeping up both staged sets).
  it("a second A while an accept is still running does not start another", async () => {
    let finish: (v: { ok: boolean; message: string }) => void = () => undefined;
    const accept = vi.fn(
      () => new Promise<{ ok: boolean; message: string }>((res) => (finish = res)),
    );
    const rig = await loaded({ accept });
    key(rig, { kind: "char", ch: "t" }); // focus proposed
    key(rig, { kind: "char", ch: "A" });
    key(rig, { kind: "char", ch: "A" });
    await settle();
    expect(accept).toHaveBeenCalledTimes(1);
    expect(rig.learning.store.status).toMatch(/already running/);
    finish({ ok: true, message: "accepted" });
    await settle();
    key(rig, { kind: "char", ch: "A" });
    await settle();
    expect(accept).toHaveBeenCalledTimes(2);
  });

  it("the [A accept] button fires accept on the clicked proposal, focusing its pane", async () => {
    const accept = vi.fn().mockResolvedValue({ ok: true, message: "accepted" });
    const rig = await loaded({ accept });
    const frame = rig.app.hooks.tabs.feedback!.screen(rig.app, 140, 44);
    const zone = frame.zones.find((z) => (z.action as { t: string }).t === "prop-accept")!;
    expect(rig.app.hooks.tabs.feedback!.click!(rig.app, zone.x1, zone.y1)).toBe(true);
    await settle();
    expect(rig.learning.feedback.focus).toBe("proposed");
    expect(accept).toHaveBeenCalledWith(rig.app, "baseline-mergebase-2026-08-20");
  });
});

describe("the revert, armed and confirmed", () => {
  it("R arms and paints exactly what will run; y is what actually reverts", async () => {
    const changes = new FakeChanges([changeEntry("a".repeat(40), "severity change")]);
    const rig = await loaded({ changes });
    key(rig, { kind: "char", ch: "t" });
    key(rig, { kind: "char", ch: "t" }); // focus changed
    expect(key(rig, { kind: "char", ch: "R" })).toBe(true);
    expect(rig.learning.feedback.armed).toBe("a".repeat(40));
    expect(changes.reverted).toEqual([]); // armed is not done
    expect(rig.app.registeredKeys().has("y")).toBe(true); // the confirmation is claimed only while armed
    const screen = screenOf(rig);
    expect(screen).toContain("git revert --no-edit aaaaaaa");
    expect(screen).toContain("no push, no GitHub");
    expect(screen).toContain("y do it");
    key(rig, decodeKey(Buffer.from("y")));
    await settle();
    expect(changes.reverted).toEqual(["a".repeat(40)]);
    expect(rig.learning.feedback.armed).toBeUndefined();
    expect(rig.app.registeredKeys().has("y")).toBe(false);
  });

  it("a second revert cannot start while one is still running", async () => {
    const changes = new FakeChanges([
      changeEntry("a".repeat(40), "severity change"),
      changeEntry("b".repeat(40), "other change"),
    ]);
    let finish: (() => void) | undefined;
    changes.revert = (sha) => {
      changes.reverted.push(sha);
      return new Promise((resolve) => {
        finish = () => resolve({ ok: true, message: `reverted ${sha.slice(0, 7)}` });
      });
    };
    const rig = await loaded({ changes });
    key(rig, { kind: "char", ch: "t" });
    key(rig, { kind: "char", ch: "t" });
    key(rig, { kind: "char", ch: "R" });
    key(rig, decodeKey(Buffer.from("y")));
    key(rig, { kind: "down" });
    key(rig, { kind: "char", ch: "R" });
    expect(rig.learning.feedback.armed).toBeUndefined();
    expect(rig.learning.feedback.result).toContain("still running");
    finish!();
    await settle();
    key(rig, { kind: "char", ch: "R" });
    expect(rig.learning.feedback.armed).toBe("b".repeat(40));
    expect(changes.reverted).toEqual(["a".repeat(40)]);
  });

  it("any other key cancels an armed revert, and runs nothing", async () => {
    const changes = new FakeChanges([changeEntry("a".repeat(40), "severity change")]);
    const rig = await loaded({ changes });
    key(rig, { kind: "char", ch: "t" });
    key(rig, { kind: "char", ch: "t" });
    key(rig, { kind: "char", ch: "R" });
    expect(key(rig, { kind: "char", ch: "n" })).toBe(true);
    expect(rig.learning.feedback.armed).toBeUndefined();
    expect(rig.learning.feedback.result).toContain("revert cancelled");
    await settle();
    expect(changes.reverted).toEqual([]);
  });

  it("R on an already-reverted change refuses with the reverter's name", async () => {
    const changes = new FakeChanges([changeEntry("a".repeat(40), "c", { by: "ddddddd", at: "x" })]);
    const rig = await loaded({ changes });
    key(rig, { kind: "char", ch: "t" });
    key(rig, { kind: "char", ch: "t" });
    key(rig, { kind: "char", ch: "R" });
    expect(rig.learning.feedback.armed).toBeUndefined();
    expect(stripAnsi(rig.learning.feedback.result ?? "")).toContain("already reverted by ddddddd");
  });

  it("clicking a change row focuses the register and disarms", async () => {
    const changes = new FakeChanges([
      changeEntry("a".repeat(40), "one"),
      changeEntry("b".repeat(40), "two"),
    ]);
    const rig = await loaded({ changes });
    const frame = rig.app.hooks.tabs.feedback!.screen(rig.app, 140, 44);
    const row = frame.zones.find(
      (z) =>
        (z.action as { t: string; i: number }).t === "change" &&
        (z.action as { i: number }).i === 1,
    )!;
    rig.app.hooks.tabs.feedback!.click!(rig.app, row.x1, row.y1);
    expect(rig.learning.feedback.focus).toBe("changed");
    expect(rig.learning.feedback.changeSel).toBe(1);
  });

  it.each(["signal", "prop"])(
    "clicking a %s row moves focus off an armed revert and disarms it — y runs nothing",
    async (t) => {
      const changes = new FakeChanges([changeEntry("a".repeat(40), "severity change")]);
      const rig = await loaded({ changes });
      key(rig, { kind: "char", ch: "t" });
      key(rig, { kind: "char", ch: "t" }); // focus changed
      key(rig, { kind: "char", ch: "R" });
      expect(rig.learning.feedback.armed).toBe("a".repeat(40));
      const frame = rig.app.hooks.tabs.feedback!.screen(rig.app, 140, 44);
      const row = frame.zones.find((z) => (z.action as { t: string }).t === t)!;
      expect(row).toBeDefined();
      rig.app.hooks.tabs.feedback!.click!(rig.app, row.x1, row.y1);
      expect(rig.learning.feedback.focus).toBe(t === "signal" ? "inbox" : "proposed");
      expect(rig.learning.feedback.armed).toBeUndefined();
      expect(rig.app.registeredKeys().has("y")).toBe(false);
      key(rig, decodeKey(Buffer.from("y")));
      await settle();
      expect(changes.reverted).toEqual([]);
    },
  );

  it("on a short terminal the pane scrolls the focused proposal, the armed confirmation and the change into view", async () => {
    const proposals = Array.from({ length: 6 }, (_, i) => ({
      slug: `proposal-${i}`,
      head: [`## Rationale ${i}`],
    }));
    const changes = new FakeChanges([changeEntry("a".repeat(40), "severity change")]);
    const rig = await loaded({
      changes,
      fetchProposals: () => Promise.resolve({ proposals, improvements: [] }),
    });
    expect(screenOf(rig, 110, 24)).not.toContain("severity change"); // below the fold
    key(rig, { kind: "char", ch: "t" }); // focus proposed
    for (let i = 0; i < 5; i++) key(rig, { kind: "down" });
    expect(screenOf(rig, 110, 24)).toContain("proposal-5");
    key(rig, { kind: "char", ch: "t" }); // focus changed
    key(rig, { kind: "char", ch: "R" });
    const frame = rig.app.hooks.tabs.feedback!.screen(rig.app, 110, 24);
    const screen = stripAnsi(frame.render());
    expect(screen).toContain("git revert --no-edit aaaaaaa");
    expect(screen).toContain("y do it");
    expect(screen).toContain("severity change");
    // The click zones move with the rows they belong to.
    const zone = frame.zones.find((z) => (z.action as { t: string }).t === "change")!;
    expect(zone.y1).toBeLessThanOrEqual(24);
    expect(stripAnsi(frame.render().split("\n")[zone.y1 - 1] ?? "")).toContain("severity change");
  });

  it("a refresh keeps the selected commit selected when a newer one sorts ahead of it", async () => {
    const a = changeEntry("a".repeat(40), "older change");
    const b = changeEntry("b".repeat(40), "selected change");
    const changes = new FakeChanges([a, b]);
    const rig = await loaded({ changes });
    key(rig, { kind: "char", ch: "t" });
    key(rig, { kind: "char", ch: "t" }); // focus changed
    key(rig, { kind: "down" }); // b
    changes.refresh = () => {
      changes.register!.entries = [changeEntry("c".repeat(40), "newest change"), a, b];
      return Promise.resolve(undefined);
    };
    key(rig, { kind: "refresh" });
    await settle();
    key(rig, { kind: "char", ch: "R" });
    expect(rig.learning.feedback.armed).toBe("b".repeat(40));
  });

  it("a selection the operator moves while git is scanning stays where they put it", async () => {
    const a = changeEntry("a".repeat(40), "first change");
    const b = changeEntry("b".repeat(40), "second change");
    const changes = new FakeChanges([a, b]);
    const rig = await loaded({ changes });
    key(rig, { kind: "char", ch: "t" });
    key(rig, { kind: "char", ch: "t" }); // focus changed, on a
    let finish!: () => void;
    changes.refresh = () =>
      new Promise((resolve) => {
        finish = () => {
          changes.register = {
            ...changes.register!,
            entries: [changeEntry("c".repeat(40), "newest change"), a, b],
          };
          resolve(undefined);
        };
      });
    key(rig, { kind: "refresh" });
    key(rig, { kind: "down" }); // b, chosen while git log runs
    finish();
    await settle();
    key(rig, { kind: "char", ch: "R" });
    expect(rig.learning.feedback.armed).toBe("b".repeat(40));
  });

  // The confirmation says "any other key cancels". A key the companion
  // column takes is another key: the revert must not wait, armed, for the
  // operator to come back and type `y` for something else.
  it.each(["the / key", "a click on the column"])(
    "handing the keyboard to the companion (%s) cancels an armed revert — a later y runs nothing",
    async (how) => {
      const changes = new FakeChanges([changeEntry("a".repeat(40), "severity change")]);
      const rig = await loaded({ changes });
      rig.app.sidebar = new CompanionSidebar(
        { container_name: "c", session: "s" },
        () => Promise.resolve({ ok: true, stdout: "", stderr: "", code: 0 }),
        { available: () => true },
      );
      key(rig, { kind: "char", ch: "t" });
      key(rig, { kind: "char", ch: "t" }); // focus changed
      key(rig, { kind: "char", ch: "R" });
      expect(rig.learning.feedback.armed).toBe("a".repeat(40));
      if (how === "the / key") rig.app.pressKey("/");
      // A click acts on its release (app.ts handlePointer), as a terminal sends it.
      else rig.app.pressKey("\x1b[<0;109;12M\x1b[<0;109;12m"); // the column is the terminal's right edge
      expect(rig.app.sidebar.focused).toBe(true);
      expect(rig.learning.feedback.armed).toBeUndefined();
      rig.app.pressKey("\x11"); // Ctrl-q: the keyboard back on the tab
      expect(rig.app.sidebar.focused).toBe(false);
      rig.app.pressKey("y");
      await settle();
      expect(changes.reverted).toEqual([]);
      rig.app.sidebar.stop();
    },
  );

  it("the register is scanned once behind the first paint, and again on r", async () => {
    const changes = new FakeChanges([]);
    const rig = await loaded({ changes });
    expect(changes.refreshes).toBe(1);
    rig.app.hooks.tabs.feedback!.screen(rig.app, 140, 44);
    expect(changes.refreshes).toBe(1);
    key(rig, { kind: "refresh" });
    expect(changes.refreshes).toBe(2);
  });

  // "none yet" is a claim, made only when a scan succeeded and found none. The
  // two ways of not knowing each get their own sentence, and neither hides the
  // rows already in memory. The loader arming once per run (above) is the
  // other half: re-arming on "still no register" against an unreadable file
  // would spawn `git log` in a tight loop.
  it("an unreadable register or a failed scan is SAID, never painted as 'none yet' or 'not read yet'", async () => {
    const unreadable = screenOf(
      await loaded({
        changes: new FakeChanges(undefined, { kind: "register_unreadable", reason: "EACCES" }),
      }),
    );
    expect(unreadable).toContain("change register unreadable");
    expect(unreadable).toContain("EACCES");
    expect(unreadable).not.toContain("not read yet — the register");
    expect(unreadable).not.toContain("a change joins this list");

    const failed = screenOf(
      await loaded({
        changes: new FakeChanges(undefined, {
          kind: "scan_failed",
          reason: "fatal: not a git repository",
        }),
      }),
    );
    expect(failed).toContain("git log failed");
    expect(failed).toContain("not a git repository");
    expect(failed).toContain("CHANGED (—)");
    expect(failed).not.toContain("not read yet — the register");
    expect(failed).not.toContain("a change joins this list");

    // Rows already known stay on screen under the caveat.
    const withRows = screenOf(
      await loaded({
        changes: new FakeChanges([changeEntry("a".repeat(40), "newest change")], {
          kind: "register_unreadable",
          reason: "EIO",
        }),
      }),
    );
    expect(withRows).toContain("change register unreadable");
    expect(withRows).toContain("newest change");
    const behind = screenOf(
      await loaded({
        changes: new FakeChanges([changeEntry("a".repeat(40), "newest change")], {
          kind: "scan_failed",
          reason: "x",
        }),
      }),
    );
    expect(behind).toContain("last git log scan failed");
    expect(behind).toContain("CHANGED (1)");
    expect(behind).toContain("newest change");
    // A register the state dir refused is current but not durable — said so,
    // never as a failed scan.
    const unsaved = screenOf(
      await loaded({
        changes: new FakeChanges([changeEntry("a".repeat(40), "newest change")], {
          kind: "save_failed",
          reason: "ENOSPC",
        }),
      }),
    );
    expect(unsaved).toContain("change register not saved");
    expect(unsaved).toContain("ENOSPC");
    expect(unsaved).not.toContain("git log");
    expect(unsaved).toContain("newest change");
  });

  it("the loader does not re-arm on an unreadable register — six paints, one scan; r is the way back in", async () => {
    const changes = new FakeChanges(undefined, { kind: "register_unreadable", reason: "EACCES" });
    const rig = await loaded({ changes });
    for (let i = 0; i < 5; i++) {
      rig.app.hooks.tabs.feedback!.screen(rig.app, 140, 44);
      await settle();
    }
    expect(changes.refreshes).toBe(1);
    changes.problem = undefined;
    changes.register = { version: 1, updated_at: "2026-08-25T10:00:00Z", entries: [], scanned: 0 };
    key(rig, { kind: "refresh" });
    await settle();
    expect(changes.refreshes).toBe(2);
    expect(screenOf(rig)).toContain("a change joins this list");
  });
});

describe("the loop points at the tickets surface", () => {
  it("[4 tickets] is a button that opens the tickets tab", async () => {
    const rig = await loaded({ readTickets: () => [] });
    rig.learning.store.reloadTickets();
    const running = rig.app.run();
    const frame = rig.app.hooks.tabs.feedback!.screen(rig.app, 140, 44);
    const zone = frame.zones.find(
      (z) =>
        (z.action as { t: string; key?: string }).t === "key" &&
        (z.action as { key: string }).key === "4",
    )!;
    expect(zone).toBeDefined();
    rig.app.hooks.tabs.feedback!.click!(rig.app, zone.x1, zone.y1);
    expect(rig.app.tab).toBe("tickets");
    rig.app.quit();
    await running;
  });
});
