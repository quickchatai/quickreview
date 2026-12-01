// The COMPOSED onboarding flow: the REAL registered steps, driven
// through the REAL engine in registered order, with every side effect faked.
//
// Per-step suites inject the choices their step reads instead of letting an
// earlier step record them, so each stays green even when the composed wizard
// would stop at a key nothing writes. So nothing here seeds a choice: each
// handoff is asserted on the value the PREVIOUS step actually wrote.
//
// The five handoffs it pins, one assertion each:
//   * the reviewed repo the interview records reaches the GitHub App step
//     (under the key the interview actually writes);
//   * the App slug GitHub itself reports reaches the slug reconciliation;
//   * the topology reaches the transport selection (compose here, ssh there);
//   * the ingress choice reaches the config fill AND the tunnel profile;
//   * the model the model step found reaches the fill's shape line, and the
//     step asks nothing, rewrites nothing and writes no key file on the way.
//
// Faked: a routed fake ProcessRunner (docker, `qcr model`), a fake fetch (GitHub), a
// scripted prompter (the operator), temp dirs for the checkout. No network, no
// docker, no ssh, no pi.
//
// The tail after the slug reconcile (memory, bring-up, verification, the proof
// round, the flip) is deliberately NOT driven here: those steps need a running
// stack and are covered by onboard-memory / onboard-verifystack / onboard-proof
// / onboard-golive / onboard-vmroute. This file owns the HANDOFFS.
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { CHOICE_KEYS } from "../src/onboard/choices.js";
import {
  OnboardingEngine,
  type OnboardAdapters,
  type ProcessResult,
  type StepContext,
} from "../src/onboard/engine.js";
import { QUESTIONS, questionAsked, type AnswerKey } from "../src/onboard/steps/configfill.js";
import { ESCALATION_STEP_ID } from "../src/onboard/steps/escalation.js";
import { GITHUB_APP_STEP_ID, SECRET_FILES } from "../src/onboard/steps/githubapp.js";
import { optionFor, readTomlKey, setTomlKey } from "../src/onboard/steps/ingress.js";
import { defaultSteps } from "../src/onboard/steps/index.js";
import { githubAppStep } from "../src/onboard/steps/githubapp.js";
import { stackTransportFor } from "../src/onboard/steps/transport.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const exampleConfig = readFileSync(join(repoRoot, "config.example.toml"), "utf8");
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

/** What the App is really called on GitHub — deliberately NOT what the
 * operator typed in the interview, so the reconcile handoff is visible. */
const REAL_SLUG = "quick-review-abc123";
const TYPED_SLUG = "acme-reviewer";
const REPO = "acme/widgets";
/** The person's GitHub login on the own-account route. */
const PERSON = "dana-op";
/** Where a Boxes VM's signed-in gh lives — not the /usr/bin/gh cron would find. */
const GH_PATH = "/usr/local/bin/gh";
const GH_TOKEN_VALUE = "gho_personTokenValue0123456789abcdef";
const HOSTNAME = "review.example.com";
/** A customised trigger label: the App step must create THIS, not the default. */
const TRIGGER_LABEL = "please review";

/** The model this machine's pi runs, as `qcr model --json` answers
 * (src/modelcli.ts): a provider that is nobody's default, on a key in the
 * environment. */
const MODEL_SPEC = "example-provider/example-model";
const MODEL_ANSWER = JSON.stringify({
  ok: true,
  route: {
    spec: MODEL_SPEC,
    providerName: "Example",
    movedFrom: null,
    credential: {
      kind: "api_key",
      origin: "env-key",
      label: "EXAMPLE_API_KEY",
      subscription: false,
    },
  },
  choice: null,
  config_pin: null,
  skipped: [],
});

let root: string;
let secretsDir: string;
let checkout: string;
let calls: string[];
let labels: Set<string>;
let prompts: string[];
/** The person's gh sign-in, when the fixture has one (the own-account route). */
let ghToken: string | null;
/** The user crontab, as `crontab <file>` last installed it. */
let crontab: string | null;

/** The operator's answers to the interview, by question id. */
function answers(): Record<AnswerKey, string> {
  return {
    repo: REPO,
    reviewed_repo_dir: checkout,
    app_slug: TYPED_SLUG,
    timezone: "Europe/Warsaw",
    base_branch: "main",
    owner_name: "Dana Operator",
    owner_github_login: "dana-op",
    owner_slack_id: "U01ABCD2EFG",
    escalation_mention: "",
    ssh_host: "review-vm",
    webhook_hostname: HOSTNAME,
  };
}

/** A scripted operator: answers whichever question the wizard actually asks,
 * matched on the step's OWN prompt text so a reworded prompt does not silently
 * become an unanswered question. */
