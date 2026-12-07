// The TUI's pull of the bot's companion inbox (src/tui/inboxpull.ts): items the
// bot leaves for the retired overseer's duties reach the companion's inject dir
// and the alerts feed over the TUI's one runner, and are acked back.
//
// The "bot" here is the real CompanionInbox writing a real directory, and the
// runner executes the real `sh -c` script of each argv against it (the docker
// prefix stripped, as the local transport would run it), so the list and ack
// scripts are exercised, not mirrored. The "faux companion" reads the inject
// dir with the inject-bridge's own `pendingFiles`.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pendingFiles } from "../extensions/inject-bridge.js";
import { CompanionInbox, companionInboxDir, parseInboxItem } from "../src/companioninbox.js";
import type { TuiConfig } from "../src/config.js";
import { AlertConsumer, AlertPolicy, parseAlert } from "../src/tui/alerts.js";
import {
  InboxPuller,
  inboxAlert,
  inboxAlertName,
  inboxInjectName,
  inboxInjectText,
  legacyInboxInjectName,
  pullCompanionInbox,
} from "../src/tui/inboxpull.js";
import { dayOpenFileName } from "../src/tui/rollover.js";
import {
  INBOX_PULL_MAX,
  inboxAckArgv,
  inboxDirFor,
  inboxListArgv,
  type RemoteResult,
  type SshRunner,
} from "../src/tui/remote.js";

let root: string;
let injectDir: string;
let alertsDir: string;
let bot: CompanionInbox;
let cfg: TuiConfig;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "qcr-inboxpull-"));
  injectDir = join(root, "local", "inject", "companion");
  alertsDir = join(root, "local", "alerts");
  bot = new CompanionInbox({ root, now: clock() });
  // The sandbox root IS the bot's root here: the scripts run on this machine.
  cfg = {
    ssh_host: "my-vm",
    container: "quickreview-sandbox",
    sudo_docker: true,
    remote_sandbox_root: root,
    remote_state_dir: join(root, "state"),
    msg_timeout_s: 30,
    target: "local",
  } as unknown as TuiConfig;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A clock that ticks a second per call, so created_at orders items. */
function clock(): () => Date {
  let t = Date.parse("2026-10-19T10:00:00.000Z");
  return () => new Date((t += 1000));
}

/** Runs the argv's `sh -c <script>` on this machine, whatever docker prefix it
 * carries; records every argv. `failAck` makes the ack fail without running. */
function localRunner(opts: { failAck?: boolean } = {}): {
  ssh: SshRunner;
  argvs: string[][];
} {
  const argvs: string[][] = [];
  const ssh: SshRunner = async (_host, argv) => {
    argvs.push(argv);
    const at = argv.indexOf("sh");
    if (opts.failAck && argv.some((a) => a.includes("rm -f"))) {
      return { ok: false, stdout: "", stderr: "ssh: connection reset", code: 255 };
    }
    const r = spawnSync("sh", ["-c", argv[at + 2]!], { encoding: "utf8" });
    return {
      ok: r.status === 0,
      stdout: r.stdout,
      stderr: r.stderr,
      code: r.status,
    } satisfies RemoteResult;
  };
  return { ssh, argvs };
}

const deps = (ssh: SshRunner, timeZone = "UTC") => ({
  cfg,
  ssh,
  injectDir,
  alertsDir,
  timeZone,
});

describe("the argv", () => {
  it("lists and acks inside the container, the same argv over ssh and locally", () => {
    const list = inboxListArgv(cfg);
    expect(list.slice(0, 5)).toEqual(["sudo", "docker", "exec", "quickreview-sandbox", "sh"]);
    expect(list[5]).toBe("-c");
    expect(list[6]).toContain(inboxDirFor(cfg));
    expect(inboxDirFor(cfg)).toBe(`${root}/inject/companion-inbox`);
    expect(inboxDirFor(cfg)).toBe(companionInboxDir(root));
    const ack = inboxAckArgv(cfg, ["anomaly-0123456789abcdef", "eod-2026-10-19"]);
    expect(ack[6]).toContain("rm -f -- 'anomaly-0123456789abcdef.json' 'eod-2026-10-19.json'");
  });

  it("an ack names only ids of the bot's own shape", () => {
    for (const bad of ["../x", "a b", "A", "x;rm -rf /", "", "x'y", "-rf"]) {
      expect(() => inboxAckArgv(cfg, [bad]), bad).toThrow(/not an inbox item id/);
    }
  });

  it("the list is bounded", () => {
    expect(inboxListArgv(cfg)[6]).toContain(`head -n ${INBOX_PULL_MAX}`);
  });
});

