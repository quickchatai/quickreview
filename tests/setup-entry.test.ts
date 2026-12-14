// Starting setup: `qcr setup` and the board's `I` key ask the
// companion to run its setup skill through ONE inject file into its own
// column (src/tui/setupentry.ts); `qcr setup validate` is the direct edit's
// check; the memory tab marks the pins setup proposed. Temp dirs only.
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cmdSetup } from "../src/cli.js";
import { TUI_DEFAULTS } from "../src/config.js";
import { App } from "../src/tui/app.js";
import { boardKeys } from "../src/tui/board.js";
import { TAB_VOCABULARY } from "../src/tui/cmdbar.js";
import { companionInjectDir } from "../src/tui/companion.js";
import { entryLine } from "../src/tui/memtab.js";
import { stripAnsi } from "../src/tui/paint.js";
import {
  CONTAINER_SETUP_SKILL,
  requestSetup,
  setupRequestName,
  setupRequestText,
  writeCompanionAsk,
} from "../src/tui/setupentry.js";
import type { MemoryEntry } from "../src/memory/store.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qcr-setup-entry-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("the setup request", () => {
  /** A checkout on the host: the `/workspace` mount's source. */
  const repoDir = (): string => join(dir, "checkout");
  const NO_FAKE_DAY = {} as NodeJS.ProcessEnv;

  it("is one whole inject file naming the setup skill — never a torn one", () => {
    const inject = companionInjectDir({ repo_dir: dir, session: "companion" });
    expect(inject).toBe(join(dir, "inject", "companion"));
    const file = requestSetup({
      injectDir: inject,
      repoDir: repoDir(),
      timeZone: "UTC",
      now: new Date("2026-09-29T10:00:00.123Z"),
      env: NO_FAKE_DAY,
    });
    expect(readdirSync(inject)).toEqual(["2026-09-29_2026-09-29T10-00-00-123Z-setup.md"]);
    expect(readFileSync(file, "utf8")).toBe(`${setupRequestText(repoDir())}\n`);
    expect(setupRequestText(repoDir())).toContain(CONTAINER_SETUP_SKILL);
    expect(setupRequestText(repoDir())).toMatch(/setup_profile/);
  });

  // The request is written before anyone knows which companion drains it
  // (`qcr setup` from a shell, or the TUI before its first bring-up chose):
  // a native companion runs on the host, where `/workspace` does not exist,
  // and reads the skill in the checkout the container mounts there.
  // MUTATION: name only the container path in the request — this fails.
  it("names the skill where a native companion reads it — the host checkout — beside the container's path", () => {
    const text = setupRequestText(repoDir());
    expect(CONTAINER_SETUP_SKILL).toBe("/workspace/skills/companion/setup/SKILL.md");
    expect(text).toContain(`${repoDir()}/skills/companion/setup/SKILL.md`);
    expect(text).toContain(CONTAINER_SETUP_SKILL);
    const inject = companionInjectDir({ repo_dir: repoDir(), session: "companion" });
    const file = requestSetup({
      injectDir: inject,
      repoDir: repoDir(),
      timeZone: "UTC",
      env: NO_FAKE_DAY,
    });
    expect(readFileSync(file, "utf8")).toContain(`${repoDir()}/skills/companion/setup/SKILL.md`);
    // A checkout that IS the mount point names the one path once.
    expect(setupRequestText("/workspace").split(CONTAINER_SETUP_SKILL)).toHaveLength(2);
  });

  it("a second ask before the first is drained queues nothing new", () => {
    const inject = companionInjectDir({ repo_dir: dir, session: "companion" });
    const ask = (now: string): string =>
      requestSetup({
        injectDir: inject,
        repoDir: repoDir(),
        timeZone: "UTC",
        now: new Date(now),
        env: NO_FAKE_DAY,
      });
    const first = ask("2026-09-29T10:00:00Z");
    const again = ask("2026-09-29T10:05:00Z");
    expect(again).toBe(first);
    expect(readdirSync(inject)).toEqual([basename(first)]);
  });

  it("sorts after that day's day-open, so a fresh conversation reads the day first", () => {
    const name = setupRequestName(new Date("2026-09-29T10:00:00Z"), "UTC", NO_FAKE_DAY);
    expect(["2026-09-29-day-open.md", name].sort()).toEqual(["2026-09-29-day-open.md", name]);
    expect(["2026-09-29-first-run.md", name].sort()).toEqual(["2026-09-29-first-run.md", name]);
    expect([name, "2026-09-30-day-open.md"].sort()).toEqual([name, "2026-09-30-day-open.md"]);
  });

  // The day-open is named by the OPERATIONS day (`[ops] timezone`,
  // rollover.ts `todayDate`); an ask stamped by its UTC date alone sorts
  // before the day-open of an operations day that began before UTC's did.
  // MUTATION: name the ask by `now.toISOString()` alone — this fails.
  it("sorts after the day-open of the OPERATIONS day it was asked in, east or west of UTC", () => {
    // 22:30 UTC on 13 August is 00:30 on the 14th in Warsaw.
    const warsaw = setupRequestName(new Date("2026-08-13T22:30:00Z"), "Europe/Warsaw", NO_FAKE_DAY);
    expect(["2026-08-14-day-open.md", warsaw].sort()).toEqual(["2026-08-14-day-open.md", warsaw]);
    expect([warsaw, "2026-08-15-day-open.md"].sort()).toEqual([warsaw, "2026-08-15-day-open.md"]);
    // 01:00 UTC on the 14th is still the 13th in New York.
    const ny = setupRequestName(new Date("2026-08-14T01:00:00Z"), "America/New_York", NO_FAKE_DAY);
    expect(["2026-08-13-day-open.md", ny].sort()).toEqual(["2026-08-13-day-open.md", ny]);
    expect([ny, "2026-08-14-day-open.md"].sort()).toEqual([ny, "2026-08-14-day-open.md"]);
    // A faked day (QCR_FAKE_TODAY, the rollover smoke) names the day-open the
    // ask must follow.
    const faked = setupRequestName(new Date("2026-08-13T10:00:00Z"), "UTC", {
      QCR_FAKE_TODAY: "2026-10-05",
    } as NodeJS.ProcessEnv);
    expect(["2026-10-05-day-open.md", faked].sort()).toEqual(["2026-10-05-day-open.md", faked]);
  });

  it("two asks of one operations day keep their order across the UTC midnight", () => {
    const at = (iso: string): string =>
      setupRequestName(new Date(iso), "Europe/Warsaw", NO_FAKE_DAY);
    const before = at("2026-08-13T23:30:00Z"); // 01:30 on the 14th in Warsaw
    const after = at("2026-08-14T00:30:00Z"); // 02:30 on the 14th
    expect([after, before].sort()).toEqual([before, after]);
  });

  it("the [8] scan tab's asks ride the same naming", () => {
    const inject = companionInjectDir({ repo_dir: dir, session: "companion" });
    const file = writeCompanionAsk({
      injectDir: inject,
      suffix: "scan-promote",
      text: "promote",
      timeZone: "Europe/Warsaw",
      now: new Date("2026-08-13T22:30:00Z"),
      env: NO_FAKE_DAY,
    });
    expect(["2026-08-14-day-open.md", basename(file)].sort()).toEqual([
      "2026-08-14-day-open.md",
      basename(file),
    ]);
  });
});