function prompter(): (q: string) => Promise<string> {
  return async (question: string) => {
    prompts.push(question);
    // The model step asks nothing: a route or key question would land here
    // and throw, as any question the script has no answer for does.
    for (const q of QUESTIONS) {
      if (question.includes(q.prompt)) return answers()[q.id];
    }
    throw new Error(`the scripted operator has no answer for: ${question.slice(0, 200)}`);
  };
}

/** docker, faked: nothing is running yet, and every probe answers cleanly. */
function runner(): OnboardAdapters["runner"] {
  return {
    async run(cmd: string, args: string[]): Promise<ProcessResult> {
      const line = [cmd, ...args].join(" ");
      calls.push(line);
      if (/docker --version/.test(line))
        return { code: 0, stdout: "Docker version 27.0.0", stderr: "" };
      if (/docker compose version/.test(line))
        return { code: 0, stdout: "Docker Compose version v2.29.0", stderr: "" };
      if (cmd === "docker" && args[0] === "inspect")
        return { code: 1, stdout: "", stderr: "No such object" };
      if (/compose .*ps/.test(line)) return { code: 0, stdout: "", stderr: "" }; // nothing up yet
      // This machine's pi, asked which model it runs (`qcr model --json`).
      if (args.slice(-2).join(" ") === "model --json")
        return { code: 0, stdout: `${MODEL_ANSWER}\n`, stderr: "" };
      // The own-account route's host tools: a signed-in gh at the broker
      // wrapper's path (NOT /usr/bin/gh), and a crontab.
      if (cmd === "sh" && args[1] === "command -v gh")
        return ghToken
          ? { code: 0, stdout: `${GH_PATH}\n`, stderr: "" }
          : { code: 1, stdout: "", stderr: "" };
      if (cmd === GH_PATH && args.join(" ") === "auth token")
        return ghToken
          ? { code: 0, stdout: `${ghToken}\n`, stderr: "" }
          : { code: 1, stdout: "", stderr: "" };
      if (cmd === "sh" && args[1] === "command -v crontab")
        return { code: 0, stdout: "/usr/bin/crontab\n", stderr: "" };
      if (cmd === "crontab" && args[0] === "-l")
        return crontab === null
          ? { code: 1, stdout: "", stderr: "no crontab for dana" }
          : { code: 0, stdout: crontab, stderr: "" };
      if (cmd === "crontab" && args.length === 1) {
        crontab = readFileSync(args[0]!, "utf8");
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "gh") return { code: 1, stdout: "", stderr: "not logged in" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
}

/** GitHub, faked: the App exists, is installed on the repo owner, and the
 * labels are created on demand. Routed on the PATH, so the real api.github.com
 * base the registered step carries never leaves this process. */
function ghFetch(): typeof fetch {
  return (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const url = new URL(String(input));
    const path = `${url.pathname}${url.search}`;
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push(`${method} ${path}`);
    const json = (status: number, body: unknown): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (method === "GET" && url.pathname === "/app")
      return json(200, { id: 4242, slug: REAL_SLUG });
    if (method === "GET" && url.pathname === "/app/installations")
      return json(200, [{ id: 77, account: { login: "acme" } }]);
    if (method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) {
      return json(201, { token: "ghs_installation", expires_at: "2026-08-31T13:00:00Z" });
    }
    const labelGet = /^\/repos\/([^/]+)\/([^/]+)\/labels\/(.+)$/.exec(url.pathname);
    if (method === "GET" && labelGet) {
      const name = decodeURIComponent(labelGet[3]!);
      return labels.has(name) ? json(200, { name }) : json(404, { message: "Not Found" });
    }
    if (method === "POST" && /^\/repos\/[^/]+\/[^/]+\/labels$/.test(url.pathname)) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { name: string };
      labels.add(body.name);
      return json(201, { name: body.name });
    }
    // The person's own account (the own-account route), read with their token.
    const personal =
      String(new Headers(init?.headers).get("authorization") ?? "") === `Bearer ${ghToken}`;
    if (method === "GET" && url.pathname === "/user" && personal)
      return json(200, { login: PERSON });
    if (method === "GET" && url.pathname === "/user/repos" && personal)
      return json(200, [
        {
          full_name: "dana-op/old",
          pushed_at: "2026-01-01T00:00:00Z",
          permissions: { pull: true, push: true },
        },
        {
          full_name: REPO,
          pushed_at: "2026-08-30T00:00:00Z",
          permissions: { pull: true, push: true },
        },
      ]);
    if (method === "GET" && /^\/repos\/[^/]+\/[^/]+$/.test(url.pathname))
      return json(200, {
        full_name: url.pathname.slice(7),
        permissions: { pull: true, triage: true, push: true },
      });
    if (method === "GET" && url.pathname.startsWith("/users/"))
      return json(200, { login: url.pathname.slice(7), type: "Organization" });
    return json(500, { message: `unrouted ${method} ${path}` });
  }) as unknown as typeof fetch;
}

function adapters(over: Partial<OnboardAdapters> = {}): OnboardAdapters {
  return {
    fetch: ghFetch(),
    runner: runner(),
    clock: () => new Date("2026-08-31T12:00:00Z"),
    prompter: prompter(),
    host: { nodeVersion: "v22.5.1", uid: 1000 },
    paths: { stateDir: join(root, "state"), configPath: join(root, "config.toml") },
    log: () => undefined,
    ...over,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "qcr-flow-"));
  checkout = join(root, "checkout");
  secretsDir = join(root, "secrets");
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(checkout, { recursive: true });
  mkdirSync(secretsDir, { recursive: true });
  calls = [];
  prompts = [];
  labels = new Set<string>();
  ghToken = null;
  crontab = null;

  // A checkout-shaped root: the template the interview patches, plus an
  // existing config.toml pointed at this test's secrets dir and carrying a
  // CUSTOMISED trigger label.
  writeFileSync(join(root, "config.example.toml"), exampleConfig);
  let cfg = setTomlKey(exampleConfig, "github", "secrets_dir", secretsDir)!;
  cfg = setTomlKey(cfg, "github", "trigger_label", TRIGGER_LABEL)!;
  writeFileSync(join(root, "config.toml"), cfg);

  // The App credentials the manifest exchange would have written: with these
  // in place the App step VERIFIES rather than creating, so no loopback
  // listener is ever bound.
  writeFileSync(join(secretsDir, SECRET_FILES.appId), "4242\n");
  writeFileSync(join(secretsDir, SECRET_FILES.pem), PEM);
  writeFileSync(join(secretsDir, SECRET_FILES.webhookSecret), "s".repeat(40));
  writeFileSync(join(secretsDir, "tunnel_token"), "cf-tunnel-token");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The step inputs a guided session would supply, by step id. */
type Inputs = Record<string, Record<string, unknown>>;

interface Drive {
  engine: OnboardingEngine;
  results: Map<
    string,
    {
      ok: boolean;
      failures: string[];
      checks: Array<{ name: string; ok: boolean; detail: string }>;
    }
  >;
}

/**
 * Run the REGISTERED steps, in the engine's own order, up to and including
 * `lastId`. Nothing is seeded: every choice a later step reads was recorded by
 * an earlier one in this same drive.
 */
async function drive(
  engine: OnboardingEngine,
  inputs: Inputs,
  lastId: string,
  skip: string[] = [],
): Promise<Drive> {
  const results: Drive["results"] = new Map();
  for (const step of engine.stepDefs()) {
    // A step the recorded choices disable is not part of this route — the
    // engine refuses it, exactly as a guided session would skip it.
    const disabled = step.enabled ? !step.enabled(engine.choices()) : false;
    if (!skip.includes(step.id) && !disabled) {
      const r = await engine.runStep(step.id, inputs[step.id] ?? {});
      results.set(step.id, { ok: r.ok, failures: r.failures, checks: r.checks });
    }
    if (step.id === lastId) break;
  }
  return { engine, results };
}

function detail(d: Drive, stepId: string, checkName: string): string {
  const found = d.results.get(stepId)?.checks.find((c) => c.name === checkName);
  expect(found, `step ${stepId} has no "${checkName}" check`).toBeDefined();
  return found!.detail;
}

/** The `[models]` tables of a config text, from the `[models]` header to the
 * next table that is not one of them. */
function modelsSection(text: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim() === "[models]");
  expect(start, "the config has no [models] table").toBeGreaterThanOrEqual(0);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^\s*\[/.test(l) && !/^\s*\[models[.\]]/.test(l));
  return lines.slice(start, end < 0 ? undefined : start + 1 + end).join("\n");
}

