// The wizard's ingress step: four shapes offered with their real
// trade-offs, each configuring [ingress] (and the compose profile) correctly,
// resumable, and verified against the RUNNING shape rather than the record.
//
// Everything faked: temp dirs for the sandbox root, secrets dir and checklist;
// a fake ProcessRunner standing in for `docker compose ps` / `exec`. No
// docker, no network, no tunnel.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { renderChecks, toolDefinitions } from "../extensions/onboarding.js";
import { loadConfig } from "../src/config.js";
import {
  OnboardingEngine,
  readChecklist,
  type OnboardAdapters,
  type ProcessResult,
} from "../src/onboard/engine.js";
import { defaultSteps } from "../src/onboard/steps/index.js";
import {
  INGRESS_CHOICE_KEY,
  INGRESS_HOSTNAME_KEY,
  INGRESS_OPTIONS,
  INGRESS_STEP_ID,
  ingressStep,
  normalizeHostname,
  parseComposePs,
  patchTomlSection,
  pollMinutes,
  readEnvKey,
  readTomlKey,
  sandboxRootOf,
  setEnvKey,
  setTomlKey,
} from "../src/onboard/steps/ingress.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const exampleConfig = readFileSync(join(repoRoot, "config.example.toml"), "utf8");

let root: string;
let secretsDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "qcr-ingress-"));
  secretsDir = join(root, "secrets");
  mkdirSync(secretsDir, { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  // A realistic config.toml: the shipped example with the secrets dir pointed
  // at this test's temp dir (so no check can ever read the real one).
  writeFileSync(
    join(root, "config.toml"),
    setTomlKey(exampleConfig, "github", "secrets_dir", secretsDir)!,
  );
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Fake {
  engine: OnboardingEngine;
  calls: string[][];
}

function adapters(
  runner?: (cmd: string, args: string[]) => ProcessResult,
  calls: string[][] = [],
): OnboardAdapters {
  return {
    fetch: (() => {
      throw new Error("no network in tests");
    }) as unknown as typeof fetch,
    runner: {
      run: async (cmd, args) => {
        calls.push([cmd, ...args]);
        return runner ? runner(cmd, args) : { code: 0, stdout: "[]", stderr: "" };
      },
    },
    clock: () => new Date("2026-08-30T12:00:00Z"),
    host: { nodeVersion: "v22.5.1", uid: 1000 },
    paths: { stateDir: join(root, "state"), configPath: join(root, "config.toml") },
  };
}

function fake(runner?: (cmd: string, args: string[]) => ProcessResult): Fake {
  const calls: string[][] = [];
  return {
    engine: new OnboardingEngine(
      [ingressStep({ stream: { run: async () => ({ code: 0, stdout: "", stderr: "" }) } })],
      adapters(runner, calls),
    ),
    calls,
  };
}

const configText = (): string => readFileSync(join(root, "config.toml"), "utf8");
const envText = (): string => readFileSync(join(root, ".env"), "utf8");

// ---- file surgery -----------------------------------------------------------

describe("deterministic file surgery", () => {
  it("patchTomlSection inserts [ingress] before [daemon] and leaves the commented template alone", () => {
    const patched = patchTomlSection(
      exampleConfig,
      "ingress",
      '[ingress]\nshape = "tunnel-file"\n',
    );
    expect(readTomlKey(patched, "ingress", "shape")).toBe("tunnel-file");
    expect(patched.indexOf("[ingress]\nshape")).toBeLessThan(patched.indexOf("[daemon]"));
    // The documentation block (#[ingress] …) is untouched, and so is everything else.
    expect(patched).toContain("#[ingress]");
    expect(patched).toContain('#shape = "tunnel-file"');
    expect(readTomlKey(patched, "daemon", "poll_interval_s")).toBe("300");
  });

  it("patchTomlSection rewriting a section it inserted with the same body changes nothing", () => {
    const body = '[ingress]\nshape = "polling"\n';
    const once = patchTomlSection(exampleConfig, "ingress", body);
    expect(once).toContain(`${body}\n[daemon]`);
    expect(patchTomlSection(once, "ingress", body)).toBe(once);
    // A section at the end of the file, and one whose next table is indented.
    const tail = "[server]\nport = 1\n";
    expect(patchTomlSection(tail, "ingress", body)).toBe(`${tail}\n${body}`);
    expect(patchTomlSection(`${tail}\n${body}`, "ingress", body)).toBe(`${tail}\n${body}`);
    const indented = `${body}\n\n  [daemon]\n  x = 2\n`;
    expect(patchTomlSection(indented, "ingress", body)).toBe(indented);
  });

  it("patchTomlSection REPLACES an existing section, keeping the rest byte-identical", () => {
    const once = patchTomlSection(exampleConfig, "ingress", '[ingress]\nshape = "tunnel-file"\n');
    const twice = patchTomlSection(once, "ingress", '[ingress]\nshape = "none"\n');
    expect(readTomlKey(twice, "ingress", "shape")).toBe("none");
    expect(twice.match(/^\[ingress\]/gm)).toHaveLength(1);
    expect(twice.length).toBeLessThan(once.length + 10);
    expect(readTomlKey(twice, "github", "trigger_label")).toBe("AI review requested");
  });

  it("reads valid multiline TOML strings as their semantic value", () => {
    expect(readTomlKey('[owner]\nname = """Dana"""\n', "owner", "name")).toBe("Dana");
  });

  it("setTomlKey preserves an operator comment while changing the assignment", () => {
    expect(
      setTomlKey(
        '[server]\nhostname = "old.example.com"  # our endpoint\n',
        "server",
        "hostname",
        "new.example.com",
      ),
    ).toBe('[server]\nhostname = "new.example.com"  # our endpoint\n');
  });

  it("setTomlKey rewrites one key in one table, and refuses a table that is not there", () => {
    const patched = setTomlKey(exampleConfig, "server", "hostname", "review.example.com")!;
    expect(readTomlKey(patched, "server", "hostname")).toBe("review.example.com");
    expect(readTomlKey(patched, "server", "port")).toBe("8787");
    expect(setTomlKey(exampleConfig, "no_such_table", "k", "v")).toBeNull();
  });

  it("setTomlKey patches an indented key in place, never a duplicate the loader rejects", async () => {
    const { parse } = await import("smol-toml");
    const text = `  [server]\n  hostname = "old"\n  port = 8787\n[github]\nhostname = "other"\n`;
    const patched = setTomlKey(text, "server", "hostname", "new");
    expect(patched).toBe(
      `  [server]\n  hostname = "new"\n  port = 8787\n[github]\nhostname = "other"\n`,
    );
    const loaded = parse(patched!) as {
      server: { hostname: string };
      github: { hostname: string };
    };
    expect(loaded.server.hostname).toBe("new");
    expect(loaded.github.hostname).toBe("other");
    // The table boundary is found through indentation too.
    const nested = setTomlKey(
      `[server]\nport = 1\n  [github]\n  hostname = "g"\n`,
      "server",
      "hostname",
      "h",
    );
    expect(parse(nested!)).toEqual({
      server: { hostname: "h", port: 1 },
      github: { hostname: "g" },
    });
  });

  it("setTomlKey patches a quoted key in place, never a duplicate the loader rejects", () => {
    for (const key of ['"hostname"', "'hostname'"]) {
      const patched = setTomlKey(
        `[server]\n${key} = "old"\nport = 1\n`,
        "server",
        "hostname",
        "new",
      );
      expect(parseToml(patched!)).toEqual({ server: { hostname: "new", port: 1 } });
    }
  });

  it("readTomlKey's tolerant reader finds a quoted key in a file the parser refuses", () => {
    expect(readTomlKey(`[server]\n"hostname" = "h"\nbroken =\n`, "server", "hostname")).toBe("h");
  });

  it("patchTomlSection replaces an indented section and stops at an indented next table", async () => {
    const { parse } = await import("smol-toml");
    const text = `[server]\nport = 1\n  [ingress]\n  shape = "none"\n  [daemon]\n  x = 2\n`;
    const patched = patchTomlSection(text, "ingress", '[ingress]\nshape = "tunnel-file"\n');
    expect(parse(patched)).toEqual({
      server: { port: 1 },
      ingress: { shape: "tunnel-file" },
      daemon: { x: 2 },
    });
  });

  it("readTomlKey reads a string value the way the loader (smol-toml) does", async () => {
    const { parse } = await import("smol-toml");
    const cases = [
      `[github]\nsecrets_dir = '/srv/secrets#prod'\n`,
      `[github]\nsecrets_dir = "/srv/secrets#prod" # the prod keys\n`,
      `[github]\nsecrets_dir = "/srv/a\\\\b\\u0041\\"q"\n`,
      `[github]\nsecrets_dir = '/srv/x' # 'quoted' comment\n`,
      `[github]\nsecrets_dir = "/srv/plain"\n`,
    ];
    for (const text of cases) {
      const loader = (parse(text) as { github: { secrets_dir: string } }).github.secrets_dir;
      expect([text, readTomlKey(text, "github", "secrets_dir")]).toEqual([text, loader]);
    }
    // Bare scalars still read as their text, a trailing comment stripped.
    expect(readTomlKey("[server]\nport = 8787 # the port\n", "server", "port")).toBe("8787");
  });

  it("setEnvKey adds then replaces; readEnvKey reads back, empty included", () => {
    const first = setEnvKey("", "COMPOSE_PROFILES", "quick-tunnel");
    expect(first).toBe("COMPOSE_PROFILES=quick-tunnel\n");
    const second = setEnvKey(`QCR_UID=1000\n${first}`, "COMPOSE_PROFILES", "");
    expect(readEnvKey(second, "COMPOSE_PROFILES")).toBe("");
    expect(readEnvKey(second, "QCR_UID")).toBe("1000");
    expect(readEnvKey(second, "NOPE")).toBeNull();
  });

  it("normalizeHostname strips what an operator typically pastes", () => {
    expect(normalizeHostname("https://Review.Example.com/webhook")).toBe("review.example.com");
    expect(normalizeHostname("review.example.com:443")).toBe("review.example.com");
    expect(normalizeHostname("localhost")).toBeNull();
    expect(normalizeHostname("")).toBeNull();
  });

  it("parseComposePs reads both compose output shapes and shrugs at garbage", () => {
    expect(parseComposePs('[{"Service":"daemon","State":"running"}]')).toEqual([
      { service: "daemon", state: "running" },
    ]);
    expect(
      parseComposePs(
        '{"Service":"daemon","State":"running"}\n{"Service":"tunnel-quick","State":"exited"}',
      ),
    ).toEqual([
      { service: "daemon", state: "running" },
      { service: "tunnel-quick", state: "exited" },
    ]);
    expect(parseComposePs("")).toEqual([]);
    expect(parseComposePs("not json at all")).toEqual([]);
  });

  it("sandboxRootOf derives the repo root from the engine's stateDir contract", () => {
    expect(sandboxRootOf(adapters())).toBe(root);
  });
});

// ---- the offer --------------------------------------------------------------

describe("the offer", () => {
  it("called with no choice and none recorded, it applies the polling default and says so in one plain line", async () => {
    const f = fake();
    const result = await f.engine.runStep(INGRESS_STEP_ID);
    expect(result.ok, result.failures.join("; ")).toBe(true);
    const line = result.checks.find((c) => c.name === "choice")!.detail;
    expect(line).toMatch(/^polling: the reviewer checks GitHub every 5 minutes/);
    expect(line).toMatch(/Webhooks .* optional and\s+can be added later/);
    expect(line).toMatch(/quick, ngrok, named/);
    expect(readTomlKey(configText(), "ingress", "shape")).toBe("polling");
    expect(readEnvKey(envText(), "COMPOSE_PROFILES")).toBe("");
  });

  it("an answer that names no shape lists all four with honest trade-offs and stays pending", async () => {
    const f = fake();
    const result = await f.engine.runStep(INGRESS_STEP_ID, { choice: "something" });
    expect(result.ok).toBe(false);
    const text = result.failures.join("\n");
    expect(text).toMatch(/The default is "polling"/);
    for (const id of ["quick", "ngrok", "named", "polling"]) expect(text).toContain(`${id}:`);
    // The bad news is in the offer, not only the good.
    expect(text).toMatch(/ROTATES/);
    expect(text).toMatch(/no SLA/);
    expect(text).toMatch(/free tier caps/i);
    expect(text).toMatch(/reconcile poll becomes the ONLY trigger path/);
    expect(text).toMatch(/author replies do not route/);
    expect(readChecklist(join(root, "state"))?.steps[INGRESS_STEP_ID]?.status).toBe("pending");
    // Nothing was written on an offer.
    expect(readdirSync(root)).not.toContain(".env");
    expect(readTomlKey(configText(), "ingress", "shape")).toBeNull();
  });

  // The line names the cadence the daemon runs (`pollIntervalS`), not the
  // raw value: a 0 is the 300 s default there, never "every 1 minutes".
  // MUTATION: read the raw seconds in pollMinutes again — this fails.
  it("the polling line states the interval the daemon actually polls on", () => {
    const at = (v: string): number =>
      pollMinutes(`[daemon]\npoll_interval_s = ${v}\nmax_concurrent_rounds = 2\n`);
    expect(at("600")).toBe(10);
    expect(at("0")).toBe(5);
    expect(at("-60")).toBe(5);
    expect(at("90")).toBe(2);
    expect(pollMinutes(null)).toBe(5);
    // A quoted value is a string to the daemon, which then runs the default:
    // the line must not read it as a number. MUTATION: Number() the string again.
    expect(at('"600"')).toBe(5);
    expect(at("'90'")).toBe(5);
  });

  it("every option states what it costs, not only what it gives", () => {
    expect(INGRESS_OPTIONS.map((o) => o.id)).toEqual(["quick", "ngrok", "named", "polling"]);
    for (const option of INGRESS_OPTIONS) expect(option.tradeoffs.length).toBeGreaterThanOrEqual(3);
  });
});

// ---- the four choices -------------------------------------------------------

describe("choosing a shape", () => {
  it("quick: tunnel-file self-heal on, quick-tunnel profile, no credential needed", async () => {
    const f = fake();
    const result = await f.engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    expect(result.ok).toBe(true);
    expect(readTomlKey(configText(), "ingress", "shape")).toBe("tunnel-file");
    expect(readTomlKey(configText(), "ingress", "hostname_file")).toBe("");
    expect(readEnvKey(envText(), "COMPOSE_PROFILES")).toBe("quick-tunnel");
    expect(f.engine.choices()[INGRESS_CHOICE_KEY]).toBe("quick");
    expect(result.checks.some((c) => c.name === "credential")).toBe(false);
  });

  it("ngrok: same self-heal, its own profile, and a REFUSAL until the authtoken file exists", async () => {
    const f = fake();
    const red = await f.engine.runStep(INGRESS_STEP_ID, { choice: "ngrok" });
    expect(red.ok).toBe(false);
    expect(red.failures.join(" ")).toContain(join(secretsDir, "ngrok_authtoken"));
    expect(red.failures.join(" ")).toMatch(/umask 077/);

    writeFileSync(join(secretsDir, "ngrok_authtoken"), "2abc_token\n");
    const green = await f.engine.runStep(INGRESS_STEP_ID, {
      choice: "ngrok",
      hostname: "reviews.example.com",
    });
    expect(green.ok).toBe(true);
    expect(readTomlKey(configText(), "ingress", "shape")).toBe("tunnel-file");
    expect(readEnvKey(envText(), "COMPOSE_PROFILES")).toBe("ngrok");
    expect(readTomlKey(configText(), "server", "hostname")).toBe("reviews.example.com");
    // The token itself never lands in config or .env.
    expect(configText()).not.toContain("2abc_token");
    expect(envText()).not.toContain("2abc_token");
  });

  it("named: no self-heal, the operator's hostname written, connector token required", async () => {
    const f = fake();
    const noHost = await f.engine.runStep(INGRESS_STEP_ID, { choice: "named" });
    expect(noHost.ok).toBe(false);
    expect(noHost.failures.join(" ")).toMatch(/needs the public hostname/);

    writeFileSync(join(secretsDir, "tunnel_token"), "connector-token\n");
    const green = await f.engine.runStep(INGRESS_STEP_ID, {
      choice: "named",
      hostname: "https://review.example.com/",
    });
    expect(green.ok).toBe(true);
    expect(readTomlKey(configText(), "ingress", "shape")).toBe("none");
    expect(readTomlKey(configText(), "server", "hostname")).toBe("review.example.com");
    expect(readEnvKey(envText(), "COMPOSE_PROFILES")).toBe("named-tunnel");
    expect(f.engine.choices()[INGRESS_HOSTNAME_KEY]).toBe("review.example.com");
  });

  it("named over an App that already exists: the new URL cannot reach it, so the step says to set it by hand", async () => {
    // The App step writes the webhook URL into the manifest once, at creation;
    // a named hostname has no self-heal. Picking one after the App exists
    // records a URL nothing will ever deliver to the App.
    writeFileSync(join(secretsDir, "tunnel_token"), "connector-token\n");
    writeFileSync(join(secretsDir, "app_id"), "4242\n");
    const f = fake();
    const r = await f.engine.runStep(INGRESS_STEP_ID, {
      choice: "named",
      hostname: "review.example.com",
    });
    const said = r.checks.find((c) => c.name === "app-webhook-url");
    expect(said, "no word that the existing App keeps its old webhook URL").toBeDefined();
    expect(said!.detail).toMatch(/https:\/\/review\.example\.com\/webhook/);
    expect(said!.detail).toMatch(/App's settings page/);
  });

  it("named before the App exists: nothing to say, the App step reads the URL", async () => {
    writeFileSync(join(secretsDir, "tunnel_token"), "connector-token\n");
    const r = await fake().engine.runStep(INGRESS_STEP_ID, {
      choice: "named",
      hostname: "review.example.com",
    });
    expect(r.checks.some((c) => c.name === "app-webhook-url")).toBe(false);
  });

  it("polling: no sidecar, no self-heal — and the cost is spelled out in the result", async () => {
    const f = fake();
    const result = await f.engine.runStep(INGRESS_STEP_ID, { choice: "polling" });
    expect(result.ok).toBe(true);
    expect(readTomlKey(configText(), "ingress", "shape")).toBe("polling");
    expect(readEnvKey(envText(), "COMPOSE_PROFILES")).toBe("");
    const tradeoffs = result.checks.find((c) => c.name === "trade-offs")?.detail ?? "";
    expect(tradeoffs).toMatch(/poll_interval_s/);
    expect(tradeoffs).toMatch(/author replies do not route/);
    expect(tradeoffs).toMatch(/\[feedback\] tuning loop never sees a comment/);
    expect(tradeoffs).toMatch(/re-run this step later/);
  });

  it("the own-account GitHub route is polling only: a tunnel is refused, and no answer means polling", async () => {
    mkdirSync(join(root, "state", "onboarding"), { recursive: true });
    writeFileSync(
      join(root, "state", "onboarding", "checklist.json"),
      JSON.stringify({
        version: 1,
        created_at: "2026-08-30T10:00:00Z",
        updated_at: "2026-08-30T10:00:00Z",
        completed_at: null,
        choices: { github_auth: "user", [INGRESS_CHOICE_KEY]: "quick" },
        steps: {},
      }),
    );
    const refused = await fake().engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    expect(refused.ok).toBe(false);
    expect(refused.failures.join(" ")).toMatch(/own-account GitHub route .* has none/);
    expect(refused.failures.join(" ")).toMatch(/github_auth: "app"/);
    expect(readTomlKey(configText(), "ingress", "shape")).toBeNull();
    // A shape recorded before the route switch is not an answer: polling.
    const forced = await fake().engine.runStep(INGRESS_STEP_ID);
    expect(forced.ok, forced.failures.join("; ")).toBe(true);
    expect(readTomlKey(configText(), "ingress", "shape")).toBe("polling");
    // …and "none" does not pass for polling on this route: the loader needs the name.
    writeFileSync(
      join(root, "config.toml"),
      patchTomlSection(configText(), "ingress", '[ingress]\nshape = "none"\n'),
    );
    expect((await fake().engine.verifyAll()).ok).toBe(false);
  });

  it("a polling install from before the shape had its name still verifies (App route)", async () => {
    await fake().engine.runStep(INGRESS_STEP_ID, { choice: "polling" });
    writeFileSync(
      join(root, "config.toml"),
      patchTomlSection(configText(), "ingress", '[ingress]\nshape = "none"\n'),
    );
    expect((await fake().engine.verifyAll()).ok).toBe(true);
  });

  it("switching shape later rewrites both files cleanly — polling is never a dead end", async () => {
    const f = fake();
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "polling" });
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    expect(configText().match(/^\[ingress\]/gm)).toHaveLength(1);
    expect(envText().match(/^COMPOSE_PROFILES=/gm)).toHaveLength(1);
    expect(readTomlKey(configText(), "ingress", "shape")).toBe("tunnel-file");
    expect(readEnvKey(envText(), "COMPOSE_PROFILES")).toBe("quick-tunnel");
  });

  it("an unknown choice re-offers rather than guessing", async () => {
    const f = fake();
    const result = await f.engine.runStep(INGRESS_STEP_ID, { choice: "wireguard" });
    expect(result.ok).toBe(false);
    expect(result.failures.join(" ")).toMatch(/pick one of quick \| ngrok \| named \| polling/);
  });

  it("a missing config.toml is a plain instruction, not a crash", async () => {
    rmSync(join(root, "config.toml"));
    const result = await fake().engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    expect(result.ok).toBe(false);
    expect(result.failures.join(" ")).toMatch(/config_fill/);
  });
});

// ---- resume + verify --------------------------------------------------------

const psJson = (rows: Array<[string, string]>): string =>
  JSON.stringify(rows.map(([Service, State]) => ({ Service, State })));

/** A fake docker: `compose ps` returns the given services, `compose exec … cat`
 * returns the published hostname (or fails when there is none). */
function fakeDocker(rows: Array<[string, string]>, hostname: string | null) {
  return (cmd: string, args: string[]): ProcessResult => {
    if (cmd !== "docker") return { code: 127, stdout: "", stderr: "not found" };
    if (args.includes("ps")) return { code: 0, stdout: psJson(rows), stderr: "" };
    if (args.includes("cat")) {
      return hostname === null
        ? { code: 1, stdout: "", stderr: "No such file or directory" }
        : { code: 0, stdout: `${hostname}\n`, stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unexpected docker args" };
  };
}

describe("resume and verify", () => {
  it("a fresh engine over the same state re-verifies the recorded choice against the files", async () => {
    await fake().engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    const resumed = fake();
    const report = await resumed.engine.reconcile();
    expect(report.verified).toEqual([INGRESS_STEP_ID]);
    expect(report.demoted).toEqual([]);
  });

  it("config edited behind the wizard's back DEMOTES the step — the record is never trusted", async () => {
    await fake().engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    writeFileSync(
      join(root, "config.toml"),
      patchTomlSection(configText(), "ingress", '[ingress]\nshape = "none"\n'),
    );
    const report = await fake().engine.reconcile();
    expect(report.demoted[0]?.id).toBe(INGRESS_STEP_ID);
    expect(report.demoted[0]?.failures.join(" ")).toMatch(
      /\[ingress\] shape is "none" but the quick shape needs "tunnel-file"/,
    );
  });

  it("ngrok with a reserved hostname hands that domain to the sidecar, and keeps a hand-set one without it", async () => {
    writeFileSync(join(secretsDir, "ngrok_authtoken"), "2abc_token\n");
    writeFileSync(join(root, ".env"), "QCR_NGROK_DOMAIN=mine.ngrok.app\n");
    const f = fake();
    // No hostname: the operator's own .env value is not the step's to clear.
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "ngrok" });
    expect(readEnvKey(envText(), "QCR_NGROK_DOMAIN")).toBe("mine.ngrok.app");
    // A hostname: the sidecar's --domain (docker-compose.yml QCR_TUNNEL_DOMAIN) is that hostname,
    // the same one the App manifest's webhook URL points at.
    const green = await f.engine.runStep(INGRESS_STEP_ID, {
      choice: "ngrok",
      hostname: "reviews.example.com",
    });
    expect(green.ok).toBe(true);
    expect(readEnvKey(envText(), "QCR_NGROK_DOMAIN")).toBe("reviews.example.com");
    expect(envText().match(/^QCR_NGROK_DOMAIN=/gm)).toHaveLength(1);
  });

  it("an ngrok domain edited away from the recorded hostname demotes the step", async () => {
    writeFileSync(join(secretsDir, "ngrok_authtoken"), "2abc_token\n");
    await fake().engine.runStep(INGRESS_STEP_ID, {
      choice: "ngrok",
      hostname: "reviews.example.com",
    });
    writeFileSync(join(root, ".env"), "COMPOSE_PROFILES=ngrok\n");
    const report = await fake().engine.reconcile();
    expect(report.demoted[0]?.failures.join(" ")).toMatch(
      /QCR_NGROK_DOMAIN="" but .*reviews\.example\.com/,
    );
  });

  it("a compose profile edited away demotes it too", async () => {
    await fake().engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    writeFileSync(join(root, ".env"), "COMPOSE_PROFILES=\n");
    const report = await fake().engine.reconcile();
    expect(report.demoted[0]?.failures.join(" ")).toMatch(/COMPOSE_PROFILES=""/);
  });

  it("the credential vanishing after the fact is caught on re-verification", async () => {
    writeFileSync(join(secretsDir, "ngrok_authtoken"), "2abc_token\n");
    await fake().engine.runStep(INGRESS_STEP_ID, { choice: "ngrok" });
    rmSync(join(secretsDir, "ngrok_authtoken"));
    const report = await fake().engine.reconcile();
    expect(report.demoted[0]?.failures.join(" ")).toMatch(/ngrok_authtoken is missing or empty/);
  });

  it("with the stack down, verify checks configuration only — bring-up is a later step", async () => {
    const f = fake(fakeDocker([], null));
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    const all = await f.engine.verifyAll();
    expect(all.ok).toBe(true);
  });

  it("an unknown daemon state keeps delivery owed until Docker becomes reachable", async () => {
    const f = fake(() => ({ code: 127, stdout: "", stderr: "docker: not found" }));
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    expect((await f.engine.verifyAll()).ok).toBe(false);
    expect(readChecklist(join(root, "state"))!.steps[INGRESS_STEP_ID]!.data!["restart_owed"]).toBe(
      true,
    );
  });

  it("verify reads the RUNNING shape: daemon up, sidecar up, hostname published", async () => {
    const f = fake(
      fakeDocker(
        [
          ["daemon", "running"],
          ["tunnel-quick", "running"],
        ],
        "odd-shape.trycloudflare.com",
      ),
    );
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    const all = await f.engine.verifyAll();
    expect(all.ok).toBe(true);
    // It really asked docker, and it read the hostname back through the
    // DAEMON's own path — the file contract, proven where it is consumed.
    const cat = f.calls.find((c) => c.includes("cat"));
    expect(cat).toContain("/opt/qcr/state/ingress/hostname");
    expect(cat).toContain("daemon");
  });

  it("daemon up but the chosen sidecar is not running ⇒ red, with the fix", async () => {
    const f = fake(
      fakeDocker(
        [
          ["daemon", "running"],
          ["tunnel-quick", "exited"],
        ],
        null,
      ),
    );
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    const all = await f.engine.verifyAll();
    expect(all.ok).toBe(false);
    expect(all.results[0]?.failures.join(" ")).toMatch(/tunnel-quick is exited/);
  });

  it("a running sidecar that has published nothing ⇒ red, pointing at its logs", async () => {
    const f = fake(
      fakeDocker(
        [
          ["daemon", "running"],
          ["tunnel-quick", "running"],
        ],
        null,
      ),
    );
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    const all = await f.engine.verifyAll();
    expect(all.ok).toBe(false);
    expect(all.results[0]?.failures.join(" ")).toMatch(/no hostname published yet/);
    expect(all.results[0]?.failures.join(" ")).toMatch(/docker compose logs tunnel-quick/);
  });

  it("polling with a sidecar still running ⇒ red (the shape on the machine is not the shape chosen)", async () => {
    const f = fake(
      fakeDocker(
        [
          ["daemon", "running"],
          ["tunnel-quick", "running"],
        ],
        "abc.trycloudflare.com",
      ),
    );
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "polling" });
    const all = await f.engine.verifyAll();
    expect(all.ok).toBe(false);
    expect(all.results[0]?.failures.join(" ")).toMatch(/tunnel-quick still running/);
  });

  it("polling with nothing but the daemon up is green", async () => {
    const f = fake(fakeDocker([["daemon", "running"]], null));
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "polling" });
    expect((await f.engine.verifyAll()).ok).toBe(true);
  });

  it("on the VM topology the compose profile is irrelevant and never inspected", async () => {
    const f = fake(fakeDocker([], null));
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "named", hostname: "review.example.com" });
    writeFileSync(join(secretsDir, "tunnel_token"), "connector-token\n");
    // Re-run so the credential check is green, then flip the topology.
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "named", hostname: "review.example.com" });
    (
      f.engine as unknown as { checklist: { choices: Record<string, unknown> } }
    ).checklist.choices.topology = "vm";
    const beforeVerify = f.calls.length;
    const all = await f.engine.verifyAll();
    expect(all.ok).toBe(true);
    expect(f.calls.slice(beforeVerify).some((c) => c.includes("ps"))).toBe(false);
  });

  it("verify with nothing recorded refuses instead of inventing a shape", async () => {
    const report = await fake().engine.verifyAll();
    expect(report.ok).toBe(false);
    expect(report.results[0]?.failures.join(" ")).toMatch(/no ingress shape recorded/);
  });
});

