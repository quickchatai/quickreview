// `[4] tickets`: the tracker projection as its own surface. The four
// states of the read are the point — not scanned, no tracker, scan failed,
// read — and the bar offers only what the state can answer.
import { describe, expect, it } from "vitest";
import { displayWidth, stripAnsi } from "../src/tui/paint.js";
import { ticketsKeys, visibleTickets } from "../src/tui/ticketstab.js";
import type { TrackerTicket } from "../src/tui/trackertickets.js";
import { learningRig, settle, type Rig } from "./helpers/tui-rig.js";

const ticket = (id: string, status = "open", lines = 3): TrackerTicket => ({
  id,
  title: `Ticket ${id}`,
  status,
  role: "ready-for-human",
  category: "—",
  updated: "2026-08-25T18:00:00Z",
  path: `/tracker/${id}.md`,
  body: `# Ticket ${id}\n\n${Array.from({ length: lines }, (_, i) => `line ${i}`).join("\n")}`,
});

const screenOf = (rig: Rig, cols = 120, rows = 30): string =>
  stripAnsi(rig.app.hooks.tabs.tickets!.screen(rig.app, cols, rows).render());
const key = (
  rig: Rig,
  k: Parameters<NonNullable<typeof rig.app.hooks.tabs.tickets>["key"]>[1],
): boolean => rig.app.hooks.tabs.tickets!.key(rig.app, k);

describe("the four states of the read", () => {
  it("before the scan the count is unknown and the bar offers nothing to filter", () => {
    const rig = learningRig({ readTickets: () => [ticket("FT-0300")] });
    // The scan is a filesystem walk and runs behind the first frame — nobody
    // has called reloadTickets yet.
    expect(rig.learning.store.tickets).toEqual({ kind: "unread" });
    const screen = screenOf(rig);
    expect(screen).toContain("TICKETS (—)");
    expect(screen).toContain("not read yet");
    expect(screen).not.toContain("TICKETS (0");
    expect(ticketsKeys(rig.learning.store, rig.learning.tickets).bar).toEqual([]);
  });

  it("no tracker configured is said, not shown as an empty list", () => {
    const rig = learningRig({ readTickets: undefined });
    expect(rig.learning.store.tickets).toEqual({ kind: "unconfigured" });
    const screen = screenOf(rig);
    expect(screen).toContain("could not read — no tracker configured");
    expect(screen).not.toContain("none yet");
    // …and `r` cannot turn it into a read.
    rig.learning.store.reloadTickets();
    expect(rig.learning.store.tickets).toEqual({ kind: "unconfigured" });
  });

  it("a throwing scan is UNREADABLE, never latched as read-and-empty, and a later scan recovers", () => {
    let broken = true;
    const rig = learningRig({
      readTickets: () => {
        if (broken) throw new Error("ENOENT: tracker dir");
        return [ticket("FT-0301")];
      },
    });
    rig.learning.store.reloadTickets();
    expect(rig.learning.store.tickets).toMatchObject({
      kind: "unreadable",
      reason: "ENOENT: tracker dir",
    });
    expect(screenOf(rig)).toContain("could not read — ENOENT: tracker dir");
    broken = false;
    rig.learning.store.reloadTickets();
    expect(rig.learning.store.tickets).toMatchObject({ kind: "read" });
    expect(screenOf(rig)).toContain("FT-0301 [open] Ticket FT-0301");
  });

  it("read and empty says what would fill it", () => {
    const rig = learningRig({ readTickets: () => [] });
    rig.learning.store.reloadTickets();
    const screen = screenOf(rig, 200);
    expect(screen).toContain("TICKETS (0 actionable / 0 total)");
    expect(screen).toContain("none yet — adjudication files a ticket only when something changes");
  });
});

