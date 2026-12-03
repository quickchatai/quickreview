// Supervision, health polling and the heartbeat block.
//
// Nothing here touches a real process, socket or clock: the supervisor takes a
// spawn seam, a fetch seam and a timer seam precisely so its two dangerous
// behaviours — respawning forever and probing a possibly-hung server — are
// testable without either.
import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { endianness, tmpdir } from "node:os";
import { join } from "node:path";
import {
  OPENVIKING_DEFAULTS,
  loadConfig,
  resolveOpenVikingPaths,
  type OpenVikingConfig,
} from "../src/config.js";
import { createDaemon, type DaemonAdapter } from "../src/daemon.js";
import { stubSessionHooks } from "../src/stubs.js";
import {
  OpenVikingSupervisor,
  ProcSampler,
  hostPageBytes,
  parseProcStat,
  probeHealth,
  type FetchLike,
  type SupervisedChild,
} from "../src/openviking/index.js";
import { foldChildLines, terminateChild } from "../src/openviking/supervisor.js";
import { StateStore, buildStatusSnapshot } from "../src/state.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

const cfg = (over: Partial<OpenVikingConfig> = {}): OpenVikingConfig =>
  resolveOpenVikingPaths({ ...OPENVIKING_DEFAULTS, ...over });

// ---- fakes ---------------------------------------------------------------

class FakeChild extends EventEmitter implements SupervisedChild {
  readonly pid: number | undefined;
  stdout = new EventEmitter() as unknown as SupervisedChild["stdout"];
  stderr = new EventEmitter() as unknown as SupervisedChild["stderr"];
  killed: NodeJS.Signals[] = [];
  /** SIGTERM is ignored when true — the SIGKILL escalation path. */
  stubborn = false;
  /** No signal produces an exit when true: a killed process the kernel has
   * not reaped yet. */
  unreaped = false;

  constructor(pid: number | undefined) {
    super();
    this.pid = pid;
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killed.push(signal);
    if (this.unreaped) return true;
    if (signal === "SIGKILL" || !this.stubborn) this.exit(0, signal);
    return true;
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit("exit", code, signal);
  }

  say(stream: "stdout" | "stderr", text: string): void {
    (this[stream] as unknown as EventEmitter).emit("data", Buffer.from(text));
  }
}

/** A timer seam that records pending callbacks instead of running them. */
class FakeClock {
  pending: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  schedule = (fn: () => void, ms: number): (() => void) => {
    const entry = { fn, ms, cancelled: false };
    this.pending.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };

  /** Fire the first live callback whose delay matches, or just the first. */
  fire(index = 0): number {
    const live = this.pending.filter((p) => !p.cancelled);
    const entry = live[index];
    if (!entry) throw new Error("nothing scheduled");
    entry.cancelled = true;
    entry.fn();
    return entry.ms;
  }

  /** Fire the MOST RECENTLY scheduled live callback — after a crash that is
   * the respawn, with the long-lived health loop left alone. */
  fireLast(): number {
    const live = this.pending.filter((p) => !p.cancelled);
    const entry = live[live.length - 1];
    if (!entry) throw new Error("nothing scheduled");
    entry.cancelled = true;
    entry.fn();
    return entry.ms;
  }

  get delays(): number[] {
    return this.pending.filter((p) => !p.cancelled).map((p) => p.ms);
  }
}

interface Harness {
  sup: OpenVikingSupervisor;
  clock: FakeClock;
  children: FakeChild[];
  lines: string[];
  spawns: Array<{ cmd: string; args: string[]; opts: { cwd?: string; env: NodeJS.ProcessEnv } }>;
}

function harness(
  over: Partial<OpenVikingConfig> = {},
  opts: {
    fetchFn?: FetchLike;
    exists?: (p: string) => boolean;
    onReady?: () => void;
    bindHost?: string;
    /** Spawn n (0-based) fails the way Node reports it: no pid, then an
     * async `error` (and `close`) — never `exit`. */
    spawnFails?: (n: number) => boolean;
  } = {},
): Harness {
  const clock = new FakeClock();
  const children: FakeChild[] = [];
  const lines: string[] = [];
  const spawns: Harness["spawns"] = [];
  const sup = new OpenVikingSupervisor({
    cfg: cfg(over),
    log: (msg) => lines.push(msg),
    spawn: (cmd, args, o) => {
      spawns.push({ cmd, args, opts: o });
      const n = children.length;
      const child = new FakeChild(opts.spawnFails?.(n) ? undefined : 1000 + n);
      children.push(child);
      return child;
    },
    exists: opts.exists ?? (() => true),
    schedule: clock.schedule,
    ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
    ...(opts.onReady ? { onReady: opts.onReady } : {}),
    ...(opts.bindHost ? { bindHost: opts.bindHost } : {}),
  });
  return { sup, clock, children, lines, spawns };
}

const jsonRes = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

// ---- /proc parsing -------------------------------------------------------