describe("pullCompanionInbox", () => {
  it("an empty or absent inbox pulls nothing", async () => {
    const { ssh } = localRunner();
    expect(await pullCompanionInbox(deps(ssh))).toEqual({ delivered: [], written: [], skipped: 0 });
    expect(existsSync(injectDir)).toBe(false);
  });

  it("an anomaly and an EOD item reach the faux companion and the alerts feed, then are acked", async () => {
    bot.add("anomaly", "[anomaly] verdict_malformed on PR #7\n\nround 2 wrote no verdict");
    bot.add("login", "pi login expired on the bot; run /login");
    await bot.eodWriter()(
      "EOD sweep for 2026-10-19\n\nRun today's end-of-day sweep.",
      "2026-10-19",
    );
    await bot.heartbeatWriter()("daily heartbeat: all quiet", "2026-10-19");
    const { ssh } = localRunner();

    const res = await pullCompanionInbox(deps(ssh));
    expect(res.error).toBeUndefined();
    expect(res.delivered.map((i) => i.class)).toEqual(["anomaly", "login", "eod", "heartbeat"]);

    // The faux companion: what the unmodified inject-bridge would offer pi, in order.
    const pending = pendingFiles(injectDir);
    expect(pending).toHaveLength(4);
    const texts = pending.map((f) => readFileSync(join(injectDir, f), "utf8"));
    expect(texts[0]).toContain("[companion inbox · anomaly · ");
    expect(texts[0]).toContain("verdict_malformed on PR #7");
    expect(texts[1]).toContain("login alert");
    expect(texts[2]).toContain("[companion inbox · EOD sweep · eod-2026-10-19 · ");
    expect(texts[2]).toContain("Run today's end-of-day sweep.");
    expect(texts[3]).toContain("heartbeat");

    // The alerts feed: an anomaly and a login alert are alerts, the rest notices.
    const alerts = readdirSync(alertsDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => parseAlert(readFileSync(join(alertsDir, f), "utf8"), f));
    expect(alerts.every((a) => a.ok)).toBe(true);
    expect(alerts.map((a) => (a.ok ? a.alert.tier : "?"))).toEqual([
      "alert",
      "alert",
      "notice",
      "notice",
    ]);

    // The bot's side is acked.
    expect(bot.list()).toEqual([]);
    expect(readdirSync(companionInboxDir(root))).toEqual([]);

    // And a second pull has nothing.
    expect((await pullCompanionInbox(deps(ssh))).delivered).toEqual([]);
  });

  it("the alert feed routes: a login alert notifies, an EOD sweep only reaches the status line", async () => {
    bot.add("login", "pi login expired on the bot; run /login");
    await bot.eodWriter()("EOD sweep for 2026-10-19", "2026-10-19");
    const { ssh } = localRunner();
    await pullCompanionInbox(deps(ssh));
    const notices: string[] = [];
    const notified: string[][] = [];
    const consumer = new AlertConsumer(alertsDir, new AlertPolicy(20), {
      notice: (t) => notices.push(t),
      badge: () => {},
      notify: (title, body) => notified.push([title, body]),
    });
    consumer.scanOnce();
    expect(notices).toHaveLength(2);
    expect(notified).toHaveLength(1);
    expect(notified[0]![0]).toContain("pi login expired");
  });

  it("a failed ack leaves the item pending, and the next pull delivers nothing twice", async () => {
    bot.add("anomaly", "[anomaly] something happened");
    const flaky = localRunner({ failAck: true });
    const first = await pullCompanionInbox(deps(flaky.ssh));
    expect(first.delivered).toHaveLength(1);
    expect(first.error).toMatch(/ack failed/);
    expect(bot.list()).toHaveLength(1);
    expect(pendingFiles(injectDir)).toHaveLength(1);

    const ok = localRunner();
    const second = await pullCompanionInbox(deps(ok.ssh));
    expect(second.error).toBeUndefined();
    expect(second.delivered).toHaveLength(1);
    // Still exactly one inject file and one alert: the names are the item's.
    expect(pendingFiles(injectDir)).toHaveLength(1);
    expect(readdirSync(alertsDir).filter((f) => f.endsWith(".json"))).toHaveLength(1);
    expect(bot.list()).toEqual([]);
  });

  it("an item the companion already consumed is not delivered again", async () => {
    const item = bot.add("anomaly", "[anomaly] consumed already");
    mkdirSync(join(injectDir, ".done"), { recursive: true });
    writeFileSync(join(injectDir, ".done", inboxInjectName(item, "UTC")), "x");
    const { ssh } = localRunner();
    await pullCompanionInbox(deps(ssh));
    expect(pendingFiles(injectDir)).toEqual([]);
    expect(bot.list()).toEqual([]);
  });

  it("a line that is not an item is skipped and never acked", async () => {
    bot.add("anomaly", "[anomaly] real");
    writeFileSync(join(companionInboxDir(root), "broken.json"), "{not json\n");
    writeFileSync(
      join(companionInboxDir(root), "alien.json"),
      `${JSON.stringify({ id: "alien", class: "deploy", text: "x", created_at: "t" })}\n`,
    );
    const { ssh } = localRunner();
    const res = await pullCompanionInbox(deps(ssh));
    expect(res.delivered).toHaveLength(1);
    // The remote age-ordered listing omits files without a timestamp.
    // The alien row is returned and rejected by the local parser.
    expect(res.skipped).toBe(1);
    expect(readdirSync(companionInboxDir(root)).sort()).toEqual(["alien.json", "broken.json"]);
  });

  it("reads at most INBOX_PULL_MAX items per pull", async () => {
    for (let i = 0; i < INBOX_PULL_MAX + 5; i++) bot.add("anomaly", `[anomaly] number ${i}`);
    const { ssh } = localRunner();
    const first = await pullCompanionInbox(deps(ssh));
    expect(first.delivered).toHaveLength(INBOX_PULL_MAX);
    const second = await pullCompanionInbox(deps(ssh));
    expect(second.delivered).toHaveLength(5);
  });

  // The bound picks WHICH items a pull reads, so it must pick by age: ids are
  // names like `anomaly-<hash>` and `eod-<date>`, whose order says nothing
  // about when an item was written, and a backlog read by name lets a newer
  // item jump an older alert.
  // MUTATION: bound the listing in file-name order again — this fails.
  it("a bounded pull reads the OLDEST items, whatever their file names", async () => {
    const ids = Array.from(
      { length: INBOX_PULL_MAX + 5 },
      (_, i) => `z${String(99 - i).padStart(3, "0")}`,
    );
    // written oldest first, so the oldest has the name that sorts LAST
    for (const id of ids) bot.add("anomaly", `[anomaly] ${id}`, { id });
    const { ssh } = localRunner();
    const first = await pullCompanionInbox(deps(ssh));
    expect(first.delivered.map((i) => i.id)).toEqual(ids.slice(0, INBOX_PULL_MAX));
    const second = await pullCompanionInbox(deps(ssh));
    expect(second.delivered.map((i) => i.id)).toEqual(ids.slice(INBOX_PULL_MAX));
  });

  it("a listing that fails is an error and writes nothing", async () => {
    const down: SshRunner = async () => ({
      ok: false,
      stdout: "",
      stderr: "ssh: no route",
      code: 255,
    });
    const res = await pullCompanionInbox(deps(down));
    expect(res.error).toContain("no route");
    expect(existsSync(injectDir)).toBe(false);
  });

  it("an item text is the bot's, verbatim, and is never run", async () => {
    const hostile = "$(touch /tmp/pwned) `id` ; rm -rf /";
    bot.add("anomaly", hostile);
    const { ssh } = localRunner();
    await pullCompanionInbox(deps(ssh));
    const [file] = pendingFiles(injectDir);
    expect(readFileSync(join(injectDir, file!), "utf8")).toContain(hostile);
  });
});

