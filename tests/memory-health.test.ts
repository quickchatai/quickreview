// Reviewer-memory health: the state machine that makes a memory
// outage reach a person. Fake probes, fake clock, fake wake sink, fake
// incident store; no I/O.
//
// Pinned here:
//   * state is `unknown` before the first probe;
//   * a 401 wakes on the first probe (and from a real request);
//   * a dead transport raises `memory_down` at 10 min;
//   * the two credentials are judged and reported separately;
//   * a drain defers `memory_down`, never an auth failure.
import { describe, expect, it } from "vitest";
import { AnomalyWakePolicy } from "../src/anomalies.js";
import { StateStore } from "../src/state.js";
import { MEMORY_DEFAULTS } from "../src/config.js";
import {
  MEMORY_HEALTH_DEFAULTS,
  MEMORY_WAKE,
  MemoryHealthMonitor,
  disabledMemoryStatus,
  memoryStatusLine,
  pendingMemoryStatus,
  type CredentialName,
  type MemoryIncident,
  type ProbeAnswer,
  type ServingAnswer,
} from "../src/memory/health.js";
import { memoryServing } from "../src/openviking/embedder.js";
import type { LocalEmbedderStatus, OpenVikingStatus } from "../src/openviking/types.js";

const MIN = 60_000;
const T0 = Date.parse("2026-10-06T12:00:00.000Z");

const OK: ProbeAnswer = { result: "ok", status: 200, code: "", ms: 3 };
const AUTH: ProbeAnswer = {
  result: "auth_failed",
  status: 401,
  code: "UNAUTHENTICATED",
  ms: 4,
  detail: "Invalid API Key",
};
const DEAD: ProbeAnswer = {
  result: "unreachable",
  status: 0,
  code: "transport",
  ms: 1,
  detail: "connect ECONNREFUSED 127.0.0.1:1933",
};
const ABSENT: ProbeAnswer = { result: "absent", status: 0, code: "absent", ms: 0 };

function harness(
  opts: {
    daemon?: ProbeAnswer;
    sessions?: ProbeAnswer;
    draining?: boolean;
    stored?: MemoryIncident | null;
    /** The engine's serving answer; absent ⇒ not wired. */
    serving?: ServingAnswer;
  } = {},
) {
  let clock = T0;
  const answers: Record<CredentialName, ProbeAnswer> = {
    daemon: opts.daemon ?? OK,
    sessions: opts.sessions ?? OK,
  };
  const wakes: Array<{ kind: string; detail: string; message: string }> = [];
  const saved: Array<MemoryIncident | null> = [];
  let stored: MemoryIncident | null = opts.stored ?? null;
  let draining = opts.draining ?? false;
  let serving: ServingAnswer | undefined = opts.serving;
  let probes = 0;
  let failSaves = false;
  const monitor = new MemoryHealthMonitor({
    probes: {
      daemon: async () => {
        probes += 1;
        return answers.daemon;
      },
      sessions: async () => answers.sessions,
    },
    wake: (kind, detail, message) => wakes.push({ kind, detail, message }),
    draining: () => draining,
    ...(opts.serving ? { serving: () => serving ?? { ok: null } } : {}),
    now: () => new Date(clock),
    incidents: {
      load: () => stored,
      save: (i) => {
        if (failSaves) throw new Error("disk temporarily unavailable");
        stored = i;
        saved.push(i);
      },
    },
    where: { daemon: "secrets/openviking_reviewer_key", sessions: "ovcli.conf in the pi HOME" },
  });
  return {
    monitor,
    failSaves: (on: boolean) => {
      failSaves = on;
    },
    wakes,
    saved,
    stored: () => stored,
    probes: () => probes,
    set: (name: CredentialName, a: ProbeAnswer) => {
      answers[name] = a;
    },
    at: (ms: number) => {
      clock = T0 + ms;
    },
    drain: (on: boolean) => {
      draining = on;
    },
    serve: (a: ServingAnswer) => {
      serving = a;
    },
    /** Advance to `ms` after boot and probe. */
    probeAt: async (ms: number) => {
      clock = T0 + ms;
      await monitor.probeNow();
    },
  };
}

