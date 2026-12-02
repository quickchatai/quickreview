import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { type StepContext, OnboardingEngine, checklistComplete } from "../src/onboard/engine.js";
import { TomlPatchError, configFillStep, patchToml } from "../src/onboard/steps/configfill.js";
import { linesInMultilineValue } from "../src/onboard/toml.js";
import { escalationStep } from "../src/onboard/steps/escalation.js";
import { llmAuthStep } from "../src/onboard/steps/llmauth.js";
import { normalizeHostname } from "../src/onboard/steps/ingress.js";
import { preflightStep } from "../src/onboard/steps/preflight.js";
import { inventoryPath } from "../src/onboard/steps/inventory.js";
import { api } from "../src/onboard/steps/githubapp.js";
import { embeddingsStep } from "../src/onboard/steps/embeddings.js";
import { bringUpStep } from "../src/onboard/steps/bringup.js";

let root: string;
const template = readFileSync(new URL("../config.example.toml", import.meta.url), "utf8");
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "qcr-onboard-regressions-"));
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "config.toml"), template);
  // A scratch home, so a path a step derives from $HOME (the install's
  // secrets dir) is never the one of the person running the suite.
  vi.stubEnv("HOME", root);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
/** What `qcr model --json` prints when a route resolves (src/modelcli.ts). */
const MODEL_ANSWER = JSON.stringify({
  ok: true,
  route: {
    spec: "example-provider/example-model",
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
function ctx(): StepContext {
  return {
    adapters: {
      runner: {
        run: async () => ({
          code: 0,
          stdout: JSON.stringify([{ Service: "daemon", State: "running" }]),
          stderr: "",
        }),
      },
      fetch: vi.fn() as unknown as typeof fetch,
      clock: () => new Date("2026-10-18T12:00:00Z"),
      host: { nodeVersion: "v22.0.0", uid: 1000 },
      paths: { stateDir: join(root, "state"), configPath: join(root, "config.toml") },
    },
    choices: { stack_brought_up_at: "2026-10-17T12:00:00Z" },
    data: {},
    input: {},
    recordChoice: vi.fn(),
  };
}

describe("onboarding regression seams", () => {
  it.each(['name = """Da\\\nna""" # keep\n', '"name" = "Dana"\n', "'name' = 'Dana'\n"])(
    "patches existing semantic assignment %s",
    (assignment) => {
      const patched = patchToml("[owner]\n" + assignment, [
        { section: "owner", key: "name", value: '"New"' },
      ]);
      expect(parse(patched)).toEqual({ owner: { name: "New" } });
      expect(patchToml(patched, [{ section: "owner", key: "name", value: '"New"' }])).toBe(patched);
    },
  );
  it("ignores apparent assignments and table headers inside multiline string bodies", () => {
    const text =
      '[owner]\nname = """Dana\n[owner]\ngithub_login = "quoted-body"\n"""\ngithub_login = "old"\n';
    const patched = patchToml(text, [{ section: "owner", key: "github_login", value: '"new"' }]);
    expect(parse(patched)).toEqual({
      owner: { name: 'Dana\n[owner]\ngithub_login = "quoted-body"\n', github_login: "new" },
    });
  });
  // MUTATION: drop the multi-line string scan from sectionAt (configfill.ts) — this fails.
  it("a bracket line in a multi-line string under a dotted key opens no table", () => {
    const text =
      '[github]\nrepo = "a/b"\n[review]\nx.note = """\n[github]\nbase_branch = "body"\n"""\nk = 1\n';
    const patched = patchToml(text, [
      { section: "github", key: "base_branch", value: '"develop"' },
    ]);
    expect(parse(patched)).toEqual({
      github: { repo: "a/b", base_branch: "develop" },
      review: { x: { note: '[github]\nbase_branch = "body"\n' }, k: 1 },
    });
  });
  it("a key appended to a table that ends in a multi-line string lands after the string", () => {
    const text = '[github]\nrepo = "a/b"\nnote = """\nx\n\n"""\n[ops]\ntimezone = "UTC"\n';
    const patched = patchToml(text, [
      { section: "github", key: "base_branch", value: '"develop"' },
    ]);
    expect(parse(patched)).toEqual({
      github: { repo: "a/b", note: "x\n\n", base_branch: "develop" },
      ops: { timezone: "UTC" },
    });
  });
  // MUTATION: stop counting [ and { in linesInMultilineValue (src/onboard/toml.ts) — this fails.
  it("a bracket line inside a multi-line array opens no table", () => {
    // The last element, `["github"]` alone on its line, reads as a [github] header.
    const text =
      '[github]\nrepo = "a/b"\n[review]\nmatrix = [\n  [1, 2],\n  ["github"]\n]\nk = 1\n';
    const patched = patchToml(text, [
      { section: "github", key: "base_branch", value: '"develop"' },
    ]);
    expect(parse(patched)).toEqual({
      github: { repo: "a/b", base_branch: "develop" },
      review: { matrix: [[1, 2], ["github"]], k: 1 },
    });
  });
  it("marks the lines that begin inside a multi-line value, and only those", () => {
    const lines = [
      '[a] # ["x"',
      "k = [ # [",
      '  "]", { b = 1 },',
      '  ["[s]"]',
      "]",
      's = """',
      "[t]",
      '"""',
      "m = [ [1,",
      "2] ]",
      "[b]",
    ];
    expect(linesInMultilineValue(lines)).toEqual([
      false,
      false,
      true,
      true,
      true,
      false,
      true,
      true,
      false,
      true,
      false,
    ]);
  });
  // MUTATION: return the patched text without assertEditsLanded in patchToml — this fails.
  it("refuses a patch whose output does not parse, or does not read back where the edit was aimed", () => {
    // [github] defined by dotted keys at the root: an appended [github] header redefines it.
    expect(() =>
      patchToml('github.repo = "a/b"\n', [
        { section: "github", key: "base_branch", value: '"develop"' },
      ]),
    ).toThrow(TomlPatchError);
    // A dotted key is written as one and parses as a nested table, not as the key aimed at.
    expect(() =>
      patchToml('[github]\nrepo = "a/b"\n', [{ section: "github", key: "a.b", value: "1" }]),
    ).toThrow(/\[github\] a\.b/);
    // The last edit of a key is the one that must land.
    const text = '[github]\nrepo = "a/b"\n';
    expect(
      parse(
        patchToml(text, [
          { section: "github", key: "base_branch", value: '"x"' },
          { section: "github", key: "base_branch", value: '"y"' },
        ]),
      ),
    ).toEqual({ github: { repo: "a/b", base_branch: "y" } });
  });
  it.each(["review-.example.com", "review.example-.com"])("rejects invalid hostname %s", (name) => {
    expect(normalizeHostname(name)).toBeNull();
  });
  it("fails uid verification when the current host uid is unavailable", async () => {
    const c = ctx();
    c.adapters.host.uid = null;
    const report = await preflightStep().verify({ ...c, data: { uid: 1000 } });
    expect(report.checks.find((check) => check.name === "uid")?.ok).toBe(false);
  });
  it("uses the inherited deployment inventory override", () => {
    vi.stubEnv("QC_INVENTORY", join(root, "custom.ini"));
    expect(inventoryPath(root)).toBe(join(root, "custom.ini"));
  });
  it("bounds GitHub response-body consumption", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => ({
      status: 200,
      text: () => new Promise<string>(() => {}),
    })) as unknown as typeof fetch;
    const result = api(fetcher, "https://api.github.test/app");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await Promise.race([result, Promise.resolve("pending")])).not.toBe("pending");
  });
  it("detects stale local embedder environment before claiming bring-up verified", async () => {
    writeFileSync(join(root, ".env"), "QCR_OPENVIKING_EMBEDDING_PROVIDER=openai\n");
    const report = await bringUpStep().verify(ctx());
    expect(report.ok).toBe(false);
    expect(report.checks.some((check) => check.name === "embedder" && !check.ok)).toBe(true);
  });
  it("reports unknown embedder inputs when the config source cannot be read", async () => {
    rmSync(join(root, "config.toml"));
    const report = await bringUpStep().verify(ctx());
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.name === "embedder")?.detail).toContain(
      "unreadable",
    );
  });
  it("withdraws current completion before a long rerun starts changing the installation", async () => {
    let release: (() => void) | undefined;
    let wait = false;
    const step = {
      id: "slow",
      title: "slow",
      explain: "slow",
      order: 1,
      run: async () => {
        if (wait)
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        return { ok: true, checks: [] };
      },
      verify: async () => ({ ok: true, checks: [] }),
    };
    const engine = new OnboardingEngine([step], ctx().adapters);
    await engine.runStep("slow");
    await engine.finish();
    expect(checklistComplete(join(root, "state"))).toBe(true);
    wait = true;
    const running = engine.runStep("slow");
    try {
      expect(checklistComplete(join(root, "state"))).toBe(false);
    } finally {
      release?.();
      await running;
    }
  });
  it("does not verify local embeddings while the running stack retains hosted inputs", async () => {
    writeFileSync(join(root, ".env"), "QCR_OPENVIKING_EMBEDDING_PROVIDER=openai\n");
    const report = await embeddingsStep().verify(ctx());
    expect(report.ok).toBe(false);
    expect(report.checks.some((check) => !check.ok && check.name === "embedder-inputs")).toBe(true);
  });
  it("checks the active embedder even when the next-boot environment already matches local", async () => {
    const c = ctx();
    c.adapters.runner = {
      run: async (_cmd, args) => ({
        code: 0,
        stdout: args.includes("exec")
          ? JSON.stringify({ provider: "openai", model: "text-embedding-3-small", dimension: 1536 })
          : JSON.stringify([{ Service: "daemon", State: "running" }]),
        stderr: "",
      }),
    };
    const report = await embeddingsStep().verify(c);
    expect(report.ok).toBe(false);
    expect(report.checks.some((check) => !check.ok && check.name === "embedder-runtime")).toBe(
      true,
    );
  });
  it("checks the active embedder of a memory engine that runs while the daemon is stopped", async () => {
    // MUTATION: run activeEmbedderCheck only when the daemon is running again — this fails.
    const c = ctx();
    c.adapters.runner = {
      run: async (_cmd, args) => ({
        code: 0,
        stdout: args.includes("exec")
          ? JSON.stringify({ provider: "openai", model: "text-embedding-3-small", dimension: 1536 })
          : JSON.stringify([
              { Service: "daemon", State: "exited" },
              { Service: "memory", State: "running" },
            ]),
        stderr: "",
      }),
    };
    const report = await embeddingsStep().verify(c);
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.name === "embedder-runtime")).toMatchObject({
      ok: false,
    });
  });
  it("with the daemon and the memory engine both stopped there is no active embedder to read", async () => {
    const c = ctx();
    const execs: string[][] = [];
    c.adapters.runner = {
      run: async (_cmd, args) => {
        if (args.includes("exec")) execs.push([...args]);
        return {
          code: 0,
          stdout: JSON.stringify([
            { Service: "daemon", State: "exited" },
            { Service: "memory", State: "exited" },
          ]),
          stderr: "",
        };
      },
    };
    const report = await embeddingsStep().verify(c);
    expect(execs).toHaveLength(0);
    expect(report.checks.some((check) => check.name === "embedder-runtime")).toBe(false);
  });
  it("an unreadable active embedder names the exit and stderr and does not blame daemon access", async () => {
    const c = ctx();
    c.adapters.runner = {
      run: async (_cmd, args) => ({
        code: args.includes("exec") ? 3 : 0,
        stdout: args.includes("exec")
          ? ""
          : JSON.stringify([{ Service: "daemon", State: "running" }]),
        stderr: args.includes("exec") ? "ENOENT ov.conf" : "",
      }),
    };
    const report = await embeddingsStep().verify(c);
    const detail = report.checks.find((x) => x.name === "embedder-runtime")?.detail ?? "";
    expect(detail).toContain("exit 3: ENOENT ov.conf");
    expect(detail).not.toContain("daemon access");
  });
  it("reads the active embedder from the memory sidecar, which owns ov.conf", async () => {
    const c = ctx();
    const execs: string[][] = [];
    c.adapters.runner = {
      run: async (_cmd, args) => {
        if (args.includes("exec")) execs.push(args);
        return {
          code: 0,
          stdout: args.includes("exec")
            ? JSON.stringify({
                provider: "openai",
                model: "bge-small-en-v1.5-f16",
                dimension: 384,
                api_base: "http://127.0.0.1:1934/v1",
              })
            : JSON.stringify([{ Service: "daemon", State: "running" }]),
          stderr: "",
        };
      },
    };
    await embeddingsStep().verify(c);
    expect(execs).toHaveLength(1);
    expect(execs[0]).toContain("memory");
    expect(execs[0]).not.toContain("daemon");
  });
  it("verifies a running local embedder whose active identity and boot inputs both match", async () => {
    const c = ctx();
    c.adapters.runner = {
      run: async (_cmd, args) => ({
        code: 0,
        stdout: args.includes("exec")
          ? JSON.stringify({
              provider: "openai",
              model: "bge-small-en-v1.5-f16",
              dimension: 384,
              api_base: "http://127.0.0.1:1934/v1",
            })
          : JSON.stringify([{ Service: "daemon", State: "running" }]),
        stderr: "",
      }),
    };
    const report = await embeddingsStep().verify(c);
    expect(
      report.ok,
      report.checks
        .filter((check) => !check.ok)
        .map((check) => check.detail)
        .join(" "),
    ).toBe(true);
  });
  it("delivers changed interview settings and persists a failed restart", async () => {
    const c = ctx();
    c.input = {
      repo: "acme/web",
      reviewed_repo_dir: root,
      app_slug: "acme-reviewer",
      owner_name: "Dana",
      owner_github_login: "dana",
      owner_slack_id: "",
      timezone: "UTC",
      base_branch: "main",
      escalation_mention: "",
    };
    const stream = { run: vi.fn(async () => ({ code: 1, stdout: "", stderr: "restart failed" })) };
    const report = await configFillStep({ transport: { stream } }).run(c);
    expect(stream.run).toHaveBeenCalledOnce();
    expect(report.ok).toBe(false);
    expect(report.data?.restart_owed).toBe(true);
  });
  // The model step is a check. An older one chose a route, wrote a key file,
  // rewrote the config's model strings and shipped all of it; this one asks pi
  // which model runs and changes nothing, on either topology.
  //
  // MUTATION: call deliverConfigChange from llmAuthStep's run() in
  // src/onboard/steps/llmauth.ts, or write the config there — this fails.
  it("the model step ships nothing: a key in the secrets dir is not provisioned by it, and no file changes", async () => {
    const c = ctx();
    c.choices = {
      topology: "vm",
      vm_ssh_alias: "review-vm",
      vm_deployed: {
        mode: "release",
        version: "1.2.0",
        provisioned: true,
        at: "2026-10-17T12:00:00Z",
        host: "review-vm",
      },
    };
    // What an older run of the step may have left: its answers, and a delivery
    // it never finished. Neither is read.
    c.input = { route: "api" };
    c.data = { route: "api", restart_owed: true, credentials_owed: true };
    const secrets = join(root, "secrets");
    mkdirSync(secrets);
    writeFileSync(join(secrets, "openai_api_key"), "sk-proj-test0000000000000000000000000");
    const config = template.replace(/^secrets_dir = .*$/m, `secrets_dir = "${secrets}"`);
    writeFileSync(join(root, "config.toml"), config);
    mkdirSync(join(root, "deploy", "ansible"), { recursive: true });
    writeFileSync(join(root, "deploy", "ansible", "inventory.ini"), "[quickreview]\nreview-vm\n");
    const argvs: string[][] = [];
    c.adapters.runner = {
      run: async (cmd, args) => {
        argvs.push([cmd, ...args]);
        if (cmd !== "ssh") return { code: 0, stdout: MODEL_ANSWER, stderr: "" };
        // The server: the container is listed, and its cli answers the question.
        return (args.at(-1) ?? "").includes("model")
          ? { code: 0, stdout: MODEL_ANSWER, stderr: "" }
          : { code: 0, stdout: "quickreview-sandbox Up", stderr: "" };
      },
    };
    const stream = { run: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })) };
    const step = llmAuthStep({ transport: { stream } });
    const report = await step.run(c);
    expect(
      report.ok,
      report.checks
        .filter((check) => !check.ok)
        .map((check) => check.detail)
        .join(" "),
    ).toBe(true);
    expect((await step.verify({ ...c, data: report.data ?? {} })).ok).toBe(true);
    // No deploy, no restart, no owed delivery carried on.
    expect(stream.run).not.toHaveBeenCalled();
    expect(report.data).toEqual({ model: "example-provider/example-model" });
    // The config and the key file are as they were, and no model key file appeared.
    expect(readFileSync(join(root, "config.toml"), "utf8")).toBe(config);
    expect(readdirSync(secrets)).toEqual(["openai_api_key"]);
    // The key stayed in its file: no argv carries it.
    for (const argv of argvs) for (const arg of argv) expect(arg).not.toContain("sk-proj-test");
  });
  it("never ships the release version recorded for another host", async () => {
    const c = ctx();
    c.choices = {
      topology: "vm",
      vm_ssh_alias: "new-vm",
      vm_deployed: {
        mode: "release",
        version: "1.2.0",
        provisioned: true,
        at: "2026-10-17T12:00:00Z",
        host: "old-vm",
      },
    };
    c.input = { enable: "yes", targets: "alice", why: "owns schema", paths: "db/**" };
    mkdirSync(join(root, "deploy", "ansible"), { recursive: true });
    writeFileSync(join(root, "deploy", "ansible", "inventory.ini"), "[quickreview]\nnew-vm\n");
    c.adapters.runner = {
      run: async (cmd) =>
        cmd === "ssh"
          ? { code: 0, stdout: "quickreview-sandbox Up", stderr: "" }
          : { code: 1, stdout: "", stderr: "No such object" },
    };
    const stream = { run: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })) };
    // A step that does deliver a config change: the escalation answer.
    const report = await escalationStep({ transport: { stream } }).run(c);
    expect(report.checks.find((check) => check.name === "daemon-restart")?.ok).toBe(false);
    expect(
      stream.run.mock.calls.some((call) => (call as unknown[])[1]?.toString().includes("1.2.0")),
    ).toBe(false);
  });
  // A run interrupted after the config write loses its step data, so the retry's
  // edit is a no-op: the owed delivery has to survive on disk.
  //
  // MUTATION: drop the markConfigDeliveryOwed call before writeAtomic in
  // escalation.ts (or the marker check in deliverConfigChange) - this fails.
  it("keeps an escalation delivery owed across a run whose step data was lost", async () => {
    const input = { enable: "yes", targets: "alice", why: "owns schema", paths: "db/**" };
    const c1 = ctx();
    c1.input = input;
    const failing = { run: vi.fn(async () => ({ code: 1, stdout: "", stderr: "restart failed" })) };
    await escalationStep({ transport: { stream: failing } }).run(c1);
    const c2 = ctx();
    c2.input = input; // fresh data: the first run's report never reached the store
    const ok = { run: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })) };
    const retry = await escalationStep({ transport: { stream: ok } }).run(c2);
    expect(ok.run).toHaveBeenCalledOnce();
    expect(retry.data?.restart_owed).toBe(false);
  });
  it("delivers changed escalation config and keeps a failed restart owed", async () => {
    const c = ctx();
    c.input = { enable: "yes", targets: "alice", why: "owns schema", paths: "db/**" };
    const stream = { run: vi.fn(async () => ({ code: 1, stdout: "", stderr: "restart failed" })) };
    const step = escalationStep({ transport: { stream } });
    const result = await step.run(c);
    expect(stream.run).toHaveBeenCalledOnce();
    expect(result.ok).toBe(false);
    expect(result.data?.restart_owed).toBe(true);
    expect((await step.verify({ ...c, data: result.data ?? {} })).ok).toBe(false);
  });
});