describe("parseProcStat", () => {
  const line = (comm: string, utime = 100, stime = 50, rssPages = 4096): string => {
    const fields: Array<string | number> = [];
    for (let f = 3; f <= 52; f++)
      fields.push(f === 14 ? utime : f === 15 ? stime : f === 24 ? rssPages : 0);
    return `4242 (${comm}) S ${fields.slice(1).join(" ")}`.replace("S ", "S ");
  };

  it("reads utime/stime/rss past a comm containing spaces AND parentheses", () => {
    // The classic way this parse breaks: `openviking-server (worker 1)`.
    const raw = line("openviking-server (worker 1)");
    const parsed = parseProcStat(raw);
    expect(parsed).toEqual({ utimeTicks: 100, stimeTicks: 50, rssPages: 4096 });
  });

  it("returns undefined on garbage rather than NaN", () => {
    expect(parseProcStat("")).toBeUndefined();
    expect(parseProcStat("4242 (x) S not numbers here")).toBeUndefined();
  });

  it("samples RSS immediately and CPU only once there are two points", () => {
    let ticks = 0;
    let ms = 0;
    const sampler = new ProcSampler({
      readStat: () => line("ov", ticks, 0, 100_000),
      now: () => ms,
      pageBytes: 4096,
    });
    const first = sampler.sample(7);
    expect(first?.rss_bytes).toBe(100_000 * 4096);
    expect(first?.cpu_pct).toBeUndefined();

    // 200 ticks (= 2 core-seconds) over 4 wall seconds = 50% of one core.
    ticks = 200;
    ms = 4000;
    expect(sampler.sample(7)?.cpu_pct).toBeCloseTo(50, 1);
  });

  // `rss` counts kernel pages, and a page is 16 KiB or 64 KiB on some arm64
  // and ppc64 kernels.
  // MUTATION: multiply rss by a fixed 4096 again — a 64 KiB-page host reads
  // sixteen times low and this fails.
  it("RSS is the page count times the kernel's page size, never an assumed 4 KiB", () => {
    const sampler = new ProcSampler({ readStat: () => line("ov", 0, 0, 1000), pageBytes: 65_536 });
    expect(sampler.sample(7)?.rss_bytes).toBe(1000 * 65_536);
  });

  it("the page size is the auxiliary vector's AT_PAGESZ; unreadable, 4 KiB", () => {
    const le = endianness() === "LE";
    const auxv = (pairs: Array<[number, number]>): Buffer => {
      const b = Buffer.alloc(pairs.length * 16);
      pairs.forEach(([type, value], i) => {
        if (le) {
          b.writeBigUInt64LE(BigInt(type), i * 16);
          b.writeBigUInt64LE(BigInt(value), i * 16 + 8);
        } else {
          b.writeBigUInt64BE(BigInt(type), i * 16);
          b.writeBigUInt64BE(BigInt(value), i * 16 + 8);
        }
      });
      return b;
    };
    // AT_HWCAP (16), then AT_PAGESZ (6), then AT_NULL (0)
    expect(
      hostPageBytes(() =>
        auxv([
          [16, 0xff],
          [6, 16_384],
          [0, 0],
        ]),
      ),
    ).toBe(16_384);
    // nothing after AT_NULL counts
    expect(
      hostPageBytes(() =>
        auxv([
          [0, 0],
          [6, 65_536],
        ]),
      ),
    ).toBe(4096);
    expect(hostPageBytes(() => Buffer.alloc(0))).toBe(4096);
    expect(
      hostPageBytes(() => {
        throw new Error("ENOENT");
      }),
    ).toBe(4096);
    // This host's own answer is a positive power of two.
    const mine = hostPageBytes();
    expect(mine > 0 && (mine & (mine - 1)) === 0).toBe(true);
  });

  it("does not attribute a dead process's ticks to its replacement", () => {
    let ticks = 900;
    let ms = 0;
    const sampler = new ProcSampler({ readStat: () => line("ov", ticks, 0, 10), now: () => ms });
    sampler.sample(7);
    ticks = 5;
    ms = 1000;
    expect(sampler.sample(8)?.cpu_pct).toBeUndefined(); // different pid ⇒ new baseline
  });

  it("survives an unreadable /proc entry (dead pid, non-Linux dev box)", () => {
    const sampler = new ProcSampler({
      readStat: () => {
        throw new Error("ENOENT");
      },
    });
    expect(sampler.sample(1)).toBeUndefined();
  });
});

// ---- health probe --------------------------------------------------------