describe("memory health — before anything is measured", () => {
  it("is `unknown` before the first probe, with nothing claimed", () => {
    const h = harness();
    const s = h.monitor.status();
    expect(s.enabled).toBe(true);
    expect(s.state).toBe("unknown");
    expect(s.last_ok_at).toBeNull();
    expect(s.last_probe_at).toBeNull();
    expect(s.credentials).toEqual({ daemon: null, sessions: null });
    expect(s.incident).toBeNull();
    expect(s.provision).toBeNull();
    expect(h.wakes).toEqual([]);
  });

  it("an unknown block never reads healthy to a person", () => {
    const h = harness();
    expect(memoryStatusLine(h.monitor.status(), new Date(T0))).toMatch(/^memory: UNKNOWN/);
    // An older daemon's snapshot carries no block at all.
    expect(memoryStatusLine(undefined)).toMatch(/NOT REPORTED/);
    expect(memoryStatusLine(disabledMemoryStatus("[openviking] enabled = false"))).toBe(
      "memory: not monitored — [openviking] enabled = false",
    );
    // Before the daemon has built its monitor: unknown, never "off".
    const pending = pendingMemoryStatus(new Date(T0));
    expect(pending).toMatchObject({
      enabled: true,
      state: "unknown",
      credentials: { daemon: null },
    });
    expect(pending).not.toHaveProperty("disabled_reason");
    expect(memoryStatusLine(pending, new Date(T0))).toMatch(/^memory: UNKNOWN/);
  });

  it("start() probes at once and then on the interval", async () => {
    const scheduled: Array<{ fn: () => void; ms: number }> = [];
    let clock = T0;
    let probes = 0;
    const monitor = new MemoryHealthMonitor({
      probes: {
        daemon: async () => {
          probes += 1;
          return OK;
        },
        sessions: async () => OK,
      },
      wake: () => {},
      now: () => new Date(clock),
      schedule: (fn, ms) => {
        scheduled.push({ fn, ms });
        return () => {};
      },
      intervalMs: 120_000,
    });
    monitor.start();
    expect(scheduled.map((s) => s.ms)).toEqual([0]);
    scheduled[0]!.fn();
    await monitor.probeNow(); // joins the in-flight probe
    await new Promise((r) => setImmediate(r));
    expect(probes).toBe(1);
    expect(monitor.status().state).toBe("healthy");
    expect(scheduled.map((s) => s.ms)).toEqual([0, 120_000]);
    clock += 120_000;
    monitor.stop();
  });
});

describe("memory health — authentication failures wake at once", () => {
  it("a 401 on the FIRST probe wakes memory_auth_failed — no boot grace for auth", async () => {
    const h = harness({ daemon: AUTH });
    await h.probeAt(0);
    const s = h.monitor.status();
    expect(s.state).toBe("auth_failed");
    expect(h.wakes.map((w) => w.kind)).toEqual([MEMORY_WAKE.auth]);
    expect(h.wakes[0]!.message).toContain("MEMORY AUTH FAILED");
    expect(h.wakes[0]!.message).toContain(
      "daemon key (secrets/openviking_reviewer_key): auth_failed (401 UNAUTHENTICATED: Invalid API Key)",
    );
    expect(h.wakes[0]!.message).toContain("sessions' ovcli.conf (ovcli.conf in the pi HOME): ok");
    expect(h.wakes[0]!.message).toContain("Rounds are NOT blocked");
    // Reported per credential.
    expect(s.credentials.daemon).toMatchObject({
      result: "auth_failed",
      status: 401,
      source: "probe",
    });
    expect(s.credentials.sessions).toMatchObject({ result: "ok", source: "probe" });
    expect(s.incident).toEqual({ kind: "auth_failed", since: new Date(T0).toISOString() });
    expect(h.saved).toEqual([{ kind: "auth_failed", since: new Date(T0).toISOString() }]);
  });

  it("the sessions' credential is judged on its own: the daemon key fine, ovcli.conf refused", async () => {
    const h = harness({ sessions: AUTH });
    await h.probeAt(0);
    expect(h.monitor.status().state).toBe("auth_failed");
    expect(h.wakes[0]!.detail).toContain("sessions auth_failed");
    expect(h.wakes[0]!.detail).not.toContain("daemon auth_failed");
  });

  it("a missing key is an authentication failure, never quiet", async () => {
    const h = harness({ daemon: { result: "no_key", status: 0, code: "no_key", ms: 0 } });
    await h.probeAt(0);
    expect(h.monitor.status().state).toBe("auth_failed");
    expect(h.wakes.map((w) => w.kind)).toEqual([MEMORY_WAKE.auth]);
  });

  it("an absent ovcli.conf (no session born yet) is not a failure", async () => {
    const h = harness({ sessions: ABSENT });
    await h.probeAt(0);
    expect(h.monitor.status().state).toBe("healthy");
    expect(h.monitor.status().credentials.sessions).toMatchObject({ result: "absent" });
  });

  it("a 401 from one of the daemon's OWN requests wakes before any probe", () => {
    const h = harness();
    h.monitor.recordRequest({
      op: "search",
      outcome: "auth",
      status: 401,
      code: "UNAUTHENTICATED",
      ms: 12,
      message: "Invalid API Key",
    });
    expect(h.monitor.status().state).toBe("auth_failed");
    expect(h.monitor.status().credentials.daemon).toMatchObject({
      result: "auth_failed",
      source: "request",
    });
    expect(h.wakes.map((w) => w.kind)).toEqual([MEMORY_WAKE.auth]);
  });

  it("re-wakes on each transition and every 6 h while it lasts — not on every probe", async () => {
    const h = harness({ daemon: AUTH });
    await h.probeAt(0);
    for (let m = 2; m < 6 * 60; m += 2) await h.probeAt(m * MIN);
    expect(h.wakes).toHaveLength(1);
    await h.probeAt(6 * 60 * MIN);
    expect(h.wakes).toHaveLength(2);
    // A transition INSIDE auth_failed — the failing set changes — wakes too.
    h.set("sessions", AUTH);
    await h.probeAt(6 * 60 * MIN + 2 * MIN);
    expect(h.wakes).toHaveLength(3);
    expect(h.wakes[2]!.detail).toContain("sessions");
    // Recovery, then a NEW failure: a new transition, a new wake.
    h.set("daemon", OK);
    h.set("sessions", OK);
    await h.probeAt(6 * 60 * MIN + 4 * MIN);
    expect(h.monitor.status().state).toBe("healthy");
    h.set("daemon", AUTH);
    await h.probeAt(6 * 60 * MIN + 6 * MIN);
    expect(h.wakes).toHaveLength(4);
  });

  it("a drain NEVER suppresses an auth failure", async () => {
    const h = harness({ daemon: AUTH, draining: true });
    await h.probeAt(0);
    expect(h.wakes.map((w) => w.kind)).toEqual([MEMORY_WAKE.auth]);
  });

  it("a successful request proves the daemon key again", async () => {
    const h = harness({ daemon: AUTH });
    await h.probeAt(0);
    h.at(MIN);
    h.monitor.recordRequest({ op: "read", outcome: "ok", status: 200, code: "", ms: 5 });
    expect(h.monitor.status().state).toBe("healthy");
    expect(h.monitor.status().incident).toBeNull();
    expect(h.stored()).toBeNull();
  });
});