function producedConfig(): ReturnType<typeof loadConfig> {
  return loadConfig(join(root, "config.toml"));
}

/** A context over the engine's REAL recorded choices — what a later step sees. */
function ctxOverChoices(engine: OnboardingEngine): StepContext {
  return {
    adapters: adapters(),
    input: {},
    choices: engine.choices(),
    data: {},
    recordChoice: () => undefined,
  };
}

const LAPTOP_INPUTS: Inputs = {
  topology: { choice: "local" },
  // The App route, answered: this fixture's gh is signed out, so the GitHub
  // question has no default and the App route is the operator's word.
  github_account: { github_auth: "app" },
  ingress: { choice: "named", hostname: HOSTNAME },
  // The escalation step ASKS, and refuses to guess — with no answer
  // it returns its teach-and-offer refusal and the composed flow goes red.
  // "no" is the answer most teams give and the shipped default.
  escalation: { enable: "no" },
};

/** The same flow with escalation switched ON — the "and to whom" half. */
const LAPTOP_INPUTS_ESCALATION: Inputs = {
  ...LAPTOP_INPUTS,
  escalation: {
    enable: "yes",
    targets: "example-teammate",
    why: "you own this repo's migration policy",
    paths: "**/migrations/*.py",
  },
};

// The memory step needs a running OpenViking server; it carries no handoff this
// file asserts and has its own suite (onboard-memory.test.ts).
const SKIP = ["memory"];

