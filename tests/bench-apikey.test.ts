// The benchmark's API-KEY route: an outsider re-runs the benchmark
// with their own OpenAI / Anthropic key instead of a pi ChatGPT login volume.
// Proven by construction — no review, judge or model call runs here:
//
//   1. the route is one switch (QCR_BENCH_AUTH), unknown values refused;
//   2. on it every `openai-codex/` spec becomes `openai/` (the same model on
//      the public API), from a config that pins the benchmark's model (the one
//      this file writes: the shipped config.example.toml pins none) through
//      the levers, into the fingerprint and the BUILT lens agents. The rewrite
//      is the bench's own (src/bench/keyroute.ts, applied by the bench's
//      `contextFor`): the review core's context does not make it, and no
//      module outside the bench imports it;
//   3. no login is read, the keys reach pi by name, and nothing changes on the
//      login route (every published fingerprint and judge label is stable);
//   4. a keyed run can never mix with the published login runs: its
//      fingerprint carries `auth`, its judge label keeps the provider;
//   5. the host side mounts no login volume on the route and keeps the key
//      file off every argv; the third-party arms' bridges and the Codex
//      driver have a keyed path.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  apiKeyEnv,
  authFingerprint,
  benchAuthMode,
  benchProvider,
  digitalOceanModels,
  googleModels,
  modelForAuth,
  syncBenchAuth,
} from "../src/bench/auth.js";
import * as benchAuth from "../src/bench/auth.js";
import * as keyroute from "../src/bench/keyroute.js";
import { codexDriverArgv, codexDriverEnv } from "../src/bench/codex.js";
import { judgeLabel } from "../src/bench/defectjudge.js";
import { safeId, type BenchCase } from "../src/bench/aacr.js";
import {
  contextFor,
  prepareReviewCases,
  recordUnprefetched,
  runFingerprint,
  withAuthModels,
  type CaseSummary,
} from "../src/bench/runner.js";
import {
  buildAgents,
  identityVars,
  PASS_ADDENDA,
} from "@quickchatai/pi-quickreview/src/include.js";
import { contextFrom } from "@quickchatai/pi-quickreview/src/engine/context.js";
import { isPinned } from "@quickchatai/pi-quickreview/src/reviewconfig.js";
import { LEGACY_TIER_NAMES } from "@quickchatai/pi-quickreview/src/types.js";
import { loadConfig } from "../src/config.js";
import { EXTENSION_DIRS, SRC_DIRS } from "./helpers/source-trees.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXAMPLE = join(ROOT, "config.example.toml");

/**
 * A config that pins the benchmark's model, as a benchmark image bakes one:
 * the shipped example with the review's model and its three tiers named, in
 * the keys such an image carries (`default` and `conversation`, the older
 * spellings of `[models] model`). The shipped example itself pins nothing, so
 * the key route would have no spec to move.
 */
