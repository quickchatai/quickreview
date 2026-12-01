// The shape-aware secrets wizard, run for real (guards-shell style:
// the actual bash script, a temp secrets dir, piped stdin, nothing touched
// outside the temp dir). The contract under test:
//
//   * an up-front deployment-shape choice (tunnel vs plain-docker), persisted
//     in <secrets dir>/deploy_shape and overridable via QC_DEPLOY_SHAPE;
//   * tunnel_token is REQUIRED only under the tunnel shape — the docker shape
//     passes the completeness check without it and never even prompts for it;
//   * the wizard's existing UX conventions hold: values land 0600, validators
//     reject junk and re-prompt, existing files are kept.
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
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
import { OPENVIKING_DEFAULTS } from "../src/config.js";
import { validateEmbeddingsKey } from "../src/onboard/steps/embeddings.js";
import { MODEL_ENV_DIR, modelEnvFrom, modelEnvNameProblem } from "../src/modelenv.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = resolve(root, "deploy/collect-secrets.sh");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qcr-secrets-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function runWizard(
  stdin: string,
  opts: { env?: Record<string, string>; args?: string[] } = {},
): Promise<{ code: number; out: string }> {
  return new Promise((done, reject) => {
    // QCR_CONFIG names a file that does not exist unless a test writes it, so
    // the operator's own config never decides the route.
    const child = spawn("bash", [script, ...(opts.args ?? [])], {
      env: {
        ...process.env,
        QC_SECRETS_DIR: dir,
        QCR_CONFIG: join(dir, "config.toml"),
        ...(opts.env ?? {}),
      },
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", reject);
    // A wizard that refuses before reading stdin (bad shape, missing dir)
    // exits first; the late write then EPIPEs. That is the child's answer,
    // not a test failure — the exit code and output below carry it.
    child.stdin.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPIPE") reject(err);
    });
    child.stdin.write(stdin);
    child.stdin.end();
    child.on("close", (code) => done({ code: code ?? -1, out }));
  });
}

/** Pre-seed the always-required trio so a test exercises only its own prompt. */
function seedRequired(): void {
  writeFileSync(join(dir, "app_id"), "123456");
  writeFileSync(
    join(dir, "app.pem"),
    "-----BEGIN PRIVATE KEY-----\nstub\n-----END PRIVATE KEY-----\n",
  );
  writeFileSync(join(dir, "webhook_secret"), "a".repeat(32));
}

describe("the hosted-embeddings key is its OWN file", () => {
  it("is prompted separately from pi's key, lands 0600, and skipping it leaves memory local with nothing else changed", async () => {
    seedRequired();
    // stdin: skip the model key, paste the embeddings key, skip both openviking keys.
    const { code, out } = await runWizard("\nsk-embeddings-only-0123456789\n\n\n", {
      env: { QC_DEPLOY_SHAPE: "docker" },
    });
    expect(code).toBe(0);
    expect(out).toContain("openai_embeddings_api_key saved");
    expect(out).toContain("skipped the model API key");
    expect(readFileSync(join(dir, "openai_embeddings_api_key"), "utf8")).toBe(
      "sk-embeddings-only-0123456789",
    );
    expect(statSync(join(dir, "openai_embeddings_api_key")).mode & 0o777).toBe(0o600);
    expect(() => readFileSync(join(dir, "openai_api_key"))).toThrow();
    expect(existsSync(join(dir, MODEL_ENV_DIR))).toBe(false);
    // The overview says what the file is for, and that the default needs none.
    expect(out).toMatch(/embeds LOCALLY by default/);
    expect(out).toMatch(/pi's key is never used for embeddings/);
  });

  it("rejects a value that is not an OpenAI key and re-prompts", async () => {
    seedRequired();
    const { code, out } = await runWizard("\nnot-a-key\nsk-embeddings-second-try-0123\n\n\n", {
      env: { QC_DEPLOY_SHAPE: "docker" },
    });
    expect(code).toBe(0);
    expect(out).toContain("OpenAI keys start with sk-");
    expect(readFileSync(join(dir, "openai_embeddings_api_key"), "utf8")).toBe(
      "sk-embeddings-second-try-0123",
    );
  });

  // The shell collects the key and the wizard's embeddings step checks the
  // file: one rule, two languages. The shell's own function is run against
  // the TypeScript validator's table, so the two AGREE on every value and do
  // not merely mention the same prefix.
  //
  // MUTATION: drop the `!/\s/.test(v)` clause from validateEmbeddingsKey in
  // src/onboard/steps/embeddings.ts — the keys with whitespace inside pass
  // there and are refused by the shell, and this fails. Or give the embeddings
  // prompt another validator than v_openai — this fails.
  it("the shell's validator and the embeddings step's agree on every value", () => {
    const shell = readFileSync(script, "utf8");
    const file = OPENVIKING_DEFAULTS.embedding_key_file;
    // The validator is the one the embeddings key's prompt uses.
    expect(shell).toMatch(new RegExp(`^\\s*prompt_hidden ${file} "[^"]*" v_openai$`, "m"));
    const fn = /^v_openai\(\).*$/m.exec(shell)?.[0];
    expect(fn).toBeDefined();
    const shellAccepts = (value: string, locale: string): boolean =>
      spawnSync("bash", ["-c", `${fn}\nprintf '%s' "$1" | v_openai`, "v", value], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: locale },
      }).status === 0;
    // `read -r` hands the shell an already-trimmed value; the TS side trims.
    for (const value of [
      "sk-embeddings-table-0123456789",
      "nope",
      "",
      "sk-",
      "sk- with space",
      "sk-a\tb",
      "sk-a b",
      "sk-a b",
      "sk-a b",
      "sk-a﻿b",
      "sk-x",
      "SK-upper",
    ]) {
      for (const locale of ["C", "C.UTF-8"])
        expect(shellAccepts(value.trim(), locale), `${locale}:${JSON.stringify(value)}`).toBe(
          validateEmbeddingsKey(value),
        );
    }
  });
});