describe("the registered steps hand their choices to each other", () => {
  it(
    "drives preflight → topology → LLM → interview → App → ingress → slug, in order",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const engine = new OnboardingEngine(defaultSteps(), adapters());
      const d = await drive(engine, LAPTOP_INPUTS, "app_slug_reconcile", SKIP);
      const failed = [...d.results]
        .filter(([, r]) => !r.ok)
        .map(([id, r]) => `${id}: ${r.failures.join("; ")}`);
      expect(failed, "a step in the composed flow went red").toEqual([]);
    },
  );

  // --- The escalation step reads `CHOICE_KEYS.configPath`, which only
  // `config_fill` writes. A per-step suite with a seeded choice would pass
  // either way; this drives the real registry with NOTHING seeded, so a key
  // nobody writes is a red step.
  it("HANDOFF 6 — the config path the interview records reaches the escalation step", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    const d = await drive(engine, LAPTOP_INPUTS_ESCALATION, ESCALATION_STEP_ID, SKIP);

    expect(String(engine.choices()[CHOICE_KEYS.configPath])).toBe(join(root, "config.toml"));
    const step = d.results.get(ESCALATION_STEP_ID)!;
    expect(step.ok, step.failures.join("; ")).toBe(true);
    // It patched THAT file, and the result loads.
    const cfg = producedConfig();
    expect(cfg.escalation.enabled).toBe(true);
    expect(cfg.escalation.targets).toEqual(["example-teammate"]);
    expect(cfg.escalation.shape).toBe("comment");
    expect(cfg.escalation.rules.map((r) => r.name)).toEqual(["onboarding:example-teammate"]);
    expect(cfg.escalation.rules[0]!.paths).toEqual(["**/migrations/*.py"]);
    expect(cfg.escalation.rules[0]!.to).toBe("example-teammate");
  });

  it("HANDOFF 6d — two targets means TWO rules, not a rule reaching the first one", async () => {
    // An operator answering "alice, bob" must not get a rule pointing at alice
    // alone, silently. `EscalationRule.to` is one person by design, so the
    // interview writes one rule per target.
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    const inputs: Inputs = {
      ...LAPTOP_INPUTS,
      escalation: {
        enable: "yes",
        targets: "example-teammate, second-teammate",
        why: "you both own this area",
        paths: "db/**",
      },
    };
    const d = await drive(engine, inputs, ESCALATION_STEP_ID, SKIP);
    expect(d.results.get(ESCALATION_STEP_ID)!.ok).toBe(true);
    const cfg = producedConfig();
    expect(cfg.escalation.targets).toEqual(["example-teammate", "second-teammate"]);
    expect(cfg.escalation.rules.map((r) => r.to)).toEqual(["example-teammate", "second-teammate"]);
    expect(cfg.escalation.rules.map((r) => r.name)).toEqual([
      "onboarding:example-teammate",
      "onboarding:second-teammate",
    ]);
    // …and the operator is TOLD that both people get told.
    expect(detail(d, ESCALATION_STEP_ID, "escalation")).toContain("more than one person is told");
  });

  it("HANDOFF 6b — declining leaves the feature off, and the config still loads", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    const d = await drive(engine, LAPTOP_INPUTS, ESCALATION_STEP_ID, SKIP);
    expect(d.results.get(ESCALATION_STEP_ID)!.ok).toBe(true);
    const cfg = producedConfig();
    expect(cfg.escalation.enabled).toBe(false);
    expect(cfg.escalation.targets).toEqual([]);
    expect(cfg.escalation.rules).toEqual([]);
  });

  it("HANDOFF 6c — a half answer never reaches disk", async () => {
    // On, but with nobody to escalate to: the step goes red, and the config it
    // would have written is not written. The loader enforces the same rule, so
    // there is no order of operations that produces a bootable half-config.
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    const inputs: Inputs = { ...LAPTOP_INPUTS, escalation: { enable: "yes", paths: "src/**" } };
    const d = await drive(engine, inputs, ESCALATION_STEP_ID, SKIP);
    const step = d.results.get(ESCALATION_STEP_ID)!;
    expect(step.ok).toBe(false);
    expect(step.failures.join(" ")).toMatch(/targets/);
    expect(producedConfig().escalation.enabled).toBe(false);
  });

  it(
    "HANDOFF 1 — the repo the interview records reaches the App step",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const engine = new OnboardingEngine(defaultSteps(), adapters());
      const d = await drive(engine, LAPTOP_INPUTS, GITHUB_APP_STEP_ID, SKIP);

      // Written by the interview…
      expect(engine.choices()[CHOICE_KEYS.repo]).toBe(REPO);
      // …and READ by the App step: it verified the installation on that owner
      // and created the labels on that repository. Reading a key nothing
      // wrote would make it refuse here.
      expect(d.results.get(GITHUB_APP_STEP_ID)!.ok).toBe(true);
      expect(detail(d, GITHUB_APP_STEP_ID, "installation")).toContain("acme");
      expect(calls).toContain(`POST /repos/${REPO}/labels`);
    },
  );

  it("HANDOFF 1b — the label NAMES the config carries reach the App step", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    await drive(engine, LAPTOP_INPUTS, GITHUB_APP_STEP_ID, SKIP);
    // The customised trigger label, not the shipped default: the interview
    // records what the config says and the App step creates exactly that.
    expect([...labels]).toContain(TRIGGER_LABEL);
    expect([...labels]).not.toContain("AI review requested");
  });

  it("HANDOFF 2 — the slug the App reports reaches the reconcile step", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    const d = await drive(engine, LAPTOP_INPUTS, "app_slug_reconcile", SKIP);

    // The operator typed one slug; GitHub says another. The App step records
    // GitHub's, and the reconcile step writes it into the config with the
    // derived bot login — the value a wrong one breaks silently.
    expect(engine.choices()[CHOICE_KEYS.appSlug]).toBe(REAL_SLUG);
    expect(engine.choices()[CHOICE_KEYS.botLogin]).toBe(`${REAL_SLUG}[bot]`);
    expect(detail(d, "app_slug_reconcile", "app-identity")).toContain(REAL_SLUG);
    const cfg = producedConfig();
    expect(cfg.github.app_slug).toBe(REAL_SLUG);
    expect(cfg.github.bot_login).toBe(`${REAL_SLUG}[bot]`);
  });

  it("HANDOFF 3 — the topology reaches the transport selection", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    await drive(engine, LAPTOP_INPUTS, "topology", SKIP);
    expect(engine.choices()[CHOICE_KEYS.topology]).toBe("local");
    expect(stackTransportFor(ctxOverChoices(engine)).kind).toBe("compose");
  });

  it("HANDOFF 3b — the VM answer, with its alias, selects the ssh transport", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    await drive(engine, { topology: { choice: "vm", ssh_host: "review-vm" } }, "topology", SKIP);
    expect(engine.choices()[CHOICE_KEYS.topology]).toBe("vm");
    expect(engine.choices()[CHOICE_KEYS.sshAlias]).toBe("review-vm");
    const transport = stackTransportFor(ctxOverChoices(engine));
    expect(transport.kind).toBe("ssh");
    expect(transport.logsCommand(10)).toContain("review-vm");
  });

  it("HANDOFF 4 — the ingress choice reaches the tunnel profile and the config fill", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    await drive(engine, LAPTOP_INPUTS, "app_slug_reconcile", SKIP);

    expect(engine.choices()[CHOICE_KEYS.ingress]).toBe("named");
    // The compose profile that brings the right sidecar up.
    const envText = readFileSync(join(root, ".env"), "utf8");
    expect(envText).toContain(`COMPOSE_PROFILES=${optionFor("named")!.profile}`);
    // And the public endpoint the App step reads when it creates the App.
    expect(engine.choices()[CHOICE_KEYS.webhookUrl]).toBe(`https://${HOSTNAME}/webhook`);

    // The interview's conditional question follows the SAME vocabulary: before
    // the ingress step it does not apply; after it, it does. A spelling the
    // ingress step never records would mean the question never fires.
    const webhookQuestion = QUESTIONS.find((q) => q.id === "webhook_hostname")!;
    expect(questionAsked(webhookQuestion, {})).toBe(false);
    expect(questionAsked(webhookQuestion, engine.choices())).toBe(true);

    // The interview runs at order 35 and the ingress step at 39, so the ingress
    // choice reaches the fill on its RE-RUN — the same second pass that picks
    // up the App slug. Its shape line is where the value lands.
    const rerun = await engine.runStep("config_fill");
    expect(rerun.ok, rerun.failures.join("; ")).toBe(true);
    expect(rerun.checks.find((c) => c.name === "shape")!.detail).toContain("ingress named");
  });

  it("HANDOFF 4c — the named hostname is recorded BEFORE the App step reads it into the manifest", async () => {
    // The App step's createApp reads CHOICE_KEYS.webhookUrl once, when it
    // renders the manifest; a re-run with credentials present only verifies.
    // So the ingress step (its one producer) must run first, or a named
    // hostname — which has no self-heal — never reaches the App, and every
    // delivery goes to the manifest placeholder.
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    const d = await drive(engine, LAPTOP_INPUTS, GITHUB_APP_STEP_ID, SKIP);
    expect(d.results.has("ingress"), "ingress had not run when the App step did").toBe(true);
    expect(engine.choices()[CHOICE_KEYS.webhookUrl]).toBe(`https://${HOSTNAME}/webhook`);
  });

  it("HANDOFF 4b — a re-run of the interview takes the hostname from the ingress step, not the operator", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    await drive(engine, LAPTOP_INPUTS, "ingress", SKIP);
    const before = prompts.length;
    const rerun = await engine.runStep("config_fill");
    expect(rerun.ok, rerun.failures.join("; ")).toBe(true);
    // The question now applies — and is answered from the recorded choice, so
    // the operator is never asked for the same hostname twice.
    const asked = prompts.slice(before);
    expect(
      asked.some((q) => q.includes(QUESTIONS.find((x) => x.id === "webhook_hostname")!.prompt)),
    ).toBe(false);
    expect(producedConfig().server.hostname).toBe(HOSTNAME);
  });

  // MUTATION: stop recording CHOICE_KEYS.model in llmAuthStep's run()
  // (src/onboard/steps/llmauth.ts) — the shape line loses its model and this
  // fails. Ask a route question there again — the scripted operator has no
  // answer for it and the drive throws. Rewrite a model string in config.toml,
  // or write a key file — the byte and directory comparisons fail.
  it("HANDOFF 5 — the model the model step found reaches the fill's shape line; nothing is asked, rewritten or written", async () => {
    const modelsBefore = modelsSection(readFileSync(join(root, "config.toml"), "utf8"));
    const secretsBefore = readdirSync(secretsDir).sort();
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    const d = await drive(engine, LAPTOP_INPUTS, "config_fill", SKIP);

    // No daemon runs yet, so this machine's pi stands in for it.
    expect(detail(d, "llm_auth", "host_model")).toContain(`this machine's pi runs ${MODEL_SPEC}`);
    expect(engine.choices()[CHOICE_KEYS.model]).toBe(MODEL_SPEC);
    // The shape line reads the key the step records.
    expect(detail(d, "config_fill", "shape")).toContain(`model: ${MODEL_SPEC}`);
    // No route question and no key question: every prompt was the interview's.
    for (const q of prompts)
      expect(
        QUESTIONS.some((known) => q.includes(known.prompt)),
        `an unexpected question: ${q.slice(0, 120)}`,
      ).toBe(true);
    // No config rewrite: the [models] tables are byte for byte what they were.
    expect(modelsSection(readFileSync(join(root, "config.toml"), "utf8"))).toBe(modelsBefore);
    // No key file written, under the older name or the newer directory.
    expect(readdirSync(secretsDir).sort()).toEqual(secretsBefore);
    expect(existsSync(join(secretsDir, "openai_api_key"))).toBe(false);
    expect(existsSync(join(secretsDir, "model-env"))).toBe(false);
    // The retired keys are written by nothing.
    expect(Object.keys(engine.choices())).not.toContain("llm_auth_route");
    expect(Object.keys(engine.choices())).not.toContain("llm_model_prefix");
  });
});

