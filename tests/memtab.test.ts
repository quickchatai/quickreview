// `[2] memory`: the day-grouped timeline, the reading pane and its verbs, the
// forward rows, and the honest states of a store that may not answer. Fake
// stores/ssh throughout; the App is driven through its installed TabHooks
// exactly as the real key router does.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  legacyBlockHash as blockHash,
  parseLegacyMemory as parseMemory,
} from "../src/memory/legacy-file.js";
import { refOf, type MemoryEntry, type MemoryStore } from "../src/memory/store.js";
import { WayfinderIssueSink } from "../src/tui/issuesink.js";
import type { MemoryHealth } from "../src/tui/memory.js";
import {
  dayJump,
  groupStarts,
  memoryKeys,
  memoryOrder,
  memoryRows,
  pinnedBudget,
  pinnedOverrun,
  setTimelineFilter,
} from "../src/tui/memtab.js";
import { displayWidth, stripAnsi } from "../src/tui/paint.js";
import { CompanionSidebar } from "../src/tui/sidebar.js";
import { FakeMemory, SAMPLE, learningRig, settle, type Rig } from "./helpers/tui-rig.js";

const screenOf = (rig: Rig, cols = 110, rows = 30): string =>
  stripAnsi(rig.app.hooks.tabs.memory!.screen(rig.app, cols, rows).render());
const key = (
  rig: Rig,
  k: Parameters<NonNullable<typeof rig.app.hooks.tabs.memory>["key"]>[1],
): boolean => rig.app.hooks.tabs.memory!.key(rig.app, k);

async function loaded(over: Parameters<typeof learningRig>[0] = {}): Promise<Rig> {
  const rig = learningRig(over);
  rig.app.tab = "memory";
  rig.app.hooks.tabs.memory!.screen(rig.app, 110, 30); // kicks the loads
  await settle();
  return rig;
}

describe("the day-grouped timeline", () => {
  const entries = parseMemory(SAMPLE);

  it("orders newest first with pinned floated, and groups rows under a header per day", () => {
    const ordered = memoryOrder(entries, null);
    expect(ordered.map((e) => e.id)).toEqual(["01a01b03", "01a01ab3", "01a01ab3"]);
    const rows = memoryRows(ordered);
    expect(rows.map((r) => (r.kind === "group" ? `# ${r.label}` : `${r.index}`))).toEqual([
      "# 2026-08-20",
      "0",
      "# 2026-08-19",
      "1",
      "2",
    ]);
  });

  it("a pinned entry heads its own group whatever its day", () => {
    const pinned = parseMemory(
      `<!-- 2026-08-10 08:00:00 [aa] -->\n#pinned a standing rule\n\n${SAMPLE}`,
    );
    const rows = memoryRows(memoryOrder(pinned, null));
    expect(rows[0]).toEqual({ kind: "group", label: "pinned" });
    expect(rows[1]).toMatchObject({ kind: "entry", index: 0 });
    expect(rows[2]).toEqual({ kind: "group", label: "2026-08-20" });
  });

  it("[ and ] jump between the first entries of the groups, and stop at the ends", () => {
    const ordered = memoryOrder(entries, null);
    expect(groupStarts(ordered)).toEqual([0, 1]);
    expect(dayJump(ordered, 0, 1)).toBe(1); // older
    expect(dayJump(ordered, 2, -1)).toBe(0); // newer, from the middle of a group
    expect(dayJump(ordered, 1, 1)).toBeUndefined(); // nothing older
    expect(dayJump(ordered, 0, -1)).toBeUndefined(); // nothing newer
  });

  it("offers a day key only when there is a day that way (the bar is state-derived)", async () => {
    const rig = await loaded();
    const keysOf = (): string[] =>
      memoryKeys(rig.learning.store, rig.learning.memory).bar.map((b) => b.key);
    expect(keysOf()).toEqual(["[", "n", "W"]); // on the newest day: older only
    expect(key(rig, { kind: "older" })).toBe(true);
    expect(rig.learning.memory.sel).toBe(1);
    expect(keysOf()).toEqual(["]", "n", "W"]); // on the oldest: newer only
    expect(key(rig, { kind: "older" })).toBe(false); // a boundary is not a dead key: unregistered AND unconsumed
  });

  it("paints the group headers, the count and the title", async () => {
    const rig = await loaded();
    const screen = screenOf(rig);
    expect(screen).toContain("memory · 2026-08-20");
    expect(screen).toContain("MEMORY (3)");
    expect(screen).toMatch(/── 2026-08-20 ─/);
    expect(screen).toMatch(/── 2026-08-19 ─/);
    expect(screen).toContain("[2 memory]");
    expect(screen).not.toContain("memory & learning");
    expect(screen).not.toContain("[v view]");
  });
});