describe("a model API key goes in the variable its provider documents", () => {
  // The wizard knows no provider: it asks for the variable's name and writes
  // model-env/<NAME>, the file the daemon's loader reads.
  // MUTATION: save the value as openai_api_key whatever name was typed — the
  // loader answers under OPENAI_API_KEY and this fails.
  it("asks for the name, then the value, and writes model-env/<NAME> 0600 where the loader reads it", async () => {
    seedRequired();
    // stdin: the name, the value, then Enter-skips for the embeddings key and
    // both openviking keys.
    const { code, out } = await runWizard("PROV_API_KEY\nvalue-0123456789\n\n\n\n", {
      env: { QC_DEPLOY_SHAPE: "docker" },
    });
    expect(code).toBe(0);
    expect(out).toContain("which environment variable does it go in?");
    expect(out).toContain("model-env/PROV_API_KEY saved");
    expect(out).not.toContain("value-0123456789");
    const file = join(dir, MODEL_ENV_DIR, "PROV_API_KEY");
    expect(readFileSync(file, "utf8")).toBe("value-0123456789");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, MODEL_ENV_DIR)).mode & 0o777).toBe(0o700);
    expect(existsSync(join(dir, "openai_api_key"))).toBe(false);
    expect(modelEnvFrom(dir)).toEqual({ PROV_API_KEY: "value-0123456789" });
    // the closing overview names the variable, never its value
    expect(out).toMatch(/model-env\/\s+present: PROV_API_KEY/);
  });

  it("refuses a name that is not a model variable's and asks again", async () => {
    seedRequired();
    const { code, out } = await runWizard(
      "GITHUB_TOKEN\nlower_case\nPROV_API_KEY\nvalue-0123456789\n\n\n\n",
      { env: { QC_DEPLOY_SHAPE: "docker" } },
    );
    expect(code).toBe(0);
    expect(out).toContain("names starting with GITHUB_ are not model variables");
    expect(out).toContain("not an environment variable's name");
    expect(readdirSync(join(dir, MODEL_ENV_DIR))).toEqual(["PROV_API_KEY"]);
  });

  // MUTATION: prompt for a model key although openai_api_key is there — the
  // run reads the embeddings key as a variable name and this fails.
  it("an older openai_api_key is recognised and left: no prompt, no rewrite, still the loader's", async () => {
    seedRequired();
    writeFileSync(join(dir, "openai_api_key"), "sk-older-key-0123456789");
    // stdin: paste the embeddings key, skip both openviking keys.
    const { code, out } = await runWizard("sk-embeddings-only-0123456789\n\n\n", {
      env: { QC_DEPLOY_SHAPE: "docker" },
    });
    expect(code).toBe(0);
    expect(out).toContain("openai_api_key is present");
    expect(out).not.toContain("which environment variable does it go in?");
    expect(out).toContain("openai_embeddings_api_key saved");
    expect(readFileSync(join(dir, "openai_api_key"), "utf8")).toBe("sk-older-key-0123456789");
    expect(existsSync(join(dir, MODEL_ENV_DIR))).toBe(false);
    expect(modelEnvFrom(dir)).toEqual({ OPENAI_API_KEY: "sk-older-key-0123456789" });
  });

  it("a key already under model-env/ is kept without a prompt", async () => {
    seedRequired();
    mkdirSync(join(dir, MODEL_ENV_DIR));
    writeFileSync(join(dir, MODEL_ENV_DIR, "PROV_API_KEY"), "kept-value");
    const { code, out } = await runWizard("\n\n\n", { env: { QC_DEPLOY_SHAPE: "docker" } });
    expect(code).toBe(0);
    expect(out).not.toContain("which environment variable does it go in?");
    expect(out).not.toContain("kept-value");
    expect(readFileSync(join(dir, MODEL_ENV_DIR, "PROV_API_KEY"), "utf8")).toBe("kept-value");
  });

  // One rule, two languages: the shell's own function is run against the
  // loader's rule, so a name the wizard saves is a name the daemon reads.
  // MUTATION: delete "GIT_" from MODEL_ENV_REFUSED_PREFIXES in
  // src/modelenv.ts, or `GIT_*` from v_model_env_name — the two disagree on
  // GIT_SSH_COMMAND and this fails.
  it("the shell's name rule and the loader's agree on every name", () => {
    const shell = readFileSync(script, "utf8");
    const start = shell.indexOf("v_model_env_name() {");
    expect(start).toBeGreaterThan(-1);
    const fn = shell.slice(start, shell.indexOf("\n}\n", start) + 3);
    const shellAccepts = (name: string, locale: string): boolean =>
      spawnSync("bash", ["-c", `${fn}\nv_model_env_name "$1"`, "v", name], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: locale },
      }).status === 0;
    for (const name of [
      "PROV_API_KEY",
      "AWS_REGION",
      "A",
      "A1_B2",
      "COPILOT_GITHUB_TOKEN",
      "GITLAB_TOKEN",
      "PIPELINE_KEY",
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "QCR_CONFIG",
      "PI_CODING_AGENT_DIR",
      "OPENVIKING_API_KEY",
      "GIT_SSH_COMMAND",
      "lower_case",
      "Mixed_Case",
      "1LEADING",
      "_LEADING",
      "WITH-DASH",
      "WITH SPACE",
      "WITH.DOT",
      "ÄB",
      "",
    ]) {
      for (const locale of ["C", "C.UTF-8"])
        expect(shellAccepts(name, locale), `${locale}:${JSON.stringify(name)}`).toBe(
          modelEnvNameProblem(name) === null,
        );
    }
  });
});