describe("the list and the pane", () => {
  function readRig(): Rig {
    const rig = learningRig({
      readTickets: () => [
        ticket("FT-0300", "resolved"),
        ticket("FT-0301"),
        ticket("FT-0302", "claimed", 80),
      ],
    });
    rig.app.tab = "tickets";
    rig.learning.store.reloadTickets();
    return rig;
  }

  it("shows actionable tickets first and by default, with the selected one's whole body on the right", () => {
    const rig = readRig();
    const screen = screenOf(rig);
    expect(screen).toContain("TICKETS (2 actionable / 3 total)");
    expect(screen).toContain("FT-0301 [open] Ticket FT-0301");
    expect(screen).toContain("FT-0302 [claimed] Ticket FT-0302");
    expect(screen).not.toContain("FT-0300 [resolved]");
    expect(screen).toContain("line 0"); // the body
    expect(visibleTickets(rig.learning.store.tickets, false).map((t) => t.id)).toEqual([
      "FT-0301",
      "FT-0302",
    ]);
  });

  it("c shows the closed ones too and is painted as the other half of the toggle", () => {
    const rig = readRig();
    expect(ticketsKeys(rig.learning.store, rig.learning.tickets).bar.map((b) => b.label)).toContain(
      "c show all",
    );
    expect(key(rig, { kind: "char", ch: "c" })).toBe(true);
    expect(screenOf(rig)).toContain("FT-0300 [resolved]");
    expect(ticketsKeys(rig.learning.store, rig.learning.tickets).bar.map((b) => b.label)).toContain(
      "c actionable",
    );
  });

  it("with every ticket closed the default list is a FILTERED empty, not an empty tracker", () => {
    const rig = learningRig({ readTickets: () => [ticket("FT-0300", "resolved")] });
    rig.learning.store.reloadTickets();
    const screen = screenOf(rig);
    expect(screen).toContain("none matching — c shows all 1");
    expect(screen).not.toContain("none yet");
  });

  it("j/k choose a ticket (and say so), the wheel and [ / ] scroll its body", async () => {
    const rig = readRig();
    key(rig, { kind: "down" });
    expect(rig.learning.tickets.sel).toBe(1);
    expect(rig.app.view.noticeLine).toContain("ticket open → FT-0302");
    screenOf(rig, 120, 24); // the frame is painted before the next key: how far the body can scroll comes from the paint
    key(rig, { kind: "down", wheel: true });
    expect(rig.learning.tickets.sel).toBe(1); // the wheel reads, it does not choose
    expect(rig.learning.tickets.scroll).toBe(3);
    key(rig, { kind: "newer" });
    expect(rig.learning.tickets.scroll).toBe(8);
    key(rig, { kind: "older" });
    expect(rig.learning.tickets.scroll).toBe(3);
    expect(screenOf(rig, 120, 24)).toContain("more lines");
    await settle();
  });

  // A refresh re-reads the tracker, and a ticket filed or re-ranked meanwhile
  // moves the rows. The open ticket is the one the operator chose, not a row
  // number. MUTATION: in installTicketsTab's onLoaded, keep `st.sel` clamped
  // and drop the find by id — this fails.
  it("a refresh that reorders the list keeps the same ticket open, at the same scroll", () => {
    let tickets = [ticket("FT-0301"), ticket("FT-0302", "claimed", 80), ticket("FT-0303")];
    const rig = learningRig({ readTickets: () => tickets });
    rig.app.tab = "tickets";
    rig.learning.store.reloadTickets();
    key(rig, { kind: "down" });
    screenOf(rig, 120, 24);
    key(rig, { kind: "newer" });
    expect(rig.learning.tickets).toMatchObject({ sel: 1, scroll: 5 });

    // A new ticket lands above it: the open one is now the third row.
    tickets = [ticket("FT-0304"), ...tickets];
    rig.learning.store.reloadTickets();
    expect(rig.learning.tickets).toMatchObject({ sel: 2, scroll: 5 });
    expect(screenOf(rig, 120, 24)).toContain("Ticket FT-0302");
    expect(screenOf(rig, 120, 24)).toContain("line 5");
  });

  it("a refresh that drops the open ticket opens its neighbour from the top", () => {
    let tickets = [
      ticket("FT-0301"),
      ticket("FT-0302", "claimed", 80),
      ticket("FT-0303", "open", 80),
    ];
    const rig = learningRig({ readTickets: () => tickets });
    rig.app.tab = "tickets";
    rig.learning.store.reloadTickets();
    key(rig, { kind: "down" });
    screenOf(rig, 120, 24);
    key(rig, { kind: "newer" });
    expect(rig.learning.tickets.scroll).toBe(5);

    // The open ticket was resolved: it leaves the actionable list. Another ticket
    // takes its row, and that ticket's body is read from its first line —
    // never at the scroll the operator had reached in a different one.
    tickets = [ticket("FT-0301"), ticket("FT-0302", "resolved", 80), ticket("FT-0303", "open", 80)];
    rig.learning.store.reloadTickets();
    expect(rig.learning.tickets).toMatchObject({ sel: 1, scroll: 0 });
    expect(screenOf(rig, 120, 24)).toContain("Ticket FT-0303");
  });

  it("an unreadable refresh keeps the selection, so the next good read finds the ticket again", () => {
    let tickets = [ticket("FT-0301"), ticket("FT-0302", "claimed", 80)];
    let broken = false;
    const rig = learningRig({
      readTickets: () => {
        if (broken) throw new Error("EIO");
        return tickets;
      },
    });
    rig.learning.store.reloadTickets();
    key(rig, { kind: "down" });
    screenOf(rig, 120, 24);
    key(rig, { kind: "newer" });
    broken = true;
    rig.learning.store.reloadTickets();
    expect(screenOf(rig, 120, 24)).toContain("could not read — EIO");
    broken = false;
    tickets = [ticket("FT-0300"), ...tickets];
    rig.learning.store.reloadTickets();
    expect(rig.learning.tickets).toMatchObject({ sel: 2, scroll: 5 });
  });

  it("clicking a row selects it", () => {
    const rig = readRig();
    const frame = rig.app.hooks.tabs.tickets!.screen(rig.app, 120, 30);
    const row = frame.zones.find(
      (z) =>
        (z.action as { t: string; i: number }).t === "ticket" &&
        (z.action as { i: number }).i === 1,
    )!;
    expect(rig.app.hooks.tabs.tickets!.click!(rig.app, row.x1, row.y1)).toBe(true);
    expect(rig.learning.tickets.sel).toBe(1);
  });

  it("each ticket's click zone sits on the row that ticket is drawn on", () => {
    const rig = readRig();
    const frame = rig.app.hooks.tabs.tickets!.screen(rig.app, 120, 30);
    const lines = frame.lines.map(stripAnsi);
    const shown = visibleTickets(rig.learning.store.tickets, rig.learning.tickets.showClosed);
    expect(shown.length).toBeGreaterThan(1);
    for (const [i, t] of shown.entries()) {
      const y = lines.findIndex((l) => l.includes(`${t.id} [`));
      expect(y, `${t.id} not drawn`).toBeGreaterThan(0);
      // Zones are terminal coordinates: frame row r ↔ terminal y r+1.
      const zone = frame.zones.find(
        (z) => z.y1 === y + 1 && (z.action as { t: string }).t === "ticket",
      );
      expect(zone, `no click zone on ${t.id}'s row`).toBeDefined();
      expect((zone!.action as { i: number }).i).toBe(i);
    }
  });

  it("renders every line at exactly cols cells in every state", () => {
    for (const rig of [
      readRig(),
      learningRig({ readTickets: undefined }),
      learningRig({ readTickets: () => [] }),
    ]) {
      for (const cols of [90, 121]) {
        for (const line of rig.app.hooks.tabs.tickets!.screen(rig.app, cols, 26).lines)
          expect(displayWidth(line)).toBe(cols);
      }
    }
  });
});