describe("the files an item becomes", () => {
  it("names are the item's own, so a re-pull lands on them", () => {
    const item = bot.add("eod", "sweep", { id: "eod-2026-10-19" });
    expect(inboxInjectName(item, "UTC")).toBe(
      "2026-10-19_2026-10-19T10-00-01-000Z-inbox-eod-2026-10-19.md",
    );
    expect(inboxAlertName(item)).toBe("2026-10-19T10-00-01-000Z-inbox-eod-2026-10-19.json");
    expect(inboxInjectText(item)).toBe(
      "[companion inbox · EOD sweep · eod-2026-10-19 · 2026-10-19T10:00:01.000Z]\n\nsweep\n",
    );
  });

  // An item that names its anomaly is filed by that alone: the header is
  // read only on an item that names none (an older daemon's, pinned in
  // tests/legacy-acceptance.test.ts). MUTATION: read the header when the item
  // names an anomaly — this fails.
  it("an item that names its anomaly files under that kind's bridge cause, never its header's", () => {
    const named = (kind: string, pr: number | null, text = "MEMORY DOWN — no answer") =>
      bot.add("anomaly", text, { anomaly: { kind, pr } });
    expect(inboxAlert(named("memory_down", null))["cause"]).toBe("memory-down");
    expect(inboxAlert(named("worker_crash_loop", 9, "x"))["cause"]).toBe("worker-crash-loop");
    expect(inboxAlert(named("worker_crash_loop", null, "y"))["cause"]).toBe(
      "worker-failures-drain",
    );
    const other = named("malformed", 42, "ANOMALY (worker_crash_loop) — PR #42");
    expect(inboxAlert(other)["cause"]).toBe(`inbox:${other.id}`);
    // A kind no bridge reports, whatever it is called, keeps the item's own cause.
    const odd = named("constructor", null, "z");
    expect(inboxAlert(odd)["cause"]).toBe(`inbox:${odd.id}`);
  });

  it("an `anomaly` that is not one is dropped on read; the item is still an item", () => {
    const text = JSON.stringify({
      id: "anomaly-0123456789abcdef",
      class: "anomaly",
      text: "ANOMALY (worker_crash_loop) — PR #9",
      created_at: "2026-10-19T10:00:00.000Z",
      anomaly: { kind: 7, pr: "9" },
    });
    const item = parseInboxItem(text)!;
    expect(item).not.toHaveProperty("anomaly");
    expect(inboxAlert(item)["cause"]).toBe("worker-crash-loop"); // the header, as for an older item
  });

  it("an alert's title fits the status line", () => {
    const item = bot.add("anomaly", `[anomaly] ${"x".repeat(200)}`);
    const alert = inboxAlert(item);
    expect((alert["title"] as string).length).toBeLessThanOrEqual(60);
    expect(alert["cause"]).toBe(`inbox:${item.id}`);
    expect(parseAlert(JSON.stringify(alert), "f.json").ok).toBe(true);
  });
});