describe("memory health — a dead transport", () => {
  it("is unknown inside the boot grace, degraded after it, and raises memory_down at 10 min", async () => {
    const h = harness({ daemon: DEAD, sessions: DEAD });
    await h.probeAt(0);
    expect(h.monitor.status().state).toBe("unknown");
    await h.probeAt(2 * MIN);
    await h.probeAt(4 * MIN);
    expect(h.monitor.status().state).toBe("unknown");
    await h.probeAt(6 * MIN);
    expect(h.monitor.status().state).toBe("degraded");
    await h.probeAt(8 * MIN);
    expect(h.wakes).toEqual([]);
    await h.probeAt(10 * MIN);
    const s = h.monitor.status();
    expect(s.state).toBe("down");
    expect(h.wakes.map((w) => w.kind)).toEqual([MEMORY_WAKE.down]);
    expect(h.wakes[0]!.message).toContain("MEMORY DOWN");
    expect(h.wakes[0]!.message).toContain("none since the daemon booted");
    expect(h.wakes[0]!.message).toContain("ECONNREFUSED");
    expect(s.incident).toEqual({ kind: "down", since: new Date(T0 + 10 * MIN).toISOString() });
    expect(s.last_error).toMatchObject({ op: expect.stringMatching(/^probe:/), code: "transport" });
    // Not again on the next probe…
    await h.probeAt(12 * MIN);
    expect(h.wakes).toHaveLength(1);
    // …but again 6 h later.
    await h.probeAt(10 * MIN + 6 * 60 * MIN);
    expect(h.wakes).toHaveLength(2);
  });

  it("counts from the last authenticated answer once there was one", async () => {
    const h = harness();
    await h.probeAt(0);
    expect(h.monitor.status().state).toBe("healthy");
    h.set("daemon", DEAD);
    await h.probeAt(2 * MIN);
    expect(h.monitor.status().state).toBe("degraded");
    await h.probeAt(8 * MIN);
    expect(h.monitor.status().state).toBe("degraded");
    // Ten minutes since the last authenticated answer (at 0), not since boot.
    await h.probeAt(10 * MIN);
    expect(h.monitor.status().state).toBe("down");
    expect(h.wakes.map((w) => w.kind)).toEqual([MEMORY_WAKE.down]);
  });

  it("a drain DEFERS memory_down until it lifts", async () => {
    const h = harness({ daemon: DEAD, draining: true });
    await h.probeAt(0);
    await h.probeAt(10 * MIN);
    await h.probeAt(12 * MIN);
    expect(h.monitor.status().state).toBe("down");
    expect(h.wakes).toEqual([]);
    h.drain(false);
    await h.probeAt(14 * MIN);
    expect(h.wakes.map((w) => w.kind)).toEqual([MEMORY_WAKE.down]);
  });
});