// ---- registration -----------------------------------------------------------

describe("registration", () => {
  it("the step is in the default registry, after preflight, with a tool-name-safe id", () => {
    const steps = defaultSteps();
    const ingress = steps.find((s) => s.id === INGRESS_STEP_ID);
    expect(ingress).toBeDefined();
    expect(INGRESS_STEP_ID).toMatch(/^[a-z][a-z0-9_]*$/);
    expect(ingress!.order).toBeGreaterThan(steps.find((s) => s.id === "preflight")!.order);
    // It declares its own parameters — the operator's answer is an input, not
    // a guess (the tool belt passes them straight through).
    const params = ingress!.parameters as { properties: { choice: { enum: string[] } } };
    expect(params.properties.choice.enum).toEqual(["quick", "ngrok", "named", "polling"]);
  });

  it("the pi tool belt declares those parameters and hands the operator's answer to the step", async () => {
    const engine = new OnboardingEngine([ingressStep()], adapters());
    const def = toolDefinitions(engine, () => {}).find((d) => d.name === "onboard_ingress");
    expect(def).toBeDefined();
    expect(
      (def!.parameters as { properties: Record<string, unknown> }).properties.choice,
    ).toBeDefined();

    const offered = await def!.execute("call-1", { choice: "carrier-pigeon" });
    expect(offered.content.map((c) => c.text).join("\n")).toMatch(/pick one of/);

    const answered = await def!.execute("call-2", { choice: "polling" });
    expect(answered.content.map((c) => c.text).join("\n")).toMatch(/completed and recorded/);
    expect(readTomlKey(configText(), "ingress", "shape")).toBe("polling");
  });
});