describe("body-row width contract", () => {
  it("renders every line at EXACTLY cols cells, bar included, at two widths", async () => {
    const rig = await loaded();
    for (const cols of [100, 111]) {
      const frame = rig.app.hooks.tabs.memory!.screen(rig.app, cols, 28);
      for (const line of frame.lines) expect(displayWidth(line)).toBe(cols);
    }
  });

  it("the body reaches the command bar, however many rows the bar took", async () => {
    const rig = await loaded();
    for (const cols of [70, 120]) {
      const rows = 40;
      const frame = rig.app.hooks.tabs.memory!.screen(rig.app, cols, rows);
      const plain = frame.lines.map(stripAnsi);
      const barTop = plain.findIndex((l) => l.includes("[1 board]"));
      expect(barTop).toBeGreaterThan(0);
      expect(plain[barTop - 1]!.startsWith("│")).toBe(true); // content right above the bar
      expect(plain[rows - 1]!.startsWith("└")).toBe(true);
    }
  });
});

describe("the reading pane", () => {
  it("shows the selected entry in full with its verbs beside it, the defect flags and the store rows", async () => {
    const rig = await loaded();
    const screen = screenOf(rig, 140, 40);
    expect(screen).toContain("ENTRY 2026-08-20 09:01:42");
    expect(screen).toContain("[e edit]");
    expect(screen).toContain("[p pin]");
    expect(screen).toContain("[x retire]");
    expect(screen).toContain("stale recheck flag lingers on #5180");
    expect(screen).toContain("DEFECT FLAGS (1)");
    expect(screen).toContain("MEMORY STORE");
    // Proposals, tickets and bot PRs live on their own surfaces now.
    expect(screen).not.toContain("RUBRIC PROPOSALS");
    expect(screen).not.toContain("FEEDBACK TICKETS");
    expect(screen).not.toContain("BOT PRs");
  });

  it("warns when pinned entries outgrow the injection head budget", async () => {
    const md = `<!-- 2026-08-20 08:00:00 [aa] -->\n#pinned ${"x".repeat(2000)}\n`;
    expect(pinnedBudget(parseMemory(md)).over).toBe(true);
    const rig = await loaded({ mem: new FakeMemory(md) });
    expect(screenOf(rig)).toContain("⚠ pinned");
  });

  it("marks setup's pin proposal on the TUI's namespaced entry — reviewer ids only", async () => {
    // Setup proposes against the reviewer's store by its bare ids; the TUI's
    // merged store prefixes every id with its user.
    class Namespaced extends FakeMemory {
      override read(): Promise<MemoryEntry[]> {
        return super
          .read()
          .then((es) => [
            ...es.map((e) => ({ ...e, id: `reviewer:${e.id}` })),
            ...es.map((e) => ({ ...e, id: `companion:${e.id}`, ts: `${e.ts}x` })),
          ]);
      }
    }
    const raw = parseMemory(SAMPLE).find((e) => e.text.includes("stale recheck"))!;
    const rig = await loaded({
      mem: new Namespaced(),
      readPinProposals: () => ({
        state: "ok",
        file: {
          proposed_at: "2026-08-21T00:00:00Z",
          entries: [
            {
              id: raw.id,
              ts: raw.ts,
              block: raw.block,
              hash: raw.hash,
              excerpt: "x",
              why: "a standing rule",
            },
          ],
        },
      }),
    });
    expect([...rig.learning.store.pinProposals.keys()]).toEqual([
      `${raw.ts}|reviewer:${raw.id}#${raw.block}`,
    ]);
    expect(screenOf(rig, 140, 40)).toContain("☆ 1 proposed pin");
  });

  it("a timeline filter that hides the pins does not hide their overrun", async () => {
    const md = `<!-- 2026-08-20 08:00:00 [aa] -->\n#pinned ${"x".repeat(2000)}\n\n${SAMPLE}`;
    const rig = await loaded({ mem: new FakeMemory(md) });
    rig.learning.memory.filter = "bug";
    expect(screenOf(rig)).toContain("⚠ pinned");
  });

  it("pins are priced per user head, never summed across the merged timeline", () => {
    const pin = (user: string, n: number): MemoryEntry => ({
      ...parseMemory(`<!-- 2026-08-20 08:00:00 [aa] -->\n#pinned ${"x".repeat(n)}\n`)[0]!,
      id: `${user}:preferences/pinned/a.md`,
    });
    expect(pinnedOverrun([pin("reviewer", 1200), pin("companion", 1200)])).toBeUndefined();
    expect(pinnedOverrun([pin("reviewer", 2000), pin("companion", 1200)])).toMatchObject({
      user: "reviewer",
    });
  });

  it("tags are not printed twice in the list line", async () => {
    const rig = await loaded();
    expect(screenOf(rig, 140, 40)).not.toMatch(/#bug #operations #bug #operations/);
  });
});

describe("management verbs", () => {
  it("retire needs x twice; the first only arms, and is painted as the confirmation", async () => {
    const rig = await loaded();
    expect(key(rig, { kind: "char", ch: "x" })).toBe(true);
    expect(rig.mem.applied).toHaveLength(0);
    expect(rig.learning.memory.confirmRetire).toBeDefined();
    expect(screenOf(rig, 140, 40)).toContain("[x CONFIRM retire]");
    key(rig, { kind: "char", ch: "x" });
    await settle();
    expect(rig.mem.applied).toHaveLength(1);
    expect(rig.mem.applied[0]).toMatchObject({ op: "retire" });
  });

  // A key the companion column takes is another key: a retire must not wait,
  // armed, for the operator to come back and type `x` for something else.
  it("handing the keyboard to the companion disarms a pending retire", async () => {
    const rig = await loaded();
    rig.app.sidebar = new CompanionSidebar(
      { container_name: "c", session: "s" },
      () => Promise.resolve({ ok: true, stdout: "", stderr: "", code: 0 }),
      { available: () => true },
    );
    key(rig, { kind: "char", ch: "x" });
    expect(rig.learning.memory.confirmRetire).toBeDefined();
    rig.app.pressKey("/");
    expect(rig.app.sidebar.focused).toBe(true);
    expect(rig.learning.memory.confirmRetire).toBeUndefined();
    rig.app.pressKey("\x11"); // Ctrl-q: back on the tab
    key(rig, { kind: "char", ch: "x" });
    await settle();
    expect(rig.mem.applied).toHaveLength(0); // armed again, not retired
    rig.app.sidebar.stop();
  });

  it("any other key disarms a pending retire", async () => {
    const rig = await loaded();
    key(rig, { kind: "char", ch: "x" });
    key(rig, { kind: "down", arrow: true });
    key(rig, { kind: "char", ch: "x" });
    expect(rig.mem.applied).toHaveLength(0); // re-armed on the new selection instead
  });

  it("p pins the selected (unpinned) entry with the right address", async () => {
    const rig = await loaded();
    key(rig, { kind: "char", ch: "p" });
    await settle();
    const newest = parseMemory(SAMPLE).find((e) => e.id === "01a01b03")!; // timeline floats newest first
    expect(rig.mem.applied[0]).toMatchObject({
      op: "pin",
      id: newest.id,
      ts: newest.ts,
      block: 0,
      expect: blockHash(newest.text),
    });
  });

  it("e opens a prefilled edit prompt; submit applies the edit", async () => {
    const rig = await loaded();
    expect(key(rig, { kind: "events" })).toBe(true);
    expect(rig.app.view.inputBox).toBeDefined();
    expect(rig.app.view.inputBox!.text).toContain("stale recheck flag");
    const send = (s: string): void =>
      (rig.app as unknown as { handleInput(b: Buffer): void }).handleInput(Buffer.from(s));
    send(" AMENDED");
    send("\r");
    await settle();
    expect(rig.mem.applied[0]).toMatchObject({ op: "edit" });
    expect((rig.mem.applied[0] as { text: string }).text).toContain("AMENDED");
  });

  // The prompt is typed into the shared input box, which only the board's pi
  // region used to paint: on the memory tab the operator edited blind.
  // MUTATION: paint a non-board tab's screen without the box — red.
  it("the edit prompt is painted on the memory tab, draft and all", async () => {
    const rig = await loaded();
    const running = rig.app.run();
    await settle();
    key(rig, { kind: "events" });
    const send = (s: string): void =>
      (rig.app as unknown as { handleInput(b: Buffer): void }).handleInput(Buffer.from(s));
    send(" AMENDED");
    const frame = (rig.app as unknown as { lastFrame: { lines: string[] } }).lastFrame;
    const text = frame.lines.map(stripAnsi).join("\n");
    expect(text).toContain("MSG → ");
    expect(text).toContain("AMENDED▁");
    expect(text).toContain("⏎ send · Esc cancel");
    rig.app.quit();
    await running;
  });

  it("n prompts for a new manual entry", async () => {
    const rig = await loaded();
    key(rig, { kind: "char", ch: "n" });
    const send = (s: string): void =>
      (rig.app as unknown as { handleInput(b: Buffer): void }).handleInput(Buffer.from(s));
    send("never trust a resolved checkmark");
    send("\r");
    await settle();
    expect(rig.mem.applied[0]).toMatchObject({
      op: "add",
      text: "never trust a resolved checkmark",
    });
  });

  it("with no entry selected, e/p/x are neither offered nor consumed — they are the companion's", async () => {
    const rig = await loaded({ mem: new FakeMemory("") });
    const live = memoryKeys(rig.learning.store, rig.learning.memory);
    expect(live.inline).toEqual([]);
    expect(key(rig, { kind: "events" })).toBe(false);
    expect(key(rig, { kind: "char", ch: "p" })).toBe(false);
    expect(key(rig, { kind: "char", ch: "x" })).toBe(false);
    expect(rig.app.view.inputBox).toBeUndefined();
  });

  it("F clears the tag filter, and is this tab's only while one is set", async () => {
    const rig = await loaded();
    expect(key(rig, { kind: "char", ch: "F" })).toBe(false);
    rig.learning.memory.filter = "bug";
    expect(screenOf(rig)).toContain("MEMORY (1)");
    expect(screenOf(rig)).toContain("⛉ #bug — F clears");
    expect(memoryKeys(rig.learning.store, rig.learning.memory).inline).toContain("F");
    expect(key(rig, { kind: "char", ch: "F" })).toBe(true);
    expect(rig.learning.memory.filter).toBeNull();
    expect(screenOf(rig)).toContain("MEMORY (3)");
  });

  it("a filter that matches nothing says so as a FILTERED empty, not an empty store", async () => {
    const rig = await loaded();
    rig.learning.memory.filter = "nonesuch";
    const screen = screenOf(rig);
    expect(screen).toContain("none matching — F clears #nonesuch");
    expect(screen).not.toContain("none yet");
  });

  it("auto-files #bug entries through the wayfinder sink on memory load", async () => {
    const root = mkdtempSync(join(tmpdir(), "memtab-tracker-"));
    mkdirSync(join(root, ".ids"), { recursive: true });
    mkdirSync(join(root, "efforts/review-sandbox/tickets"), { recursive: true });
    writeFileSync(join(root, ".ids", "0100"), "x\n");
    const mem = new FakeMemory();
    await loaded({
      mem,
      sink: new WayfinderIssueSink({ root, effort: "review-sandbox", parent: "FT-0026" }, mem),
    });
    const tickets = readdirSync(join(root, "efforts/review-sandbox/tickets"));
    expect(tickets).toHaveLength(1);
    expect(
      readFileSync(join(root, "efforts/review-sandbox/tickets", tickets[0]!), "utf8"),
    ).toContain("by qcr-tui");
    rmSync(root, { recursive: true, force: true });
  });

  it("auto-filing that stamps entries leaves the shown entries as the store now holds them", async () => {
    const mem = new FakeMemory();
    const sink = {
      kind: "wayfinder" as const,
      file: () => {
        // the sink stamps `filed=` back through the store: the bytes move
        mem.md = `<!-- 2026-08-21 10:00:00 [cc] -->\n#bug filed=FT-0999 stamped by the sink.\n\n${SAMPLE}`;
        return Promise.resolve({ filed: [{ id: "FT-0999", key: "k" }] });
      },
    };
    const rig = await loaded({ mem, sink });
    expect(rig.learning.store.entries.some((e) => e.text.includes("stamped by the sink"))).toBe(
      true,
    );
  });

  it("a defect flag row is one display row even when the entry text spans lines (097f876ae63c)", async () => {
    const mem = new FakeMemory(
      `<!-- 2026-08-21 10:00:00 [cc] -->\n#bug first line\nsecond\tline\x07 tail\n\n${SAMPLE}`,
    );
    const rig = await loaded({ mem });
    const flagged = screenOf(rig, 140, 40)
      .split(/\r?\n/)
      .filter((l) => l.includes("⚑"));
    expect(flagged.length).toBeGreaterThan(0);
    for (const l of flagged) expect(l).not.toMatch(/[\x00-\x08\x0b-\x1f]/);
    expect(flagged.join("\n")).toContain("first line second line");
  });

  it("a reload asked for while a read is in flight is read again, not dropped", async () => {
    const mem = new FakeMemory();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reads = 0;
    const real = mem.read.bind(mem);
    mem.read = async () => {
      const n = ++reads;
      const out = await real();
      if (n === 1) await gate; // the first read is slow and returns old bytes
      return out;
    };
    const rig = learningRig({ mem });
    rig.app.tab = "memory";
    rig.app.hooks.tabs.memory!.screen(rig.app, 110, 30);
    await settle();
    mem.md = `<!-- 2026-08-21 10:00:00 [cc] -->\n#eod fresh after the mutation.\n\n${SAMPLE}`;
    rig.learning.store.reloadMemory();
    release();
    await settle();
    expect(
      rig.learning.store.entries.some((e) => e.text.includes("fresh after the mutation")),
    ).toBe(true);
  });

  it("a reload re-binds the selection to the same ENTRY, not the same ordinal", async () => {
    const mem = new FakeMemory();
    const rig = await loaded({ mem });
    key(rig, { kind: "down" });
    expect(rig.learning.memory.sel).toBe(1);
    // A newer entry lands; the timeline reorders and the old ordinal now
    // points at a different entry.
    mem.md = `<!-- 2026-08-21 10:00:00 [cc] -->\n#eod newest of all.\n\n${SAMPLE}`;
    rig.learning.store.reloadMemory();
    await settle();
    expect(rig.learning.memory.sel).toBe(2);
    // Ordinal 1 was the LATER block of the two entries that share a second
    // (newest first within a timestamp); after the reload it is ordinal 2.
    expect(memoryOrder(rig.learning.store.entries, null)[2]!.text).toContain(
      "lesson about External Apps",
    );
  });

  // The load awaits the defect filer after the read that published the new
  // timeline: a `p` pressed in that wait addresses the entry the operator
  // chose, never whichever entry took its row — the neighbour's ref carries
  // its own valid hash, so the store would pin it.
  // MUTATION: re-bind the selection only when the whole load ends — red.
  it("p pressed while the auto-filer runs pins the entry the operator chose", async () => {
    const mem = new FakeMemory();
    let filing = 0;
    let release!: () => void;
    const sink = {
      kind: "wayfinder" as const,
      file: () => {
        filing += 1;
        if (filing === 1) return Promise.resolve({ filed: [] });
        return new Promise<{ filed: [] }>((r) => (release = () => r({ filed: [] })));
      },
    };
    const rig = await loaded({ mem, sink });
    key(rig, { kind: "down" });
    const chosen = memoryOrder(rig.learning.store.entries, null)[1]!;
    // A newer defect lands: the timeline reorders, and the filer is out.
    mem.md = `<!-- 2026-08-21 10:00:00 [cc] -->\n#bug a newer defect lands.\n\n${SAMPLE}`;
    rig.learning.store.reloadMemory();
    await settle();
    expect(filing).toBe(2);
    key(rig, { kind: "char", ch: "p" });
    expect(rig.mem.applied).toEqual([{ op: "pin", ...refOf(chosen) }]);
    release();
    await settle();
  });
});

describe("a long entry in the reading pane", () => {
  const long = Array.from({ length: 60 }, (_, i) => `line ${i + 1} of the long lesson.`).join("\n");
  const LONG = `<!-- 2026-08-21 10:00:00 [cc] -->\n#lesson ${long}\n\n${SAMPLE}`;

  it("the wheel reveals the lines past the pane, read-only; j/k still choose the entry", async () => {
    // MUTATION: make the wheel move the selection again — this fails.
    const mem = new FakeMemory(LONG);
    const rig = await loaded({ mem });
    const before = screenOf(rig, 110, 30);
    expect(before).toContain("line 1 of the long lesson.");
    expect(before).not.toContain("line 60 of the long lesson.");
    expect(before).toMatch(/… \d+ more lines — the wheel scrolls/);
    for (let i = 0; i < 40; i++) key(rig, { kind: "down", wheel: true });
    const after = screenOf(rig, 110, 30);
    expect(rig.learning.memory.sel).toBe(0); // the wheel read; it chose nothing
    expect(after).toContain("line 60 of the long lesson.");
    expect(after).not.toContain("more lines");
    expect(rig.mem.applied).toHaveLength(0); // read-only: nothing was written
    // Back up to the top, then j moves the selection and the new entry starts at its top.
    for (let i = 0; i < 40; i++) key(rig, { kind: "up", wheel: true });
    expect(screenOf(rig, 110, 30)).toContain("line 1 of the long lesson.");
    for (let i = 0; i < 5; i++) key(rig, { kind: "down", wheel: true });
    key(rig, { kind: "down" });
    expect(rig.learning.memory.sel).toBe(1);
    key(rig, { kind: "up" });
    expect(screenOf(rig, 110, 30)).toContain("line 1 of the long lesson.");
  });

  it("an entry that fits leaves the wheel nothing to scroll", async () => {
    const rig = await loaded();
    key(rig, { kind: "down", wheel: true });
    expect(rig.learning.memory.sel).toBe(0);
    expect(screenOf(rig)).not.toContain("more lines");
  });
});

describe("mouse operation", () => {
  it("clicking a timeline row selects it and the detail pane shows the FULL text", async () => {
    const rig = await loaded();
    const frame = rig.app.hooks.tabs.memory!.screen(rig.app, 140, 40); // paint captures zones
    const row = frame.zones.find(
      (z) =>
        (z.action as { t: string; i?: number }).t === "mem" && (z.action as { i: number }).i === 1,
    )!;
    expect(rig.app.hooks.tabs.memory!.click!(rig.app, row.x1, row.y1)).toBe(true);
    const screen = screenOf(rig, 140, 40);
    expect(rig.learning.memory.sel).toBe(1);
    expect(screen).toContain("ENTRY 2026-08-19 18:13:54");
    expect(screen).toContain("#refuted lesson about External Apps.");
  });

  it("verb buttons act: two clicks on [x retire] retire the selected entry", async () => {
    const rig = await loaded();
    const screen = screenOf(rig, 140, 40);
    const rowText = screen.split("\n")[2]!; // verbs row (terminal y 3)
    const x = rowText.indexOf("[x retire]") + 2;
    rig.app.hooks.tabs.memory!.click!(rig.app, x, 3);
    expect(rig.mem.applied).toHaveLength(0); // armed only
    const rowText2 = screenOf(rig, 140, 40).split("\n")[2]!;
    expect(rowText2).toContain("[x CONFIRM retire]");
    const x2 = rowText2.indexOf("[x CONFIRM retire]") + 2;
    rig.app.hooks.tabs.memory!.click!(rig.app, x2, 3);
    await settle();
    expect(rig.mem.applied[0]).toMatchObject({ op: "retire" });
  });
});

describe("quit vs late async repaints (ghost-frame regression)", () => {
  it("a load resolving after quit paints nothing onto the restored screen", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slowMemory: MemoryStore = {
      read: async () => {
        await gate;
        return parseMemory(SAMPLE);
      },
      search: () => Promise.resolve([]),
      apply: () => Promise.resolve({ ok: true, message: "ok" }),
    };
    const rig = learningRig({ memory: slowMemory });
    rig.app.tab = "memory";
    const running = rig.app.run(); // installs streams, starts poller
    rig.app.hooks.tabs.memory!.screen(rig.app, 110, 30); // kicks the slow load
    rig.app.quit();
    await running; // teardown done — terminal restored
    const at = rig.streams.written().length;
    release(); // the load resolves late and calls app.repaint()
    await settle();
    expect(rig.streams.written().length).toBe(at); // not one more byte on the normal screen
  });
});