describe("memory health — incidents survive a restart, recovery closes them", () => {
  it("a restart inside an incident keeps its START (one tracker ticket per incident)", async () => {
    const stored = { kind: "auth_failed" as const, since: "2026-10-06T09:00:00.000Z" };
    const h = harness({ daemon: AUTH, stored });
    // Before any measurement the persisted incident is still shown.
    expect(h.monitor.status().incident).toEqual(stored);
    await h.probeAt(0);
    expect(h.monitor.status().incident).toEqual(stored);
    expect(h.stored()).toEqual(stored);
  });

  it("a restart that finds memory healthy closes the persisted incident", async () => {
    const h = harness({ stored: { kind: "down", since: "2026-10-06T09:00:00.000Z" } });
    await h.probeAt(0);
    expect(h.monitor.status().incident).toBeNull();
    expect(h.saved).toEqual([null]);
  });

  it("a restart inside a DOWN outage keeps its start through the boot grace and the degraded window", async () => {
    // The usual outage — the server down or unreachable — across a daemon
    // restart (a deploy sync, a crash loop). `degraded` at 6–8 min carries NO
    // authenticated answer, so it decides nothing: the incident is the same
    // one at 10 min, never a new start (a new start = a second ticket, and a
    // daemon restarted often enough would never reach the ticket age at all).
    const stored = { kind: "down" as const, since: "2026-10-06T09:00:00.000Z" };
    const h = harness({ daemon: DEAD, sessions: DEAD, stored });
    for (const m of [0, 2, 4, 6, 8, 10, 12]) {
      await h.probeAt(m * MIN);
      expect(h.monitor.status().incident).toEqual(stored);
    }
    expect(h.monitor.status().state).toBe("down");
    expect(h.saved).not.toContain(null);
    expect(h.stored()).toEqual(stored);
  });

  it("a restart inside an AUTH outage whose first answer is late keeps its start too", async () => {
    // The server warms past the boot grace (a boot re-embed), then refuses.
    const stored = { kind: "auth_failed" as const, since: "2026-10-06T09:00:00.000Z" };
    const h = harness({ daemon: DEAD, sessions: DEAD, stored });
    for (const m of [0, 2, 4, 6]) await h.probeAt(m * MIN);
    expect(h.monitor.status().state).toBe("degraded");
    expect(h.monitor.status().incident).toEqual(stored);
    h.set("daemon", AUTH);
    await h.probeAt(7 * MIN);
    expect(h.monitor.status().state).toBe("auth_failed");
    expect(h.monitor.status().incident).toEqual(stored);
    expect(h.saved).not.toContain(null);
  });

  it("a daemon answer does not close an incident while the sessions' probe still fails", async () => {
    const h = harness({ sessions: AUTH });
    await h.probeAt(0);
    const open = h.monitor.status().incident;
    expect(open).toEqual({ kind: "auth_failed", since: new Date(T0).toISOString() });
    h.set("sessions", DEAD);
    await h.probeAt(2 * MIN);
    expect(h.monitor.currentState()).toBe("degraded");
    expect(h.monitor.status().incident).toEqual(open);
    h.set("sessions", OK);
    await h.probeAt(4 * MIN);
    expect(h.monitor.status().incident).toBeNull();
  });

  it("degraded closes an incident only once memory has ANSWERED since it began", async () => {
    // Live: down at 10 min, then one good probe — but the request window is
    // full of failures, so the state is `degraded`. An authenticated answer
    // since the incident began IS a measured recovery: the outage is over.
    const h = harness({ daemon: DEAD });
    await h.probeAt(0);
    await h.probeAt(10 * MIN);
    expect(h.monitor.status().incident).not.toBeNull();
    for (let i = 0; i < 4; i++)
      h.monitor.recordRequest({
        op: "read",
        outcome: "failed",
        status: 0,
        code: "transport",
        ms: 1,
      });
    h.set("daemon", OK);
    await h.probeAt(11 * MIN);
    expect(h.monitor.status().state).toBe("degraded");
    expect(h.monitor.status().incident).toBeNull();
    expect(h.saved.at(-1)).toBeNull();
  });

  it("an incident whose kind changes keeps its start", async () => {
    const h = harness({ daemon: DEAD });
    await h.probeAt(0);
    await h.probeAt(10 * MIN);
    const since = h.monitor.status().incident!.since;
    h.set("daemon", AUTH);
    await h.probeAt(12 * MIN);
    expect(h.monitor.status().incident).toEqual({ kind: "auth_failed", since });
  });
});