describe("the App step's refusal is reachable for the case it describes", () => {
  it("refuses — naming the interview — when the operator skipped it", async () => {
    // Not a construction: the App step is order 40 and the interview 35, and
    // nothing stops a guided session (or a resumed checklist) from calling
    // this tool first. The refusal must name the step that fixes it.
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    const report = await engine.runStep(GITHUB_APP_STEP_ID);
    expect(report.ok).toBe(false);
    expect(report.failures.join(" ")).toContain(CHOICE_KEYS.repo);
    expect(report.failures.join(" ")).toContain("config_fill");
    // It refuses BEFORE any credential is read or any call is made.
    expect(calls.filter((c) => c.startsWith("GET /app"))).toEqual([]);
  });

  it("stops refusing the moment the interview has run — and only then", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    const first = await engine.runStep(GITHUB_APP_STEP_ID);
    expect(first.ok).toBe(false);
    await drive(engine, LAPTOP_INPUTS, "config_fill", SKIP);
    const second = await engine.runStep(GITHUB_APP_STEP_ID);
    expect(second.ok, second.failures.join("; ")).toBe(true);
  });

  it("the step declares an app_name parameter and NOT the repo — the repo is the interview's answer", async () => {
    const params = githubAppStep().parameters as
      { properties?: Record<string, unknown> } | undefined;
    expect(params?.properties).toBeDefined();
    expect(Object.keys(params!.properties!)).toEqual(["app_name"]);
  });
});