describe("the bar a paint shows is the bar it registers", () => {
  it("the FIRST paint of a long ticket already shows the scroll button the keys offer", () => {
    const rig = learningRig({ readTickets: () => [ticket("FT-0302", "open", 60)] });
    rig.app.tab = "tickets";
    rig.learning.store.reloadTickets();
    expect(rig.learning.tickets.scrollMax).toBe(0); // nothing painted yet
    const screen = screenOf(rig, 120, 24);
    expect(screen).toContain("] scroll down");
    expect(ticketsKeys(rig.learning.store, rig.learning.tickets).bar.map((b) => b.label)).toContain(
      "] scroll down",
    );
  });

  it("a resize that fits the whole body scrolls it back — no dead scroll-up key", () => {
    const rig = learningRig({ readTickets: () => [ticket("FT-0302", "open", 20)] });
    rig.app.tab = "tickets";
    rig.learning.store.reloadTickets();
    screenOf(rig, 120, 12);
    for (let i = 0; i < 3; i++) key(rig, { kind: "down", wheel: true });
    expect(rig.learning.tickets.scroll).toBeGreaterThan(0);
    const screen = screenOf(rig, 120, 60); // the terminal grows: the body fits
    expect(rig.learning.tickets.scroll).toBe(0);
    expect(screen).not.toContain("[ scroll up");
    expect(key(rig, { kind: "older" })).toBe(false);
  });

  it("tracker text paints with its control bytes stripped", () => {
    const evil = { ...ticket("FT-0302"), title: "fine\x1b[2J title", role: "x\x1b]0;x\x07" };
    const rig = learningRig({ readTickets: () => [evil] });
    rig.app.tab = "tickets";
    rig.learning.store.reloadTickets();
    const raw = rig.app.hooks.tabs.tickets!.screen(rig.app, 120, 24).render();
    expect(stripAnsi(raw)).toContain("fine[2J title"); // painted, its ESC dropped
    expect(raw).not.toContain("\x1b[2J");
    expect(raw).not.toContain("\x1b]0;");
  });
});

describe("a short terminal", () => {
  it("scrolling all the way down brings the body's last line into view", () => {
    const rig = learningRig({ readTickets: () => [ticket("FT-0302", "open", 20)] });
    rig.app.tab = "tickets";
    rig.learning.store.reloadTickets();
    for (const rows of [9, 10, 11, 12]) {
      rig.learning.tickets.scroll = 0;
      screenOf(rig, 120, rows); // the paint sets how far the body can scroll
      for (let i = 0; i < 20; i++) key(rig, { kind: "down", wheel: true });
      const screen = screenOf(rig, 120, rows);
      expect(screen, `rows=${rows}`).toContain("line 19");
      expect(screen, `rows=${rows}`).not.toContain("more lines");
    }
  });
});