describe("memory health — the daemon's own requests and round seeds", () => {
  it("counts requests per operation, and gaps per op:code", async () => {
    const h = harness();
    await h.probeAt(0);
    h.monitor.recordRequest({ op: "read", outcome: "ok", status: 200, code: "", ms: 3 });
    h.monitor.recordRequest({ op: "read", outcome: "failed", status: 0, code: "transport", ms: 3 });
    h.monitor.recordRequest({
      op: "batch_write",
      outcome: "conflict",
      status: 409,
      code: "CONFLICT",
      ms: 3,
    });
    h.monitor.recordRoundSeed({ degraded: true, reasons: ["head: timeout"] });
    expect(h.monitor.recordGap({ op: "read", code: "transport" })).toBe(1);
    expect(h.monitor.recordGap({ op: "read", code: "transport" })).toBe(2);
    const s = h.monitor.status();
    expect(s.requests["read"]).toEqual({
      total: 2,
      ok: 1,
      absent: 0,
      conflict: 0,
      auth_failed: 0,
      failed: 1,
    });
    expect(s.requests["batch_write"]).toEqual({
      total: 1,
      ok: 0,
      absent: 0,
      conflict: 1,
      auth_failed: 0,
      failed: 0,
    });
    expect(s.requests["round_seed"]).toMatchObject({ total: 1, failed: 1 });
    expect(s.requests["probe"]).toMatchObject({ total: 2, ok: 2 });
    expect(s.gaps).toEqual({ "read:transport": 2 });
    expect(s.last_error).toMatchObject({ op: "round_seed", message: "head: timeout" });
  });

  it("the degraded window needs ≥3 failures AND at least half — both boundaries", async () => {
    const fail = { op: "read", outcome: "failed" as const, status: 503, code: "http_503", ms: 1 };
    const ok = { op: "read", outcome: "ok" as const, status: 200, code: "", ms: 1 };
    // Two failures and nothing else: under the minimum of three.
    const two = harness();
    await two.probeAt(0);
    two.monitor.recordRoundSeed({ degraded: true });
    two.monitor.recordRoundSeed({ degraded: true });
    expect(two.monitor.status().state).toBe("healthy");
    // Three failures among four successes: fewer than half.
    const h = harness();
    await h.probeAt(0);
    for (let i = 0; i < 4; i++) h.monitor.recordRequest(ok);
    for (let i = 0; i < 3; i++) h.monitor.recordRequest(fail);
    expect(h.monitor.status().state).toBe("healthy");
    // One more failure: 4 of 8 — at least half, and at least three.
    h.monitor.recordRequest(fail);
    expect(h.monitor.status().state).toBe("degraded");
    expect(h.wakes).toEqual([]);
  });

  it("a NOT_FOUND answer is an authenticated answer — never a failure, never last_error", async () => {
    const h = harness();
    await h.probeAt(0);
    const before = h.monitor.status().last_error;
    for (let i = 0; i < 5; i++)
      h.monitor.recordRequest({
        op: "session_delete",
        outcome: "absent",
        status: 404,
        code: "NOT_FOUND",
        ms: 2,
        message: "no such session",
      });
    const s = h.monitor.status();
    expect(s.state).toBe("healthy");
    expect(s.last_error).toEqual(before);
    expect(s.requests["session_delete"]).toEqual({
      total: 5,
      ok: 0,
      absent: 5,
      conflict: 0,
      auth_failed: 0,
      failed: 0,
    });
  });

  it("a NOT_FOUND proves the daemon key like a success does", async () => {
    const h = harness({ daemon: AUTH });
    await h.probeAt(0);
    h.at(MIN);
    h.monitor.recordRequest({ op: "ls", outcome: "absent", status: 404, code: "NOT_FOUND", ms: 2 });
    expect(h.monitor.status().state).toBe("healthy");
    expect(h.monitor.status().last_ok_at).toBe(new Date(T0 + MIN).toISOString());
  });

  it("too many recent failures read DEGRADED even with a good probe — and recover", async () => {
    const h = harness();
    await h.probeAt(0);
    for (let i = 0; i < 3; i++) h.monitor.recordRoundSeed({ degraded: true });
    expect(h.monitor.status().state).toBe("degraded");
    expect(h.wakes).toEqual([]); // degraded is visible, not woken
    // The failures age out of the window.
    await h.probeAt(11 * MIN);
    expect(h.monitor.status().state).toBe("healthy");
  });

  it("a 409 precondition refusal is an answer, not a failure", async () => {
    const h = harness();
    await h.probeAt(0);
    for (let i = 0; i < 5; i++)
      h.monitor.recordRequest({
        op: "batch_write",
        outcome: "conflict",
        status: 409,
        code: "CONFLICT",
        ms: 1,
      });
    expect(h.monitor.status().state).toBe("healthy");
  });

  it("a throwing wake sink or probe never escapes", async () => {
    const monitor = new MemoryHealthMonitor({
      probes: {
        daemon: () => Promise.reject(new Error("boom")),
        sessions: async () => OK,
      },
      wake: () => {
        throw new Error("sink down");
      },
      now: () => new Date(T0 + 10 * MIN),
    });
    await expect(monitor.probeNow()).resolves.toBeUndefined();
    expect(monitor.status().credentials.daemon).toMatchObject({
      result: "unreachable",
      detail: "boom",
    });
  });

  it("the provision summary rides the block", () => {
    const h = harness();
    h.monitor.setProvision({ state: "failed", errors: ["no root key"] });
    expect(h.monitor.status().provision).toEqual({ state: "failed", errors: ["no root key"] });
  });
});

