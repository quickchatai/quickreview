// The layered verification: container state, health endpoint, and
// GitHub's own record that a webhook ping reached the daemon.
//
// The two properties worth pinning are the layering itself (a red layer stops
// the step, so the later layers cannot report noise about a system that is not
// there) and that every red check names its own fix.
//
// Everything faked: a routed fake fetch for the health endpoint and GitHub, a
// fake ProcessRunner for `docker compose ps`, an instant sleep so no test waits
// on wall-clock time.
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  OnboardingEngine,
  type OnboardAdapters,
  type ProcessResult,
} from "../src/onboard/engine.js";
import { healthUrl, restartDaemon, type StreamRunner } from "../src/onboard/steps/compose.js";
import { SECRET_FILES } from "../src/onboard/steps/githubapp.js";
import { CHOICE_KEYS } from "../src/onboard/choices.js";
import { INGRESS_CHOICE_KEY, readEnvKey, setTomlKey } from "../src/onboard/steps/ingress.js";
import {
  VERIFY_STACK_STEP_ID,
  deliverySucceeded,
  parseDeliveries,
  verifyStackStep,
} from "../src/onboard/steps/verifyup.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const exampleConfig = readFileSync(join(repoRoot, "config.example.toml"), "utf8");
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const API = "https://api.test";
/** A status.json the board reads: its time and its PR list. */
const STATUS_JSON = JSON.stringify({ written_at: "2026-08-30T12:00:00Z", prs: [] });

