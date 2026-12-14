// The home's two switches (src/home/switches.ts) through its factory, on a
// fake pi with a fake auto-review adapter and a fake memory adapter: a key or
// a `home_*` tool starts a switch, the person answers each question (pi's
// select, scripted here), and the test asserts what was asked, in what
// order, what was asked of the outside world, and what the panel shows.
import { describe, expect, it } from "vitest";
import { createHome } from "../extensions/home.js";
import { CHOICE, goLive, type GoLiveHost } from "../src/home/switches.js";
import {
  known,
  unknown,
  type AutoReviewControl,
  type AutoReviewStatus,
  type HomeAdapters,
  type Known,
  type MemoryControl,
  type MemoryState,
  type RunningRound,
  type SwitchOnAnswers,
  type SwitchOnOutcome,
} from "../src/home/ports.js";
import { fakePi, settle, type FakePi } from "./helpers/fake-pi.js";
import { idleReviews } from "./helpers/fake-reviews.js";

/** A key's switch runs on past the key's own settle: let it finish. */
async function drain(): Promise<void> {
  for (let i = 0; i < 10; i++) await settle();
}

const NOW = Date.parse("2026-10-26T12:00:00Z");

/** The machine: what the fake adapters read and what their switches did. */
interface Machine {
  auto: AutoReviewStatus["state"];
  memory: MemoryState;
  dryRun: Known<boolean>;
  machineChecks: { ok: true; detail: string } | { ok: false; detail: string };
  running: Known<readonly RunningRound[]>;
  /** What switch-on finds and leaves: live or dry-run. */
  goesLive: boolean;
  /** The proof round on record, and what a new one on a PR comes to. */
  proof: { pr: number; verdict: string; review_shown: boolean } | null;
  proofRound: { ok: true; detail: string } | { ok: false; detail: string };
  /** The open pull requests the home lists (the first is selected). */
  pulls: number[];
  /** Everything asked of the outside world, in order. */
  log: string[];
  answers: SwitchOnAnswers[];
  /** What switching memory on sets up besides (absent: the control says nothing). */
  alsoSetsUp?: string | null;
  /** Why auto-review's status, or memory's, can't be read (absent: it is read). */
  autoUnknown?: string;
  memoryUnknown?: string;
  /** What switch-on comes to (absent: it comes up). */
  switchOnOutcome?: SwitchOnOutcome;
}

function machine(over: Partial<Machine> = {}): Machine {
  return {
    auto: "off",
    memory: "off",
    dryRun: known(true),
    machineChecks: { ok: true, detail: "Docker 27 · 41 GB free · port 8787 is free" },
    running: known([]),
    goesLive: true,
    proof: null,
    proofRound: { ok: true, detail: "#12 round 1 finished with verdict COMMENT" },
    pulls: [],
    log: [],
    answers: [],
    ...over,
  };
}