// The fs/ls probe needs no embedding, so it keeps answering while a dead local
// embedder fails every search. What the engine's own supervision says about
// SERVING reaches a person the same way.
describe("memory health — memory that answers but cannot search", () => {
  const EMBEDDER_GONE: ServingAnswer = {
    ok: false,
    reason:
      "the local embedder is unavailable — model file not found: /opt/openviking/models/bge-small-en-v1.5-f16.gguf",
  };

  it("fs/ls answers while the embedder is unavailable: degraded at once, DOWN and memory_down at 10 min, naming the embedder", async () => {
    const h = harness({ serving: EMBEDDER_GONE });
    await h.probeAt(0);
    expect(h.monitor.status().credentials.daemon?.result).toBe("ok");
    expect(h.monitor.currentState()).toBe("degraded");
    expect(h.monitor.status().serving).toEqual({
      ok: false,
      since: new Date(T0).toISOString(),
      reason: EMBEDDER_GONE.reason,
    });
    expect(h.monitor.status().down_cause).toBeUndefined();
    await h.probeAt(9 * MIN);
    expect(h.monitor.currentState()).toBe("degraded");
    expect(h.wakes).toEqual([]);

    await h.probeAt(10 * MIN);
    expect(h.monitor.currentState()).toBe("down");
    expect(h.monitor.status().down_cause).toBe("not_serving");
    expect(h.wakes.map((w) => w.kind)).toEqual([MEMORY_WAKE.down]);
    expect(h.wakes[0]!.detail).toMatch(/answers but has not served search for 10m/);
    expect(h.wakes[0]!.detail).toContain("the local embedder is unavailable");
    expect(h.wakes[0]!.message).toContain("`embedder` block");
    expect(h.stored()).toEqual({ kind: "down", since: new Date(T0 + 10 * MIN).toISOString() });
    // A person reads the cause, not "no authenticated answer".
    const line = memoryStatusLine(h.monitor.status(), new Date(T0 + 10 * MIN));
    expect(line).toMatch(/^memory: DOWN for 0s — answers, but has not served search since /);
    expect(line).toContain("the local embedder is unavailable");
    expect(line).not.toContain("no authenticated answer");
  });

  it("a supervised embedder that stops answering for 10 min of fake clock reads DOWN; serving again recovers and closes the incident", async () => {
    const h = harness({ serving: { ok: true } });
    await h.probeAt(0);
    expect(h.monitor.currentState()).toBe("healthy");
    h.serve({
      ok: false,
      reason:
        "the local embedder on 127.0.0.1:1934 is not running (last exit code=3), 4 restart(s)",
    });
    await h.probeAt(2 * MIN);
    expect(h.monitor.currentState()).toBe("degraded");
    await h.probeAt(11 * MIN);
    expect(h.monitor.currentState()).toBe("degraded");
    await h.probeAt(12 * MIN);
    expect(h.monitor.currentState()).toBe("down");
    expect(h.wakes.map((w) => w.kind)).toEqual([MEMORY_WAKE.down]);
    expect(h.stored()?.kind).toBe("down");

    h.serve({ ok: true });
    await h.probeAt(14 * MIN);
    expect(h.monitor.currentState()).toBe("healthy");
    expect(h.monitor.status().serving).toEqual({ ok: true, since: null });
    expect(h.stored()).toBeNull();
  });

  it("an UNKNOWN serving read (the server not answering) neither starts nor ends a not-serving run", async () => {
    const h = harness({ serving: { ok: null } });
    await h.probeAt(0);
    expect(h.monitor.currentState()).toBe("healthy");
    expect(h.monitor.status().serving).toEqual({ ok: null, since: null });
    h.serve(EMBEDDER_GONE);
    await h.probeAt(MIN);
    h.serve({ ok: null });
    await h.probeAt(3 * MIN);
    // The run stands: nothing measured that it ended.
    expect(h.monitor.currentState()).toBe("degraded");
    expect(h.monitor.status().serving).toEqual({
      ok: null,
      since: new Date(T0 + MIN).toISOString(),
      reason: EMBEDDER_GONE.reason,
    });
    await h.probeAt(11 * MIN);
    expect(h.monitor.currentState()).toBe("down");
  });

  it("no authenticated answer outranks not serving: the cause reads `unanswered`", async () => {
    const h = harness({ serving: EMBEDDER_GONE });
    await h.probeAt(0);
    h.set("daemon", DEAD);
    await h.probeAt(10 * MIN);
    expect(h.monitor.currentState()).toBe("down");
    expect(h.monitor.status().down_cause).toBe("unanswered");
    expect(h.wakes[0]!.detail).toMatch(/^no authenticated answer/);
  });

  it("a drain defers the not-serving memory_down too, and it fires once the drain lifts", async () => {
    const h = harness({ serving: EMBEDDER_GONE, draining: true });
    await h.probeAt(0);
    await h.probeAt(10 * MIN);
    expect(h.monitor.currentState()).toBe("down");
    expect(h.wakes).toEqual([]);
    h.drain(false);
    await h.probeAt(12 * MIN);
    expect(h.wakes.map((w) => w.kind)).toEqual([MEMORY_WAKE.down]);
  });

  it("a hosted opt-in (embedder off, server ready) changes nothing", async () => {
    const off: LocalEmbedderStatus = {
      state: "off",
      reason: "config.toml embeds through the hosted 'openai' provider",
      model: "bge-small-en-v1.5-f16",
      port: 1934,
      threads: 1,
      running: false,
      ready: false,
      restarts: 0,
    };
    const server: OpenVikingStatus = {
      enabled: true,
      running: true,
      reachable: true,
      ready: true,
      pinned_version: "0.4.15",
      restarts: 0,
    };
    const answer = memoryServing("openai", server, off);
    expect(answer).toEqual({ ok: true });
    const h = harness({ serving: answer });
    await h.probeAt(0);
    await h.probeAt(30 * MIN);
    expect(h.monitor.currentState()).toBe("healthy");
    expect(h.wakes).toEqual([]);
  });

  it("a daemon that does not wire the read says serving: null — never a guess", async () => {
    const h = harness();
    await h.probeAt(0);
    expect(h.monitor.status().serving).toBeNull();
    expect(h.monitor.currentState()).toBe("healthy");
  });

  it("a throwing serving read is UNKNOWN, never a crash", async () => {
    const m = new MemoryHealthMonitor({
      probes: { daemon: async () => OK, sessions: async () => OK },
      wake: () => {},
      serving: () => {
        throw new Error("boom");
      },
      now: () => new Date(T0),
    });
    await m.probeNow();
    expect(m.currentState()).toBe("healthy");
    expect(m.status().serving).toEqual({ ok: null, since: null });
  });
});

describe("memoryStatusLine — what `qcr status` prints", () => {
  it("names the state, the incident and each credential", async () => {
    const h = harness({ daemon: AUTH });
    await h.probeAt(0);
    const line = memoryStatusLine(h.monitor.status(), new Date(T0 + 125 * MIN));
    expect(line).toMatch(/^memory: AUTH FAILED for 2h05m/);
    expect(line).toContain("incident since 2026-10-06T12:00:00.000Z");
    expect(line).toContain("daemon key auth_failed (401 UNAUTHENTICATED: Invalid API Key)");
    expect(line).toContain("sessions' ovcli.conf ok");
  });

  it("healthy says when it last answered", async () => {
    const h = harness();
    await h.probeAt(0);
    expect(memoryStatusLine(h.monitor.status())).toMatch(
      /^memory: healthy \(last ok 2026-10-06T12:00:00.000Z\)/,
    );
  });
});