let root: string;
let secretsDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "qcr-verify-"));
  secretsDir = join(root, "secrets");
  mkdirSync(secretsDir, { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(
    join(root, "config.toml"),
    setTomlKey(exampleConfig, "github", "secrets_dir", secretsDir)!,
  );
  writeFileSync(join(secretsDir, SECRET_FILES.appId), "4242\n");
  writeFileSync(join(secretsDir, SECRET_FILES.pem), PEM);
  writeFileSync(join(secretsDir, SECRET_FILES.webhookSecret), "s".repeat(40));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function seedChoices(choices: Record<string, unknown>): void {
  mkdirSync(join(root, "state", "onboarding"), { recursive: true });
  writeFileSync(
    join(root, "state", "onboarding", "checklist.json"),
    JSON.stringify({
      version: 1,
      created_at: "2026-08-30T10:00:00Z",
      updated_at: "2026-08-30T10:00:00Z",
      completed_at: null,
      choices,
      steps: {},
    }),
  );
}

interface Delivery {
  id: number;
  event: string;
  status: string;
  status_code: number;
  delivered_at: string;
  redelivery: boolean;
}

const ping = (o: Partial<Delivery> = {}): Delivery => ({
  id: 1,
  event: "ping",
  status: "OK",
  status_code: 200,
  delivered_at: "2026-08-30T11:59:00Z",
  redelivery: false,
  ...o,
});

interface Harness {
  engine: OnboardingEngine;
  urls: string[];
  logs: string[];
}

function harness(
  o: {
    services?: Array<{ Service: string; State: string }>;
    health?: { status: number; body: string } | "refused";
    hookConfigStatus?: number;
    /** The URL GitHub says it delivers this App's webhooks to. */
    hookUrl?: string;
    deliveries?: Delivery[] | "error";
    /** The delivery log as GitHub pages it: page N+1 is linked from page N. */
    pages?: Delivery[][];
    /** Answer every delivery-log read AFTER a redelivery with this status. */
    afterRedeliveryStatus?: number;
    /** Deliveries returned AFTER a redelivery is requested. */
    afterRedelivery?: Delivery[];
    attemptStatus?: number;
    redeliver?: boolean;
    noCredentials?: boolean;
    /** What the TUI's own status read answers (default: a parseable status.json). */
    tuiStatus?: { ok: boolean; stdout: string; stderr: string };
    /** Keep the template's [tui] block (ssh, empty host) — the state before
     * config_fill. Default: the [tui] block config_fill writes for local. */
    templateTui?: boolean;
  } = {},
): Harness & { tuiReads: Array<{ host: string; argv: string[] }> } {
  const urls: string[] = [];
  const logs: string[] = [];
  const tuiReads: Array<{ host: string; argv: string[] }> = [];
  if (o.noCredentials) rmSync(join(secretsDir, SECRET_FILES.appId));
  if (!o.templateTui) {
    const path = join(root, "config.toml");
    let text = readFileSync(path, "utf8");
    for (const [k, v] of [
      ["target", "local"],
      ["container", "quickreview-daemon-1"],
    ] as const)
      text = setTomlKey(text, "tui", k, v)!;
    writeFileSync(path, text);
  }
  let redelivered = false;
  const fetchFake = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    urls.push(`${init?.method ?? "GET"} ${url}`);
    if (url.endsWith("/health")) {
      if (o.health === "refused") throw new Error("connect ECONNREFUSED 127.0.0.1:8787");
      const h = o.health ?? { status: 200, body: JSON.stringify({ ok: true }) };
      return new Response(h.body, { status: h.status });
    }
    if (url === `${API}/app/hook/config`) {
      const status = o.hookConfigStatus ?? 200;
      return new Response(
        JSON.stringify(
          status === 200
            ? { url: o.hookUrl ?? "https://abc.trycloudflare.com/webhook" }
            : { message: "bad" },
        ),
        { status },
      );
    }
    if (url.startsWith(`${API}/app/hook/deliveries?`)) {
      if (o.deliveries === "error")
        return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
      if (redelivered && o.afterRedeliveryStatus)
        return new Response(JSON.stringify({ message: "rate limited" }), {
          status: o.afterRedeliveryStatus,
        });
      if (o.pages) {
        const n = Number(/[?&]cursor=(\d+)/.exec(url)?.[1] ?? "0");
        const headers: Record<string, string> =
          n + 1 < o.pages.length
            ? {
                link: `<${API}/app/hook/deliveries?per_page=50&cursor=${n + 1}>; rel="next"`,
              }
            : {};
        return new Response(JSON.stringify(o.pages[n] ?? []), { status: 200, headers });
      }
      const rows =
        redelivered && o.afterRedelivery ? o.afterRedelivery : (o.deliveries ?? [ping()]);
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (/\/app\/hook\/deliveries\/\d+\/attempts$/.test(url)) {
      redelivered = true;
      return new Response("", { status: o.attemptStatus ?? 202 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;

  const runner = {
    run: async (_cmd: string, args: string[]): Promise<ProcessResult> => {
      if (args.includes("ps"))
        return {
          code: 0,
          stdout: JSON.stringify(
            o.services ?? [
              { Service: "daemon", State: "running" },
              { Service: "memory", State: "running" },
            ],
          ),
          stderr: "",
        };
      return { code: 1, stdout: "", stderr: "unexpected" };
    },
  };
  const adapters: OnboardAdapters = {
    fetch: fetchFake,
    runner,
    clock: () => new Date("2026-08-30T12:00:00Z"),
    host: { nodeVersion: "v22.5.1", uid: 1000 },
    paths: { stateDir: join(root, "state"), configPath: join(root, "config.toml") },
    log: (line) => logs.push(line),
  };
  const step = verifyStackStep({
    apiBase: API,
    secretsDir,
    sleep: async () => undefined,
    pingPollAttempts: 2,
    pingPollIntervalMs: 1,
    redeliver: o.redeliver,
    tuiRoute: {
      runner: () => async (host, argv) => {
        tuiReads.push({ host, argv });
        return { code: 0, ...(o.tuiStatus ?? { ok: true, stdout: STATUS_JSON, stderr: "" }) };
      },
      facts: { dockerSocketAccess: true },
      sleep: async () => undefined,
    },
  });
  return { engine: new OnboardingEngine([step], adapters), urls, logs, tuiReads };
}

describe("the TUI's own route", () => {
  it("reads status.json exactly as `qcr tui` will — local docker into the compose daemon, no sudo", async () => {
    seedChoices({ [INGRESS_CHOICE_KEY]: "quick", topology: "local" });
    // config_fill has not written [tui] yet: the template's ssh route with an
    // empty host, which the TUI resolves to the local stack.
    const h = harness({
      templateTui: true,
      services: [
        { Service: "daemon", State: "running" },
        { Service: "memory", State: "running" },
        { Service: "tunnel-quick", State: "running" },
      ],
    });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    const check = result.checks.find((c) => c.name === "tui-route");
    expect(check?.ok, check?.detail).toBe(true);
    expect(h.tuiReads[0]?.argv).toEqual([
      "docker",
      "exec",
      "quickreview-daemon-1",
      "cat",
      "/opt/qcr/state/status.json",
    ]);
  });

  it("is red, with its fix, when the TUI could not read status.json — and the ping layer still runs", async () => {
    seedChoices({ [INGRESS_CHOICE_KEY]: "quick", topology: "local" });
    const h = harness({
      services: [
        { Service: "daemon", State: "running" },
        { Service: "memory", State: "running" },
        { Service: "tunnel-quick", State: "running" },
      ],
      tuiStatus: {
        ok: false,
        stdout: "",
        stderr: "cat: can't open '/opt/qcr/state/status.json'\n",
      },
    });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    const check = result.checks.find((c) => c.name === "tui-route")!;
    expect(check.ok).toBe(false);
    expect(check.detail).toMatch(/could not read status\.json the way it will/);
    expect(check.detail).toMatch(/Fix:/);
    // Retried while a just-booted daemon may not have written it yet.
    expect(h.tuiReads.length).toBe(4);
    expect(result.checks.some((c) => c.name === "ping-delivery")).toBe(true);
  });

  // MUTATION: accept any JSON object in tuiRouteCheck
  // (src/onboard/steps/tuiroute.ts) instead of parseSnapshot — this fails:
  // the board would open on "unreachable" while this check says it reads.
  it("is red on a status.json object the board reads as unreachable (no written_at)", async () => {
    seedChoices({ [INGRESS_CHOICE_KEY]: "quick", topology: "local" });
    const h = harness({
      services: [
        { Service: "daemon", State: "running" },
        { Service: "memory", State: "running" },
        { Service: "tunnel-quick", State: "running" },
      ],
      tuiStatus: { ok: true, stdout: '{"prs":[]}', stderr: "" },
    });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    const check = result.checks.find((c) => c.name === "tui-route")!;
    expect(check.ok).toBe(false);
    expect(check.detail).toMatch(/not a status snapshot the board can read/);
    expect(h.tuiReads.length).toBe(4);
  });
});

describe("parsing GitHub's delivery log", () => {
  it("is total — junk yields no rows, and only 2xx counts as delivered", () => {
    expect(parseDeliveries(null)).toEqual([]);
    expect(parseDeliveries("nope")).toEqual([]);
    expect(
      parseDeliveries([{ id: "x", event: "ping" }, null, { id: 3, event: "ping" }]),
    ).toHaveLength(1);
    expect(deliverySucceeded(ping({ status_code: 200 }))).toBe(true);
    expect(deliverySucceeded(ping({ status_code: 502, status: "Bad Gateway" }))).toBe(false);
  });

  it("healthUrl follows the published port from the project .env", () => {
    expect(healthUrl(root)).toBe("http://127.0.0.1:8787/health");
    writeFileSync(join(root, ".env"), "QCR_WEBHOOK_PORT=9191\n");
    expect(healthUrl(root)).toBe("http://127.0.0.1:9191/health");
  });

  it("reads the port as Docker Compose does: an inline comment and quotes are not the value", () => {
    for (const [line, port] of [
      ["QCR_WEBHOOK_PORT=9191 # published for the tunnel", 9191],
      ['QCR_WEBHOOK_PORT="9292"', 9292],
      ["QCR_WEBHOOK_PORT='9393'  # quoted", 9393],
    ] as const) {
      writeFileSync(join(root, ".env"), `${line}\n`);
      expect(healthUrl(root), line).toBe(`http://127.0.0.1:${port}/health`);
    }
    // A # with no space before it is part of an unquoted value.
    expect(readEnvKey("QCR_NGROK_DOMAIN=a#b\n", "QCR_NGROK_DOMAIN")).toBe("a#b");
  });
});

describe("the compose restart delivers the config the daemon mounts", () => {
  function recordingStream(): { stream: StreamRunner; runs: string[][] } {
    const runs: string[][] = [];
    return {
      runs,
      stream: {
        run: async (cmd, args) => {
          runs.push([cmd, ...args]);
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    };
  }

  it("recreates the daemon, so it mounts the config home .env names now", async () => {
    const home = join(root, "home");
    writeFileSync(join(root, ".env"), `QCR_CONFIG_HOME=${home}\nQCR_CONFIG_NAME=config.toml\n`);
    const { stream, runs } = recordingStream();
    const check = await restartDaemon(stream, root, () => {}, true, join(home, "config.toml"));
    expect(check.ok).toBe(true);
    expect(runs).toEqual([
      [
        "docker",
        "compose",
        "--project-directory",
        root,
        "up",
        "-d",
        "--no-deps",
        "--force-recreate",
        "daemon",
      ],
    ]);
  });

  it("is red, and restarts nothing, when .env mounts another config than the one written", async () => {
    writeFileSync(
      join(root, ".env"),
      `QCR_CONFIG_HOME=${join(root, "old-home")}\nQCR_CONFIG_NAME=config.toml\n`,
    );
    for (const running of [true, false]) {
      const { stream, runs } = recordingStream();
      const check = await restartDaemon(
        stream,
        root,
        () => {},
        running,
        join(root, "new-home", "config.toml"),
      );
      expect(check.ok).toBe(false);
      expect(check.detail).toContain(join(root, "old-home"));
      expect(check.detail).toMatch(/bringup/);
      expect(runs).toEqual([]);
    }
    // Another file name in the same directory is another config too.
    writeFileSync(
      join(root, ".env"),
      `QCR_CONFIG_HOME=${join(root, "home")}\nQCR_CONFIG_NAME=old.toml\n`,
    );
    const { stream } = recordingStream();
    const named = await restartDaemon(
      stream,
      root,
      () => {},
      true,
      join(root, "home", "config.toml"),
    );
    expect(named.ok).toBe(false);
  });
});

describe("all three layers green", () => {
  it("refuses a successful old-endpoint ping when the named hostname changed", async () => {
    seedChoices({ [INGRESS_CHOICE_KEY]: "named", webhook_url: "https://new.example.test/webhook" });
    const h = harness({
      services: [
        { Service: "daemon", State: "running" },
        { Service: "memory", State: "running" },
        { Service: "tunnel-named", State: "running" },
      ],
    });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    expect(result.checks.find((c) => c.name === "webhook-url")?.ok).toBe(false);
    expect(result.checks.find((c) => c.name === "webhook-url")?.detail).toContain(
      "new.example.test",
    );
  });

  // MUTATION: check the fixed endpoint for "named" alone in pingLayer
  // (src/onboard/steps/verifyup.ts) — this fails: a ping accepted at the old
  // URL certifies the reserved ngrok domain the App does not deliver to.
  it("refuses a successful old-endpoint ping when an ngrok reserved domain is selected", async () => {
    const ngrok = {
      services: [
        { Service: "daemon", State: "running" },
        { Service: "memory", State: "running" },
        { Service: "tunnel-ngrok", State: "running" },
      ],
    };
    seedChoices({
      [INGRESS_CHOICE_KEY]: "ngrok",
      [CHOICE_KEYS.ingressHostname]: "review.ngrok.app",
      [CHOICE_KEYS.webhookUrl]: "https://review.ngrok.app/webhook",
    });
    const stale = await harness(ngrok).engine.runStep(VERIFY_STACK_STEP_ID);
    expect(stale.ok).toBe(false);
    const check = stale.checks.find((c) => c.name === "webhook-url");
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain("review.ngrok.app");
    expect(stale.checks.some((c) => c.name === "ping-delivery")).toBe(false);

    // The App delivering to the reserved domain is proven by its ping.
    const current = await harness({
      ...ngrok,
      hookUrl: "https://review.ngrok.app/webhook",
    }).engine.runStep(VERIFY_STACK_STEP_ID);
    expect(current.ok, current.failures.join("; ")).toBe(true);

    // ngrok with no reserved domain assigns its own address: nothing to compare.
    seedChoices({
      [INGRESS_CHOICE_KEY]: "ngrok",
      [CHOICE_KEYS.ingressHostname]: null,
      [CHOICE_KEYS.webhookUrl]: null,
    });
    const assigned = await harness(ngrok).engine.runStep(VERIFY_STACK_STEP_ID);
    expect(assigned.ok, assigned.failures.join("; ")).toBe(true);
  });

  it("containers, health, and a ping GitHub says it delivered", async () => {
    seedChoices({ [INGRESS_CHOICE_KEY]: "quick" });
    const h = harness({
      services: [
        { Service: "daemon", State: "running" },
        { Service: "memory", State: "running" },
        { Service: "tunnel-quick", State: "running" },
      ],
    });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(true);
    expect(result.checks.map((c) => c.name)).toEqual([
      "containers",
      "memory-sidecar",
      "ingress-sidecar",
      "health",
      "tui-route",
      "webhook-url",
      "ping-delivery",
    ]);
    expect(result.checks.find((c) => c.name === "webhook-url")!.detail).toMatch(
      /abc\.trycloudflare\.com/,
    );
    expect(result.checks.find((c) => c.name === "ping-delivery")!.detail).toMatch(
      /proven end to end/,
    );
  });
});

describe("the polling topology", () => {
  it("finishes without a webhook ping — polling exposes no endpoint, so none is required or redelivered", async () => {
    seedChoices({ [INGRESS_CHOICE_KEY]: "polling" });
    // The App's log holds only failed pings: under polling nothing can reach
    // the daemon, and that must not keep the step red forever.
    const h = harness({ deliveries: [ping({ status_code: 502, status: "Bad Gateway" })] });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(true);
    expect(result.checks.map((c) => c.name)).toEqual([
      "containers",
      "memory-sidecar",
      "health",
      "tui-route",
      "ping-delivery",
    ]);
    expect(result.checks.find((c) => c.name === "ping-delivery")!.detail).toMatch(/polling/);
    expect(h.urls.filter((u) => u.includes(API))).toEqual([]);
  });
});

describe("a red layer blocks progress plainly", () => {
  it("a dead container stops the step — the later layers are not even attempted", async () => {
    const h = harness({ services: [{ Service: "daemon", State: "exited (1)" }] });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    expect(result.failures.join(" ")).toMatch(/docker compose logs --tail 200 daemon/);
    expect(result.failures.join(" ")).toMatch(/health and ping-delivery layers were not run/);
    expect(h.urls).toEqual([]);
  });

  it("a daemon that answers nothing on the health port stops the step before GitHub is asked", async () => {
    const h = harness({ health: "refused" });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    expect(result.failures.join(" ")).toMatch(
      /nothing answered http:\/\/127\.0\.0\.1:8787\/health/,
    );
    expect(result.failures.join(" ")).toMatch(/QCR_WEBHOOK_PORT/);
    expect(h.urls.filter((u) => u.includes("api.test"))).toEqual([]);
  });

  it("a 500 from health names the usual cause — a config the loader rejected", async () => {
    const h = harness({ health: { status: 500, body: "boom" } });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    expect(result.failures.join(" ")).toMatch(/config\.toml the loader rejected/);
  });

  it("a 200 that is not the health payload says something else is on that port", async () => {
    const h = harness({ health: { status: 200, body: "<html>nginx</html>" } });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    expect(result.failures.join(" ")).toMatch(/something else is listening on that port/);
  });
});

describe("the ping layer", () => {
  it("redelivers a failed ping and goes green when the retry lands", async () => {
    const h = harness({
      deliveries: [ping({ id: 7, status: "Bad Gateway", status_code: 502 })],
      afterRedelivery: [ping({ id: 8, redelivery: true })],
    });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(true);
    expect(h.urls).toContain(`POST ${API}/app/hook/deliveries/7/attempts`);
    expect(result.checks.find((c) => c.name === "ping-delivery")!.detail).toMatch(
      /redelivered ping was accepted/,
    );
  });

  it("an OLD accepted ping does not certify the path when the newest ping failed — it redelivers the newest", async () => {
    // The ingress or secret changed since: GitHub's log (newest first) holds
    // the old 200 and the current 401.
    const h = harness({
      deliveries: [
        ping({
          id: 9,
          status: "Unauthorized",
          status_code: 401,
          delivered_at: "2026-08-30T11:59:00Z",
        }),
        ping({ id: 5, delivered_at: "2026-08-29T09:00:00Z" }),
      ],
      afterRedelivery: [
        ping({
          id: 9,
          status: "Unauthorized",
          status_code: 401,
          delivered_at: "2026-08-30T11:59:00Z",
        }),
        ping({ id: 5, delivered_at: "2026-08-29T09:00:00Z" }),
      ],
    });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    expect(h.urls).toContain(`POST ${API}/app/hook/deliveries/9/attempts`);
    expect(result.checks.find((c) => c.name === "ping-delivery")!.detail).not.toMatch(
      /proven end to end/,
    );
  });

  it("goes green once the redelivery of the newest ping lands — the old success never counted", async () => {
    const h = harness({
      deliveries: [ping({ id: 9, status_code: 401 }), ping({ id: 5 })],
      afterRedelivery: [
        ping({ id: 10, redelivery: true }),
        ping({ id: 9, status_code: 401 }),
        ping({ id: 5 }),
      ],
    });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(true);
    expect(result.checks.find((c) => c.name === "ping-delivery")!.detail).toMatch(
      /redelivered ping was accepted/,
    );
  });

  it("an accepted ping does not certify the CURRENT path when newer deliveries failed — it redelivers the ping", async () => {
    // The ingress broke after the webhook was configured: GitHub sends no new
    // ping, but the real deliveries since then are all failing.
    const h = harness({
      deliveries: [
        { ...ping(), id: 12, event: "pull_request", status: "timed out", status_code: 0 },
        { ...ping(), id: 11, event: "issue_comment", status: "Bad Gateway", status_code: 502 },
        ping({ id: 5, delivered_at: "2026-08-29T09:00:00Z" }),
      ],
      afterRedelivery: [
        { ...ping(), id: 12, event: "pull_request", status: "timed out", status_code: 0 },
        ping({ id: 5, delivered_at: "2026-08-29T09:00:00Z" }),
      ],
    });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    expect(h.urls).toContain(`POST ${API}/app/hook/deliveries/5/attempts`);
    const detail = result.checks.find((c) => c.name === "ping-delivery")!.detail;
    expect(detail).not.toMatch(/proven end to end/);
    expect(detail).toMatch(/pull_request/);
  });

  it("an accepted ping stays proof when the newer deliveries were accepted too", async () => {
    const h = harness({
      deliveries: [{ ...ping(), id: 12, event: "pull_request" }, ping({ id: 5 })],
    });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(true);
    expect(h.urls.filter((u) => u.startsWith("POST"))).toEqual([]);
  });

  it("goes green once the redelivered ping lands after newer deliveries had failed", async () => {
    const h = harness({
      deliveries: [{ ...ping(), id: 12, event: "pull_request", status_code: 502 }, ping({ id: 5 })],
      afterRedelivery: [
        ping({ id: 13, redelivery: true }),
        { ...ping(), id: 12, event: "pull_request", status_code: 502 },
        ping({ id: 5 }),
      ],
    });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(true);
    expect(result.checks.find((c) => c.name === "ping-delivery")!.detail).toMatch(
      /redelivered ping was accepted/,
    );
  });

  it("a ping that keeps failing is red with the three fixes worth trying, in order", async () => {
    const h = harness({
      deliveries: [ping({ id: 7, status_code: 502 })],
      afterRedelivery: [ping({ id: 7, status_code: 502 })],
    });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    const detail = result.failures.join(" ");
    expect(detail).toMatch(/① the webhook URL above/);
    expect(detail).toMatch(/② a 401\/403 means the webhook secret/);
    expect(detail).toMatch(/③ a timeout means the tunnel/);
    expect(h.logs.some((l) => l.includes("asking GitHub to redeliver"))).toBe(true);
  });

  it("never redelivers when the caller asked for the read-only path", async () => {
    const h = harness({ deliveries: [ping({ id: 7, status_code: 502 })], redeliver: false });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    expect(h.urls.filter((u) => u.startsWith("POST"))).toEqual([]);
  });

  it("no ping at all points at the App's own Redeliver button", async () => {
    const h = harness({ deliveries: [{ ...ping(), event: "pull_request", id: 3 }] });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    expect(result.failures.join(" ")).toMatch(/Advanced tab/);
    expect(result.failures.join(" ")).toMatch(/reconcile poll/);
  });

  it("a ping pushed off the first page by ordinary traffic is still found — the log is paged", async () => {
    const traffic = Array.from({ length: 50 }, (_, i) => ({
      ...ping(),
      id: 200 - i,
      event: "pull_request",
    }));
    const h = harness({ pages: [traffic, [ping({ id: 100 })]] });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(true);
    expect(h.urls.filter((u) => u.includes("/app/hook/deliveries?"))).toHaveLength(2);
    expect(h.urls.filter((u) => u.startsWith("POST"))).toEqual([]);
  });

  it("a newer failure on a later page still invalidates the ping it sits above", async () => {
    const traffic = [
      { ...ping(), id: 300, event: "pull_request", status_code: 502 },
      ...Array.from({ length: 49 }, (_, i) => ({ ...ping(), id: 299 - i, event: "push" })),
    ];
    const h = harness({ pages: [traffic, [ping({ id: 100 })]], redeliver: false });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    expect(result.failures.join(" ")).toMatch(/newer pull_request delivery was not/);
  });

  it("the redelivered ping does not certify the path when a newer delivery already failed beside it", async () => {
    const h = harness({
      deliveries: [ping({ id: 7, status_code: 502 })],
      afterRedelivery: [
        { ...ping(), id: 9, event: "pull_request", status_code: 502 },
        ping({ id: 8, redelivery: true }),
        ping({ id: 7, status_code: 502 }),
      ],
    });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    expect(result.failures.join(" ")).toMatch(/newer pull_request delivery was not/);
  });

  it("a delivery log that cannot be read AFTER a redelivery says so, not the older ping's diagnosis", async () => {
    const h = harness({
      deliveries: [ping({ id: 7, status_code: 502 })],
      afterRedeliveryStatus: 403,
    });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    const detail = result.failures.join(" ");
    expect(detail).toMatch(/reading the delivery log again failed/);
    expect(detail).toMatch(/HTTP 403/);
    expect(detail).not.toMatch(/① the webhook URL/);
  });

  it("no ping says that redelivering another event cannot make one", async () => {
    const h = harness({ deliveries: [{ ...ping(), event: "pull_request", id: 3 }] });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.failures.join(" ")).toMatch(/never a ping/);
    expect(result.failures.join(" ")).not.toMatch(/"Redeliver" on any delivery/);
  });

  it("a delivery log GitHub will not show is red, not silently green", async () => {
    const h = harness({ deliveries: "error" });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    expect(result.failures.join(" ")).toMatch(/HTTP 404/);
  });

  it("a hook config GitHub rejects stops the layer with the key/id mismatch fix", async () => {
    const h = harness({ hookConfigStatus: 401 });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    expect(result.failures.join(" ")).toMatch(/must belong to the same App/);
  });

  it("missing App credentials are red and name the step that writes them", async () => {
    const h = harness({ noCredentials: true });
    const result = await h.engine.runStep(VERIFY_STACK_STEP_ID);
    expect(result.ok).toBe(false);
    expect(result.failures.join(" ")).toMatch(/run the github_app step/);
  });
});

describe("re-runnable as a diagnostic", () => {
  it("run and verify are the same act, and a green run marks the step done", async () => {
    const h = harness();
    expect((await h.engine.runStep(VERIFY_STACK_STEP_ID)).ok).toBe(true);
    expect(h.engine.list()[0]!.status).toBe("done");
    const again = await h.engine.verifyAll();
    expect(again.ok).toBe(true);
  });

  it("a stack that has since stopped is demoted on resume", async () => {
    const up = harness();
    await up.engine.runStep(VERIFY_STACK_STEP_ID);
    const down = harness({ services: [] });
    expect((await down.engine.reconcile()).demoted.map((d) => d.id)).toEqual([
      VERIFY_STACK_STEP_ID,
    ]);
  });
});