describe("the secrets dir is the one every step resolves", () => {
  it("honours $QC_SECRETS_DIR when config.toml leaves secrets_dir to the locator", async () => {
    writeFileSync(
      join(root, "config.toml"),
      setTomlKey(exampleConfig, "github", "secrets_dir", "")!,
    );
    writeFileSync(join(secretsDir, "ngrok_authtoken"), "2abc_token\n");
    const before = process.env.QC_SECRETS_DIR;
    process.env.QC_SECRETS_DIR = secretsDir;
    try {
      const result = await fake().engine.runStep(INGRESS_STEP_ID, { choice: "ngrok" });
      expect(result.ok, result.failures.join("; ")).toBe(true);
      expect(result.checks.find((c) => c.name === "credential")!.detail).toContain(secretsDir);
    } finally {
      if (before === undefined) delete process.env.QC_SECRETS_DIR;
      else process.env.QC_SECRETS_DIR = before;
    }
  });
});

describe("delivery of ingress changes", () => {
  it("a second identical run is no config change, so the daemon is not restarted again", async () => {
    const streamed: string[][] = [];
    const engine = new OnboardingEngine(
      [
        ingressStep({
          stream: {
            run: async (cmd, args) => {
              streamed.push([cmd, ...args]);
              return { code: 0, stdout: "", stderr: "" };
            },
          },
        }),
      ],
      adapters(fakeDocker([["daemon", "running"]], null)),
    );
    await engine.runStep(INGRESS_STEP_ID, { choice: "polling" });
    const written = configText();
    // Config delivery recreates the daemon: `up -d --no-deps --force-recreate daemon`.
    const restarts = (): number => streamed.filter((c) => c.includes("--force-recreate")).length;
    expect(restarts()).toBe(1);
    const again = await engine.runStep(INGRESS_STEP_ID, { choice: "polling" });
    expect(again.ok, again.failures.join("; ")).toBe(true);
    expect(configText()).toBe(written);
    expect(restarts()).toBe(1);
  });

  it("restarts a running daemon and retries a failed delivery even when the config is already written", async () => {
    // Counts the daemon's recreates (`--force-recreate`); the sidecar's own
    // `up` is the same stream.
    let attempts = 0;
    const step = ingressStep({
      stream: {
        run: async (_cmd, args) => ({
          code: args.includes("--force-recreate") && ++attempts === 1 ? 1 : 0,
          stdout: "",
          stderr: "",
        }),
      },
    });
    const engine = new OnboardingEngine(
      [step],
      adapters(fakeDocker([["daemon", "running"]], null)),
    );
    const first = await engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    expect(first.ok).toBe(false);
    expect(readChecklist(join(root, "state"))!.steps[INGRESS_STEP_ID]!.data!["restart_owed"]).toBe(
      true,
    );
    const second = await engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    expect(second.ok).toBe(true);
    expect(attempts).toBe(2);
  });
});