describe("deployment-shape choice", () => {
  it("docker shape passes with no tunnel token, and never prompts for one", async () => {
    seedRequired();
    // stdin: shape "2", then Enter-skips for openai, the embeddings key and
    // both openviking keys.
    const { code, out } = await runWizard("2\n\n\n\n\n");
    expect(code).toBe(0);
    expect(out).toContain("deployment shape: docker");
    expect(out).toContain("all required secrets in place for the 'docker' shape");
    expect(out).not.toContain("tunnel_token — Cloudflare");
    expect(out).not.toContain("still missing");
    expect(readFileSync(join(dir, "deploy_shape"), "utf8")).toBe("docker");
  });

  it("tunnel shape still requires the full set — a skipped token fails the check", async () => {
    seedRequired();
    // stdin: shape "1", Enter-skip the tunnel token, then the three optionals.
    const { code, out } = await runWizard("1\n\n\n\n\n");
    expect(code).toBe(1);
    expect(out).toContain("deployment shape: tunnel");
    expect(out).toContain("still missing: tunnel_token");
  });

  it("tunnel shape accepts a token and saves it 0600", async () => {
    seedRequired();
    const token = "t".repeat(72);
    const { code, out } = await runWizard(`1\n${token}\n\n\n\n`);
    expect(code).toBe(0);
    expect(out).toContain("tunnel_token saved");
    expect(out).toContain("all required secrets in place for the 'tunnel' shape");
    expect(readFileSync(join(dir, "tunnel_token"), "utf8")).toBe(token);
    expect(statSync(join(dir, "tunnel_token")).mode & 0o777).toBe(0o600);
  });

  it("QC_DEPLOY_SHAPE overrides non-interactively — no shape prompt at all", async () => {
    seedRequired();
    const { code, out } = await runWizard("\n\n\n", { env: { QC_DEPLOY_SHAPE: "docker" } });
    expect(code).toBe(0);
    expect(out).not.toContain("choose [1/2]");
    expect(out).toContain("deployment shape: docker (from QC_DEPLOY_SHAPE)");
    expect(readFileSync(join(dir, "deploy_shape"), "utf8")).toBe("docker");
  });

  it("refuses an unknown QC_DEPLOY_SHAPE", async () => {
    seedRequired();
    const { code, out } = await runWizard("", { env: { QC_DEPLOY_SHAPE: "nginx" } });
    expect(code).toBe(1);
    expect(out).toContain("QC_DEPLOY_SHAPE must be 'tunnel' or 'docker'");
  });

  it("a stored shape is reused on re-run without --force", async () => {
    seedRequired();
    const first = await runWizard("2\n\n\n\n");
    expect(first.code).toBe(0);
    const second = await runWizard("\n\n\n");
    expect(second.code).toBe(0);
    expect(second.out).not.toContain("choose [1/2]");
    expect(second.out).toContain("deployment shape: docker (stored");
  });

  it("a docker run with a leftover tunnel_token says the token is unused", async () => {
    seedRequired();
    writeFileSync(join(dir, "tunnel_token"), "x".repeat(72));
    const { code, out } = await runWizard("2\n\n\n\n");
    expect(code).toBe(0);
    expect(out).toContain("tunnel_token is present but unused under the docker shape");
  });
});