function adaptersOver(m: Machine): HomeAdapters {
  const control: AutoReviewControl = {
    machineChecks: async () => {
      m.log.push("auto.machineChecks");
      return m.machineChecks;
    },
    dryRun: async () => m.dryRun,
    postsAs: async () => known("app"),
    switchOn: async (answers, progress) => {
      m.log.push("auto.switchOn");
      m.answers.push(answers);
      progress?.("bringup: pulling the images");
      if (m.switchOnOutcome !== undefined) {
        if (m.switchOnOutcome.started === true) m.auto = "on-dry";
        return m.switchOnOutcome;
      }
      m.auto = m.goesLive ? "on-live" : "on-dry";
      if (answers.memory === true) m.memory = "on";
      return {
        ok: true,
        started: true,
        live: m.goesLive,
        detail: m.goesLive ? "Auto-review is on and posts live." : "Auto-review is on in dry-run.",
        steps: ["topology: local"],
      };
    },
    proof: async () => {
      m.log.push("auto.proof");
      return m.proof;
    },
    proofRound: async (pr) => {
      m.log.push(`auto.proofRound #${pr}`);
      if (m.proofRound.ok) m.proof = { pr, verdict: "COMMENT", review_shown: true };
      return m.proofRound;
    },
    goLive: async () => {
      m.log.push("auto.goLive");
      m.auto = "on-live";
      return { ok: true, detail: "Auto-review posts live now." };
    },
    running: async () => {
      m.log.push("auto.running");
      return m.running;
    },
    switchOff: async () => {
      m.log.push("auto.switchOff");
      m.auto = "off";
      return { ok: true, detail: "the daemon is stopped; its data is kept" };
    },
  };
  const memory: MemoryControl = {
    ramCost: () => "up to 4 GB of RAM",
    ...(m.alsoSetsUp !== undefined ? { alsoSetsUp: async () => m.alsoSetsUp ?? null } : {}),
    switchOn: async () => {
      m.log.push("memory.switchOn");
      m.memory = "on";
      return { ok: true, detail: "Memory is on." };
    },
    switchOff: async () => {
      m.log.push("memory.switchOff");
      m.memory = "off";
      return { ok: true, detail: "Memory is off. What it learned is kept." };
    },
  };
  return {
    login: { providers: async () => known(["openai-codex"]) },
    github: {
      user: async () => known("octo"),
      openPulls: async () =>
        known(
          m.pulls.map((n) => ({
            number: n,
            title: `PR ${n}`,
            author: "octo",
            updatedAt: new Date(NOW - n * 60_000).toISOString(),
            isDraft: false,
            additions: 1,
            deletions: 1,
            changedFiles: 1,
            headRefName: `b${n}`,
            headSha: `sha${n}`,
          })),
        ),
      openInBrowser: async () => ({ ok: true }),
    },
    repo: { repo: async () => known("acme/widgets") },
    clock: { now: () => NOW },
    reviews: idleReviews(),
    autoReview: {
      status: async () =>
        m.autoUnknown !== undefined
          ? unknown(m.autoUnknown)
          : known({ state: m.auto, checkedAt: NOW - 30_000 }),
      trigger: async () => known("AI review requested"),
      control,
    },
    memory: {
      status: async () =>
        m.memoryUnknown !== undefined ? unknown(m.memoryUnknown) : known(m.memory),
      control: memory,
    },
    spend: { totals: async () => unknown("not yet") },
  };
}

interface Asked {
  title: string;
  options: string[];
}

/** A home whose person answers each select with the next scripted answer
 * (picked by its start, so a test names "This machine" without its detail). */
async function home(
  m: Machine,
  answers: Array<string | undefined>,
  o: { hasUI?: boolean } = {},
): Promise<{ pi: FakePi; asked: Asked[]; text: () => string }> {
  const asked: Asked[] = [];
  const pi = fakePi();
  const ui = pi.ctx.ui as unknown as {
    select: (t: string, o: string[]) => Promise<string | undefined>;
  };
  ui.select = async (title, options) => {
    asked.push({ title, options });
    const want = answers.shift();
    return want === undefined ? undefined : options.find((x) => x.startsWith(want));
  };
  if (o.hasUI === false) (pi.ctx as unknown as { hasUI: boolean }).hasUI = false;
  await createHome({
    adapters: adaptersOver(m),
    model: "openai-codex/gpt-6.1-sol",
    tools: "reviewer",
    every: () => () => {},
  })(pi.api);
  await pi.start();
  return { pi, asked, text: () => pi.render(100, 40).lines.join("\n") };
}