// The wake path as wire.ts builds it: monitor → store.logAnomaly → the real
// AnomalyWakePolicy, whose generic dedup holds an identical kind+pr for 10
// minutes. A memory wake is a TRANSITION the monitor already rate-limits, so a
// different transition inside those 10 minutes must still reach the overseer.
describe("memory wakes through the REAL anomaly wake policy", () => {
  function wired(daemon: ProbeAnswer, sessions: ProbeAnswer) {
    let clock = T0;
    const answers: Record<CredentialName, ProbeAnswer> = { daemon, sessions };
    const injected: string[] = [];
    const store = new StateStore(":memory:");
    const policy = new AnomalyWakePolicy({
      writeInbox: async (m) => {
        injected.push(m);
      },
      now: () => new Date(clock),
    });
    store.setAnomalySink((sig) => policy.onAnomaly(sig));
    const monitor = new MemoryHealthMonitor({
      probes: { daemon: async () => answers.daemon, sessions: async () => answers.sessions },
      wake: (kind, detail, message) => store.logAnomaly(kind, null, null, detail, message),
      now: () => new Date(clock),
    });
    return {
      injected,
      store,
      set: (name: CredentialName, a: ProbeAnswer) => {
        answers[name] = a;
      },
      probeAt: async (ms: number) => {
        clock = T0 + ms;
        await monitor.probeNow();
      },
    };
  }

  it("the daemon key failing, then the sessions' too, 2 minutes later: TWO wakes", async () => {
    const w = wired(AUTH, OK);
    await w.probeAt(0);
    expect(w.injected).toHaveLength(1);
    expect(w.injected[0]).toContain("daemon key");
    // The key-change watcher rewrote ovcli.conf with the same bad key.
    w.set("sessions", AUTH);
    await w.probeAt(2 * MIN);
    expect(w.injected).toHaveLength(2);
    expect(w.injected[1]).toMatch(/sessions' ovcli\.conf[^\n]*auth_failed/);
  });

  it("an identical repeat inside the window (a flapping credential) is still held back", async () => {
    const w = wired(AUTH, OK);
    await w.probeAt(0);
    w.set("daemon", OK);
    await w.probeAt(2 * MIN);
    w.set("daemon", AUTH);
    await w.probeAt(4 * MIN);
    // The monitor raised both transitions (two rows) …
    expect(w.store.anomalies().filter((a) => a.kind === MEMORY_WAKE.auth)).toHaveLength(2);
    // … and the overseer, already told this exact thing 4 minutes ago, once.
    expect(w.injected).toHaveLength(1);
  });
});

describe("memory health — scope, retries and the sessions credential", () => {
  it("a restart inside a not-serving outage keeps the incident open", async () => {
    // The not-serving clock restarts with the daemon, so the outage reads
    // `degraded` for a while — that is not a measured recovery.
    const since = "2026-10-06T11:00:00.000Z";
    const h = harness({
      stored: { kind: "down", since },
      serving: { ok: false, reason: "the local embedder is not running" },
    });
    await h.probeAt(0);
    expect(h.monitor.currentState()).toBe("degraded");
    expect(h.stored()).toEqual({ kind: "down", since });
    expect(h.saved).not.toContain(null);
    await h.probeAt(10 * MIN);
    expect(h.monitor.currentState()).toBe("down");
    expect(h.monitor.status().incident).toEqual({ kind: "down", since });
  });

  it("a restart keeps a persisted down incident open until search is measured serving again", async () => {
    // The persisted incident may have been a search outage, and the
    // not-serving clock restarted with the daemon: an authenticated probe
    // proves the key, not search, while readiness is still unmeasured.
    const since = "2026-10-06T11:00:00.000Z";
    const h = harness({ stored: { kind: "down", since }, serving: { ok: null } });
    await h.probeAt(0);
    expect(h.monitor.currentState()).toBe("healthy");
    expect(h.monitor.status().incident).toEqual({ kind: "down", since });
    expect(h.saved).not.toContain(null);
    h.serve({ ok: true });
    await h.probeAt(2 * MIN);
    expect(h.monitor.status().incident).toBeNull();
    expect(h.saved).toEqual([null]);
  });

  it("a daemon-key probe answer never overwrites a newer request's verdict while the sessions probe is out", async () => {
    let answerSessions!: (a: ProbeAnswer) => void;
    const m = new MemoryHealthMonitor({
      probes: {
        daemon: async () => OK,
        sessions: () =>
          new Promise<ProbeAnswer>((resolve) => {
            answerSessions = resolve;
          }),
      },
      wake: () => {},
      now: () => new Date(T0),
    });
    const probing = m.probeNow();
    // The daemon key's probe has answered; the sessions' probe is still out.
    await new Promise((r) => setImmediate(r));
    m.recordRequest({
      op: "read",
      outcome: "auth",
      status: 401,
      code: "UNAUTHENTICATED",
      ms: 2,
      message: "Invalid API Key",
    });
    answerSessions(OK);
    await probing;
    expect(m.status().credentials.daemon).toMatchObject({
      result: "auth_failed",
      source: "request",
    });
    expect(m.currentState()).toBe("auth_failed");
  });

  it("a wake states the tracker ticket as conditional on a wayfinder tracker", async () => {
    // The TUI files the ticket only into a wayfinder `[sink]`; with any other
    // sink it files nothing, so the wake must not promise one.
    const h = harness({ daemon: AUTH });
    await h.probeAt(0);
    const msg = h.wakes.find((w) => w.kind === MEMORY_WAKE.auth)!.message;
    expect(msg).toContain(
      'where the TUI has a wayfinder issue tracker (`[sink] kind = "wayfinder"`), it also files a tracker ticket',
    );
    expect(msg).not.toMatch(/, and the TUI files a tracker ticket/);
  });

  it("an auth wake names what the refused credential costs", async () => {
    const sessionsOnly = harness({ sessions: AUTH });
    await sessionsOnly.probeAt(0);
    const msg = sessionsOnly.wakes.find((w) => w.kind === MEMORY_WAKE.auth)!.message;
    expect(msg).toMatch(/sessions' ovcli\.conf refused, no session recalls/);
    expect(msg).not.toMatch(/memory-less/);

    const daemonOnly = harness({ daemon: AUTH });
    await daemonOnly.probeAt(0);
    const msg2 = daemonOnly.wakes.find((w) => w.kind === MEMORY_WAKE.auth)!.message;
    expect(msg2).toMatch(/daemon key refused, rounds get no pinned head .*memory-less/);
    expect(msg2).not.toMatch(/no session recalls/);
  });

  it("the wake's repeat interval is the one in force", async () => {
    const h = harness({ daemon: AUTH });
    await h.probeAt(0);
    expect(h.wakes[0]!.message).toContain("Re-raised every 6h00m while it lasts.");
    const wakes: Array<{ kind: string; message: string }> = [];
    const custom = new MemoryHealthMonitor({
      probes: { daemon: async () => AUTH, sessions: async () => OK },
      wake: (kind, _detail, message) => wakes.push({ kind, message }),
      now: () => new Date(T0),
      rewakeMs: 90 * MIN,
    });
    await custom.probeNow();
    expect(wakes[0]!.message).toContain("Re-raised every 1h30m while it lasts.");
  });

  it("a wake the sink failed to take stays due", async () => {
    let fail = true;
    const wakes: string[] = [];
    let clock = T0;
    const m = new MemoryHealthMonitor({
      probes: { daemon: async () => AUTH, sessions: async () => OK },
      wake: (kind) => {
        if (fail) throw new Error("database is locked");
        wakes.push(kind);
      },
      now: () => new Date(clock),
    });
    await m.probeNow();
    expect(wakes).toEqual([]);
    fail = false;
    clock = T0 + 2 * MIN;
    await m.probeNow();
    expect(wakes).toEqual([MEMORY_WAKE.auth]);
  });

  it("a 409 conflict is an authenticated answer: it restores a refused daemon credential", async () => {
    const h = harness({ daemon: AUTH });
    await h.probeAt(0);
    expect(h.monitor.currentState()).toBe("auth_failed");
    h.at(MIN);
    h.monitor.recordRequest({
      op: "content/batch-write",
      outcome: "conflict",
      status: 409,
      code: "path_busy",
      ms: 5,
    });
    expect(h.monitor.status().credentials.daemon?.result).toBe("ok");
    expect(h.monitor.currentState()).toBe("healthy");
  });

  it("a failing sessions probe degrades memory as a failing daemon probe does", async () => {
    const h = harness({ sessions: DEAD });
    await h.probeAt(0);
    expect(h.monitor.currentState()).toBe("degraded");
    h.set("sessions", OK);
    await h.probeAt(2 * MIN);
    expect(h.monitor.currentState()).toBe("healthy");
  });
});

describe("memory health — the module's defaults are the config's", () => {
  it("probe interval, down-after, boot grace and re-wake agree with MEMORY_DEFAULTS", () => {
    expect(MEMORY_HEALTH_DEFAULTS.intervalMs).toBe(MEMORY_DEFAULTS.probe_interval_s * 1000);
    expect(MEMORY_HEALTH_DEFAULTS.downAfterMs).toBe(MEMORY_DEFAULTS.down_after_min * MIN);
    expect(MEMORY_HEALTH_DEFAULTS.bootGraceMs).toBe(MEMORY_DEFAULTS.boot_grace_min * MIN);
    expect(MEMORY_HEALTH_DEFAULTS.rewakeMs).toBe(MEMORY_DEFAULTS.rewake_h * 60 * MIN);
  });
});

it("retries failed incident persistence for both outage and recovery", async () => {
  const h = harness({ daemon: AUTH });
  h.failSaves(true);
  await h.probeAt(0);
  const incident = h.monitor.status().incident;
  expect(incident).not.toBeNull();
  expect(h.saved).toEqual([]);
  h.failSaves(false);
  await h.probeAt(1000);
  expect(h.saved).toEqual([incident]);
  h.failSaves(true);
  h.set("daemon", OK);
  await h.probeAt(2000);
  expect(h.monitor.status().incident).toBeNull();
  h.failSaves(false);
  await h.probeAt(3000);
  expect(h.saved).toEqual([incident, null]);
});
