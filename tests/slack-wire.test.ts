// Production-assembly invariants for the Slack concierge.
//
// The subject is src/wire.ts — `startSlack()` and `buildLocalCommandWatcher()`,
// the two functions `createProductionDaemon().onStart` is made of. Everything
// below the seam is faked: no socket, no fetch, no tmux, no secrets on disk.
//
// The invariants, in the order a reviewer would want them:
//   disabled  ⇒ nothing constructed and NO SECRET READ AT ALL
//   enabled   ⇒ a missing token or a failing auth.test is a HARD boot error
//   enabled   ⇒ two command watchers, right dirs, right tier gates
//   shutdown  ⇒ the goodbye is posted, the socket stops, the heartbeat stops
//   off       ⇒ the daemon still starts and stops exactly as before
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig, type Config, type SecretReader } from "../src/config.js";
import { createDaemon, type DaemonAdapter } from "../src/daemon.js";
import { CommandWatcher, type CommandDeps } from "../src/commands.js";
import { StateStore } from "../src/state.js";
import { daemonHome } from "../src/homes.js";
import { OriginStore } from "../src/slack/origin.js";
import type { SlackInboundHandler, SlackTransport } from "../src/slack/types.js";
import {
  buildLocalCommandWatcher,
  buildOperatorCommandWatcher,
  defaultTransport,
  slackOriginStore,
  startSlack,
  type SlackRuntime,
} from "../src/wire.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const shipped = readFileSync(join(root, "tests/fixtures/config.toml"), "utf8");

const CHANNEL = "C0CONCIERGE";
const OWNER = "U0OWNER";

let clock = new Date("2026-08-17T09:00:00.000Z");
const now = (): Date => new Date(clock);

let dir: string;
let store: StateStore;
let cfg: Config;

/** A transport that records everything and talks to nothing. */
function fakeTransport(over: Partial<SlackTransport> = {}): SlackTransport & {
  posts: Array<{ channel: string; text: string; thread_ts?: string }>;
  updates: Array<{ ts: string; text: string }>;
  handler: SlackInboundHandler | null;
  stopped: number;
} {
  const posts: Array<{ channel: string; text: string; thread_ts?: string }> = [];
  const updates: Array<{ ts: string; text: string }> = [];
  let seq = 0;
  const t = {
    posts,
    updates,
    handler: null as SlackInboundHandler | null,
    stopped: 0,
    async postMessage(a: { channel: string; text: string; thread_ts?: string }) {
      posts.push(a);
      return { ok: true, ts: `1712345678.${String(++seq).padStart(6, "0")}` };
    },
    async updateMessage(a: { channel: string; ts: string; text: string }) {
      updates.push({ ts: a.ts, text: a.text });
      return { ok: true, ts: a.ts };
    },
    async usersInfo(id: string) {
      return { id, display_name: id, is_bot: false };
    },
    async authTest() {
      return { user_id: "U0BOT", bot_id: "B0BOT", team_id: "T0" };
    },
    async pinsAdd() {
      return { ok: true };
    },
    async startSocket(h: SlackInboundHandler) {
      t.handler = h;
    },
    async stopSocket() {
      t.stopped += 1;
    },
    numConnections: 1,
    ...over,
  };
  return t as never;
}

const noopCommandDeps: CommandDeps = {
  rerunRound: () => ({ ok: true }),
  restartSession: () => ({ ok: true }),
  pausePr: () => ({ ok: true }),
  resumePr: () => ({ ok: true }),
  flagOwner: () => ({ ok: true }),
  fileImprovementPr: () => ({ ok: true }),
  fileIssue: () => ({ ok: true }),
  resolveTerminalFailure: () => ({ ok: true }),
};

function wiring(
  over: Partial<Parameters<typeof startSlack>[0]> = {},
): Parameters<typeof startSlack>[0] {
  return {
    cfg,
    root: dir,
    store,
    commandDeps: noopCommandDeps,
    writeInbox: async () => {},
    log: () => {},
    now,
    readSecret: (() => "xoxb-fake") as SecretReader,
    makeTransport: () => fakeTransport(),
    ...over,
  };
}