describe("a hostname belongs to the shape it was given for", () => {
  it("clears a previous named endpoint before a hostname-free ingress choice can create an App", async () => {
    writeFileSync(join(secretsDir, "tunnel_token"), "connector-token\n");
    const f = fake();
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "named", hostname: "review.example.com" });
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "polling" });
    const choices = readChecklist(join(root, "state"))!.choices;
    expect(choices["ingress_hostname"]).toBeNull();
    expect(choices["webhook_url"]).toBeNull();
  });

  it("leaving the named tunnel for quick or polling clears the [server] hostname this step wrote", async () => {
    for (const next of ["quick", "polling"]) {
      writeFileSync(join(secretsDir, "tunnel_token"), "connector-token\n");
      const f = fake();
      await f.engine.runStep(INGRESS_STEP_ID, { choice: "named", hostname: "review.example.com" });
      expect(readTomlKey(configText(), "server", "hostname")).toBe("review.example.com");
      const r = await f.engine.runStep(INGRESS_STEP_ID, { choice: next });
      expect(r.ok, r.failures.join("; ")).toBe(true);
      expect([next, readTomlKey(configText(), "server", "hostname")]).toEqual([next, ""]);
      expect(configText().match(/^hostname = /gm)).toHaveLength(1);
    }
  });

  it("never clears a [server] hostname this step did not write", async () => {
    writeFileSync(join(secretsDir, "tunnel_token"), "connector-token\n");
    // Set by hand, with no hostname ever recorded by the step.
    writeFileSync(
      join(root, "config.toml"),
      setTomlKey(configText(), "server", "hostname", "mine.example.org")!,
    );
    await fake().engine.runStep(INGRESS_STEP_ID, { choice: "polling" });
    expect(readTomlKey(configText(), "server", "hostname")).toBe("mine.example.org");
    // Recorded by the step, then changed by hand: the hand-set value stays.
    await fake().engine.runStep(INGRESS_STEP_ID, {
      choice: "named",
      hostname: "review.example.com",
    });
    writeFileSync(
      join(root, "config.toml"),
      setTomlKey(configText(), "server", "hostname", "edge.example.org")!,
    );
    await fake().engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    expect(readTomlKey(configText(), "server", "hostname")).toBe("edge.example.org");
  });

  it("ignores a hostname argument for the quick tunnel, as the schema says", async () => {
    const before = readTomlKey(configText(), "server", "hostname");
    const result = await fake().engine.runStep(INGRESS_STEP_ID, {
      choice: "quick",
      hostname: "review.example.com",
    });
    expect(result.ok).toBe(true);
    expect(readTomlKey(configText(), "server", "hostname")).toBe(before);
    expect(result.checks.some((c) => c.name === "server-hostname")).toBe(false);
  });

  it("does not hand a named tunnel's domain to ngrok as its reserved domain", async () => {
    writeFileSync(join(secretsDir, "tunnel_token"), "connector-token\n");
    writeFileSync(join(secretsDir, "ngrok_authtoken"), "2abc_token\n");
    const f = fake();
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "named", hostname: "review.example.com" });
    const switched = await f.engine.runStep(INGRESS_STEP_ID, { choice: "ngrok" });
    expect(switched.ok).toBe(true);
    expect(readEnvKey(envText(), "QCR_NGROK_DOMAIN")).toBeNull();
    const report = await fake().engine.reconcile();
    expect(report.demoted.map((d) => d.failures.join(" ")).join(" ")).not.toMatch(/ngrok-domain/);
  });
});