describe("probeHealth", () => {
  const probe = (fetchFn: FetchLike) =>
    probeHealth({ baseUrl: "http://127.0.0.1:1933", timeoutMs: 100, fetchFn });

  it("uses /ready as the gate and /health for the version — never `doctor`", async () => {
    const urls: string[] = [];
    const h = await probe(async (url) => {
      urls.push(url);
      return url.endsWith("/health")
        ? jsonRes(200, { status: "ok", healthy: true, version: "0.4.15" })
        : jsonRes(200, { status: "ready", checks: { agfs: "ok" } });
    });
    expect(urls).toEqual(["http://127.0.0.1:1933/health", "http://127.0.0.1:1933/ready"]);
    expect(urls.join()).not.toContain("doctor");
    expect(h).toMatchObject({ reachable: true, ready: true, version: "0.4.15" });
  });

  it("503 from /ready is up-but-not-serving, not a crash", async () => {
    const h = await probe(async (url) =>
      url.endsWith("/health")
        ? jsonRes(200, { version: "0.4.15" })
        : jsonRes(503, { status: "not_ready" }),
    );
    expect(h.reachable).toBe(true);
    expect(h.ready).toBe(false);
    expect(h.version).toBe("0.4.15");
    expect(h.error).toBe("ready 503");
  });

  it("connection refused is reported, never thrown, and skips the second probe", async () => {
    let calls = 0;
    const h = await probe(async () => {
      calls += 1;
      throw new Error("ECONNREFUSED");
    });
    expect(calls).toBe(1);
    expect(h).toMatchObject({ reachable: false, ready: false, error: "ECONNREFUSED" });
  });

  it("an unparseable /health body still proves reachability", async () => {
    const h = await probe(async (url) =>
      url.endsWith("/health")
        ? { ok: true, status: 200, json: async () => Promise.reject(new Error("not json")) }
        : jsonRes(200, {}),
    );
    expect(h.reachable).toBe(true);
    expect(h.ready).toBe(true);
    expect(h.version).toBeUndefined();
  });
});

// ---- supervision ---------------------------------------------------------