describe("switching auto-review on", () => {
  // MUTATION: ask the confirm before the memory offer, or skip the machine checks — this fails.
  // MUTATION: say "goes live" in the dry-run confirm again — this fails.
  it("runs the machine checks, asks where, offers memory, then one confirm, in that order", async () => {
    const m = machine({ goesLive: false });
    const h = await home(m, [CHOICE.here, CHOICE.notNow, CHOICE.turnOn]);
    const said = await h.pi.tool("home_auto_review");
    expect(m.log).toEqual(["auto.machineChecks", "auto.switchOn"]);
    expect(h.asked.map((a) => a.title)).toEqual([
      "Where should auto-review run?",
      "Turn on memory too? Reviews learn this repository. It uses up to 4 GB of RAM.",
      expect.stringMatching(
        /^Auto-review starts in dry-run: it reviews pull requests labelled "AI review requested" or with a review request in acme\/widgets, and records what it would post instead of posting it\. Going live is its own step later: one review you read, then one more confirm\. It keeps running, across reboots, until you switch it off\.$/,
      ),
    ]);
    expect(h.asked[0]!.options).toEqual([
      `${CHOICE.here} — Docker 27 · 41 GB free · port 8787 is free`,
      CHOICE.elsewhere,
    ]);
    // the confirm offers Cancel first: the go-live is never the default
    expect(h.asked[2]!.options).toEqual([CHOICE.cancel, CHOICE.turnOn]);
    expect(m.answers).toEqual([{ memory: false, confirmed: true }]);
    expect(said).toMatch(/Auto-review is on in dry-run\./);
    expect(h.text()).toMatch(/● Auto-review on · dry-run/);
    expect(h.text()).toMatch(/picks up pull requests labelled "AI review requested"/);
  });

  // MUTATION: say "Auto-review did not start" for every outcome that is not
  // ok in switchOn (src/home/switches.ts) — this fails.
  it("a switch-on that started the daemon and failed a check after it never says it did not start", async () => {
    const detail =
      "Auto-review started, but a step after it did not finish: Verify the stack: the daemon's health check did not answer";
    const steps = [
      "bringup: started",
      "verify_stack: failed: the daemon's health check did not answer",
    ];
    const m = machine({
      switchOnOutcome: { ok: false, started: true, live: false, detail, steps },
    });
    const h = await home(m, [CHOICE.here, CHOICE.notNow, CHOICE.turnOn]);
    const said = await h.pi.tool("home_auto_review");
    expect(said).toMatch(
      /^auto-review started, but a step after it did not finish: Verify the stack/,
    );
    expect(said).not.toMatch(/did not start/);
    expect(h.text()).toMatch(/Auto-review started, but a step after it did not finish/);
    expect(h.text()).not.toMatch(/did not start/);

    const before = machine({
      switchOnOutcome: {
        ok: false,
        started: false,
        live: false,
        detail: "Bring-up: pull failed",
        steps: [],
      },
    });
    const h2 = await home(before, [CHOICE.here, CHOICE.notNow, CHOICE.turnOn]);
    expect(await h2.pi.tool("home_auto_review")).toMatch(
      /^auto-review did not start: Bring-up: pull failed/,
    );

    const unsure = machine({
      switchOnOutcome: { ok: false, started: null, live: null, detail: "Error: boom", steps: [] },
    });
    const h3 = await home(unsure, [CHOICE.here, CHOICE.notNow, CHOICE.turnOn]);
    expect(await h3.pi.tool("home_auto_review")).toMatch(
      /^whether auto-review started is unknown: Error: boom/,
    );
  });

  // MUTATION: call control.switchOn before the confirm's answer is read — this fails.
  it("changes nothing unless the person confirms, at every question", async () => {
    for (const script of [
      [undefined],
      [CHOICE.here, undefined],
      [CHOICE.here, CHOICE.notNow, CHOICE.cancel],
      [CHOICE.here, CHOICE.notNow, undefined],
    ]) {
      const m = machine();
      const h = await home(m, [...script]);
      expect(await h.pi.tool("home_auto_review")).toMatch(/cancelled: nothing changed/);
      expect(m.log).toEqual(["auto.machineChecks"]);
      expect(h.text()).toMatch(/○ Auto-review off/);
    }
  });

  it("stops at failed machine checks, before asking anything", async () => {
    const m = machine({ machineChecks: { ok: false, detail: "docker not runnable (exit 127)" } });
    const h = await home(m, []);
    expect(await h.pi.tool("home_auto_review")).toMatch(
      /machine checks failed: docker not runnable/,
    );
    expect(h.asked).toEqual([]);
    expect(m.log).toEqual(["auto.machineChecks"]);
  });

  it("another server goes to the advanced steps and switches nothing here", async () => {
    const m = machine();
    const h = await home(m, [CHOICE.elsewhere]);
    expect(await h.pi.tool("home_auto_review")).toMatch(/advanced steps/);
    expect(m.log).toEqual(["auto.machineChecks"]);
  });

  it("does not offer memory while it runs, and passes the person's yes on", async () => {
    const on = machine({ memory: "on" });
    const h1 = await home(on, [CHOICE.here, CHOICE.turnOn]);
    await h1.pi.tool("home_auto_review");
    expect(h1.asked.map((a) => a.title)).not.toContainEqual(expect.stringMatching(/memory/));
    expect(on.answers).toEqual([{ memory: null, confirmed: true }]);

    const off = machine();
    const h2 = await home(off, [CHOICE.here, CHOICE.memoryOn, CHOICE.turnOn]);
    await h2.pi.tool("home_auto_review");
    expect(off.answers).toEqual([{ memory: true, confirmed: true }]);
    expect(h2.text()).toMatch(/● Memory on/);
  });

  // A memory the home can't read is not one it may decide for the person:
  // not offered, switch-on was handed "leave it", and a stack with no memory
  // answer on record had it set up unasked.
  // MUTATION: offer memory only while it reads off again — this fails.
  it("offers memory when its state can't be read, and passes the person's answer on", async () => {
    const m = machine({ memoryUnknown: "docker compose ps failed" });
    const h = await home(m, [CHOICE.here, CHOICE.notNow, CHOICE.turnOn]);
    await h.pi.tool("home_auto_review");
    expect(h.asked[1]!.title).toMatch(
      /^Turn on memory too\? .* Whether it runs now can't be read \(docker compose ps failed\)\.$/,
    );
    expect(m.answers).toEqual([{ memory: false, confirmed: true }]);
  });

  it("on a machine already live, the confirm does not claim to go live", async () => {
    const m = machine({ dryRun: known(false) });
    const h = await home(m, [CHOICE.here, CHOICE.notNow, CHOICE.turnOn]);
    await h.pi.tool("home_auto_review");
    expect(h.asked[2]!.title).toMatch(/^Auto-review reviews pull requests/);
  });

  it("on a config whose dry_run can't be read, the confirm says posting is unknown", async () => {
    const m = machine({ dryRun: { kind: "unknown", why: "no config" }, goesLive: false });
    const h = await home(m, [CHOICE.here, CHOICE.notNow, CHOICE.turnOn]);
    await h.pi.tool("home_auto_review");
    expect(h.asked[2]!.title).toMatch(/Whether it posts to GitHub is unknown: no config\./);
    expect(h.asked[2]!.title).not.toMatch(/goes live|starts in dry-run/);
  });

  // MUTATION: let switchAutoReview run without asking when there is no UI — this fails.
  it("a tool cannot answer for the person: with no one to ask, nothing changes", async () => {
    const m = machine();
    const h = await home(m, [], { hasUI: false });
    expect(await h.pi.tool("home_auto_review")).toMatch(/asks the person in the home/);
    expect(m.log).toEqual([]);
    // and the tool takes no confirm of its own
    expect(h.pi.tools.get("home_auto_review")!.parameters).toEqual({
      type: "object",
      properties: {},
      additionalProperties: false,
    });
  });

  it("the key and the panel's own key run the same switch", async () => {
    const m = machine();
    const h = await home(m, [CHOICE.here, CHOICE.notNow, CHOICE.turnOn]);
    expect(h.text()).toMatch(/○ Auto-review off\s+alt\+a turns it on/);
    await h.pi.key("alt+a");
    await drain();
    expect(m.log).toEqual(["auto.machineChecks", "auto.switchOn"]);

    const m2 = machine();
    const h2 = await home(m2, [CHOICE.here, CHOICE.notNow, CHOICE.turnOn]);
    await h2.pi.key("f2");
    await h2.pi.input("a");
    await drain();
    expect(m2.log).toEqual(["auto.machineChecks", "auto.switchOn"]);
  });
});