describe("reserved ngrok publication", () => {
  it("refuses a running tunnel publishing a different domain than selected", async () => {
    writeFileSync(join(secretsDir, "ngrok_authtoken"), "stub-token");
    const f = fake(
      fakeDocker(
        [
          ["daemon", "running"],
          ["tunnel-ngrok", "running"],
        ],
        "different.ngrok.app",
      ),
    );
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "ngrok", hostname: "selected.ngrok.app" });
    const result = await f.engine.verifyAll();
    expect(result.ok).toBe(false);
    expect(result.results[0]?.failures.join(" ")).toContain("selected.ngrok.app");
  });
});

// ---- what a run may write, and what it reports ---------------------------------

/** Set choices on the checklist file the next engine reads. */
function seedChoices(choices: Record<string, unknown>): void {
  const dir = join(root, "state", "onboarding");
  mkdirSync(dir, { recursive: true });
  const current = readChecklist(join(root, "state"));
  writeFileSync(
    join(dir, "checklist.json"),
    JSON.stringify(
      current
        ? { ...current, choices: { ...current.choices, ...choices } }
        : {
            version: 1,
            created_at: "2026-08-30T10:00:00Z",
            updated_at: "2026-08-30T10:00:00Z",
            completed_at: null,
            choices,
            steps: {},
          },
    ),
  );
}