describe("OpenVikingSupervisor", () => {
  it("spawns the pinned binary against the templated ov.conf on loopback", () => {
    const h = harness();
    h.sup.start();
    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0]!.cmd).toBe("/opt/openviking/venv/bin/openviking-server");
    expect(h.spawns[0]!.args).toEqual([
      "--config",
      "/opt/quickreview/state/openviking/ov.conf",
      "--host",
      "127.0.0.1",
      "--port",
      "1933",
    ]);
    expect(h.spawns[0]!.opts.env.OPENVIKING_CONFIG_FILE).toBe(
      "/opt/quickreview/state/openviking/ov.conf",
    );
    expect(h.sup.status()).toMatchObject({ enabled: true, running: true, pid: 1000, ready: false });
  });

  // MUTATION: log `this.cfg.host` instead of `this.bindHost` in spawnChild's
  // start line — this fails.
  it("logs the address the server binds, not the loopback address it is probed on", () => {
    const h = harness({}, { bindHost: "0.0.0.0" });
    h.sup.start();
    expect(h.spawns[0]!.args).toContain("0.0.0.0");
    expect(h.lines).toContain("openviking: server started (pid 1000) on 0.0.0.0:1933");
  });

  it("start() never blocks on readiness — the daemon boots memory-less", () => {
    const h = harness();
    h.sup.start();
    // Nothing was awaited and /ready has not been polled yet, yet the daemon
    // is free to carry on: the status simply says not-ready.
    expect(h.sup.status().ready).toBe(false);
    expect(h.sup.status().reachable).toBe(false);
  });

  it("a missing binary is reported once and never retried (any dev PC)", () => {
    const h = harness({}, { exists: () => false });
    h.sup.start();
    expect(h.spawns).toHaveLength(0);
    expect(h.clock.delays).toEqual([]);
    expect(h.sup.status()).toMatchObject({ enabled: false, running: false });
    expect(h.sup.status().last_error).toContain("binary not found");
    expect(h.lines.join("\n")).toContain("rounds run memory-less");
  });

  it("disabled in config ⇒ no process, no timers, an honest status block", () => {
    const h = harness({ enabled: false });
    h.sup.start();
    expect(h.spawns).toHaveLength(0);
    expect(h.sup.status()).toMatchObject({ enabled: false, running: false, ready: false });
  });

  it("folds the server's stdout and stderr into the daemon log, line by line", () => {
    const h = harness();
    h.sup.start();
    h.children[0]!.say("stdout", "INFO booting\nINFO listen");
    h.children[0]!.say("stdout", "ing on 1933\n");
    h.children[0]!.say("stderr", "WARN slow embed\n");
    expect(h.lines).toContain("openviking: INFO booting");
    // The split line is reassembled rather than logged twice.
    expect(h.lines).toContain("openviking: INFO listening on 1933");
    expect(h.lines).toContain("openviking: WARN slow embed");
  });

  // MUTATION: decode each chunk alone (`String(chunk)`) in foldChildLines —
  // the split character comes out as replacement characters and this fails.
  it("reassembles a UTF-8 character whose bytes arrive in two chunks", () => {
    const h = harness();
    h.sup.start();
    const out = h.children[0]!.stdout as unknown as EventEmitter;
    const bytes = Buffer.from("INFO café ready\n", "utf8");
    const cut = bytes.indexOf(0xc3) + 1; // between the two bytes of "é"
    out.emit("data", bytes.subarray(0, cut));
    out.emit("data", bytes.subarray(cut));
    expect(h.lines).toContain("openviking: INFO café ready");
  });

  it("restarts on crash, walking the backoff ladder and never giving up", () => {
    const h = harness({ restart_backoff_ms: [1000, 5000, 30000] });
    h.sup.start();
    const delays: number[] = [];
    for (let i = 0; i < 4; i++) {
      h.children[h.children.length - 1]!.exit(1, null);
      delays.push(h.clock.fireLast()); // the scheduled respawn
    }
    // Ladder walks up and then holds at the ceiling — forever, by design.
    expect(delays).toEqual([1000, 5000, 30000, 30000]);
    expect(h.spawns).toHaveLength(5);
    expect(h.sup.status().restarts).toBe(4);
    expect(h.sup.status().running).toBe(true);
  });

  it("an async spawn failure (ENOENT/EACCES on a respawn) enters the ladder — no exit ever comes", () => {
    // Node reports a failed spawn as `error` then `close`, never `exit`. The
    // binary check runs only at start(), so a respawn after a crash is where a
    // vanished binary or a broken venv shebang surfaces.
    const h = harness({ restart_backoff_ms: [1000, 5000] }, { spawnFails: (n) => n === 1 });
    h.sup.start();
    h.children[0]!.exit(1, null);
    h.clock.fireLast(); // respawn → spawn 1, which fails asynchronously
    h.children[1]!.emit("error", Object.assign(new Error("spawn ov ENOENT"), { code: "ENOENT" }));
    h.children[1]!.emit("close", -2, null);
    expect(h.sup.status().running).toBe(false);
    expect(h.sup.status().last_error).toContain("ENOENT");
    expect(h.clock.fireLast()).toBe(5000); // the ladder, not silence
    expect(h.spawns).toHaveLength(3);
    expect(h.sup.status().running).toBe(true);
  });

  it("an error on a RUNNING child is not an exit — the live process stays tracked", () => {
    const h = harness();
    h.sup.start();
    const before = h.clock.delays.length;
    h.children[0]!.emit("error", new Error("kill EPERM"));
    expect(h.sup.status().running).toBe(true);
    expect(h.clock.delays).toHaveLength(before);
  });

  it("an exit records code/signal without an approve-like guess about why", () => {
    const h = harness();
    h.sup.start();
    h.children[0]!.exit(null, "SIGSEGV");
    expect(h.sup.status().last_exit).toMatchObject({ code: null, signal: "SIGSEGV" });
    expect(h.sup.status().running).toBe(false);
  });

  it("a child that stayed up past the reset window starts the ladder over", () => {
    let clockMs = 0;
    const clock = new FakeClock();
    const children: FakeChild[] = [];
    const sup = new OpenVikingSupervisor({
      cfg: cfg({ restart_backoff_ms: [1000, 60000], restart_reset_after_s: 120 }),
      log: () => {},
      spawn: () => {
        const c = new FakeChild(1);
        children.push(c);
        return c;
      },
      exists: () => true,
      schedule: clock.schedule,
      now: () => new Date(clockMs),
    });
    sup.start();
    children[0]!.exit(1, null); // immediate crash ⇒ rung 0
    expect(clock.fireLast()).toBe(1000);
    children[1]!.exit(1, null); // crash again ⇒ rung 1
    expect(clock.fireLast()).toBe(60000);
    clockMs = 10 * 60 * 1000; // this one lived ten minutes
    children[2]!.exit(1, null);
    expect(clock.fireLast()).toBe(1000); // ladder reset, not stuck at the ceiling
  });

  // An exit-only supervisor never restarts a server that runs but no longer
  // answers. The liveness restart: N failed /health probes over a minimum
  // span stop the child, and its exit walks the usual ladder.
  describe("the liveness restart", () => {
    function live(over: Partial<OpenVikingConfig> = {}) {
      let clockMs = 0;
      let answering = true;
      const clock = new FakeClock();
      const children: FakeChild[] = [];
      const lines: string[] = [];
      const reported: string[] = [];
      const sup = new OpenVikingSupervisor({
        cfg: cfg({ restart_backoff_ms: [1000], ...over }),
        log: (msg) => lines.push(msg),
        spawn: () => {
          const c = new FakeChild(2000 + children.length);
          children.push(c);
          return c;
        },
        exists: () => true,
        schedule: clock.schedule,
        now: () => new Date(clockMs),
        fetchFn: async (url) => {
          if (!answering) throw new Error("The operation was aborted due to timeout");
          return url.endsWith("/health") ? jsonRes(200, { version: "0.4.15" }) : jsonRes(200, {});
        },
        onLivenessRestart: (detail) => reported.push(detail),
      });
      return {
        sup,
        clock,
        children,
        lines,
        reported,
        at: (ms: number) => (clockMs = ms),
        answer: (on: boolean) => (answering = on),
      };
    }

    // MUTATION: drop the `checkLiveness` call from poll — the hung child is
    // never killed and `killed` stays empty.
    it("stops a running server after 3 failed probes spanning 90 s, then restarts it on the ladder", async () => {
      const h = live();
      h.sup.start();
      await h.sup.poll(); // answered once: it is serving
      h.answer(false);
      for (const t of [30_000, 60_000, 90_000]) {
        h.at(t);
        await h.sup.poll();
      }
      // 3 failures over 60 s: not yet.
      expect(h.children[0]!.killed).toEqual([]);
      h.at(120_000);
      await h.sup.poll();
      expect(h.children[0]!.killed).toEqual(["SIGTERM"]);
      expect(h.reported).toHaveLength(1);
      expect(h.reported[0]).toContain("failed 4 /health probes over 90s");
      expect(h.lines.some((l) => l.includes("liveness restart"))).toBe(true);
      expect(h.sup.status().liveness_restarts).toBe(1);
      // The exit walks the ordinary ladder and a new child comes up.
      expect(h.clock.fireLast()).toBe(1000);
      expect(h.children).toHaveLength(2);
    });

    // MUTATION: clear `livenessStopping` when terminateChild resolves — the
    // child still running after its SIGKILL is stopped, counted and reported
    // again on the next failed probe, and this fails.
    it("a child still running after its SIGKILL is not counted as a second liveness restart", async () => {
      const h = live();
      h.sup.start();
      await h.sup.poll(); // answered once: it is serving
      const stuck = h.children[0]!;
      stuck.unreaped = true;
      h.answer(false);
      for (const t of [30_000, 60_000, 90_000, 120_000]) {
        h.at(t);
        await h.sup.poll();
      }
      expect(stuck.killed).toEqual(["SIGTERM"]);
      h.clock.fire(h.clock.delays.indexOf(5000)); // the grace window: SIGKILL
      await new Promise((r) => setImmediate(r));
      expect(stuck.killed).toEqual(["SIGTERM", "SIGKILL"]);
      for (const t of [150_000, 180_000, 210_000]) {
        h.at(t);
        await h.sup.poll();
      }
      expect(h.reported).toHaveLength(1);
      expect(h.sup.status().liveness_restarts).toBe(1);
      expect(stuck.killed).toEqual(["SIGTERM", "SIGKILL"]);
      // Its exit walks the ladder, and the replacement is judged afresh.
      stuck.exit(null, "SIGKILL");
      expect(h.clock.fireLast()).toBe(1000);
      expect(h.children).toHaveLength(2);
      h.answer(true);
      h.at(240_000);
      await h.sup.poll();
      h.answer(false);
      for (const t of [270_000, 300_000, 330_000, 360_000]) {
        h.at(t);
        await h.sup.poll();
      }
      expect(h.children[1]!.killed).toEqual(["SIGTERM"]);
      expect(h.sup.status().liveness_restarts).toBe(2);
    });

    it("a probe that answers resets the count", async () => {
      const h = live();
      h.sup.start();
      await h.sup.poll();
      h.answer(false);
      h.at(30_000);
      await h.sup.poll();
      h.at(60_000);
      await h.sup.poll();
      h.answer(true);
      h.at(90_000);
      await h.sup.poll();
      h.answer(false);
      h.at(120_000);
      await h.sup.poll();
      h.at(150_000);
      await h.sup.poll();
      expect(h.children[0]!.killed).toEqual([]);
      expect(h.reported).toEqual([]);
    });

    it("a server still starting is not judged until it answered once or the grace passed", async () => {
      const h = live({ liveness_startup_grace_s: 300 });
      h.answer(false);
      h.sup.start();
      for (let t = 0; t < 300_000; t += 30_000) {
        h.at(t);
        await h.sup.poll();
      }
      expect(h.children[0]!.killed).toEqual([]);
      for (const t of [300_000, 330_000, 360_000, 390_000]) {
        h.at(t);
        await h.sup.poll();
      }
      expect(h.children[0]!.killed).toEqual(["SIGTERM"]);
    });

    it("0 failures switches it off, and a remote endpoint is never restarted", async () => {
      const off = live({ liveness_failures: 0 });
      off.sup.start();
      await off.sup.poll();
      off.answer(false);
      for (let t = 30_000; t <= 600_000; t += 30_000) {
        off.at(t);
        await off.sup.poll();
      }
      expect(off.children[0]!.killed).toEqual([]);

      const remote = live({ endpoint: "remote" });
      remote.sup.start();
      remote.answer(false);
      for (let t = 30_000; t <= 600_000; t += 30_000) {
        remote.at(t);
        await remote.sup.poll();
      }
      expect(remote.children).toHaveLength(0);
      expect(remote.reported).toEqual([]);
    });
  });

  it("caches the last health sample — status() is synchronous and never awaits", async () => {
    const h = harness(
      {},
      {
        fetchFn: async (url) =>
          url.endsWith("/health")
            ? jsonRes(200, { version: "0.4.15" })
            : jsonRes(200, { status: "ready" }),
      },
    );
    h.sup.start();
    await h.sup.poll();
    const s = h.sup.status();
    expect(s).toMatchObject({
      reachable: true,
      ready: true,
      version: "0.4.15",
      version_drift: false,
    });
    expect(s.checked_at).toBeTruthy();
  });

  it("an async onReady that rejects is logged, not an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const on = (e: unknown): void => {
      unhandled.push(e);
    };
    process.on("unhandledRejection", on);
    try {
      const h = harness(
        {},
        {
          fetchFn: async (url) =>
            url.endsWith("/health") ? jsonRes(200, { version: "0.4.15" }) : jsonRes(200, {}),
          onReady: (() => Promise.reject(new Error("async hook blew up"))) as () => void,
        },
      );
      h.sup.start();
      await h.sup.poll();
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
      expect(h.lines.some((l) => l.includes("onReady callback rejected"))).toBe(true);
      expect(h.sup.status().ready).toBe(true);
    } finally {
      process.off("unhandledRejection", on);
    }
  });

  // The daemon materializes the memory root when the server comes up. The
  // hook fires on each not-ready → ready flip and never while the server
  // merely stays ready.
  it("onReady fires once per not-ready → ready flip, and a throwing callback cannot take the loop down", async () => {
    let ready = false;
    let fired = 0;
    const h = harness(
      {},
      {
        fetchFn: async (url) =>
          url.endsWith("/health")
            ? jsonRes(200, { version: "0.4.15" })
            : jsonRes(ready ? 200 : 503, {}),
        onReady: () => {
          fired += 1;
          throw new Error("hook blew up");
        },
      },
    );
    h.sup.start();
    await h.sup.poll();
    expect(fired).toBe(0);
    ready = true;
    await h.sup.poll();
    await h.sup.poll();
    expect(fired).toBe(1);
    expect(h.lines.some((l) => l.includes("onReady callback threw"))).toBe(true);
    expect(h.sup.status().ready).toBe(true);
    // Down and back up (a restart): the root is checked again.
    ready = false;
    await h.sup.poll();
    ready = true;
    await h.sup.poll();
    expect(fired).toBe(2);
  });

  it("counts consecutive polls that reached the server but not its /ready — reset by ready or unreachable", async () => {
    let ready = false;
    let up = true;
    const h = harness(
      {},
      {
        fetchFn: async (url) => {
          if (!up) throw new Error("ECONNREFUSED");
          return url.endsWith("/health")
            ? jsonRes(200, { version: "0.4.15" })
            : jsonRes(ready ? 200 : 503, {});
        },
      },
    );
    h.sup.start();
    await h.sup.poll();
    expect(h.sup.status().not_ready_polls).toBe(1);
    await h.sup.poll();
    expect(h.sup.status().not_ready_polls).toBe(2);
    h.children[0]!.exit(1, null);
    expect(h.sup.status().not_ready_polls).toBe(0);
    h.clock.fireLast();
    await h.sup.poll();
    expect(h.sup.status().not_ready_polls).toBe(1);
    ready = true;
    await h.sup.poll();
    expect(h.sup.status().not_ready_polls).toBe(0);
    ready = false;
    up = false;
    await h.sup.poll();
    expect(h.sup.status().not_ready_polls).toBe(0);
  });

  it("a spawn error stops being last_error once the respawned server answers", async () => {
    let ready = false;
    const h = harness(
      { restart_backoff_ms: [1000] },
      {
        spawnFails: (n) => n === 1,
        fetchFn: async (url) =>
          url.endsWith("/health")
            ? jsonRes(200, { version: "0.4.15" })
            : jsonRes(ready ? 200 : 503, {}),
      },
    );
    h.sup.start();
    h.children[0]!.exit(1, null);
    h.clock.fireLast(); // respawn → spawn 1 fails asynchronously
    h.children[1]!.emit("error", Object.assign(new Error("spawn ov ENOENT"), { code: "ENOENT" }));
    h.children[1]!.emit("close", -2, null);
    expect(h.sup.status().last_error).toContain("ENOENT");
    h.clock.fireLast(); // spawn 2 comes up
    await h.sup.poll();
    // The server answers but /ready fails: THAT is the current error.
    expect(h.sup.status().last_error).not.toContain("ENOENT");
    expect(h.sup.status().last_error).toBeTruthy();
    ready = true;
    await h.sup.poll();
    expect(h.sup.status().last_error).toBeUndefined();
  });

  it("a probe that completes after its child exited is discarded — no ready dead server, no onReady", async () => {
    let fired = 0;
    const h: Harness = harness(
      {},
      {
        fetchFn: async (url) => {
          // The child dies while the probe is in flight.
          if (url.endsWith("/ready")) h.children[0]!.exit(1, null);
          return url.endsWith("/health") ? jsonRes(200, { version: "0.4.15" }) : jsonRes(200, {});
        },
        onReady: () => {
          fired += 1;
        },
      },
    );
    h.sup.start();
    await h.sup.poll();
    expect(fired).toBe(0);
    expect(h.sup.status()).toMatchObject({ running: false, ready: false, reachable: false });
  });

  // MUTATION: drop the no-child return at the top of poll — the backoff poll
  // installs the other listener's ready sample and fires onReady.
  it("during a restart backoff, another listener on the port is not this server: no ready, no onReady", async () => {
    let fired = 0;
    const h = harness(
      { restart_backoff_ms: [1000] },
      {
        fetchFn: async (url) =>
          url.endsWith("/health") ? jsonRes(200, { version: "0.4.15" }) : jsonRes(200, {}),
        onReady: () => {
          fired += 1;
        },
      },
    );
    h.sup.start();
    h.children[0]!.exit(1, null); // crashed; the respawn waits on the ladder
    await h.sup.poll(); // something else answers the port meanwhile
    expect(fired).toBe(0);
    expect(h.sup.status()).toMatchObject({ running: false, reachable: false, ready: false });
    expect(h.sup.status().checked_at).toBeUndefined();
    h.clock.fireLast(); // the respawn
    await h.sup.poll();
    expect(fired).toBe(1);
    expect(h.sup.status()).toMatchObject({ running: true, reachable: true, ready: true });
  });

  it("flags version drift against the triple-mirrored pin", async () => {
    const h = harness(
      {},
      {
        fetchFn: async (url) =>
          url.endsWith("/health") ? jsonRes(200, { version: "0.4.16" }) : jsonRes(200, {}),
      },
    );
    h.sup.start();
    await h.sup.poll();
    expect(h.sup.status()).toMatchObject({
      version: "0.4.16",
      pinned_version: "0.4.15",
      version_drift: true,
    });
  });

  it("a throwing fetch seam degrades to unreachable instead of rejecting", async () => {
    const h = harness(
      {},
      {
        fetchFn: () => {
          throw new Error("boom");
        },
      },
    );
    h.sup.start();
    await expect(h.sup.poll()).resolves.toBeUndefined();
    expect(h.sup.status()).toMatchObject({ reachable: false, ready: false });
  });

  it("reports RSS and CPU for the supervised pid", async () => {
    const clock = new FakeClock();
    let ms = 0;
    const sampler = new ProcSampler({
      readStat: () =>
        `1000 (openviking-server) S ${Array.from({ length: 50 }, (_, i) =>
          i + 3 === 14 ? ms / 10 : i + 3 === 24 ? 100_000 : 0,
        )
          .slice(1)
          .join(" ")}`,
      now: () => ms,
    });
    const sup = new OpenVikingSupervisor({
      cfg: cfg(),
      log: () => {},
      spawn: () => new FakeChild(1000),
      exists: () => true,
      schedule: clock.schedule,
      sampler,
      fetchFn: async () => jsonRes(200, {}),
    });
    sup.start();
    await sup.poll();
    ms = 10_000;
    await sup.poll();
    const s = sup.status();
    expect(s.rss_bytes).toBe(100_000 * 4096);
    expect(typeof s.cpu_pct).toBe("number");
    // Monitoring only: there is no watchdog, so nothing was killed.
    expect(s.running).toBe(true);
  });

  it("the health loop re-arms itself so two probes can never overlap", async () => {
    const h = harness({ health_interval_s: 30 }, { fetchFn: async () => jsonRes(200, {}) });
    h.sup.start();
    expect(h.clock.delays).toContain(30_000);
    const before = h.clock.pending.length;
    h.clock.fire(h.clock.delays.indexOf(30_000));
    await new Promise((r) => setImmediate(r));
    expect(h.clock.pending.length).toBeGreaterThan(before); // re-armed after the poll
  });

  it("stop() SIGTERMs, and escalates to SIGKILL when the server ignores it", async () => {
    const gentle = harness();
    gentle.sup.start();
    await gentle.sup.stop();
    expect(gentle.children[0]!.killed).toEqual(["SIGTERM"]);

    const stuck = harness();
    stuck.sup.start();
    stuck.children[0]!.stubborn = true;
    const stopping = stuck.sup.stop();
    stuck.clock.fire(stuck.clock.delays.indexOf(5000)); // the grace window
    await stopping;
    expect(stuck.children[0]!.killed).toEqual(["SIGTERM", "SIGKILL"]);
  });

  // A second stop() is the stop already in flight, not an early return.
  // MUTATION: `if (this.stopping) return;` back at the top of stop() - this fails.
  it("a second stop() resolves only once the first has finished", async () => {
    const h = harness();
    h.sup.start();
    h.children[0]!.stubborn = true;
    const first = h.sup.stop();
    const second = h.sup.stop();
    let secondDone = false;
    void second.then(() => (secondDone = true));
    await Promise.resolve();
    await Promise.resolve();
    expect(secondDone).toBe(false);
    h.clock.fire(h.clock.delays.indexOf(5000));
    await first;
    await second;
    expect(secondDone).toBe(true);
    expect(h.children[0]!.killed).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("stopping cancels a pending restart — shutdown never resurrects the server", async () => {
    const h = harness();
    h.sup.start();
    h.children[0]!.exit(1, null);
    expect(h.clock.delays).toContain(1000);
    await h.sup.stop();
    expect(h.clock.delays).not.toContain(1000);
    expect(h.spawns).toHaveLength(1);
  });

  it("an exit during shutdown is not treated as a crash", async () => {
    const h = harness();
    h.sup.start();
    await h.sup.stop();
    expect(h.sup.status().restarts).toBe(0);
    expect(h.spawns).toHaveLength(1);
  });
});

