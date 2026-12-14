// cmdChecklist's wiring: which state it opens and which shape of ingress it
// probes. The probes themselves are tests/checklist.test.ts; here runChecklist
// is replaced by a capture, so nothing listens, spawns or reaches GitHub.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ChecklistDeps } from "../src/checklist.js";
import { cmdChecklist } from "../src/cliops.js";
import type { Config } from "../src/config.js";
import { daemonHome } from "../src/homes.js";
import { StateStore } from "../src/state.js";
import type { ProductionParts } from "../src/wire.js";

const fixture = vi.hoisted(() => ({
  root: "",
  cfg: null as unknown,
  deps: null as unknown,
  derived: [] as number[],
}));
vi.mock("../src/config.js", async (original) => {
  const real = await original<typeof import("../src/config.js")>();
  return { ...real, sandboxRoot: () => fixture.root, loadConfig: () => fixture.cfg };
});
vi.mock("../src/wire.js", () => ({
  buildParts: () => {
    throw new Error("the test hands cmdChecklist its parts");
  },
}));
vi.mock("../src/checklist.js", async (original) => ({
  ...(await original<typeof import("../src/checklist.js")>()),
  // The store closes when cmdChecklist returns, so read it here.
  runChecklist: async (deps: ChecklistDeps) => {
    fixture.deps = deps;
    fixture.derived = await deps.queue.derivedQueue();
    return { results: [], report: "", exitCode: 0 };
  },
}));

const { loadConfig: realLoadConfig } =
  await vi.importActual<typeof import("../src/config.js")>("../src/config.js");
const baseCfg: Config = realLoadConfig(resolve(process.cwd(), "tests/fixtures/config.toml"));
const parts = { adapter: {} } as unknown as ProductionParts;
let tmp = "";

afterEach(() => {
  vi.unstubAllEnvs();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

function queuedPr(path: string, pr: number): void {
  const store = new StateStore(path);
  try {
    store.upsertPr({
      number: pr,
      state: "queued",
      head_sha: "abc",
      title: "t",
      author: "someone",
      trigger_ts: null,
      stale_recheck: 0,
      migration_gate: 0,
    });
  } finally {
    store.close();
  }
}

// `qcr install where` advertises the operator verbs' state database — the
// daemon home for a package-manager install. The checklist opened
// `<root>/state/state.db` inside the package instead.
// MUTATION: open `join(root, "state", "state.db")` in cmdChecklist again — this fails.
it("in a package-manager install, opens the state database the operator verbs advertise", async () => {
  tmp = mkdtempSync(join(tmpdir(), "qcr-checklist-installed-"));
  const pkg = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
  mkdirSync(join(pkg, "state"), { recursive: true });
  vi.stubEnv("QCR_STATE_HOME", join(tmp, "state-home"));
  vi.stubEnv("XDG_STATE_HOME", join(tmp, "xdg-state"));
  const home = daemonHome();
  mkdirSync(home, { recursive: true });
  queuedPr(join(home, "state.db"), 4711);
  fixture.root = pkg;
  fixture.cfg = baseCfg;
  expect(await cmdChecklist(parts)).toBe(0);
  expect(fixture.derived).toEqual([4711]);
  const deps = fixture.deps as ChecklistDeps;
  expect(deps.restart.statusPath).toBe(join(home, "status.json"));
  expect(deps.digest.statusPath).toBe(join(home, "status.json"));
  // The daemon's digests and wake drop-boxes are where the state is, too.
  // MUTATION: read `join(root, "digest")` in cmdChecklist again, or let the
  // ping-pong probe write `join(root, "inject")` — this fails.
  expect(deps.digest.digestDir).toBe(join(home, "digest"));
  expect(deps.pingPong.injectDir).toBe(join(home, "inject"));
});

// A polling-only install has no webhook secret and its route refuses every
// delivery: the probe is told so, and no secret is read.
// MUTATION: drop `polling: !webhooksEnabled(cfg)` from cmdChecklist — this fails.
it("probes a polling-only install as one that takes no webhooks", async () => {
  tmp = mkdtempSync(join(tmpdir(), "qcr-checklist-polling-"));
  mkdirSync(join(tmp, "state"), { recursive: true });
  const secrets = join(tmp, "secrets");
  mkdirSync(secrets, { recursive: true });
  writeFileSync(join(secrets, "webhook_secret"), "stale-secret\n");
  fixture.root = tmp;
  fixture.cfg = {
    ...baseCfg,
    github: { ...baseCfg.github, secrets_dir: secrets },
    ingress: { ...baseCfg.ingress, shape: "polling" },
  };
  await cmdChecklist(parts);
  const tunnel = (fixture.deps as ChecklistDeps).tunnel;
  expect(tunnel.polling).toBe(true);
  expect(tunnel.webhookSecret).toBe("");

  fixture.cfg = {
    ...baseCfg,
    github: { ...baseCfg.github, secrets_dir: secrets },
    ingress: { ...baseCfg.ingress, shape: "none" },
  };
  await cmdChecklist(parts);
  const webhook = (fixture.deps as ChecklistDeps).tunnel;
  expect(webhook.polling).toBe(false);
  expect(webhook.webhookSecret).toBe("stale-secret");
});