describe("the companion's nudge when no profile exists", () => {
  it("every day-open asks it to check setup_profile, nudge once when owed, and never start setup", () => {
    const dayOpen = readFileSync(join(process.cwd(), "prompts", "companion-day-open.md"), "utf8");
    expect(dayOpen).toMatch(/`setup_profile`/);
    expect(dayOpen).toMatch(/OWED/);
    expect(dayOpen).toMatch(/never start setup yourself/);
  });
});

describe("the board's I key", () => {
  function streams() {
    const out = new EventEmitter() as unknown as NodeJS.WriteStream;
    (out as unknown as { columns: number }).columns = 120;
    (out as unknown as { rows: number }).rows = 30;
    out.write = (() => true) as never;
    const input = new EventEmitter() as unknown as NodeJS.ReadStream;
    (input as unknown as { isTTY: boolean }).isTTY = false;
    input.resume = (() => input) as never;
    input.pause = (() => input) as never;
    return { out, input };
  }

  it("is on the board's bar with or without a selected PR, and drawn from its vocabulary", () => {
    const view = { snapshot: undefined, boardFilter: null, selected: 0, repo: undefined } as never;
    expect(boardKeys(view).bar).toContainEqual({ key: "I", label: "I setup" });
    expect(TAB_VOCABULARY.board).toContainEqual({ key: "I", label: "I setup" });
  });

  it("asks through the setup hook on the board, and nowhere else", async () => {
    const { out, input } = streams();
    const app = new App(
      TUI_DEFAULTS,
      async () => ({ ok: true, stdout: "", stderr: "", code: 0 }),
      out,
      input,
    );
    const asked: string[] = [];
    app.hooks.setup = () => void asked.push(app.tab);
    app.tab = "board";
    const running = app.run();
    (input as unknown as EventEmitter).emit("data", Buffer.from("I"));
    expect(asked).toEqual(["board"]);
    app.tab = "digest";
    (input as unknown as EventEmitter).emit("data", Buffer.from("I"));
    expect(asked).toEqual(["board"]);
    app.quit();
    await running;
  });
});