describe("wizard UX conventions survive the shape split", () => {
  it("validators still reject junk and re-prompt (app_id must be numeric)", async () => {
    writeFileSync(
      join(dir, "app.pem"),
      "-----BEGIN PRIVATE KEY-----\nstub\n-----END PRIVATE KEY-----\n",
    );
    writeFileSync(join(dir, "webhook_secret"), "a".repeat(32));
    // stdin: bad app_id, good app_id, then Enter-skips for the optionals.
    const { code, out } = await runWizard("abc\n123456\n\n\n\n", {
      env: { QC_DEPLOY_SHAPE: "docker" },
    });
    expect(code).toBe(0);
    expect(out).toContain("that doesn't look right");
    expect(out).toContain("app_id saved");
    expect(readFileSync(join(dir, "app_id"), "utf8")).toBe("123456");
    expect(statSync(join(dir, "app_id")).mode & 0o777).toBe(0o600);
  });

  // MUTATION: write the candidate straight to app.pem again (`save app.pem`)
  // — the rejected file then replaces the old key and this fails.
  it("a --force PEM replacement that does not parse keeps the previous key", async () => {
    seedRequired();
    const before = readFileSync(join(dir, "app.pem"), "utf8");
    const junk = join(dir, "not-a-key.pem");
    writeFileSync(junk, "not a private key\n");
    // stdin: keep app_id, replace app.pem from the junk path, keep the
    // webhook secret, then Enter-skips for the model key name, the
    // embeddings key and both openviking keys.
    const { out } = await runWizard(`n\ny\n${junk}\nn\n\n\n\n\n`, {
      env: { QC_DEPLOY_SHAPE: "docker" },
      args: ["--force"],
    });
    expect(out).toContain("app.pem does not parse as a private key");
    expect(readFileSync(join(dir, "app.pem"), "utf8")).toBe(before);
    expect(readdirSync(dir).filter((f) => f.startsWith("app.pem"))).toEqual(["app.pem"]);
  });

  // A pasted PEM is read with the terminal's echo off, and the echo comes
  // back afterwards. A stub `stty` first on PATH records each call.
  // MUTATION: drop the `stty -echo` before the paste — this fails.
  it("the pasted PEM is read with echo off, and echo is restored", async () => {
    writeFileSync(join(dir, "app_id"), "123456");
    writeFileSync(join(dir, "webhook_secret"), "a".repeat(32));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const log = join(dir, "stty.log");
    writeFileSync(join(bin, "stty"), `#!/bin/sh\necho "$*" >> "${log}"\n`, { mode: 0o755 });
    // stdin: Enter (paste instead of a path), then the paste runs to EOF.
    const { out } = await runWizard("\nnot a key\n", {
      env: { QC_DEPLOY_SHAPE: "docker", PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    expect(out).toContain("input hidden");
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["-echo", "echo"]);
  });

  it("existing files are kept — no prompt, no overwrite, without --force", async () => {
    seedRequired();
    const before = readFileSync(join(dir, "webhook_secret"), "utf8");
    const { code, out } = await runWizard("\n\n\n", { env: { QC_DEPLOY_SHAPE: "docker" } });
    expect(code).toBe(0);
    expect(out).not.toContain("webhook_secret — the secret");
    expect(readFileSync(join(dir, "webhook_secret"), "utf8")).toBe(before);
  });

  it("the OpenViking keys stay optional-but-degrading with the existing wording", async () => {
    seedRequired();
    const { code, out } = await runWizard("2\n\n\n\n");
    expect(code).toBe(0);
    expect(out).toContain(
      "server falls back to auth_mode=dev and per-user confinement is NOT enforced",
    );
    expect(out).toContain("NEVER put the COMPANION key here");
  });
});

// `[github] auth = "user"` is the own-account route: the person's token in
// github_token, polling only, no App and no webhook. The wizard asks for none
// of the App's secrets there and judges the set by github_token alone.
//
// MUTATION: make `required` always (app_id app.pem webhook_secret) — the
// first case reports "still missing: app_id" and fails.
describe('the own-account route ([github] auth = "user")', () => {
  const userConfig = (): void =>
    writeFileSync(
      join(dir, "config.toml"),
      `[github]\nrepo = "o/r"\nauth = "user" # own account\n`,
    );

  it("passes with github_token and the embeddings key, asking for no App secret or shape", async () => {
    userConfig();
    writeFileSync(join(dir, "github_token"), "gho_" + "a".repeat(36));
    // stdin: skip the model key, paste the embeddings key, skip both openviking keys.
    const { code, out } = await runWizard("\nsk-embeddings-only-0123456789\n\n\n");
    expect(out).toContain("openai_embeddings_api_key saved");
    expect(out).toContain("all required secrets in place for the own-account route");
    expect(out).not.toContain("still missing");
    expect(out).not.toContain("app_id — the numeric GitHub App ID");
    expect(out).not.toContain("app.pem — the GitHub App private key");
    expect(out).not.toContain("choose [1/2]");
    expect(code).toBe(0);
    expect(existsSync(join(dir, "deploy_shape"))).toBe(false);
  });

  it("names github_token, and the command that writes it, when it is missing", async () => {
    userConfig();
    const { code, out } = await runWizard("\n\n\n\n");
    expect(code).toBe(1);
    expect(out).toContain("still missing: github_token");
    expect(out).not.toContain("still missing: app_id");
    expect(out).toContain("qcr github-token sync");
  });
});

describe("the secrets dir is the one deploy.sh and the daemon read", () => {
  /** A config file and a private config home, with no QC_SECRETS_DIR override. */
  const isolated = (cfgText: string): Record<string, string> => {
    const cfg = join(dir, "config.toml");
    writeFileSync(cfg, cfgText);
    return {
      QC_SECRETS_DIR: "",
      QCR_SECRETS_MOUNT: "",
      QCR_CONFIG_HOME: "",
      QCR_INSTALL: "",
      QCR_CONFIG: cfg,
      XDG_CONFIG_HOME: join(dir, "xdg"),
      QC_DEPLOY_SHAPE: "docker",
    };
  };

  it("writes into the configured [github] secrets_dir when no override is given", async () => {
    const keys = join(dir, "keys");
    const env = isolated(
      `[github]\nrepo = "o/r"\nsecrets_dir = "${keys}" # pinned\n\n[pi]\nversion = "1"\n`,
    );
    const { code, out } = await runWizard("123456\n", { env });
    expect(out).toContain(`quickreview secrets — ${keys} `);
    expect(readFileSync(join(keys, "app_id"), "utf8")).toBe("123456");
    expect(statSync(join(keys, "app_id")).mode & 0o777).toBe(0o600);
    expect(code).not.toBe(0); // the rest of the set is still missing
  });

  it("falls back to <config home>/secrets when secrets_dir is empty", async () => {
    const env = isolated(`[github]\nsecrets_dir = ""\n`);
    const { out } = await runWizard("", { env });
    expect(out).toContain(
      `quickreview secrets — ${join(dir, "xdg", "qcr", "default", "secrets")} `,
    );
  });

  it("QC_SECRETS_DIR still wins over the configured dir", async () => {
    const env = {
      ...isolated(`[github]\nsecrets_dir = "${join(dir, "keys")}"\n`),
      QC_SECRETS_DIR: dir,
    };
    const { out } = await runWizard("", { env });
    expect(out).toContain(`quickreview secrets — ${dir} `);
  });
});