// The bridge drains the inject dir oldest NAME first, and the rollover names
// the day-open by the operations day (`<day>-day-open.md`, [ops] timezone).
// An inject file named by the item's UTC instant alone sorts by the UTC day:
// an item made just after local midnight east of UTC lands before its own
// day's day-open, in the conversation that day-open closes.
describe("an item's inject file sorts by the operations day it was made in", () => {
  const at = (iso: string) => new CompanionInbox({ root, now: () => new Date(iso) });

  // MUTATION: name the inject file by the item's UTC stamp alone again
  // (drop the operations day) — the item sorts before the day-open and this fails.
  it("east of UTC: an item from just after local midnight follows that day's day-open", async () => {
    // 22:30 UTC on the 19th is 00:30 on the 20th in Warsaw (CEST, UTC+2).
    at("2026-10-19T22:30:00.000Z").add("anomaly", "[anomaly] just after midnight");
    mkdirSync(injectDir, { recursive: true });
    writeFileSync(join(injectDir, dayOpenFileName("2026-10-20")), "day open");
    await pullCompanionInbox(deps(localRunner().ssh, "Europe/Warsaw"));
    const pending = pendingFiles(injectDir);
    expect(pending).toHaveLength(2);
    expect(pending[0]).toBe(dayOpenFileName("2026-10-20"));
    expect(pending[1]).toMatch(/^2026-10-20_2026-10-19T22-30-00-000Z-inbox-anomaly-/);
  });

  it("west of UTC: an item from the evening before stays before the next day's day-open", async () => {
    // 02:00 UTC on the 20th is 22:00 on the 19th in New York (EDT, UTC-4).
    at("2026-10-20T02:00:00.000Z").add("anomaly", "[anomaly] late evening");
    mkdirSync(injectDir, { recursive: true });
    writeFileSync(join(injectDir, dayOpenFileName("2026-10-20")), "day open");
    await pullCompanionInbox(deps(localRunner().ssh, "America/New_York"));
    const pending = pendingFiles(injectDir);
    expect(pending[0]).toMatch(/^2026-10-19_2026-10-20T02-00-00-000Z-inbox-anomaly-/);
    expect(pending[1]).toBe(dayOpenFileName("2026-10-20"));
  });

  it("items keep the order they were made in, across local and UTC midnight", () => {
    const names = [
      "2026-10-19T21:59:00.000Z", // 23:59 on the 19th in Warsaw
      "2026-10-19T22:01:00.000Z", // 00:01 on the 20th
      "2026-10-20T00:30:00.000Z", // 02:30 on the 20th, the next UTC day
    ].map((t, i) => inboxInjectName(at(t).add("anomaly", `[anomaly] ${i}`), "Europe/Warsaw"));
    expect(names.map((n) => n.slice(0, 10))).toEqual(["2026-10-19", "2026-10-20", "2026-10-20"]);
    expect([...names].reverse().sort()).toEqual(names);
  });

  it("an item whose time cannot be read keeps the name of its stamp alone", () => {
    const item = parseInboxItem(
      JSON.stringify({
        id: "anomaly-0123456789abcdef",
        class: "anomaly",
        text: "x",
        created_at: "t",
      }),
    )!;
    expect(inboxInjectName(item, "Europe/Warsaw")).toBe("t-inbox-anomaly-0123456789abcdef.md");
  });

  // A TUI before this naming delivered under `<UTC stamp>-inbox-<id>.md`; an
  // item it delivered and never acked is pulled again after the upgrade.
  // MUTATION: check only the new name in the pull's dedupe — this fails.
  it("an item already delivered under the older name is not delivered again", async () => {
    const pending = bot.add("anomaly", "[anomaly] delivered, not yet read");
    const consumed = bot.add("anomaly", "[anomaly] delivered and read");
    mkdirSync(join(injectDir, ".done"), { recursive: true });
    writeFileSync(join(injectDir, legacyInboxInjectName(pending)), "x");
    writeFileSync(join(injectDir, ".done", legacyInboxInjectName(consumed)), "x");
    const res = await pullCompanionInbox(deps(localRunner().ssh, "Europe/Warsaw"));
    expect(res.delivered.map((i) => i.id)).toEqual([pending.id, consumed.id]);
    expect(pendingFiles(injectDir)).toEqual([legacyInboxInjectName(pending)]);
    expect(bot.list()).toEqual([]);
  });
});