describe("qcr setup validate — the direct edit's check", () => {
  function home(profileToml: string): void {
    const cfgHome = join(dir, "config");
    vi.stubEnv("QCR_CONFIG_HOME", cfgHome);
    vi.stubEnv("QCR_CONFIG", "");
    const write = (p: string, t: string): void => {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, t);
    };
    write(join(cfgHome, "config.toml"), '[review]\nprofile = "acme"\n');
    write(join(cfgHome, "profiles", "acme", "profile.toml"), profileToml);
  }

  it(
    "passes a profile the daemon would boot with, naming its chain",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      home('extends = "default"\n[lenses.pass-security]\neffort = "high"\n');
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        expect(await cmdSetup(["validate"])).toBe(0);
        expect(log.mock.calls.flat().join("\n")).toMatch(
          /Profile "acme" loads[\s\S]*chain: default → acme/,
        );
      } finally {
        log.mockRestore();
      }
    },
  );

  it("fails a typo the daemon would refuse at boot, and says where", async () => {
    home('extends = "default"\n[lenses.pass-security]\neffrot = "high"\n');
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await cmdSetup(["validate"])).toBe(1);
      expect(log.mock.calls.flat().join("\n")).toMatch(/would NOT load[\s\S]*unknown key "effrot"/);
    } finally {
      log.mockRestore();
    }
  });
});

// `commit` carries out profile commits in the config repo, so a stray token
// (`--help`, a typo) must be refused before anything runs, never ignored.
// MUTATION: drop the argument check on `commit` — this fails.
describe("qcr setup refuses arguments its verbs do not take", () => {
  it("`commit` with any further token is a usage error, and commits nothing", async () => {
    vi.stubEnv("QCR_CONFIG_HOME", join(dir, "config"));
    vi.stubEnv("QCR_STATE_HOME", join(dir, "state"));
    vi.stubEnv("QCR_CONFIG", "");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      for (const rest of [
        ["commit", "--help"],
        ["commit", "-h"],
        ["commit", "now"],
      ])
        await expect(cmdSetup(rest), rest.join(" ")).rejects.toThrow(/usage: qcr setup/);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("`validate` takes one profile name at most, never a flag", async () => {
    for (const rest of [
      ["validate", "--help"],
      ["validate", "acme", "extra"],
    ])
      await expect(cmdSetup(rest), rest.join(" ")).rejects.toThrow(/usage: qcr setup/);
  });
});

describe("the memory tab marks what setup proposes to pin", () => {
  it("☆ on a proposed entry, ● still on a pinned one", () => {
    const e: MemoryEntry = {
      id: "a",
      ts: "2026-09-29 09:00:00",
      day: "2026-09-29",
      block: 0,
      text: "#survey x",
      tags: [],
      links: [],
      pinned: false,
      hash: "h",
    };
    expect(stripAnsi(entryLine(e, 60, true))).toMatch(/^☆ 09-29 09:00 #survey x/);
    expect(stripAnsi(entryLine(e, 60))).toMatch(/^ {2}09-29/);
    expect(stripAnsi(entryLine({ ...e, pinned: true }, 60, true))).toMatch(/^● /);
  });
});