describe("a switch whose state can't be read", () => {
  // MUTATION: treat an unknown status as off in switchAutoReview (isOn
  // answering false) — the switch-on questions are asked, and this fails.
  // MUTATION: drop the known-status check from HomePanel.autoRow — the row
  // offers "alt+a turns it on", and this fails.
  it("auto-review's unknown status offers no key and switches nothing either way (invariant 9)", async () => {
    const m = machine({ autoUnknown: "the daemon runs but has written no status yet" });
    const h = await home(m, [CHOICE.here, CHOICE.notNow, CHOICE.turnOn]);
    expect(h.text()).toMatch(/\? Auto-review unknown · can't read its status/);
    expect(h.text()).not.toMatch(/turns it on|switches it off/);
    const said = await h.pi.tool("home_auto_review");
    expect(said).toMatch(
      /^auto-review's state is unknown \(the daemon runs but has written no status yet\): nothing was switched/,
    );
    expect(h.asked).toEqual([]);
    expect(m.log).toEqual([]);
    await h.pi.key("alt+a");
    await drain();
    expect(h.asked).toEqual([]);
    expect(m.log).toEqual([]);
    expect(h.text()).toMatch(/Whether auto-review is on is unknown/);
  });

  // MUTATION: treat an unknown memory state as off in switchMemory — the
  // switch-on question is asked, and this fails.
  it("memory's unknown state switches nothing either way", async () => {
    const m = machine({ memoryUnknown: "docker compose ps failed" });
    const h = await home(m, [CHOICE.memoryOn]);
    expect(await h.pi.tool("home_memory")).toMatch(
      /^memory's state is unknown \(docker compose ps failed\): nothing was switched/,
    );
    expect(h.asked).toEqual([]);
    expect(m.log).toEqual([]);
  });
});

describe("switching auto-review off", () => {
  // MUTATION: leave the running round out of the warning — this fails.
  it("warns, naming the running round, then stops", async () => {
    const m = machine({ auto: "on-live", running: known([{ pr: 12, round: 2 }]) });
    const h = await home(m, [CHOICE.switchOff]);
    expect(h.text()).toMatch(/● Auto-review on · live/);
    const said = await h.pi.tool("home_auto_review");
    expect(h.asked).toEqual([
      {
        title:
          "Switch auto-review off? A review of #12 is running and will be stopped. All its data is kept, so switching it on again is quick.",
        options: [CHOICE.keepOn, CHOICE.switchOff],
      },
    ]);
    expect(m.log).toEqual(["auto.running", "auto.switchOff"]);
    expect(said).toMatch(/auto-review is off/);
    expect(h.text()).toMatch(/○ Auto-review off/);
  });

  it("keeps it on when the person says so", async () => {
    const m = machine({ auto: "on-live" });
    const h = await home(m, [CHOICE.keepOn]);
    await h.pi.tool("home_auto_review");
    expect(m.log).toEqual(["auto.running"]);
  });

  it("says it does not know what runs when it cannot read it, and still asks", async () => {
    const m = machine({ auto: "broken", running: unknown("docker exec failed") });
    const h = await home(m, [CHOICE.switchOff]);
    await h.pi.tool("home_auto_review");
    expect(h.asked[0]!.title).toMatch(
      /Whether a review is running is unknown \(docker exec failed\); one that is will be stopped\./,
    );
    expect(m.log).toContain("auto.switchOff");
  });

  it("a second switch-on after it is off is the same short sequence, with its data kept", async () => {
    const m = machine({ auto: "on-live", memory: "on" });
    const h = await home(m, [CHOICE.switchOff, CHOICE.here, CHOICE.turnOn]);
    await h.pi.tool("home_auto_review");
    await h.pi.tool("home_auto_review");
    expect(m.log).toEqual([
      "auto.running",
      "auto.switchOff",
      "auto.machineChecks",
      "auto.switchOn",
    ]);
    expect(h.text()).toMatch(/● Auto-review on · live/);
  });

  it("from dry-run, with a proof round on record, going live is one more confirm", async () => {
    const m = machine({ auto: "on-dry", proof: { pr: 7, verdict: "COMMENT", review_shown: true } });
    const h = await home(m, [CHOICE.goLive, CHOICE.goLive]);
    await h.pi.tool("home_auto_review");
    expect(h.asked[0]!.options).toEqual([CHOICE.keepOn, CHOICE.goLive, CHOICE.switchOff]);
    expect(h.asked[1]!.title).toMatch(/^Go live\? You have read the review of #7\./);
    expect(h.asked[1]!.options).toEqual([CHOICE.cancel, CHOICE.goLive]);
    expect(m.log).toEqual(["auto.running", "auto.proof", "auto.goLive"]);
  });

  // A proof recorded in an earlier session whose review was never shown (an
  // earlier build's record, which says nothing of it, or a review that went
  // to GitHub instead of the dry-run record) is no proof the person read it:
  // its review is read back into the chat before the confirm says they did.
  // MUTATION: take any recorded proof as read (`(await control.proof())?.pr`)
  // in goLive — this fails.
  it("a proof on record whose review was never shown is shown before the confirm that says it was read", async () => {
    const review = "the review of #7, read back from the dry-run record";
    const m = machine({
      auto: "on-dry",
      proof: { pr: 7, verdict: "COMMENT", review_shown: false },
      proofRound: { ok: true, detail: review },
    });
    const h = await home(m, [CHOICE.goLive, CHOICE.showProof, CHOICE.goLive]);
    const ui = h.pi.ctx.ui as unknown as {
      select: (t: string, o: string[]) => Promise<string | undefined>;
    };
    const inner = ui.select;
    const inChat: string[] = [];
    ui.select = async (title, options) => {
      if (title.startsWith("Go live?"))
        inChat.push(...h.pi.sent.map((x) => String((x as { content?: unknown }).content)));
      return inner(title, options);
    };
    expect(await h.pi.tool("home_auto_review")).toMatch(/posts live now/);
    expect(h.asked[1]!.title).toMatch(
      /#7's proof round is on record, but its review was never shown/,
    );
    expect(h.asked[1]!.options).toEqual([CHOICE.cancel, CHOICE.showProof]);
    expect(h.asked[2]!.title).toMatch(/^Go live\? You have read the review of #7\./);
    expect(m.log).toEqual(["auto.running", "auto.proof", "auto.proofRound #7", "auto.goLive"]);
    expect(inChat).toHaveLength(1);
    expect(inChat[0]).toContain(review);
  });

  // The same, with another pull request selected: a new proof round on it is
  // the other way to a review the person has read.
  it("…or a proof round on the selected pull request instead", async () => {
    const m = machine({
      auto: "on-dry",
      pulls: [12],
      proof: { pr: 7, verdict: "COMMENT", review_shown: false },
    });
    const h = await home(m, [CHOICE.goLive, CHOICE.proofRound, CHOICE.goLive]);
    expect(await h.pi.tool("home_auto_review")).toMatch(/posts live now/);
    expect(h.asked[1]!.title).toMatch(/or review #12 now, in dry-run/);
    expect(h.asked[1]!.options).toEqual([CHOICE.cancel, CHOICE.showProof, CHOICE.proofRound]);
    expect(h.asked[2]!.title).toMatch(/^Go live\? You have read the review of #12\./);
    expect(m.log).toEqual(["auto.running", "auto.proof", "auto.proofRound #12", "auto.goLive"]);
  });

  it("an unshown proof that cannot be shown goes nowhere, and says so", async () => {
    const m = machine({
      auto: "on-dry",
      proof: { pr: 7, verdict: "COMMENT", review_shown: false },
      proofRound: {
        ok: false,
        detail: "no recorded review for #7 was found in the dry-run record",
      },
    });
    const h = await home(m, [CHOICE.goLive, CHOICE.showProof]);
    expect(await h.pi.tool("home_auto_review")).toMatch(/^not live: .*dry-run record/);
    expect(m.log).not.toContain("auto.goLive");
    expect(h.asked.map((a) => a.title).some((t) => t.startsWith("Go live?"))).toBe(false);
  });

  // MUTATION: call control.goLive straight after the proof round, without
  // asking again — this fails.
  it("with no proof round yet: the selected PR is reviewed in dry-run, then one more confirm", async () => {
    const m = machine({ auto: "on-dry", pulls: [12] });
    const h = await home(m, [CHOICE.goLive, CHOICE.proofRound, CHOICE.goLive]);
    const said = await h.pi.tool("home_auto_review");
    expect(h.asked[1]!.title).toMatch(/proof round first: auto-review reviews #12 now, in dry-run/);
    expect(h.asked[1]!.options).toEqual([CHOICE.cancel, CHOICE.proofRound]);
    expect(h.asked[2]!.title).toMatch(/^Go live\? You have read the review of #12\./);
    expect(h.asked[2]!.options).toEqual([CHOICE.cancel, CHOICE.goLive]);
    expect(m.log).toEqual(["auto.running", "auto.proof", "auto.proofRound #12", "auto.goLive"]);
    expect(said).toMatch(/posts live now/);
  });

  // The notice holds three rows: the proof review is read whole, in the chat.
  // MUTATION: drop host.show from goLive (the review said only as a notice)
  // — the confirm is asked with nothing in the chat, and this fails.
  it("the proof round's whole review is in the chat before the confirm that says it was read", async () => {
    const review = Array.from({ length: 12 }, (_, i) => `line ${i + 1} of the review of #12`).join(
      "\n",
    );
    const m = machine({ auto: "on-dry", pulls: [12], proofRound: { ok: true, detail: review } });
    const h = await home(m, [CHOICE.goLive, CHOICE.proofRound, CHOICE.goLive]);
    const ui = h.pi.ctx.ui as unknown as {
      select: (t: string, o: string[]) => Promise<string | undefined>;
    };
    const inner = ui.select;
    const inChat: string[] = [];
    ui.select = async (title, options) => {
      if (title.startsWith("Go live?"))
        inChat.push(...h.pi.sent.map((x) => String((x as { content?: unknown }).content)));
      return inner(title, options);
    };
    expect(await h.pi.tool("home_auto_review")).toMatch(/posts live now/);
    expect(inChat).toHaveLength(1);
    expect(inChat[0]).toContain(review);
    expect(inChat[0]).toMatch(/proof round.*#12/i);
    expect(h.pi.sentOptions.at(-1)).toMatchObject({ triggerTurn: false });
  });

  // MUTATION: run the proof round when the host has no chat to show it in —
  // control.proofRound is called, and this fails.
  it("with no chat to show the review in, no proof round runs and nothing goes live", async () => {
    const m = machine({ auto: "on-dry", pulls: [12] });
    const control = adaptersOver(m).autoReview.control!;
    const said: string[] = [];
    const host: GoLiveHost = {
      say: (t) => void said.push(t),
      refresh: async () => "",
      selected: () => 12,
    };
    const asked: string[] = [];
    const r = await goLive(host, control, {
      select: async (t) => {
        asked.push(t);
        return CHOICE.proofRound;
      },
    });
    expect(r).toMatch(/^not live: .*can't be shown/);
    expect(asked).toEqual([]);
    expect(m.log).toEqual(["auto.proof"]);
    expect(said.join(" ")).toMatch(/read in full.*no chat/);
  });

  it("the second confirm is the person's: cancelling it after the proof round goes nowhere", async () => {
    const m = machine({ auto: "on-dry", pulls: [12] });
    const h = await home(m, [CHOICE.goLive, CHOICE.proofRound, CHOICE.cancel]);
    expect(await h.pi.tool("home_auto_review")).toMatch(/cancelled: nothing changed/);
    expect(m.log).not.toContain("auto.goLive");
  });

  it("a proof round that does not finish, or no PR to prove it on, never goes live", async () => {
    const failing = machine({
      auto: "on-dry",
      pulls: [12],
      proofRound: { ok: false, detail: "the daemon refused to review #12 now" },
    });
    const h = await home(failing, [CHOICE.goLive, CHOICE.proofRound]);
    expect(await h.pi.tool("home_auto_review")).toMatch(/proof round did not finish/);
    expect(failing.log).not.toContain("auto.goLive");
    expect(h.asked).toHaveLength(2);

    const none = machine({ auto: "on-dry" });
    const h2 = await home(none, [CHOICE.goLive]);
    expect(await h2.pi.tool("home_auto_review")).toMatch(/no proof round yet/);
    expect(none.log).toEqual(["auto.running", "auto.proof"]);
    expect(h2.asked).toHaveLength(1);
  });
});

describe("the memory switch, on its own", () => {
  it("shows its RAM cost while off, and turns on after the person's yes", async () => {
    const m = machine();
    const h = await home(m, [CHOICE.memoryOn]);
    expect(h.text()).toMatch(/○ Memory off · up to 4 GB of RAM · alt\+m/);
    await h.pi.tool("home_memory");
    expect(h.asked[0]!.title).toMatch(/It uses up to 4 GB of RAM\.$/);
    // whose reviews use it: auto-review's, and the ones started here, which
    // reach it through the forward the home holds open while they run
    expect(h.asked[0]!.title).toMatch(/auto-review's and the ones you start here/);
    expect(m.log).toEqual(["memory.switchOn"]);
    expect(h.text()).toMatch(/● Memory on/);
  });

  // MUTATION: make switchOff stop memory too — this fails.
  it("switching auto-review off leaves memory as it was", async () => {
    const m = machine({ auto: "on-live", memory: "on" });
    const h = await home(m, [CHOICE.switchOff]);
    await h.pi.tool("home_auto_review");
    expect(m.log.filter((l) => l.startsWith("memory."))).toEqual([]);
    expect(m.memory).toBe("on");
    expect(h.text()).toMatch(/● Memory on/);
  });

  it("switching memory off leaves auto-review on: it only asks what is running", async () => {
    const m = machine({ auto: "on-live", memory: "on" });
    const h = await home(m, [CHOICE.switchOff]);
    await h.pi.key("alt+m");
    await drain();
    expect(m.log).toEqual(["auto.running", "memory.switchOff"]);
    expect(h.text()).toMatch(/● Auto-review on · live/);
    expect(h.text()).toMatch(/○ Memory off/);
  });

  it("changes nothing on Not now", async () => {
    const m = machine();
    const h = await home(m, [CHOICE.notNow]);
    expect(await h.pi.tool("home_memory")).toMatch(/nothing changed/);
    expect(m.log).toEqual([]);
  });

  // On a machine with no auto-review stack yet, memory on sets one up: the
  // person consents to that too, so the question names it.
  // MUTATION: drop alsoSetsUp from the memory question in switchMemory — this fails.
  it("names what else switching it on sets up, in the one question", async () => {
    const m = machine({
      alsoSetsUp: "No auto-review stack runs here yet, so this sets one up first.",
    });
    const h = await home(m, [CHOICE.notNow]);
    await h.pi.tool("home_memory");
    expect(h.asked[0]!.title).toMatch(
      /It uses up to 4 GB of RAM\. No auto-review stack runs here yet, so this sets one up first\.$/,
    );
    expect(m.log).toEqual([]);
    const plain = machine({ alsoSetsUp: null });
    const h2 = await home(plain, [CHOICE.notNow]);
    await h2.pi.tool("home_memory");
    expect(h2.asked[0]!.title).toMatch(/It uses up to 4 GB of RAM\.$/);
  });

  // Switching memory off restarts a running daemon so it stops using it
  // (src/home/memory.ts): the question says so, and names the running round.
  // MUTATION: drop the restart sentence from switchMemory's off question — this fails.
  it("switching it off says a running auto-review restarts, and what that stops", async () => {
    const m = machine({ auto: "on-live", memory: "on", running: known([{ pr: 12, round: 2 }]) });
    const h = await home(m, [CHOICE.keepOn]);
    await h.pi.tool("home_memory");
    expect(h.asked[0]!.title).toBe(
      "Switch memory off? What it learned is kept. Auto-review restarts so it stops using memory. A review of #12 is running and will be stopped.",
    );
    const off = machine({ memory: "on" });
    const h2 = await home(off, [CHOICE.keepOn]);
    await h2.pi.tool("home_memory");
    expect(h2.asked[0]!.title).toBe("Switch memory off? What it learned is kept.");
  });
});