const PINNED_TEXT = readFileSync(EXAMPLE, "utf8")
  .replace(
    /^# model = "provider\/id"$/m,
    'default = "openai-codex/gpt-6.1-sol"\nconversation = "openai-codex/gpt-6.1-sol"',
  )
  .replace(
    /^# "(light|standard)" = "provider\/id:medium"$/gm,
    '"$1" = "openai-codex/gpt-6.1-sol:medium"',
  )
  .replace(/^# "deep" = "provider\/id:high"$/m, '"deep" = "openai-codex/gpt-6.1-sol:high"');
const PINNED_DIR = mkdtempSync(join(tmpdir(), "bench-apikey-config-"));
const PINNED = join(PINNED_DIR, "config.toml");
writeFileSync(PINNED, PINNED_TEXT);
afterAll(() => rmSync(PINNED_DIR, { recursive: true, force: true }));

/** Run `fn` with env vars set, restoring them after. */
function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("the switch", () => {
  it("Google admits the Gemini route and forwards only GEMINI_API_KEY", () => {
    expect(benchProvider({ QCR_BENCH_PROVIDER: "google" })).toBe("google");
    expect(() => benchProvider({ QCR_BENCH_PROVIDER: "other" })).toThrow(/google/);
    const env = {
      QCR_BENCH_PROVIDER: "google",
      GEMINI_API_KEY: "fake-gemini",
      DIGITALOCEAN_API_KEY: "fake-gradient",
      OPENAI_API_KEY: "fake-openai",
    };
    expect(apiKeyEnv("api-key", env)).toEqual({ GEMINI_API_KEY: "fake-gemini" });
    expect(apiKeyEnv("login", env)).toEqual({});
  });

  it("Google provisions Argon on pi's built-in google provider and fingerprints it apart from DigitalOcean", () => {
    const tmp = mkdtempSync(join(tmpdir(), "bench-google-"));
    try {
      withEnv({ QCR_BENCH_PROVIDER: "google", GEMINI_API_KEY: "fake-secret" }, () => {
        const fp = authFingerprint("api-key");
        expect(fp.inference?.provider).toBe("google");
        expect(JSON.stringify(fp)).not.toContain("fake-secret");
        syncBenchAuth({
          srcDir: join(tmp, "absent"),
          dstDir: tmp,
          root: "/r",
          needMs: 0,
          mode: "api-key",
        });
        const models = JSON.parse(readFileSync(join(tmp, "models.json"), "utf8"));
        expect(models).toEqual(googleModels());
        // Added to the BUILT-IN provider: no baseUrl or key of its own, the native Gemini API.
        expect(Object.keys(models.providers)).toEqual(["google"]);
        expect(models.providers.google.baseUrl).toBeUndefined();
        const argon = models.providers.google.models.find(
          (m: { id: string }) => m.id === "gemini-4-argon",
        );
        expect(argon.api).toBe("google-generative-ai");
      });
      withEnv({ QCR_BENCH_PROVIDER: "digitalocean", DIGITALOCEAN_API_KEY: "x" }, () => {
        expect(authFingerprint("api-key").inference?.provider).toBe("digitalocean");
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // The introductory rates ended on 2026-11-30 (bench/aacr/docs/DIGITALOCEAN.md);
  // the open-model gate's table prices the same model (models.py says they agree).
  // MUTATION: restore the introductory input rate of 2 in googleModels — this fails.
  it("prices Argon at Google's list rates, the same in the open-model gate's table", () => {
    const argon = googleModels().providers.google.models.find((m) => m.id === "gemini-4-argon")!;
    expect(argon.cost).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 });
    const table = readFileSync(join(ROOT, "bench", "aacr", "openmodels", "models.py"), "utf8");
    const row = /"gemini-4-argon":.*"price": \{([^}]*)\}/.exec(table)?.[1] ?? "";
    const price = Object.fromEntries(
      [...row.matchAll(/"(\w+)": ([\d.]+)/g)].map((m) => [m[1], Number(m[2])]),
    );
    expect(price).toEqual({ input: 4, output: 20, cacheRead: 0.2 });
  });

  it("DigitalOcean admits only the named provider and forwards only its credential", () => {
    expect(benchProvider({})).toBeUndefined();
    expect(() => benchProvider({ QCR_BENCH_PROVIDER: "other" })).toThrow(/digitalocean/);
    const env = {
      QCR_BENCH_PROVIDER: "digitalocean",
      DIGITALOCEAN_API_KEY: "fake-gradient",
      OPENAI_API_KEY: "fake-openai",
    };
    expect(apiKeyEnv("api-key", env)).toEqual({ DIGITALOCEAN_API_KEY: "fake-gradient" });
    expect(apiKeyEnv("login", env)).toEqual({});
  });

  it("DigitalOcean fingerprints provider settings without credentials and provisions pi in its private directory", () => {
    const tmp = mkdtempSync(join(tmpdir(), "bench-gradient-"));
    try {
      withEnv({ QCR_BENCH_PROVIDER: "digitalocean", DIGITALOCEAN_API_KEY: "fake-secret" }, () => {
        const fp = authFingerprint("api-key");
        expect(fp.inference?.provider).toBe("digitalocean");
        expect(fp.inference?.config_sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(JSON.stringify(fp)).not.toContain("fake-secret");
        const changedKey = withEnv({ DIGITALOCEAN_API_KEY: "different-secret" }, () =>
          authFingerprint("api-key"),
        );
        expect(changedKey).toEqual(fp);
        syncBenchAuth({
          srcDir: join(tmp, "absent"),
          dstDir: tmp,
          root: "/r",
          needMs: 0,
          mode: "api-key",
        });
        const models = readFileSync(join(tmp, "models.json"), "utf8");
        expect(JSON.parse(models)).toEqual(digitalOceanModels());
        expect(models).toContain("${DIGITALOCEAN_API_KEY}");
        expect(models).not.toContain("fake-secret");
        expect(statSync(join(tmp, "models.json")).mode & 0o777).toBe(0o600);
      });
      withEnv({ QCR_BENCH_PROVIDER: undefined }, () => {
        syncBenchAuth({
          srcDir: join(tmp, "absent"),
          dstDir: tmp,
          root: "/r",
          needMs: 0,
          mode: "api-key",
        });
        expect(existsSync(join(tmp, "models.json"))).toBe(false);
        expect(authFingerprint("api-key")).toEqual({ auth: "api-key" });
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
  it("QCR_BENCH_AUTH: unset/login = the login route, api-key = the key route, anything else refused", () => {
    expect(benchAuthMode({})).toBe("login");
    expect(benchAuthMode({ QCR_BENCH_AUTH: "login" })).toBe("login");
    expect(benchAuthMode({ QCR_BENCH_AUTH: " api-key " })).toBe("api-key");
    expect(() => benchAuthMode({ QCR_BENCH_AUTH: "apikey" })).toThrow(/login \| api-key/);
  });

  it("only openai-codex/ moves, and only on the key route", () => {
    expect(modelForAuth("openai-codex/gpt-6.1-sol:high", "api-key")).toBe(
      "openai/gpt-6.1-sol:high",
    );
    expect(modelForAuth("openai-codex/gpt-6.1-sol:high", "login")).toBe(
      "openai-codex/gpt-6.1-sol:high",
    );
    expect(modelForAuth("anthropic/claude-opus-5-5", "api-key")).toBe("anthropic/claude-opus-5-5");
    expect(modelForAuth("openai/gpt-6-sol", "api-key")).toBe("openai/gpt-6-sol");
  });

  it("the keys pass by name on the key route, and not at all on the login route", () => {
    const env = { OPENAI_API_KEY: "sk-o", ANTHROPIC_API_KEY: "sk-a", OTHER: "x" };
    expect(apiKeyEnv("login", env)).toEqual({});
    expect(apiKeyEnv("api-key", env)).toEqual({
      OPENAI_API_KEY: "sk-o",
      ANTHROPIC_API_KEY: "sk-a",
    });
    expect(authFingerprint("login")).toEqual({});
    expect(authFingerprint("api-key")).toEqual({ auth: "api-key" });
  });
});

describe("no login is read on the key route", () => {
  it("syncBenchAuth writes an EMPTY auth.json and the sandbox settings, reading nothing", () => {
    const tmp = mkdtempSync(join(tmpdir(), "bench-apikey-"));
    try {
      const dst = join(tmp, "agent");
      const r = syncBenchAuth({
        srcDir: join(tmp, "no-such-volume"),
        dstDir: dst,
        root: "/r",
        needMs: 10 ** 9,
        mode: "api-key",
      });
      expect(r.expiresAt).toBeNull();
      expect(JSON.parse(readFileSync(join(dst, "auth.json"), "utf8"))).toEqual({});
      expect(statSync(join(dst, "auth.json")).mode & 0o777).toBe(0o600);
      expect(readdirSync(dst).sort()).toEqual(["auth.json", "settings.json", "trust.json"]);
      // …while the login route still refuses a missing login, and says how to avoid it.
      expect(() =>
        syncBenchAuth({
          srcDir: join(tmp, "none"),
          dstDir: dst,
          root: "/r",
          needMs: 0,
          mode: "login",
        }),
      ).toThrow(/QCR_BENCH_AUTH=api-key/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("dry config check: a pinned config on the key route", () => {
  const saved = process.env.QCR_CONFIG;
  process.env.QCR_CONFIG = PINNED;
  afterAll(() => {
    if (saved === undefined) delete process.env.QCR_CONFIG;
    else process.env.QCR_CONFIG = saved;
  });

  // The config under test really pins: every line this file rewrote is there.
  it("the config this file writes pins the review's model and all three tiers", () => {
    expect(PINNED_TEXT).toMatch(/^default = "openai-codex\//m);
    expect(PINNED_TEXT).toMatch(/^conversation = "openai-codex\//m);
    for (const t of Object.values(LEGACY_TIER_NAMES))
      expect(PINNED_TEXT).toMatch(new RegExp(`^"${t}" = "openai-codex/`, "m"));
    const { models } = contextFor(ROOT, "").cfg;
    expect([models.model, ...Object.values(models.tiers)].every(isPinned)).toBe(true);
  });

  it("every model spec of a pinned config (and of a --config lever) runs as openai/", () => {
    const login = contextFor(ROOT, "").cfg;
    const keyed = withEnv(
      { QCR_BENCH_AUTH: "api-key" },
      () => contextFor(ROOT, "", "models.tiers.sol-med=openai-codex/gpt-6-sol:medium").cfg,
    );
    const specs = (c: typeof login) => [c.models.model, ...Object.values(c.models.tiers)];
    // The published route is untouched: the config's own provider.
    expect(specs(login).every((s) => s.startsWith("openai-codex/"))).toBe(true);
    expect(specs(keyed).every((s) => s.startsWith("openai/"))).toBe(true);
    expect(keyed.models.tiers["standard"]).toBe("openai/gpt-6-sol:medium");
    // Same model ids and levels — only the provider moved.
    const plain = withEnv({ QCR_BENCH_AUTH: "api-key" }, () => contextFor(ROOT, "").cfg);
    expect(specs(plain).map((s) => s.replace(/^openai\//, ""))).toEqual(
      specs(login).map((s) => s.replace(/^openai-codex\//, "")),
    );
    // withAuthModels is the identity on the login route.
    expect(withAuthModels(login, "login")).toBe(login);
  });

  // MUTATION: put `withAuthModels` back into the core's contextFrom
  // (packages/pi-plugin/src/engine/context.ts) - a shipped review would rewrite
  // a pin by the bench's switch, and this fails.
  it("the review core's own context is not rewritten: the switch is the bench's alone", () => {
    const core = withEnv(
      { QCR_BENCH_AUTH: "api-key" },
      () =>
        contextFrom(
          ROOT,
          { cfg: loadConfig(PINNED), toml: PINNED_TEXT },
          "",
          "models.pass_models.pass-baseline=openai-codex/gpt-6-sol",
        ).cfg,
    );
    const specs = [
      core.models.model,
      ...Object.values(core.models.tiers),
      ...Object.values(core.models.pass_models),
    ];
    expect(specs.length).toBeGreaterThanOrEqual(5);
    expect(specs.every((s) => s.startsWith("openai-codex/"))).toBe(true);
  });

  // MUTATION: return `installContextFor(...)` as it is from the bench's
  // contextFor (src/bench/runner.ts) - a keyed run keeps the login provider's
  // specs, and "every model spec of a pinned config ... runs as openai/" above
  // fails with this one.
  it("the bench's contextFor is where the rewrite is applied, through the bench's own key route", () => {
    expect(withAuthModels).toBe(keyroute.withAuthModels);
    for (const name of ["apiKeyEnv", "benchAuthMode", "benchProvider", "modelForAuth"] as const)
      expect(benchAuth[name], name).toBe(keyroute[name]);
    // The route's two key names are its own: no table of the core's is read.
    expect(keyroute.KEY_ROUTE_PROVIDERS).toEqual({
      digitalocean: "DIGITALOCEAN_API_KEY",
      google: "GEMINI_API_KEY",
    });
    // A config that pins nothing has nothing to move: a spec with no model
    // part names no provider.
    const login = contextFor(ROOT, "").cfg;
    const unpinned = structuredClone(login);
    unpinned.models.model = ":high";
    unpinned.models.tiers["deep"] = "";
    const keyed = withAuthModels(unpinned, "api-key");
    expect(keyed.models.model).toBe(":high");
    expect(keyed.models.tiers["deep"]).toBe("");
    expect(keyed.models.tiers["standard"]).toMatch(/^openai\//);
  });

  it("a per-pass model override (models.pass_models) runs as openai/ too", () => {
    const keyed = withEnv(
      { QCR_BENCH_AUTH: "api-key" },
      () => contextFor(ROOT, "", "models.pass_models.pass-baseline=openai-codex/gpt-6-sol").cfg,
    );
    expect(keyed.models.pass_models["pass-baseline"]).toBe("openai/gpt-6-sol");
    const login = contextFor(
      ROOT,
      "",
      "models.pass_models.pass-baseline=openai-codex/gpt-6-sol",
    ).cfg;
    expect(login.models.pass_models["pass-baseline"]).toBe("openai-codex/gpt-6-sol");
  });

  it("the BUILT lens agents carry openai/ specs — what pi's subagents actually run", () => {
    const cfg = withEnv({ QCR_BENCH_AUTH: "api-key" }, () => contextFor(ROOT, "").cfg);
    const out = mkdtempSync(join(tmpdir(), "bench-apikey-agents-"));
    try {
      buildAgents(join(ROOT, "agents"), out, {
        root: ROOT,
        tiers: cfg.models.tiers,
        riskPasses: cfg.models.risk_passes,
        validateTier: cfg.models.validate_tier,
        vars: identityVars(cfg),
        addenda: [...PASS_ADDENDA],
      });
      const models = readdirSync(out)
        .filter((f) => f.endsWith(".md"))
        .map((f) => /^model:\s*(\S+)/m.exec(readFileSync(join(out, f), "utf8"))?.[1] ?? "");
      expect(models.length).toBeGreaterThan(10);
      for (const m of models) expect(m, m).toMatch(/^openai\//);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("the GLM run configuration reaches every built lens and the validator", () => {
    const model = "digitalocean/glm-5.3-flash";
    const overrides = `models.default=${model},models.conversation=${model},models.tiers.terra-med=${model}:medium,models.tiers.sol-med=${model}:medium,models.tiers.sol-high=${model}:high`;
    const cfg = withEnv(
      { QCR_BENCH_AUTH: "api-key", QCR_BENCH_PROVIDER: "digitalocean" },
      () => contextFor(ROOT, "", overrides).cfg,
    );
    expect(cfg.models.model).toBe(model);
    const out = mkdtempSync(join(tmpdir(), "bench-glm-agents-"));
    try {
      buildAgents(join(ROOT, "agents"), out, {
        root: ROOT,
        tiers: cfg.models.tiers,
        riskPasses: cfg.models.risk_passes,
        validateTier: cfg.models.validate_tier,
        vars: identityVars(cfg),
        addenda: [...PASS_ADDENDA],
      });
      const files = readdirSync(out).filter((f) => f.endsWith(".md"));
      expect(files.length).toBeGreaterThan(10);
      expect(files).toContain("pass-validate--deep.md");
      for (const file of files) {
        const spec = /^model:\s*(\S+)/m.exec(readFileSync(join(out, file), "utf8"))?.[1];
        expect(spec, file).toMatch(/^digitalocean\/glm-5\.3-flash:(medium|high)$/);
      }
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("a keyed run's fingerprint differs from the login run's, so --resume never mixes them", () => {
    const login = contextFor(ROOT, "").cfg;
    const keyedFp = withEnv({ QCR_BENCH_AUTH: "api-key" }, () =>
      runFingerprint(contextFor(ROOT, "").cfg, ""),
    );
    const loginFp = runFingerprint(login, "");
    expect(loginFp).not.toHaveProperty("auth");
    expect(keyedFp.auth).toBe("api-key");
    expect(keyedFp.conversation).toMatch(/^openai\//);
  });

  it("with no model pin, two logins holding different providers fingerprint apart; a pinned run's is unchanged", () => {
    const pinned = contextFor(ROOT, "").cfg;
    const unpinned = { ...pinned, models: { ...pinned.models, model: "" } };
    const fp = (cfg: typeof pinned, login: string, auth?: string) =>
      withEnv({ QCR_BENCH_LOGIN: login, QCR_BENCH_AUTH: auth, QCR_BENCH_PROVIDER: undefined }, () =>
        runFingerprint(cfg, ""),
      );
    // MUTATION: return {} from loginFingerprint (src/bench/auth.ts) — this fails
    expect(fp(unpinned, "openai-codex").login).toBe("openai-codex");
    expect(fp(unpinned, "openai-codex")).not.toEqual(fp(unpinned, "anthropic"));
    // a pin is the model whatever the login holds: the published fingerprint stays
    expect(fp(pinned, "openai-codex")).not.toHaveProperty("login");
    expect(fp(pinned, "openai-codex")).toEqual(fp(pinned, "anthropic"));
    // the key route names its own route, never a login
    expect(fp(unpinned, "openai-codex", "api-key")).not.toHaveProperty("login");
  });

  it("bench.sh hands the QuickReview arm's init and case containers the login's provider ids, never the login", () => {
    // The real script against a stub `docker` that logs its argv and answers
    // the provider read: no container runs.
    const tmp = mkdtempSync(join(tmpdir(), "bench-login-ids-"));
    try {
      const bin = join(tmp, "bin");
      mkdirSync(bin);
      const log = join(tmp, "docker.log");
      writeFileSync(
        join(bin, "docker"),
        `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\n` +
          `[[ "$*" == *"--entrypoint node"* ]] && echo anthropic,openai-codex\nexit 0\n`,
      );
      chmodSync(join(bin, "docker"), 0o755);
      const runOf = (phase: string, run: string, auth?: string): string => {
        const env: NodeJS.ProcessEnv = {
          PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          HOME: tmp,
          QCR_BENCH_RUNS_DIR: join(tmp, "runs"),
          QCR_BENCH_OPENAI_ENV: join(tmp, "openai.env"),
        };
        if (auth !== undefined) env["QCR_BENCH_AUTH"] = auth;
        if (auth === "api-key") writeFileSync(join(tmp, "openai.env"), "OPENAI_API_KEY=x\n");
        const r = spawnSync(
          "bash",
          [
            join(ROOT, "bench", "aacr", "bench.sh"),
            "review",
            "--phase",
            phase,
            "--run",
            run,
            "--set",
            "smoke",
            "--resume",
          ],
          { env, encoding: "utf8" },
        );
        expect(r.status, r.stderr).toBe(0);
        const calls = readFileSync(log, "utf8").trim().split("\n");
        return calls.filter((l) => l.startsWith("run ")).at(-1)!;
      };
      // MUTATION: drop login_env from the init phase in bench.sh — this fails
      const init = runOf("init", "l-init");
      expect(init).toContain("-e QCR_BENCH_LOGIN=anthropic,openai-codex");
      expect(init).not.toContain("pi-agent-src");
      expect(runOf("case", "l-case")).toContain("-e QCR_BENCH_LOGIN=anthropic,openai-codex");
      expect(runOf("finish", "l-finish")).not.toContain("QCR_BENCH_LOGIN");
      expect(runOf("init", "k-init", "api-key")).not.toContain("QCR_BENCH_LOGIN");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("a keyed resume's init keeps every case the keyed case containers finished; a changed lever drops exactly its own", () => {
    // What the review command computes, in init and in every case container:
    // runFingerprint over contextFor, with the environment bench.sh gives it.
    const fingerprint = (overrides = "") =>
      runFingerprint(contextFor(ROOT, "", overrides).cfg, "", overrides);
    const keyed = withEnv({ QCR_BENCH_AUTH: "api-key" }, () => fingerprint());
    const keyedLever = withEnv({ QCR_BENCH_AUTH: "api-key" }, () =>
      fingerprint("review.nits=open"),
    );
    const out = mkdtempSync(join(tmpdir(), "bench-apikey-resume-"));
    try {
      const cases = ["o__r@1", "o__r@2", "o__r@3"].map(
        (instance_id) => ({ instance_id }) as BenchCase,
      );
      const finished = (c: BenchCase, fp: typeof keyed): void => {
        const dir = join(out, "cases", safeId(c.instance_id));
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "case-summary.json"),
          JSON.stringify({ instance_id: c.instance_id, status: "ok", fingerprint: fp }),
        );
        mkdirSync(join(out, "results", "all"), { recursive: true });
        writeFileSync(join(out, "results", "all", `${safeId(c.instance_id)}.json`), "{}\n");
      };
      finished(cases[0]!, keyed);
      finished(cases[1]!, keyedLever);
      recordUnprefetched(out, cases[2]!, "o__r@3: not prefetched", keyed);
      const present = () =>
        cases
          .filter((c) => existsSync(join(out, "cases", safeId(c.instance_id), "case-summary.json")))
          .map((c) => c.instance_id);

      // init on the key route, the shipped levers: the lever's case goes, the rest stay
      const dropped = withEnv({ QCR_BENCH_AUTH: "api-key" }, () =>
        prepareReviewCases(out, cases, { resume: true, fingerprint: fingerprint() }, () => {}),
      );
      expect(dropped).toEqual(["o__r@2"]);
      expect(present()).toEqual(["o__r@1", "o__r@3"]);
      const failed = JSON.parse(
        readFileSync(join(out, "cases", safeId("o__r@3"), "case-summary.json"), "utf8"),
      ) as CaseSummary;
      expect(failed.status).toBe("failed");
      expect(existsSync(join(out, "results", "all", `${safeId("o__r@3")}.json`))).toBe(true);
      // and a second keyed init drops nothing more
      expect(
        withEnv({ QCR_BENCH_AUTH: "api-key" }, () =>
          prepareReviewCases(out, cases, { resume: true, fingerprint: fingerprint() }, () => {}),
        ),
      ).toEqual([]);
      // An init WITHOUT the route (no QCR_BENCH_AUTH) computes the login
      // fingerprint and would drop every keyed case — why bench.sh gives it the route.
      expect(withEnv({ QCR_BENCH_AUTH: undefined }, () => fingerprint())).not.toEqual(keyed);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("the key route stays in the bench", () => {
  /** Every .ts file under `dir`, repo-relative. */
  const sources = (dir: string): string[] =>
    readdirSync(join(ROOT, dir), { recursive: true })
      .map((f) => join(dir, String(f)))
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts") && !f.includes("node_modules"));
  /** Does the file import a module named keyroute (statically or by `import()`)? */
  const importsKeyRoute = (rel: string): boolean =>
    /(?:\bfrom|\bimport\s*\()\s*["'][^"']*\bkeyroute\.js["']/.test(
      readFileSync(join(ROOT, rel), "utf8"),
    );

  // The published package leaves src/bench/ out (tests/cli-install-smoke.test.ts
  // packs it and runs it), so a shipped module that imported the key route
  // would not load. This is the same rule on the source tree.
  // MUTATION: import `withAuthModels` from the bench's keyroute.js in
  // src/reviewcontext.ts, or move keyroute.ts back under
  // packages/pi-plugin/src/engine/ and import it from context.ts - this fails.
  it("no module outside src/bench/ imports it, and the core holds no key route of its own", () => {
    const all = [...SRC_DIRS, ...EXTENSION_DIRS].flatMap(sources);
    expect(all.length).toBeGreaterThan(300);
    const importers = all.filter(importsKeyRoute);
    // The walk sees an import when there is one: the bench's own.
    expect(importers).toEqual(expect.arrayContaining(["src/bench/auth.ts", "src/bench/runner.ts"]));
    expect(importers.filter((f) => !f.startsWith("src/bench/"))).toEqual([]);
    expect(all.filter((f) => /(^|\/)keyroute\.ts$/.test(f))).toEqual(["src/bench/keyroute.ts"]);
  });
});

describe("the open-model preflight's model check (openbench.sh, modelspecs.py)", () => {
  // The preflight refuses a run where a reviewer model spec would still name
  // another model. It reads the image's baked config.toml and the run's
  // levers as text, so it folds a tier's key itself, on both sides: the
  // reviewer applies a lever under either spelling to a config under either.
  const openbench = readFileSync(join(ROOT, "bench", "aacr", "openmodels", "openbench.sh"), "utf8");
  const script = join(ROOT, "bench", "aacr", "openmodels", "modelspecs.py");
  const model = "digitalocean/glm-5.3-flash";
  // The run's own levers, as openbench.sh writes them: the model on every role and tier.
  const written = /^MODEL_CONFIG="([^"\n]+)"$/m.exec(openbench)?.[1];
  const levers = (written ?? "").replaceAll("$M", model);
  const tiersOf = (over: string) =>
    over
      .split(",")
      .map((p) => /^models\.tiers\.([^=]+)=/.exec(p)?.[1])
      .filter((t): t is string => t !== undefined);
  const check = (config: string, over: string) => {
    const r = spawnSync("python3", ["-I", script, over, model], {
      input: config,
      encoding: "utf8",
    });
    return { code: r.status, out: r.stdout.trim() };
  };
  const config = (tiers: readonly string[], extra = "") =>
    [
      "[models]",
      'default = "openai-codex/gpt-6.1-sol"',
      'conversation = "openai-codex/gpt-6.1-sol"',
      "[models.tiers]",
      ...tiers.map((t) => `"${t}" = "openai-codex/gpt-6.1-sol:medium"`),
      extra,
    ].join("\n");
  const older = Object.keys(LEGACY_TIER_NAMES);
  const ladder = Object.values(LEGACY_TIER_NAMES);

  it("openbench.sh hands the check its own levers and the model", () => {
    expect(written, "MODEL_CONFIG not found in openbench.sh").toBeDefined();
    expect(tiersOf(levers)).toHaveLength(ladder.length);
    expect(openbench).toContain('python3 -I "$HERE/modelspecs.py" "$MODEL_CONFIG" "$M"');
  });

  // MUTATION: key the config's tiers as written in modelspecs.py's `check`
  // (`f"{TIERS}{k}"` without `fold_key`), or leave the levers' keys unfolded —
  // a lever under one spelling no longer meets a config under the other, and
  // this fails.
  it("passes the run's levers over a config in either tier spelling, and levers in either spelling", () => {
    const example = PINNED_TEXT;
    const ok =
      /^ok {3}every reviewer model spec is digitalocean\/glm-5\.3-flash \(\d+ specs, 0 per-lens pins re-pointed\)$/;
    // The two sides really differ in spelling, or the case proves nothing.
    expect(tiersOf(levers).sort()).not.toEqual([...ladder].sort());
    for (const t of ladder) expect(example).toMatch(new RegExp(`^"${t}" = `, "m"));
    expect(check(example, levers)).toEqual({ code: 0, out: expect.stringMatching(ok) });
    expect(check(config(ladder), levers).code).toBe(0);
    expect(check(config(older), levers).code).toBe(0);
    const renamed = older.reduce(
      (over, t) => over.replace(`models.tiers.${t}=`, `models.tiers.${LEGACY_TIER_NAMES[t]}=`),
      levers,
    );
    expect(tiersOf(renamed).sort()).toEqual([...ladder].sort());
    expect(check(config(older), renamed).code).toBe(0);
    expect(check(config(ladder), renamed).code).toBe(0);
  });

  it("still refuses a tier or a per-lens pin the levers leave on another model", () => {
    const deepLever = levers.split(",").find((p) => /^models\.tiers\.(deep|sol-high)=/.test(p));
    expect(deepLever).toBeDefined();
    const withoutDeep = levers
      .split(",")
      .filter((p) => p !== deepLever)
      .join(",");
    for (const tiers of [ladder, older])
      expect(check(config(tiers), withoutDeep)).toEqual({
        code: 1,
        out: `FAIL not ${model}: models.tiers.deep`,
      });
    const pinned = config(
      ladder,
      '[models.pass_models]\n"pass-style" = "openai-codex/gpt-6-luna:low"',
    );
    expect(check(pinned, levers)).toEqual({
      code: 1,
      out: `FAIL not ${model}: models.pass_models.pass-style`,
    });
    expect(check(pinned, `${levers},models.pass_models.pass-style=${model}:low`).code).toBe(0);
  });

  // The script cannot import LEGACY_TIER_NAMES, so its map is a hand-kept copy.
  // MUTATION: drop "sol-med" from LEGACY_TIERS in modelspecs.py (or add a name
  // to LEGACY_TIER_NAMES) — this fails.
  it("folds exactly the tier names the reviewer folds", () => {
    const r = spawnSync(
      "python3",
      [
        "-c",
        [
          "import importlib.util, json, sys",
          "spec = importlib.util.spec_from_file_location('ms', sys.argv[1])",
          "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
          "print(json.dumps(m.LEGACY_TIERS))",
        ].join("\n"),
        script,
      ],
      { encoding: "utf8" },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ ...LEGACY_TIER_NAMES });
  });
});

describe("judge verdicts stay apart", () => {
  it("published labels are unchanged; any other provider stays in the label", () => {
    expect(judgeLabel("2", "openai-codex/gpt-6-sol:high")).toBe("v2-gpt-6-sol-high");
    expect(judgeLabel("2", "anthropic/claude-opus-5-5")).toBe("v2-claude-opus-5-5");
    expect(judgeLabel("2", modelForAuth("openai-codex/gpt-6-sol:high", "api-key"))).toBe(
      "v2-openai-gpt-6-sol-high",
    );
  });
});

describe("the Codex CLI arm: the harness's own CODEX_API_KEY route", () => {
  const paths = {
    driver: "/d.py",
    dataset: "/ds.jsonl",
    tree: "/wt/x",
    results: "/out/r",
    caseDir: "/out/c",
    homeBase: "/wt/x.codex",
  };
  const c = {
    instance_id: "o__r@1234567",
    repo: "o/r",
    pr: 1,
    base_commit: "b".repeat(40),
    head_commit: "h".repeat(40),
  } as Parameters<typeof codexDriverArgv>[0];

  it("no --auth-json on the key route, the key under the driver's own name", () => {
    const argv = codexDriverArgv(
      c,
      { ...paths, authJson: null },
      {
        timeoutMin: 30,
        model: "gpt-6-sol",
        effort: "medium",
      },
    );
    expect(argv).toContain("--api-key");
    expect(argv).not.toContain("--auth-json");
    expect(argv.join(" ")).not.toContain("sk-");
    const env = codexDriverEnv({ path: "/bin", home: "/h", tmpDir: "/t", apiKey: "sk-x" });
    expect(env["QCR_CODEX_API_KEY"]).toBe("sk-x");
    // The variables Codex and the driver read on their own stay unset (the driver refuses them).
    for (const k of ["OPENAI_API_KEY", "CODEX_API_KEY"]) expect(env[k]).toBeUndefined();
    expect(codexDriverEnv({ path: "/bin", home: "/h", tmpDir: "/t" })).not.toHaveProperty(
      "QCR_CODEX_API_KEY",
    );
  });

  it("the driver's prelude switches the login method and its CLI takes exactly one route", () => {
    const py = readFileSync(join(ROOT, "bench", "aacr", "codex_arm.py"), "utf8");
    expect(py).toContain('API_KEY_VAR = "QCR_CODEX_API_KEY"');
    expect(py).toContain("codex_env[config.CODEX_API_KEY_VAR] = api_key");
    expect(py).toMatch(/exactly one of --auth-json .* and --api-key/);
  });
});

describe("the host side (bench.sh, ext.sh)", () => {
  const sh = readFileSync(join(ROOT, "bench", "aacr", "bench.sh"), "utf8");
  const ext = readFileSync(join(ROOT, "bench", "aacr", "ext", "ext.sh"), "utf8");

  it.each([
    {
      provider: "digitalocean",
      keyVar: "DIGITALOCEAN_API_KEY",
      envVar: "QCR_BENCH_DIGITALOCEAN_ENV",
      model: "digitalocean/glm-5.3-flash",
    },
    {
      provider: "google",
      keyVar: "GEMINI_API_KEY",
      envVar: "QCR_BENCH_GOOGLE_ENV",
      model: "google/gemini-4-argon",
    },
  ])(
    "$provider passes the key file only to review case containers; bookkeeping has the same provider fingerprint",
    ({ provider, keyVar, envVar, model }) => {
      const tmp = mkdtempSync(join(tmpdir(), "bench-gradient-shell-"));
      try {
        const bin = join(tmp, "bin");
        mkdirSync(bin);
        const log = join(tmp, "docker.log");
        writeFileSync(
          join(bin, "docker"),
          `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\n`,
        );
        chmodSync(join(bin, "docker"), 0o755);
        const keyFile = join(tmp, `${provider}.env`);
        writeFileSync(keyFile, `${keyVar}=fake-gradient-secret\n`);
        for (const phase of ["init", "case", "finish"]) {
          const r = spawnSync(
            "bash",
            [
              join(ROOT, "bench/aacr/bench.sh"),
              "review",
              "--phase",
              phase,
              "--run",
              `gradient-${phase}`,
              "--set",
              "smoke10",
              "--config",
              `models.conversation=${model}`,
            ],
            {
              env: {
                PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
                HOME: tmp,
                QCR_BENCH_RUNS_DIR: join(tmp, "runs"),
                QCR_BENCH_PROVIDER: provider,
                [envVar]: keyFile,
              },
              encoding: "utf8",
            },
          );
          expect(r.status, r.stderr).toBe(0);
          const call = readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .filter((l) => l.startsWith("run "))
            .at(-1)!;
          expect(call).toContain(`QCR_BENCH_PROVIDER=${provider}`);
          expect(call).toContain("QCR_BENCH_AUTH=api-key");
          expect(call).not.toContain("fake-gradient-secret");
          expect(call).not.toContain("pi-agent-src");
          if (phase === "case") expect(call).toContain(`--env-file ${keyFile}`);
          else expect(call).not.toContain("--env-file");
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it("on the key route auth_mounts returns before any login volume is touched", () => {
    const fn = sh.slice(
      sh.indexOf("auth_mounts() {"),
      sh.indexOf("\n}\n", sh.indexOf("auth_mounts() {")),
    );
    const keyed = fn.indexOf('if [[ "$AUTH_MODE" == api-key ]]');
    expect(keyed).toBeGreaterThan(0);
    expect(fn.indexOf("return 0", keyed)).toBeLessThan(fn.indexOf("docker volume inspect"));
    expect(fn).toContain("-e QCR_BENCH_AUTH=api-key");
  });

  it("the key file goes by --env-file, is validated by NAME only, and is gitignored", () => {
    const fn = sh.slice(sh.indexOf("openai_env_args() {"), sh.indexOf("auth_mounts() {"));
    expect(fn).toContain('OENV=(--env-file "$OPENAI_ENV")');
    expect(fn).not.toMatch(/\bcat\b|source |\. "\$OPENAI_ENV"/);
    expect(readFileSync(join(ROOT, "bench", "aacr", ".gitignore"), "utf8")).toMatch(
      /^openai\.env$/m,
    );
    expect(ext).toContain('--env-file "$OPENAI_ENV"');
  });

  it("the review init/finish phases get the credential ROUTE (and no credential) on the key route only", () => {
    // The real script against a stub `docker` that logs its argv: no container runs.
    const tmp = mkdtempSync(join(tmpdir(), "bench-apikey-init-"));
    try {
      const bin = join(tmp, "bin");
      mkdirSync(bin);
      const log = join(tmp, "docker.log");
      writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\n`);
      chmodSync(join(bin, "docker"), 0o755);
      const runOf = (auth: string | undefined, phase: string, run: string): string => {
        const env: NodeJS.ProcessEnv = {
          PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          HOME: tmp,
          QCR_BENCH_RUNS_DIR: join(tmp, "runs"),
          // no key file exists: init and finish must not need one
          QCR_BENCH_OPENAI_ENV: join(tmp, "openai.env"),
        };
        if (auth !== undefined) env["QCR_BENCH_AUTH"] = auth;
        const r = spawnSync(
          "bash",
          [
            join(ROOT, "bench", "aacr", "bench.sh"),
            "review",
            "--phase",
            phase,
            "--run",
            run,
            "--set",
            "smoke",
            "--resume",
          ],
          { env, encoding: "utf8" },
        );
        expect(r.status, r.stderr).toBe(0);
        const calls = readFileSync(log, "utf8").trim().split("\n");
        return calls.filter((l) => l.startsWith("run ")).at(-1)!;
      };
      for (const phase of ["init", "finish"]) {
        const keyed = runOf("api-key", phase, `k-${phase}`);
        expect(keyed).toContain("-e QCR_BENCH_AUTH=api-key");
        expect(keyed).toContain("--network none");
        expect(keyed).not.toContain("--env-file");
        expect(keyed).not.toContain("pi-agent-src");
        const login = runOf(undefined, phase, `l-${phase}`);
        expect(login).not.toContain("QCR_BENCH_AUTH");
        expect(login).not.toContain("--env-file");
        expect(runOf("login", phase, `l2-${phase}`)).not.toContain("QCR_BENCH_AUTH");
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("judge-report gets the credential ROUTE (and no credential) on the key route, so its default label is judge's", () => {
    // The real script against a stub `docker` that logs its argv: no container runs.
    const tmp = mkdtempSync(join(tmpdir(), "bench-apikey-judge-report-"));
    try {
      const bin = join(tmp, "bin");
      mkdirSync(bin);
      const log = join(tmp, "docker.log");
      writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\n`);
      chmodSync(join(bin, "docker"), 0o755);
      const reportCall = (auth: string | undefined, run: string): string => {
        const env: NodeJS.ProcessEnv = {
          PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          HOME: tmp,
          QCR_BENCH_RUNS_DIR: join(tmp, "runs"),
          // no key file exists: a re-score must not need one
          QCR_BENCH_OPENAI_ENV: join(tmp, "openai.env"),
        };
        if (auth !== undefined) env["QCR_BENCH_AUTH"] = auth;
        const r = spawnSync(
          "bash",
          [
            join(ROOT, "bench", "aacr", "bench.sh"),
            "judge-report",
            "--run",
            run,
            "--set",
            "smoke10",
          ],
          { env, encoding: "utf8" },
        );
        expect(r.status, r.stderr).toBe(0);
        return readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter((l) => l.startsWith("run "))
          .at(-1)!;
      };
      const keyed = reportCall("api-key", "k-report");
      expect(keyed).toContain("-e QCR_BENCH_AUTH=api-key");
      expect(keyed).toContain("--network none");
      expect(keyed).not.toContain("--env-file");
      expect(keyed).not.toContain("pi-agent-src");
      expect(keyed).toContain(" judge-report smoke10 ");
      expect(reportCall(undefined, "l-report")).not.toContain("QCR_BENCH_AUTH");
      expect(reportCall("login", "l2-report")).not.toContain("QCR_BENCH_AUTH");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("the login-only AACR judge shim is refused on the key route (--judge openai is the keyed path)", () => {
    expect(sh).toMatch(/--judge codex reads the pi login; on the API-key route use --judge openai/);
  });
});

describe("the bridges (OCR, OpenCode, PR-Agent arms and the external judge)", () => {
  it("codex_bridge.py self-tests its keyed route: public API, Bearer key, no ChatGPT headers", () => {
    const r = spawnSync(
      "python3",
      [join(ROOT, "bench", "aacr", "codex_bridge.py"), "--self-test"],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      },
    );
    expect(r.status, r.stderr).toBe(0);
    const py = readFileSync(join(ROOT, "bench", "aacr", "codex_bridge.py"), "utf8");
    expect(py).toContain('API_UPSTREAM = "https://api.openai.com/v1/responses"');
    const judge = readFileSync(join(ROOT, "bench", "aacr", "ext", "ext_judge.py"), "utf8");
    expect(judge).toContain("cb.api_key_route()");
  });

  // ext_judge.py for real on loopback, its --upstream a local stub that refuses every call (the
  // temperature probe gets a 400): /health, /stats and judge.jsonl's start row name that URL.
  // MUTATION: report "openai-api" again in codex_bridge.upstream_label on the API-key route — this fails
  // MUTATION: drop "upstream" from ext_judge.py's probe row — this fails
  it("ext_judge.py's /health, /stats and judge.jsonl start row name the real --upstream", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-bridge-up-"));
    const stub = createHttpServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stub refuses" } }));
      });
    });
    await new Promise<void>((ok) => stub.listen(0, "127.0.0.1", ok));
    const upstream = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/v1/responses`;
    const port = await new Promise<number>((ok) => {
      const s = createServer().listen(0, "127.0.0.1", () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => ok(p));
      });
    });
    const log = join(dir, "judge.jsonl");
    const child = spawn(
      "python3",
      [
        join(ROOT, "bench", "aacr", "ext", "ext_judge.py"),
        "--port",
        String(port),
        "--model",
        "m",
        "--upstream",
        upstream,
        "--probe-temperature",
        "--log",
        log,
      ],
      {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          QCR_BENCH_AUTH: "api-key",
          OPENAI_API_KEY: "sk-test",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
    try {
      const get = async (path: string): Promise<Record<string, unknown> | null> => {
        try {
          return (await (await fetch(`http://127.0.0.1:${port}${path}`)).json()) as Record<
            string,
            unknown
          >;
        } catch {
          return null;
        }
      };
      const deadline = Date.now() + 30_000;
      let health: Record<string, unknown> | null = null;
      while (!(health = await get("/health")) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(health, stderr).not.toBeNull();
      expect(health!.upstream).toBe(upstream);
      expect((await get("/stats"))!.upstream).toBe(upstream);
      const start = JSON.parse(readFileSync(log, "utf8").split("\n")[0]!) as Record<
        string,
        unknown
      >;
      expect(start).toMatchObject({ probe: "temperature", accepted: false, status: 400, upstream });
    } finally {
      child.kill();
      await new Promise<void>((ok) => stub.close(() => ok()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