describe("the checklist the flow leaves behind", () => {
  it("persists every recorded choice for a resume", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    await drive(engine, LAPTOP_INPUTS, "ingress", SKIP);
    const path = join(root, "state", "onboarding", "checklist.json");
    expect(existsSync(path)).toBe(true);
    const file = JSON.parse(readFileSync(path, "utf8")) as { choices: Record<string, unknown> };
    // A second session reads these from disk — the same keys, one declaration.
    for (const key of [
      CHOICE_KEYS.repo,
      CHOICE_KEYS.topology,
      CHOICE_KEYS.model,
      CHOICE_KEYS.ingress,
      CHOICE_KEYS.appSlug,
    ]) {
      expect(Object.keys(file.choices), `${key} did not survive to the checklist file`).toContain(
        key,
      );
    }
  });
});

// ---- the own-account route, end to end ---------------------------------------
//
// The same rule as above: NOTHING is seeded. The person's gh is signed in, so
// the GitHub question defaults to "user" with no answer at all; every later
// step reads what github_account actually recorded.

const USER_INPUTS: Inputs = {
  topology: { choice: "local" },
  // No github_auth: gh is signed in here, so "user" is the default. The repo
  // is the one input the route needs.
  github_account: { repo: `https://github.com/${REPO}` },
  escalation: { enable: "no" },
  // No ingress answer either: the route is polling only.
};