describe("the own-account route, as config.toml states it", () => {
  it('refuses a tunnel under [github] auth = "user" in config.toml, though the checklist records no route', async () => {
    const working = patchTomlSection(
      setTomlKey(configText(), "github", "auth", "user")!,
      "ingress",
      '[ingress]\nshape = "polling"\n',
    );
    writeFileSync(join(root, "config.toml"), working);
    expect(() => loadConfig(join(root, "config.toml"))).not.toThrow();
    const refused = await fake().engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    expect(refused.ok).toBe(false);
    expect(refused.failures.join(" ")).toMatch(/own-account GitHub route/);
    // The working config is left exactly as it was: the daemon still loads it.
    expect(configText()).toBe(working);
    expect(() => loadConfig(join(root, "config.toml"))).not.toThrow();
  });

  it('does not pass a legacy "none" for polling when config.toml says auth = "user"', async () => {
    writeFileSync(join(root, "config.toml"), setTomlKey(configText(), "github", "auth", "user")!);
    expect((await fake().engine.runStep(INGRESS_STEP_ID, { choice: "polling" })).ok).toBe(true);
    writeFileSync(
      join(root, "config.toml"),
      patchTomlSection(configText(), "ingress", '[ingress]\nshape = "none"\n'),
    );
    expect((await fake().engine.verifyAll()).ok).toBe(false);
  });
});