// The tab runs on OpenViking, which can be unreachable. An empty timeline and
// an unreachable store must not look alike — an empty tab reads
// as a healthy tab with nothing in it, and the operator would act on it.
class UnhealthyMemory implements MemoryStore {
  constructor(
    private readonly h: MemoryHealth,
    private readonly entries: MemoryEntry[] = [],
  ) {}
  read(): Promise<MemoryEntry[]> {
    return Promise.resolve(this.entries);
  }
  search(): Promise<MemoryEntry[]> {
    return Promise.resolve([]);
  }
  apply(): Promise<{ ok: boolean; message: string }> {
    return Promise.resolve({ ok: false, message: "memory write failed: no answer" });
  }
  health(): MemoryHealth {
    return this.h;
  }
}

const DEAD =
  "cannot reach OpenViking at http://127.0.0.1:1933 (connect ECONNREFUSED) — check: systemctl --user status qcr-memory-forward";

describe("memory unreachable", () => {
  it("paints an explicit failure banner with the reason, never 'none yet' — and the defect count reads unknown", async () => {
    const rig = await loaded({
      memory: new UnhealthyMemory({ ok: false, namespaces: [], error: DEAD }),
    });
    const screen = screenOf(rig);
    expect(rig.learning.store.memError).toBe(DEAD);
    expect(screen).toContain("MEMORY UNREACHABLE");
    expect(screen).toContain("qcr-memory-forward");
    expect(screen).not.toContain("none yet");
    expect(screen).toContain("DEFECT FLAGS (—)");
  });

  it("an EMPTY but healthy store says so, with no banner anywhere", async () => {
    const rig = await loaded({ memory: new UnhealthyMemory({ ok: true, namespaces: [] }) });
    const screen = screenOf(rig);
    expect(rig.learning.store.memError).toBeUndefined();
    expect(screen).toContain("none yet — memory holds no entries");
    expect(screen).toContain("DEFECT FLAGS (0)");
    expect(screen).not.toContain("UNREACHABLE");
  });

  it("one tree down shows a warning beside the other tree's entries", async () => {
    const rig = await loaded({
      memory: new UnhealthyMemory(
        { ok: false, namespaces: [], warning: "companion memory unreachable — no answer" },
        parseMemory(SAMPLE),
      ),
    });
    const screen = screenOf(rig);
    expect(screen).toContain("MEMORY (3+?)");
    expect(screen).toContain("companion memory unreachable");
    expect(screen).toContain("memory degraded");
  });

  it("a PARTIAL read that found nothing says so — never 'none yet', never a zero defect count", async () => {
    // MUTATION: drop the partial branch of the empty line — this fails.
    const warn = "companion memory unreachable — no answer";
    const rig = await loaded({
      memory: new UnhealthyMemory({ ok: false, namespaces: [], warning: warn }),
    });
    const screen = screenOf(rig);
    expect(screen).not.toContain("none yet");
    expect(screen).not.toContain("MEMORY (0)");
    expect(screen).not.toContain("DEFECT FLAGS (0)");
    expect(screen).toContain("MEMORY (0+?)");
    expect(screen).toContain("DEFECT FLAGS (0+?)");
    expect(screen).toContain("could not read");
    // Under a filter, "none matching" is a claim about data it did not read.
    setTimelineFilter(rig.learning.memory, "bug", rig.learning.store.entries);
    const filtered = screenOf(rig);
    expect(filtered).not.toContain("none matching");
    expect(filtered).toContain("could not read");
  });

  it("a partial read's counts are of what was read, and say so", async () => {
    const rig = await loaded({
      memory: new UnhealthyMemory(
        { ok: false, namespaces: [], warning: "companion memory unreachable — no answer" },
        parseMemory(SAMPLE),
      ),
    });
    const screen = screenOf(rig);
    expect(screen).toContain("MEMORY (3+?)");
    expect(screen).toContain("DEFECT FLAGS (1+?)");
  });

  it("the error state still renders every row at exactly `cols` cells", async () => {
    const rig = await loaded({
      memory: new UnhealthyMemory({ ok: false, namespaces: [], error: DEAD }),
    });
    for (const cols of [100, 111]) {
      for (const line of rig.app.hooks.tabs.memory!.screen(rig.app, cols, 28).lines)
        expect(displayWidth(line)).toBe(cols);
    }
  });

  // The filer's reread replaces the entries: their health is that read's
  // too. MUTATION: keep the first read's health after the reread — red.
  it("a reread after filing that finds memory gone is UNREACHABLE, never 'holds no entries'", async () => {
    let dead = false;
    const memory = new (class extends UnhealthyMemory {
      override read(): Promise<MemoryEntry[]> {
        return Promise.resolve(dead ? [] : parseMemory(SAMPLE));
      }
      override health(): MemoryHealth {
        return dead ? { ok: false, namespaces: [], error: DEAD } : { ok: true, namespaces: [] };
      }
    })({ ok: true, namespaces: [] });
    const sink = {
      kind: "wayfinder" as const,
      file: () => {
        dead = true; // the forward drops while the ticket is written
        return Promise.resolve({ filed: [{ id: "FT-0999", key: "k" }] });
      },
    };
    const rig = await loaded({ memory, sink });
    expect(rig.learning.store.memError).toBe(DEAD);
    const screen = screenOf(rig);
    expect(screen).toContain("MEMORY UNREACHABLE");
    expect(screen).not.toContain("memory holds no entries");
    expect(screen).toContain("DEFECT FLAGS (—)");
  });

  it("never auto-files off an unreachable store — an empty read is not 'no defects'", async () => {
    const root = mkdtempSync(join(tmpdir(), "memtab-dead-"));
    mkdirSync(join(root, ".ids"), { recursive: true });
    mkdirSync(join(root, "efforts/review-sandbox/tickets"), { recursive: true });
    await loaded({
      memory: new UnhealthyMemory({ ok: false, namespaces: [], error: DEAD }, parseMemory(SAMPLE)),
      sink: new WayfinderIssueSink({ root, effort: "review-sandbox", parent: "FT-0026" }),
    });
    expect(readdirSync(join(root, "efforts/review-sandbox/tickets"))).toHaveLength(0);
    rmSync(root, { recursive: true, force: true });
  });
});