describe("InboxPuller", () => {
  it("pulls at most once per gap, never overlaps, and reports a failure once per run", async () => {
    bot.add("anomaly", "[anomaly] one");
    const lines: string[] = [];
    let t = 1_000_000;
    let calls = 0;
    let fail = false;
    const real = localRunner();
    const ssh: SshRunner = async (h, argv, o) => {
      calls++;
      return fail
        ? { ok: false, stdout: "", stderr: "ssh: down", code: 255 }
        : real.ssh(h, argv, o);
    };
    const puller = new InboxPuller(
      deps(ssh),
      (l) => lines.push(l),
      () => t,
      20_000,
    );

    await puller.tick();
    expect(lines.some((l) => l.includes("1 new (anomaly)"))).toBe(true);
    const afterFirst = calls;
    await puller.tick(); // inside the gap
    expect(calls).toBe(afterFirst);

    fail = true;
    t += 20_000;
    await puller.tick();
    t += 20_000;
    await puller.tick();
    expect(lines.filter((l) => l.startsWith("✖ companion inbox")).length).toBe(1);

    fail = false;
    t += 20_000;
    await puller.tick();
    fail = true;
    t += 20_000;
    await puller.tick();
    expect(lines.filter((l) => l.startsWith("✖ companion inbox")).length).toBe(2);
  });
});

describe("notices and staging", () => {
  it("a failed-ack retry leaves the failure as the last notice and announces nothing new", async () => {
    bot.add("anomaly", "[anomaly] one");
    const lines: string[] = [];
    let t = 1_000_000;
    const flaky = localRunner({ failAck: true });
    const puller = new InboxPuller(
      deps(flaky.ssh),
      (l) => lines.push(l),
      () => t,
      20_000,
    );
    await puller.tick();
    expect(lines.at(-1)).toMatch(/^✖ companion inbox/);
    t += 20_000;
    await puller.tick(); // the item is already on disk: nothing was written
    expect(lines.some((l) => l.includes("1 new"))).toBe(false);
    expect(lines.at(-1)).toMatch(/^✖ companion inbox/);
  });

  it("stages each write under a private name, never a name another puller shares", async () => {
    bot.add("anomaly", "[anomaly] one");
    mkdirSync(injectDir, { recursive: true });
    const item = bot.list()[0]!;
    // Another puller holding the old shared staging name must not block this one.
    mkdirSync(join(injectDir, `.${inboxInjectName(item, "UTC")}.tmp`));
    const res = await pullCompanionInbox(deps(localRunner().ssh));
    expect(res.error).toBeUndefined();
    expect(res.delivered).toHaveLength(1);
  });
});