describe("the tool says what a call does", () => {
  it("a call without a choice applies a shape, and the schema and the guide text say so", () => {
    const step = ingressStep();
    const params = step.parameters as {
      properties: { choice: { description: string }; hostname: { description: string } };
    };
    expect(params.properties.choice.description).toMatch(/polling default/);
    expect(params.properties.choice.description).not.toMatch(/Omit to have the step list/);
    expect(params.properties.hostname.description).toMatch(/empty string/);
    expect(step.explain).not.toMatch(/no arguments first to read the options out/);
    expect(step.explain).toMatch(/applies/);
  });
});

describe("an ngrok reserved domain the operator drops", () => {
  it("an explicit empty hostname drops the reserved domain chosen before, everywhere it was written", async () => {
    writeFileSync(join(secretsDir, "ngrok_authtoken"), "2abc_token\n");
    const f = fake();
    await f.engine.runStep(INGRESS_STEP_ID, { choice: "ngrok", hostname: "reviews.example.com" });
    const dropped = await f.engine.runStep(INGRESS_STEP_ID, { choice: "ngrok", hostname: "" });
    expect(dropped.ok, dropped.failures.join("; ")).toBe(true);
    // The sidecar's --domain comes from .env: it no longer names the old domain.
    expect(readEnvKey(envText(), "QCR_NGROK_DOMAIN")).toBe("");
    expect(readTomlKey(configText(), "server", "hostname")).toBe("");
    const choices = readChecklist(join(root, "state"))!.choices;
    expect(choices[INGRESS_HOSTNAME_KEY]).toBeNull();
    expect(choices["webhook_url"]).toBeNull();
    expect((await fake().engine.reconcile()).demoted).toEqual([]);
  });
});

describe("the [server] table", () => {
  it("named creates the [server] table its hostname goes in when the config has none", async () => {
    writeFileSync(join(secretsDir, "tunnel_token"), "connector-token\n");
    writeFileSync(join(root, "config.toml"), patchTomlSection(configText(), "server", ""));
    expect(readTomlKey(configText(), "server", "port")).toBeNull();
    const r = await fake().engine.runStep(INGRESS_STEP_ID, {
      choice: "named",
      hostname: "review.example.com",
    });
    expect(r.ok, r.failures.join("; ")).toBe(true);
    expect(readTomlKey(configText(), "server", "hostname")).toBe("review.example.com");
    expect(configText().match(/^\[server\]/gm)).toHaveLength(1);
    // The loader fills the rest of [server] from the shipped defaults.
    expect(loadConfig(join(root, "config.toml")).server).toEqual({
      hostname: "review.example.com",
      port: 8787,
    });
  });

  it("an edit that would leave the config unreadable is refused, and nothing is written", async () => {
    writeFileSync(join(secretsDir, "tunnel_token"), "connector-token\n");
    // An inline server table: a second [server] header would be a duplicate.
    const inline = `server = { port = 8787 }\n[github]\nsecrets_dir = ${JSON.stringify(secretsDir)}\n[daemon]\npoll_interval_s = 300\n`;
    writeFileSync(join(root, "config.toml"), inline);
    const r = await fake().engine.runStep(INGRESS_STEP_ID, {
      choice: "named",
      hostname: "review.example.com",
    });
    expect(r.ok).toBe(false);
    expect(configText()).toBe(inline);
    expect(readdirSync(root)).not.toContain(".env");
  });
});

describe("a missing tunnel credential", () => {
  it("refuses before the working config is replaced or delivered", async () => {
    await fake().engine.runStep(INGRESS_STEP_ID, { choice: "polling" });
    const config = configText();
    const env = envText();
    const streamed: string[][] = [];
    const engine = new OnboardingEngine(
      [
        ingressStep({
          stream: {
            run: async (cmd, args) => {
              streamed.push([cmd, ...args]);
              return { code: 0, stdout: "", stderr: "" };
            },
          },
        }),
      ],
      adapters(fakeDocker([["daemon", "running"]], null)),
    );
    const r = await engine.runStep(INGRESS_STEP_ID, { choice: "ngrok" });
    expect(r.ok).toBe(false);
    expect(r.failures.join(" ")).toMatch(/ngrok_authtoken is missing or empty/);
    expect(configText()).toBe(config);
    expect(envText()).toBe(env);
    expect(streamed).toEqual([]);
    expect(readChecklist(join(root, "state"))!.choices[INGRESS_CHOICE_KEY]).toBe("polling");
  });
});

describe("a compose ingress change reaches the running sidecars", () => {
  function composeRig(rows: Array<[string, string]>, o: { upCode?: number } = {}) {
    const calls: string[][] = [];
    const streamed: string[][] = [];
    const engine = new OnboardingEngine(
      [
        ingressStep({
          stream: {
            run: async (cmd, args) => {
              streamed.push([cmd, ...args]);
              // The daemon's recreate is an `up` too; upCode is the sidecar's.
              const sidecarUp = args.includes("up") && !args.includes("--force-recreate");
              return { code: sidecarUp ? (o.upCode ?? 0) : 0, stdout: "", stderr: "" };
            },
          },
        }),
      ],
      adapters((cmd, args) => {
        if (cmd === "docker" && args.includes("ps"))
          return { code: 0, stdout: psJson(rows), stderr: "" };
        if (cmd === "docker" && args.includes("stop")) return { code: 0, stdout: "", stderr: "" };
        return { code: 1, stdout: "", stderr: "unexpected docker args" };
      }, calls),
    );
    return { engine, calls, streamed };
  }

  it("stops the previous shape's tunnel and starts the chosen one before it says done", async () => {
    writeFileSync(join(secretsDir, "ngrok_authtoken"), "2abc_token\n");
    const rig = composeRig([
      ["daemon", "running"],
      ["tunnel-quick", "running"],
    ]);
    const r = await rig.engine.runStep(INGRESS_STEP_ID, { choice: "ngrok" });
    expect(r.ok, r.failures.join("; ")).toBe(true);
    const compose = ["docker", "compose", "--project-directory", root];
    expect(rig.calls).toContainEqual([
      ...compose,
      "--profile",
      "quick-tunnel",
      "stop",
      "tunnel-quick",
    ]);
    expect(rig.streamed).toContainEqual([
      ...compose,
      "--profile",
      "ngrok",
      "up",
      "-d",
      "--no-deps",
      "tunnel-ngrok",
    ]);
    // MUTATION: apply the ingress shape before deliverConfigChange — this fails.
    const recreate = rig.streamed.findIndex((c) => c.includes("--force-recreate"));
    expect(recreate).toBeGreaterThanOrEqual(0);
    expect(rig.streamed.findIndex((c) => c.includes("tunnel-ngrok"))).toBeGreaterThan(recreate);
  });

  it("a sidecar that does not start keeps the step red and the delivery owed", async () => {
    const rig = composeRig([["daemon", "running"]], { upCode: 1 });
    const r = await rig.engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    expect(r.ok).toBe(false);
    expect(r.failures.join(" ")).toMatch(/tunnel-quick/);
    expect(readChecklist(join(root, "state"))!.steps[INGRESS_STEP_ID]!.data!["restart_owed"]).toBe(
      true,
    );
  });

  it("with the stack down nothing is started: the bring-up starts the chosen sidecar", async () => {
    const rig = composeRig([]);
    const r = await rig.engine.runStep(INGRESS_STEP_ID, { choice: "quick" });
    expect(r.ok, r.failures.join("; ")).toBe(true);
    expect(rig.streamed).toEqual([]);
  });
});