// The memory forward runs in the TUI process, and the tab is where
// its state is visible and its web UI is reachable.
describe("memory forward on the tab", () => {
  const UP = {
    state: "owned" as const,
    detail: "started by this TUI — closes on quit",
    baseUrl: "http://127.0.0.1:1933",
    studioUrl: "http://127.0.0.1:1933/studio",
  };
  const DOWN = {
    state: "failed" as const,
    detail: "could not bind 127.0.0.1:1933",
    baseUrl: "http://127.0.0.1:1933",
    studioUrl: "http://127.0.0.1:1933/studio",
  };
  const stubForward = (status: typeof UP | typeof DOWN) => ({
    view: () => status,
    ensure: () => Promise.resolve(status),
  });

  it("shows the studio URL when the forward is up", async () => {
    const rig = await loaded({ forward: stubForward(UP) });
    const screen = screenOf(rig);
    expect(screen).toContain("MEMORY STORE");
    expect(screen).toContain("owned");
    expect(screen).toContain("http://127.0.0.1:1933/studio");
    expect(screen).toContain("W studio");
  });

  it("offers no URL when the forward is down — a dead link is worse than none", async () => {
    const rig = await loaded({ forward: stubForward(DOWN) });
    const screen = screenOf(rig);
    expect(screen).toContain("failed");
    expect(screen).not.toContain("/studio");
    expect(screen).toContain("no web UI while the forward is down");
  });

  it("W opens the studio URL through the app's browser hook", async () => {
    const rig = await loaded({ forward: stubForward(UP) });
    const opened: string[] = [];
    rig.app.hooks.openUrl = (url) => void opened.push(url);
    key(rig, { kind: "char", ch: "W" });
    expect(opened).toEqual(["http://127.0.0.1:1933/studio"]);
  });

  it("W with the forward down opens nothing and says why", async () => {
    const rig = await loaded({ forward: stubForward(DOWN) });
    const opened: string[] = [];
    rig.app.hooks.openUrl = (url) => void opened.push(url);
    key(rig, { kind: "char", ch: "W" });
    expect(opened).toEqual([]);
    expect(rig.learning.store.status).toContain("no web UI");
  });

  it("clicking the studio row opens the same URL the key does", async () => {
    const rig = await loaded({ forward: stubForward(UP) });
    const opened: string[] = [];
    rig.app.hooks.openUrl = (url) => void opened.push(url);
    const frame = rig.app.hooks.tabs.memory!.screen(rig.app, 110, 30);
    const zone = frame.zones.find(
      (z) =>
        (z.action as { t: string; url?: string }).t === "url" &&
        (z.action as { url?: string }).url?.includes("/studio"),
    );
    expect(zone, "the studio row must be a click target, not just a key").toBeDefined();
    rig.app.hooks.tabs.memory!.click!(rig.app, zone!.x1, zone!.y1);
    expect(opened).toEqual(["http://127.0.0.1:1933/studio"]);
  });

  it("the forward is brought up BEFORE memory is read, so a refresh can fix the transport", async () => {
    const order: string[] = [];
    const mem = new FakeMemory();
    const read = mem.read.bind(mem);
    mem.read = () => {
      order.push("read");
      return read();
    };
    await loaded({
      mem,
      forward: {
        view: () => UP,
        ensure: () => {
          order.push("ensure");
          return Promise.resolve(UP);
        },
      },
    });
    expect(order[0]).toBe("ensure");
    expect(order).toContain("read");
  });

  // A forward the route settled `off` (no Docker for a local engine, no ssh
  // host) is memory switched off on this host, said once with its reason. A
  // read behind it dials a listener nobody started and would paint the store
  // as broken. MUTATION: read memory whatever ensure() answered — red.
  it("a forward settled OFF paints memory off with its reason — never MEMORY UNREACHABLE", async () => {
    const OFF = { ...UP, state: "off" as const, detail: "memory off (no Docker)" };
    let fwd: typeof UP | typeof OFF = OFF;
    let reads = 0;
    const memory = new (class extends UnhealthyMemory {
      override read(): Promise<MemoryEntry[]> {
        reads += 1;
        return super.read();
      }
    })({ ok: true, namespaces: [] });
    const rig = await loaded({
      memory,
      forward: { view: () => fwd, ensure: () => Promise.resolve(fwd) },
    });
    expect(reads).toBe(0);
    expect(rig.learning.store.memError).toBeUndefined();
    expect(rig.learning.store.memOff).toBe("memory off (no Docker)");
    const screen = screenOf(rig);
    expect(screen).not.toContain("UNREACHABLE");
    expect(screen).toContain("MEMORY OFF");
    expect(screen).toContain("memory off (no Docker)");
    // Nothing was read, so nothing is counted from it.
    expect(screen).not.toContain("memory holds no entries");
    expect(screen).toContain("DEFECT FLAGS (—)");
    expect(rig.streams.written()).not.toContain("memory unreachable");
    // The feedback inbox lives in the same memory and says the same.
    rig.app.tab = "feedback";
    const feedback = stripAnsi(rig.app.hooks.tabs.feedback!.screen(rig.app, 140, 44).render());
    expect(feedback).not.toContain("UNREACHABLE");
    expect(feedback).toContain("MEMORY OFF");
    // The route comes up (Docker started): r asks the forward again and reads.
    fwd = UP;
    rig.learning.store.reloadMemory();
    await settle();
    expect(reads).toBe(1);
    expect(rig.learning.store.memOff).toBeUndefined();
    expect(screenOf(rig)).toContain("memory holds no entries");
  });

  it("paints the forward as it stands at THIS paint — an owned forward's relay counts move between memory reloads", async () => {
    let counts = "relays 1/6 open, 0 waiting";
    const now = () => ({ ...UP, detail: `ours · ${counts}` });
    const rig = await loaded({ forward: { view: now, ensure: () => Promise.resolve(now()) } });
    expect(screenOf(rig)).toContain("relays 1/6 open, 0 waiting");
    // A relayout starts queueing; no memory reload happens in between.
    counts = "relays 6/6 open, 3 waiting";
    const screen = screenOf(rig);
    expect(screen).toContain("relays 6/6 open, 3 waiting");
    expect(screen).not.toContain("relays 1/6 open");
  });

  it("W is a registered memory-tab key — the companion column must not swallow it", async () => {
    const rig = await loaded();
    expect(rig.app.registeredKeys().has("W")).toBe(true);
  });
});