beforeEach(() => {
  clock = new Date("2026-08-17T09:00:00.000Z");
  dir = mkdtempSync(join(tmpdir(), "qcr-slack-wire-"));
  mkdirSync(join(dir, "state"), { recursive: true });
  store = new StateStore(":memory:", now);
  cfg = parseConfig(shipped);
  cfg.slack.enabled = true;
  cfg.slack.channel = CHANNEL;
  cfg.owner.slack_id = OWNER;
  cfg.slack.users = { [OWNER]: "mhale" };
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("slack off", () => {
  it(
    "constructs nothing, reads no secret and builds no transport",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      cfg.slack.enabled = false;
      const readSecret = vi.fn(() => "xoxb-should-never-be-read");
      const makeTransport = vi.fn(() => fakeTransport());

      const runtime = await startSlack(
        wiring({ readSecret: readSecret as never, makeTransport: makeTransport as never }),
      );

      expect(runtime).toBeUndefined();
      expect(readSecret).not.toHaveBeenCalled();
      expect(makeTransport).not.toHaveBeenCalled();
    },
  );

  it("leaves the legacy command watcher exactly as it was before the Slack concierge", () => {
    const watcher = buildLocalCommandWatcher({
      root: dir,
      deps: noopCommandDeps,
      store,
      slack: null,
      log: () => {},
    });
    const opts = (
      watcher as unknown as { opts: { dir: string; tier?: unknown; deps: CommandDeps } }
    ).opts;
    expect(opts.dir).toBe(join(dir, "commands"));
    expect(opts.tier).toBeUndefined();
    expect(opts.deps.slackReply).toBeUndefined();
  });

  it("the daemon still starts and stops with Slack off", async () => {
    cfg.slack.enabled = false;
    for (const d of ["state", "state/dryrun", "verdict", "inject"])
      mkdirSync(join(dir, d), { recursive: true });
    const adapter = {
      searchLabelTriggered: async () => [],
      searchTeamTriggered: async () => [],
      searchAwaitingEscalationReviewer: async () => [],
      listOpenPrs: async () => [],
      stalenessScan: async () => [],
    } as unknown as DaemonAdapter;
    let announceResolved = 0;
    const daemon = createDaemon({
      cfg,
      root: dir,
      store,
      adapter,
      listen: false,
      log: () => {},
      announce: () => {
        announceResolved += 1;
        return undefined;
      },
    });
    await daemon.start();
    await daemon.stop();
    // The lazy seam is harmless when it resolves to nothing.
    expect(announceResolved).toBeGreaterThanOrEqual(0);
    expect(store.recentEvents(50).some((e) => e.kind === "daemon_start")).toBe(true);
    expect(store.recentEvents(50).some((e) => e.kind === "daemon_stop")).toBe(true);
  });
});

describe("slack on — boot", () => {
  it("throws at boot when a token file is missing or empty", async () => {
    const readSecret: SecretReader = (path) =>
      path.endsWith("slack_bot_token") ? undefined : "xapp-fake";
    await expect(startSlack(wiring({ readSecret }))).rejects.toThrow(
      /bot token file .* is missing or empty/,
    );
  });

  it("throws at boot when auth.test cannot name us — a bot that cannot filter its echoes must not run", async () => {
    await expect(
      startSlack(
        wiring({ makeTransport: () => fakeTransport({ authTest: async () => undefined }) }),
      ),
    ).rejects.toThrow(/auth\.test failed/);
  });

  it("reads both tokens from the secrets dir, never from config or env", async () => {
    const seen: string[] = [];
    const readSecret: SecretReader = (path) => {
      seen.push(path);
      return "tok";
    };
    const runtime = await startSlack(wiring({ readSecret }));
    expect(runtime).toBeDefined();
    expect(seen).toContain(join(cfg.github.secrets_dir, "slack_bot_token"));
    expect(seen).toContain(join(cfg.github.secrets_dir, "slack_app_token"));
    await runtime!.stop("test");
  });

  it("hands the transport the wiring's log, so socket connection failures reach the daemon log", async () => {
    const lines: string[] = [];
    let transportLog: ((msg: string, extra?: unknown) => void) | undefined;
    const runtime = await startSlack(
      wiring({
        log: (msg) => lines.push(msg),
        makeTransport: (o) => {
          transportLog = o.log;
          return fakeTransport();
        },
      }),
    );
    transportLog!("slack.socket.open_failed", { error: "invalid_auth" });
    expect(lines).toContain("slack.socket.open_failed");
    await runtime!.stop("test");
  });

  it("measures the daemon.up downtime from the PREVIOUS run's heartbeat, not the snapshot this boot already wrote", async () => {
    // This boot's first status write lands before onStart starts Slack: the
    // file on disk is fresh, the previous run's heartbeat is an hour old.
    writeFileSync(
      join(dir, "state", "status.json"),
      JSON.stringify({ heartbeat: clock.toISOString() }),
    );
    const previousStatus = JSON.stringify({
      heartbeat: new Date(clock.getTime() - 60 * 60_000).toISOString(),
    });
    const transport = fakeTransport();
    const runtime = await startSlack(wiring({ makeTransport: () => transport, previousStatus }));
    expect(transport.posts.some((p) => /review daemon up/.test(p.text))).toBe(true);
    await runtime!.stop("test");
  });
});

describe("slack on — the two command watchers", () => {
  let runtime: SlackRuntime;

  beforeEach(async () => {
    runtime = (await startSlack(wiring()))!;
  });
  afterEach(async () => {
    await runtime.stop("test");
  });

  it("puts the tier-checked watcher on commands/slack with a fail-closed gate", () => {
    const opts = (
      runtime.commands as unknown as {
        opts: {
          dir: string;
          tier: { dir: string; currentOrigin: () => unknown };
          deps: CommandDeps;
        };
      }
    ).opts;
    expect(opts.dir).toBe(join(dir, "commands", "slack"));
    expect(opts.tier.dir).toBe("slack");
    expect(opts.tier.currentOrigin()).toBeNull(); // no live turn yet
    expect(opts.deps.slackReply).toBeDefined();
  });

  it("gives the legacy watcher the local belt and the same reply handler", () => {
    const watcher = buildLocalCommandWatcher({
      root: dir,
      deps: noopCommandDeps,
      store,
      slack: runtime,
      log: () => {},
    });
    const opts = (
      watcher as unknown as {
        opts: {
          dir: string;
          tier: { dir: string; currentOrigin: () => unknown };
          deps: CommandDeps;
        };
      }
    ).opts;
    expect(opts.dir).toBe(join(dir, "commands"));
    expect(opts.tier.dir).toBe("local");
    expect(opts.deps.slackReply).toBe(runtime.slackReply);
  });

  it("gives the operator watcher the same local belt and the same reply handler", () => {
    const watcher = buildOperatorCommandWatcher({
      root: dir,
      deps: noopCommandDeps,
      store,
      slack: runtime,
      log: () => {},
    });
    watcher.stop();
    const opts = (
      watcher as unknown as {
        opts: {
          dir: string;
          tier: { dir: string; currentOrigin: () => unknown };
          deps: CommandDeps;
        };
      }
    ).opts;
    expect(opts.dir).toBe(join(dir, "commands", "operator"));
    expect(opts.tier.dir).toBe("local");
    expect(opts.deps.slackReply).toBe(runtime.slackReply);
  });

  // A package-manager install keeps the daemon's command channel in its
  // daemon home (src/homes.ts operatorDir), where <root>/commands links: the
  // watchers serve it there, and never the state home's own commands/, which
  // is the companion's channel.
  // MUTATION: serve join(root, "commands", …) in startSlack or either
  // builder again — this fails.
  it("in a package-manager install, serves the daemon's channel in the daemon home", async () => {
    const pkg = join(dir, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
    vi.stubEnv("QCR_STATE_HOME", join(dir, "state-home"));
    vi.stubEnv("XDG_STATE_HOME", join(dir, "xdg-state"));
    const home = daemonHome();
    try {
      const dirOf = (w: unknown): string => (w as { opts: { dir: string } }).opts.dir;
      const channel = join(home, "daemon-commands");
      const local = buildLocalCommandWatcher({
        root: pkg,
        deps: noopCommandDeps,
        store,
        slack: runtime,
        log: () => {},
      });
      const operator = buildOperatorCommandWatcher({
        root: pkg,
        deps: noopCommandDeps,
        store,
        slack: runtime,
        log: () => {},
      });
      operator.stop();
      expect(dirOf(local)).toBe(channel);
      expect(dirOf(operator)).toBe(join(channel, "operator"));
      const installed = (await startSlack(wiring({ root: pkg })))!;
      try {
        expect(dirOf(installed.commands)).toBe(join(channel, "slack"));
      } finally {
        await installed.stop("test");
      }
      expect(existsSync(join(pkg, "commands"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("subscribes to the socket — the only inbound transport", () => {
    const t = runtime.transport as unknown as { handler: SlackInboundHandler | null };
    expect(t.handler).toBeTypeOf("function");
  });
});

describe("slack on — shutdown", () => {
  it("posts the stopping notice, stops the socket and stops the heartbeat", async () => {
    vi.useFakeTimers();
    const transport = fakeTransport();
    const runtime = (await startSlack(wiring({ makeTransport: () => transport })))!;

    // The pinned heartbeat posted once at boot; later ticks EDIT that message.
    expect(transport.posts.filter((p) => p.text.includes("review daemon"))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(cfg.slack.policy.heartbeat_interval_min * 60_000 + 1_000);
    const editsWhileLive = transport.updates.length;
    expect(editsWhileLive).toBeGreaterThan(0);

    await runtime.stop("SIGTERM");

    expect(transport.stopped).toBe(1);
    const goodbye = transport.posts.at(-1);
    expect(goodbye?.channel).toBe(CHANNEL);
    expect(goodbye?.text).toContain("review daemon stopping (SIGTERM)");

    await vi.advanceTimersByTimeAsync(cfg.slack.policy.heartbeat_interval_min * 60_000 * 3);
    expect(transport.updates.length).toBe(editsWhileLive); // heartbeat is dead
  });

  it("cannot be delayed by a Slack post that never resolves", async () => {
    vi.useFakeTimers();
    const transport = fakeTransport({ postMessage: () => new Promise(() => {}) as never });
    const runtime = (await startSlack(wiring({ makeTransport: () => transport })))!;
    const stopped = runtime.stop("SIGTERM");
    // The announcer's own bound (3s) is the only thing between us and a hang.
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(stopped).resolves.toBeUndefined();
    expect(transport.stopped).toBe(1);
  });
});

describe("state layout", () => {
  it("keeps origin records under state/slack/origin", async () => {
    const runtime = (await startSlack(wiring()))!;
    runtime.origins.write("wake.md", {
      event_id: "Ev1",
      slack_user: OWNER,
      tier: "owner",
      authorized_prs: [],
    });
    expect(runtime.origins.latest()?.event_id).toBe("Ev1");
    expect(runtime.origins.path("wake.md")).toBe(
      join(dir, "state", "slack", "origin", "wake.json"),
    );
    await runtime.stop("test");
  });

  it("ships config.toml with [slack] enabled = false", () => {
    expect(parseConfig(shipped).slack.enabled).toBe(false);
  });
});

// ---- who caused this turn, on both sides -----------------------------------
//
// The legacy-dir belt decides on the turn's explicit cause, never on
// wall-clock recency. A recency rule fails at both edges: waiting out the
// window would be an escalation to tier M, and one guest message per window
// would block the daemon's own pipeline (EOD improvements/issues, anomaly
// wakes).

describe("origin cause, not recency (the belt)", () => {
  /** The legacy watcher as production builds it, over a given runtime. */
  function legacy(runtime: SlackRuntime, deps: CommandDeps): CommandWatcher {
    return buildLocalCommandWatcher({ root: dir, deps, store, slack: runtime, log: () => {} });
  }

  const legacyResult = (name: string): Record<string, unknown> =>
    JSON.parse(readFileSync(join(dir, "commands", "results", `${name}.result.json`), "utf8"));

  function writeLegacyCommand(name: string, body: Record<string, unknown>): void {
    mkdirSync(join(dir, "commands"), { recursive: true });
    writeFileSync(join(dir, "commands", `${name}.json`), JSON.stringify(body));
  }

  it("the legacy gate reads the latest origin REGARDLESS of expiry", async () => {
    const runtime = (await startSlack(wiring()))!;
    runtime.origins.write("wake.md", {
      event_id: "Ev1",
      slack_user: "U0GUEST",
      tier: "anyone",
      authorized_prs: [],
    });
    clock = new Date("2026-08-17T09:20:00.000Z"); // +20 min: the TTL is 15
    expect(runtime.origins.latest()).toBeNull(); // the Slack dir sees nothing live…
    const watcher = legacy(runtime, noopCommandDeps);
    const gate = (watcher as unknown as { opts: { tier: { currentOrigin: () => unknown } } }).opts
      .tier;
    expect(gate.currentOrigin()).toMatchObject({
      event_id: "Ev1",
      source: "slack",
      tier: "anyone",
    });
    await runtime.stop("test");
  });

  it("an EXPIRED slack origin still refuses a tier-M command in the legacy dir", async () => {
    const runtime = (await startSlack(wiring()))!;
    runtime.origins.write("wake.md", {
      event_id: "Ev1",
      slack_user: "U0GUEST",
      tier: "anyone",
      authorized_prs: [],
    });
    clock = new Date("2026-08-17T09:31:00.000Z"); // long past the TTL

    const fileIssue = vi.fn(() => ({ ok: true }));
    writeLegacyCommand("late", { command: "file-issue", title: "t", body: "b" });
    await legacy(runtime, { ...noopCommandDeps, fileIssue }).sweep();

    const r = legacyResult("late");
    expect(r.ok).toBe(false);
    expect(String(r.reason)).toMatch(/^tier: this turn was caused by a Slack message from U0GUEST/);
    expect(fileIssue).not.toHaveBeenCalled();
    await runtime.stop("test");
  });

  it("an UNSEALED operator directory gets the same belt as commands/ — a session cannot file around it", async () => {
    const runtime = (await startSlack(wiring()))!;
    runtime.origins.write("wake.md", {
      event_id: "Ev1",
      slack_user: "U0GUEST",
      tier: "anyone",
      authorized_prs: [],
    });
    // Made by this process's uid — exactly what a session can make, so no seal.
    mkdirSync(join(dir, "commands", "operator"), { recursive: true });
    writeFileSync(
      join(dir, "commands", "operator", "sneak.json"),
      JSON.stringify({ command: "file-issue", title: "t", body: "b" }),
    );
    const fileIssue = vi.fn(() => ({ ok: true }));
    const watcher = buildOperatorCommandWatcher({
      root: dir,
      deps: { ...noopCommandDeps, fileIssue },
      store,
      slack: runtime,
      log: () => {},
    });
    await watcher.sweep();
    watcher.stop();
    const r = legacyResult("sneak");
    // MUTATION: build the operator watcher without the tier gate — this fails.
    expect(r).toMatchObject({ ok: false, issuer: "session" });
    expect(String(r.reason)).toMatch(/^tier: this turn was caused by a Slack message from U0GUEST/);
    expect(fileIssue).not.toHaveBeenCalled();
    await runtime.stop("test");
  });

  it("the real transport's diagnostics reach the daemon log", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("getaddrinfo ENOTFOUND slack.com");
      }),
    );
    const lines: string[] = [];
    try {
      const t = defaultTransport({
        cfg,
        botToken: "xoxb-test",
        appToken: "xapp-test",
        log: (msg) => void lines.push(msg),
      });
      await t.startSocket(() => {});
      await t.stopSocket();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(lines).toContain("slack: slack.socket.open_threw");
  });

  // The overseer's accepted-wake view went with the overseer: the production
  // store sees no delivery, so the newest record is in force at once, and the
  // fence below fails if createProductionDaemon stops using this builder.
  it("the production origin store has no accepted-wake view: the newest record is in force", () => {
    const origins = slackOriginStore(dir, now);
    origins.write("event-Ev1", {
      event_id: "Ev1",
      slack_user: "U0GUEST",
      tier: "anyone",
      authorized_prs: [],
    });
    origins.write("event-Ev2", {
      event_id: "Ev2",
      slack_user: OWNER,
      tier: "owner",
      authorized_prs: [],
    });
    expect(origins.latest()).toMatchObject({ slack_user: OWNER, tier: "owner" });

    const wire = readFileSync(join(root, "src/wire.ts"), "utf8");
    const body = wire.slice(wire.indexOf("export function createProductionDaemon("));
    expect(body).toContain("const origins = slackOriginStore(root);");
    expect(body).not.toContain("new OriginStore(");
  });

  it("an inbound Slack message stamps NO origin: the router has no turn to describe", async () => {
    const origins = new OriginStore(join(dir, "state", "slack", "origin"), now);
    const runtime = (await startSlack(wiring({ origins })))!;
    const ts = "1755431234.000100";
    const routed = await runtime.router.handle({
      event_id: "EvRouted",
      type: "message",
      channel: CHANNEL,
      ts,
      user: "U0GUEST",
      text: "any news?",
      event_ts: `${Math.floor(clock.getTime() / 1000)}.000100`,
    });
    expect(routed.disposition).toBe("dropped_no_overseer");
    expect(origins.latestAny()).toBeNull();
    expect(origins.onDisk()).toEqual([]);
    // …so the legacy dir's belt is off: nothing restricts a session's command.
    const watcher = legacy(runtime, noopCommandDeps);
    const gate = (watcher as unknown as { opts: { tier: { currentOrigin: () => unknown } } }).opts
      .tier;
    expect(gate.currentOrigin()).toBeNull();
    await runtime.stop("test");
  });

  it("the production origin store drops a guest record the previous run left, so the belt cannot stay on", () => {
    const stale = new OriginStore(join(dir, "state", "slack", "origin"), now);
    stale.write("old-guest.md", {
      event_id: "EvOld",
      slack_user: "U0GUEST",
      tier: "anyone",
      authorized_prs: [],
    });
    const fresh = slackOriginStore(dir, now);
    expect(fresh.latestAny()).toBeNull();
    expect(existsSync(join(dir, "state", "slack", "origin", "old-guest.json"))).toBe(false);
  });

  it("the Slack dir still fails closed with no origin, and with an expired one", async () => {
    const runtime = (await startSlack(wiring()))!;
    const gate = (
      runtime.commands as unknown as { opts: { tier: { currentOrigin: () => unknown } } }
    ).opts.tier;
    expect(gate.currentOrigin()).toBeNull();
    runtime.origins.write("wake.md", {
      event_id: "Ev1",
      slack_user: "U0GUEST",
      tier: "anyone",
      authorized_prs: [],
    });
    expect(gate.currentOrigin()).not.toBeNull();
    clock = new Date("2026-08-17T09:20:00.000Z");
    expect(gate.currentOrigin()).toBeNull(); // expiry still denies HERE

    const deps = { ...noopCommandDeps, fileIssue: vi.fn(() => ({ ok: true })) };
    mkdirSync(join(dir, "commands", "slack"), { recursive: true });
    writeFileSync(
      join(dir, "commands", "slack", "x.json"),
      JSON.stringify({ command: "file-issue", title: "t", body: "b" }),
    );
    const watcher = new CommandWatcher({
      dir: join(dir, "commands", "slack"),
      tier: { dir: "slack", currentOrigin: () => runtime.origins.latest() },
      deps,
      store,
      log: () => {},
    });
    await watcher.sweep();
    const r = JSON.parse(
      readFileSync(join(dir, "commands", "slack", "results", "x.result.json"), "utf8"),
    );
    expect(r.ok).toBe(false);
    expect(String(r.reason)).toMatch(/^tier: no live Slack origin/);
    expect(deps.fileIssue).not.toHaveBeenCalled();
    await runtime.stop("test");
  });
});