// ---- the heartbeat block -------------------------------------------------

describe("status.json openviking block", () => {
  it(
    "reaches the heartbeat, and a throwing status read never breaks it",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const root = mkdtempSync(join(tmpdir(), "qcr-ov-"));
      const store = new StateStore(":memory:");
      try {
        for (const d of ["state", "state/dryrun", "verdict", "inject"])
          mkdirSync(join(root, d), { recursive: true });
        const adapter = {
          searchLabelTriggered: async () => [],
          searchTeamTriggered: async () => [],
          listOpenPrs: async () => [],
          stalenessScan: async () => [],
          listBotReviewComments: async () => [],
        } as unknown as DaemonAdapter;

        const h = harness();
        h.sup.start();
        const daemon = createDaemon({
          cfg: loadConfig(join(process.cwd(), "tests/fixtures/config.toml")),
          root,
          store,
          adapter,
          hooks: stubSessionHooks(root),
          listen: false,
          log: () => {},
          openvikingStatus: () => h.sup.status(),
        });
        await daemon.start();
        const snap = JSON.parse(readFileSync(join(root, "state", "status.json"), "utf8")) as {
          openviking?: { pid?: number };
        };
        expect(snap.openviking).toMatchObject({
          enabled: true,
          running: true,
          pinned_version: "0.4.15",
        });
        await daemon.stop();

        // A supervisor that throws must never cost us the heartbeat: the daemon
        // still writes status.json, just without the block.
        const store2 = new StateStore(":memory:");
        const angry = createDaemon({
          cfg: loadConfig(join(process.cwd(), "tests/fixtures/config.toml")),
          root,
          store: store2,
          adapter,
          hooks: stubSessionHooks(root),
          listen: false,
          log: () => {},
          openvikingStatus: () => {
            throw new Error("memory engine on fire");
          },
        });
        await angry.start();
        const after = JSON.parse(readFileSync(join(root, "state", "status.json"), "utf8")) as {
          heartbeat?: string;
          openviking?: unknown;
        };
        expect(after.heartbeat).toBeTruthy();
        expect(after.openviking).toBeUndefined();
        await angry.stop();
        store2.close();
      } finally {
        store.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("is present when a supervisor is wired and absent when it is not", () => {
    const store = new StateStore(":memory:");
    try {
      const bare = buildStatusSnapshot(store, false);
      expect(bare.openviking).toBeUndefined();

      const h = harness();
      h.sup.start();
      const snap = buildStatusSnapshot(
        store,
        false,
        undefined,
        undefined,
        12,
        undefined,
        h.sup.status(),
      );
      expect(snap.openviking).toMatchObject({
        enabled: true,
        running: true,
        pinned_version: "0.4.15",
        ready: false,
      });
      // Round-trips through JSON — this is what the status collector reads.
      expect(JSON.parse(JSON.stringify(snap)).openviking.pid).toBe(1000);
    } finally {
      store.close();
    }
  });
});

describe("supervised child output and termination edges", () => {
  // MUTATION: drop the "end" handler in foldChildLines — the last line of a
  // dying child (no newline) is lost and this fails. (7527d23eb93d)
  it("says a final line with no newline when the stream ends", () => {
    const child = new FakeChild(1);
    const lines: string[] = [];
    foldChildLines(child, (l) => lines.push(l));
    child.say("stderr", "Traceback: boom");
    expect(lines).toEqual([]);
    (child.stderr as unknown as EventEmitter).emit("end");
    expect(lines).toEqual(["Traceback: boom"]);
  });

  // MUTATION: ignore kill()'s return value in terminateChild — this waits for
  // the grace timer and fails. (ab2704f52275)
  it("resolves at once when SIGTERM could not be sent", async () => {
    const child = new FakeChild(1);
    child.kill = () => false;
    let cancelled = false;
    await terminateChild(child, () => () => {
      cancelled = true;
    });
    expect(cancelled).toBe(true);
  });
});