describe("the own-account route hands its choices on (nothing seeded)", () => {
  beforeEach(() => {
    ghToken = GH_TOKEN_VALUE;
    // No App on this route: none of its secrets exist.
    for (const f of Object.values(SECRET_FILES)) rmSync(join(secretsDir, f), { force: true });
  });

  it(
    "drives preflight → … → github_account → interview → ingress with every step green",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const engine = new OnboardingEngine(defaultSteps(), adapters());
      const d = await drive(engine, USER_INPUTS, "app_slug_reconcile", SKIP);
      const failed = [...d.results]
        .filter(([, r]) => !r.ok)
        .map(([id, r]) => `${id}: ${r.failures.join("; ")}`);
      expect(failed, "a step in the composed own-account flow went red").toEqual([]);
      // The App steps are not part of this route — the engine never ran them.
      expect(d.results.has(GITHUB_APP_STEP_ID)).toBe(false);
      expect(d.results.has("app_slug_reconcile")).toBe(false);
      const status = new Map(engine.list().map((l) => [l.id, l.status]));
      expect(status.get(GITHUB_APP_STEP_ID)).toBe("disabled");
      expect(status.get("app_slug_reconcile")).toBe("disabled");
      expect(status.get("github_account")).toBe("done");
      expect(calls.some((c) => c.startsWith("GET /app"))).toBe(false);
    },
  );

  it("HANDOFF U1 — the route, login and repo github_account records reach the interview", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    const d = await drive(engine, USER_INPUTS, "config_fill", SKIP);
    expect(engine.choices()[CHOICE_KEYS.githubAuth]).toBe("user");
    expect(engine.choices()[CHOICE_KEYS.accountLogin]).toBe(PERSON);
    expect(engine.choices()[CHOICE_KEYS.accountRepo]).toBe(REPO);
    // The interview took the repo and login from it, and never asked for an App slug.
    expect(engine.choices()[CHOICE_KEYS.repo]).toBe(REPO);
    const slugPrompt = QUESTIONS.find((q) => q.id === "app_slug")!.prompt;
    expect(prompts.some((p) => p.includes(slugPrompt))).toBe(false);
    expect(detail(d, "config_fill", "shape")).toContain("github own account");
    expect(detail(d, "config_fill", "secrets")).toMatch(/github token is present/i);
    const cfg = producedConfig();
    expect(cfg.github.repo).toBe(REPO);
    expect(cfg.github.app_slug).toBe("");
    expect(cfg.github.bot_login).toBe(PERSON);
    expect(cfg.owner.github_login).toBe(PERSON);
    expect((cfg.github as unknown as { auth?: string }).auth).toBe("user");
  });

  it("HANDOFF U2 — the token file is written 0600, and no output carries the token", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    const d = await drive(engine, USER_INPUTS, "github_account", SKIP);
    const file = join(secretsDir, "github_token");
    expect(readFileSync(file, "utf8")).toBe(GH_TOKEN_VALUE);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(detail(d, "github_account", "token")).toContain(`signed in as ${PERSON}`);
    expect(detail(d, "github_account", "token")).toContain("gho_");
    const everything = JSON.stringify([...d.results.values()]);
    expect(everything).not.toContain(GH_TOKEN_VALUE);
    expect(readFileSync(join(root, "state", "onboarding", "checklist.json"), "utf8")).not.toContain(
      GH_TOKEN_VALUE,
    );
  });

  it("HANDOFF U3 — the crontab refresh runs the gh this environment resolved, not cron's PATH", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    await drive(engine, USER_INPUTS, "github_account", SKIP);
    const marked = (crontab ?? "").split("\n").filter((l) => l.includes("# qcr github-token sync"));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toMatch(/^\*\/20 \* \* \* \* \//);
    expect(marked[0]).toContain(` --gh ${GH_PATH} `);
    expect(marked[0]).toContain(` --secrets-dir ${secretsDir} `);
    expect(marked[0]).toContain(" github-token sync ");
    // …and the step records that same path, which its verify holds the entry to.
    const checklist = JSON.parse(
      readFileSync(join(root, "state", "onboarding", "checklist.json"), "utf8"),
    ) as { steps: Record<string, { data: Record<string, unknown> }> };
    expect(checklist.steps.github_account!.data.gh_path).toBe(GH_PATH);
    expect(calls).toContain("sh -c command -v gh");
    // A second run replaces, never adds.
    await engine.runStep("github_account", USER_INPUTS.github_account!);
    expect(
      (crontab ?? "").split("\n").filter((l) => l.includes("# qcr github-token sync")),
    ).toHaveLength(1);
  });

  it("HANDOFF U4 — the ingress step reads the route: polling, no tunnel, and the config loads", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    await drive(engine, USER_INPUTS, "ingress", SKIP);
    expect(engine.choices()[CHOICE_KEYS.ingress]).toBe("polling");
    expect(producedConfig().ingress.shape).toBe("polling");
    expect(readFileSync(join(root, ".env"), "utf8")).toContain("COMPOSE_PROFILES=\n");
    const refused = await engine.runStep("ingress", { choice: "quick" });
    expect(refused.ok).toBe(false);
    expect(refused.failures.join(" ")).toMatch(/polling only/);
  });

  it("HANDOFF U5 — the labels are created on the picked repo with the person's token", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    await drive(engine, USER_INPUTS, "github_account", SKIP);
    expect([...labels]).toContain(TRIGGER_LABEL);
    expect(calls).toContain(`POST /repos/${REPO}/labels`);
  });

  // MUTATION: derive config_fill's bot_login from the recorded route alone — this fails.
  // MUTATION: drop the [github] auth edit from slugEdits — this fails.
  it(
    "SWITCH to an App — config.toml keeps your identity until app_slug_reconcile moves auth, app_slug and bot_login at once",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const engine = new OnboardingEngine(defaultSteps(), adapters());
      await drive(engine, USER_INPUTS, "ingress", SKIP);
      const github = (key: string): string | null =>
        readTomlKey(readFileSync(join(root, "config.toml"), "utf8"), "github", key);
      expect((await engine.runStep("github_account", { github_auth: "app" })).ok).toBe(true);
      // No App credentials exist yet: the daemon's config stays on your account.
      expect(github("auth")).toBe("user");
      // The interview, run again before the App exists, keeps the bot login
      // yours: a daemon restarted now still posts as you and must know it.
      const fill = await engine.runStep("config_fill");
      expect(fill.ok, fill.failures.join("; ")).toBe(true);
      expect(github("auth")).toBe("user");
      expect(github("bot_login")).toBe(PERSON);
      // The App's credentials land; GitHub answers for the App, and the
      // reconcile moves the whole identity in one write.
      writeFileSync(join(secretsDir, SECRET_FILES.appId), "4242\n");
      writeFileSync(join(secretsDir, SECRET_FILES.pem), PEM);
      writeFileSync(join(secretsDir, SECRET_FILES.webhookSecret), "s".repeat(40));
      const moved = await engine.runStep("app_slug_reconcile");
      expect(moved.ok, moved.failures.join("; ")).toBe(true);
      expect(github("auth")).toBe("app");
      expect(github("app_slug")).toBe(REAL_SLUG);
      expect(github("bot_login")).toBe(`${REAL_SLUG}[bot]`);
    },
  );

  it("with no repo answer, github_account offers the account's repos, most recently pushed first", async () => {
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    const d = await drive(engine, { ...USER_INPUTS, github_account: {} }, "github_account", SKIP);
    const r = d.results.get("github_account")!;
    expect(r.ok).toBe(false);
    const offer = detail(d, "github_account", "repo");
    expect(offer.indexOf(REPO)).toBeLessThan(offer.indexOf("dana-op/old"));
    expect(offer).toMatch(/repo: "owner\/name"/);
    expect(engine.choices()[CHOICE_KEYS.githubAuth]).toBeUndefined();
  });

  it("a signed-out gh with no answer offers both routes and records nothing", async () => {
    ghToken = null;
    const engine = new OnboardingEngine(defaultSteps(), adapters());
    const d = await drive(engine, { ...USER_INPUTS, github_account: {} }, "github_account", SKIP);
    const r = d.results.get("github_account")!;
    expect(r.ok).toBe(false);
    expect(r.failures.join(" ")).toMatch(/gh auth login/);
    expect(r.failures.join(" ")).toMatch(/github_auth: "user" or github_auth: "app"/);
    expect(engine.choices()[CHOICE_KEYS.githubAuth]).toBeUndefined();
  });
});