describe("the reminder to re-point an existing App", () => {
  it("a reminder a failed run carried is said again on the next run, and once said on a green run it is done", async () => {
    writeFileSync(join(secretsDir, "tunnel_token"), "connector-token\n");
    writeFileSync(join(secretsDir, "app_id"), "4242\n");
    let restarts = 0;
    const step = ingressStep({
      stream: {
        run: async (_cmd, args) => ({
          code: args.includes("--force-recreate") && ++restarts === 1 ? 1 : 0,
          stdout: "",
          stderr: "",
        }),
      },
    });
    const engine = new OnboardingEngine(
      [step],
      adapters(
        fakeDocker(
          [
            ["daemon", "running"],
            ["tunnel-named", "running"],
          ],
          null,
        ),
      ),
    );
    const input = { choice: "named", hostname: "review.example.com" };
    const failed = await engine.runStep(INGRESS_STEP_ID, input);
    expect(failed.ok).toBe(false);
    const green = await engine.runStep(INGRESS_STEP_ID, input);
    expect(green.ok, green.failures.join("; ")).toBe(true);
    expect(green.checks.find((c) => c.name === "app-webhook-url")?.detail).toMatch(
      /https:\/\/review\.example\.com\/webhook/,
    );
    const again = await engine.runStep(INGRESS_STEP_ID, input);
    expect(again.checks.some((c) => c.name === "app-webhook-url")).toBe(false);
  });
});

describe("the named tunnel on a server", () => {
  const SSH_DOWN: ProcessResult = {
    code: 255,
    stdout: "",
    stderr: "ssh: connect to host review-box port 22: Connection timed out",
  };

  /** ssh to a server whose daemon runs (or whose Docker answers `ps`), and
   * whose cloudflared is `unit` (or answers `systemctl`). */
  function serverRunner(
    unit: string,
    calls: string[][],
    o: { ps?: ProcessResult; systemctl?: ProcessResult } = {},
  ) {
    return (cmd: string, args: string[]): ProcessResult => {
      calls.push([cmd, ...args]);
      const line = args.join(" ");
      if (cmd === "ssh" && line.includes("docker ps"))
        return o.ps ?? { code: 0, stdout: "quickreview-sandbox\n", stderr: "" };
      if (cmd === "ssh" && line.includes("systemctl is-active"))
        return o.systemctl ?? { code: unit === "active" ? 0 : 3, stdout: `${unit}\n`, stderr: "" };
      return { code: 0, stdout: "[]", stderr: "" };
    };
  }

  async function namedOnServer(
    unit: string,
    o: { ps?: ProcessResult; systemctl?: ProcessResult } = {},
  ) {
    writeFileSync(join(secretsDir, "tunnel_token"), "connector-token\n");
    // The config is already written: this run has nothing to ship.
    await fake().engine.runStep(INGRESS_STEP_ID, {
      choice: "named",
      hostname: "review.example.com",
    });
    seedChoices({ topology: "vm", vm_ssh_alias: "review-box" });
    const calls: string[][] = [];
    const engine = new OnboardingEngine(
      [ingressStep({ stream: { run: async () => ({ code: 0, stdout: "", stderr: "" }) } })],
      adapters(serverRunner(unit, calls, o)),
    );
    const r = await engine.runStep(INGRESS_STEP_ID, {
      choice: "named",
      hostname: "review.example.com",
    });
    return { r, calls };
  }

  it("a deployed server whose cloudflared is not running is not done: provision installs it", async () => {
    const { r } = await namedOnServer("inactive");
    expect(r.ok).toBe(false);
    const said = r.failures.join(" ");
    expect(said).toMatch(/cloudflared on review-box is inactive/);
    expect(said).toMatch(/vm_inventory/);
    expect(said).toMatch(/vm_deploy step with mode: "provision"/);
  });

  it("with cloudflared active on the server the named tunnel is done", async () => {
    const { r, calls } = await namedOnServer("active");
    expect(r.ok, r.failures.join("; ")).toBe(true);
    expect(calls.some((c) => c.join(" ").includes("systemctl is-active cloudflared"))).toBe(true);
  });

  it("a server whose Docker cannot be asked says the tunnel is unknown: not red, not green, and nothing acts on it", async () => {
    const { r, calls } = await namedOnServer("inactive", { ps: SSH_DOWN });
    const check = r.checks.find((c) => c.name === "tunnel-service");
    expect(check).toMatchObject({ ok: true, unknown: true });
    expect(check!.detail).toMatch(/^unknown: .*Connection timed out/);
    expect(check!.detail).not.toMatch(/provision|systemctl restart/);
    expect(renderChecks(r.checks)).toMatch(/^\? tunnel-service — unknown/m);
    expect(r.failures.join(" ")).not.toMatch(/tunnel-service/);
    // No action on it: cloudflared is not probed and no delivery is owed.
    expect(calls.some((c) => c.join(" ").includes("systemctl"))).toBe(false);
    expect(readChecklist(join(root, "state"))!.steps[INGRESS_STEP_ID]!.data!["restart_owed"]).toBe(
      false,
    );
  });

  it("a cloudflared service that cannot be read is unknown, never the provision fix", async () => {
    const { r } = await namedOnServer("inactive", { systemctl: SSH_DOWN });
    const check = r.checks.find((c) => c.name === "tunnel-service");
    expect(check).toMatchObject({ ok: true, unknown: true });
    expect(check!.detail).not.toMatch(/provision/);
  });
});
