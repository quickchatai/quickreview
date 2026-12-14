// The one-shot review's config: the review sections parsed by the core
// (packages/pi-plugin/src/reviewconfig.ts) exactly as the whole-file parser parses them, and
// zero-config — with no config of the install's own, `qcr review` runs on the
// shipped defaults (config.example.toml) while the daemon still refuses to
// start. Every case hands the locator an explicit env of temp homes.
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assetRoot, assetRootFrom } from "@quickchatai/pi-quickreview/src/assetroot.js";
import { ConfigError } from "@quickchatai/pi-quickreview/src/configerror.js";
import { loadConfig, parseConfig, sandboxRoot } from "../src/config.js";
import { contextFrom } from "@quickchatai/pi-quickreview/src/engine/context.js";
import {
  homeProfileLookup,
  loadOneShotConfig,
  locateSecrets,
  SHIPPED_CONFIG_FILE,
} from "../src/homes.js";
import { parseCoreConfig } from "@quickchatai/pi-quickreview/src/reviewconfig.js";
import { CORE_NAME } from "./helpers/source-trees.js";

const ROOT = resolve(import.meta.dirname, "..");
const EXAMPLE = readFileSync(join(ROOT, SHIPPED_CONFIG_FILE), "utf8");

let dir: string;
let env: Record<string, string>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qcr-oneshot-config-"));
  env = {
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the core's review sections", () => {
  it("parse as the whole-file parser parses them", () => {
    const whole = parseConfig(EXAMPLE);
    const core = parseCoreConfig(EXAMPLE);
    for (const k of Object.keys(core) as (keyof typeof core)[]) {
      if (k === "github") continue;
      expect(core[k], k).toEqual(whole[k]);
    }
    // The secrets dir stays as written: the reader that needs it locates it.
    const { secrets_dir: _core, ...coreGithub } = core.github;
    const { secrets_dir: _whole, ...wholeGithub } = whole.github;
    expect(coreGithub).toEqual(wholeGithub);
  });

  it("need none of the app's sections", () => {
    const reviewOnly = EXAMPLE.split(/^(?=\[)/m)
      .filter((t) => !/^\[(server|daemon|eod|caps|slack|tui|companion|memory|openviking)\b/.test(t))
      .join("");
    // The app's sections the file leaves out are the shipped ones.
    expect(parseConfig(reviewOnly)).toEqual(parseConfig(EXAMPLE));
    expect(parseCoreConfig(reviewOnly)).toEqual(parseCoreConfig(EXAMPLE));
  });

  it("refuse what the whole-file parser refuses in them", () => {
    const bad = EXAMPLE.replace(/^\[review\]\n/m, '[review]\nnits = "loose"\n');
    expect(() => parseConfig(bad)).toThrow(/nits must be/);
    expect(() => parseCoreConfig(bad)).toThrow(/nits must be/);
  });

  it("say each deprecated key to the caller, and only when asked", () => {
    const old = EXAMPLE.replace(/^\[models\]\n/m, '[models]\noverseer = "x/y"\n');
    const heard: string[] = [];
    parseCoreConfig(old, { warn: (l) => heard.push(l) });
    expect(heard).toEqual([expect.stringMatching(/\[models\] overseer is deprecated/)]);
  });
});

describe("zero-config", () => {
  it("with no config of the install's own, the one-shot runs on the shipped defaults", () => {
    const loaded = loadOneShotConfig({ root: ROOT, env });
    expect(loaded.path).toBeNull();
    // No config is an empty one, read over the shipped defaults.
    expect(loaded.toml).toBe("");
    const expected = parseCoreConfig(EXAMPLE);
    expected.github.secrets_dir = locateSecrets({ configured: "", env }).path;
    expect(loaded.cfg).toEqual(expected);
    // A review context builds on them, with the examples as the only profiles.
    const { cfg } = contextFrom(
      ROOT,
      loaded,
      loaded.cfg.review.profile,
      "",
      homeProfileLookup(env),
    );
    expect(cfg.models.model).toBe(expected.models.model);
  });

  it("the install's own config wins over the defaults", () => {
    const home = join(env["XDG_CONFIG_HOME"]!, "qcr", "default");
    mkdirSync(home, { recursive: true });
    const own = EXAMPLE.replace(/^dry_run = true$/m, "dry_run = false");
    writeFileSync(join(home, "config.toml"), own);
    const loaded = loadOneShotConfig({ root: ROOT, env });
    expect(loaded.path).toBe(join(home, "config.toml"));
    expect(loaded.cfg.dry_run).toBe(false);
  });

  it("a QCR_CONFIG naming a missing file is still an error, not the defaults", () => {
    env["QCR_CONFIG"] = join(dir, "nowhere.toml");
    expect(() => loadOneShotConfig({ root: ROOT, env })).toThrow(/named by QCR_CONFIG/);
  });

  // A config that is there and cannot be read is refused as one that does not
  // parse is: a ConfigError naming it, one line at every entry.
  // MUTATION: read the file before the try in loadOneShotConfig — the EISDIR
  // escapes as a plain Error and this fails.
  it("a config that cannot be read is a config refusal naming it", () => {
    const unreadable = join(dir, "a-directory.toml");
    mkdirSync(unreadable);
    env["QCR_CONFIG"] = unreadable;
    let err: unknown;
    try {
      loadOneShotConfig({ root: ROOT, env });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toContain(unreadable);
    expect((err as Error).message).toContain("EISDIR");
  });

  it("a config stranded in the checkout is named, not reviewed around", () => {
    const root = join(dir, "checkout");
    mkdirSync(root);
    copyFileSync(join(ROOT, SHIPPED_CONFIG_FILE), join(root, SHIPPED_CONFIG_FILE));
    writeFileSync(join(root, "config.toml"), EXAMPLE);
    expect(() => loadOneShotConfig({ root, env })).toThrow(/qcr install migrate/);
  });

  // The secrets dir of a one-shot is the install's. One caller, the verb a
  // wizard asks (src/modelcli.ts), hands the wizards' override on.
  // MUTATION: drop `override` from loadOneShotConfig's locateSecrets call in
  // packages/pi-plugin/src/homes.ts — the override is not read and this fails.
  it("a caller's secrets override sits below a configured secrets dir, and is not read unasked", () => {
    const override = join(dir, "wizard-secrets");
    const home = locateSecrets({ configured: "", env }).path;
    expect(loadOneShotConfig({ root: ROOT, env }).cfg.github.secrets_dir).toBe(home);
    // Not read off the environment by the loader itself.
    const inEnv: Record<string, string> = { ...env, QC_SECRETS_DIR: override };
    expect(loadOneShotConfig({ root: ROOT, env: inEnv }).cfg.github.secrets_dir).toBe(home);
    expect(
      loadOneShotConfig({ root: ROOT, env, secretsOverride: override }).cfg.github.secrets_dir,
    ).toBe(override);
    for (const blank of [undefined, null, "", "  "])
      expect(
        loadOneShotConfig({ root: ROOT, env, secretsOverride: blank }).cfg.github.secrets_dir,
      ).toBe(home);
    const configHome = join(env["XDG_CONFIG_HOME"]!, "qcr", "default");
    mkdirSync(configHome, { recursive: true });
    const named = join(dir, "named-secrets");
    writeFileSync(
      join(configHome, "config.toml"),
      EXAMPLE.replace(/^secrets_dir = ""$/m, `secrets_dir = "${named}"`),
    );
    expect(
      loadOneShotConfig({ root: ROOT, env, secretsOverride: override }).cfg.github.secrets_dir,
    ).toBe(named);
  });

  it("the daemon's loader still refuses to start without a config", () => {
    // The test setup points the locator at an empty config home.
    expect(() => loadConfig()).toThrow(/no config at/);
  });
});

describe("asset roots", () => {
  it("the core's data root is the checkout's, above packages/pi-plugin", () => {
    expect(assetRoot()).toBe(ROOT);
    expect(sandboxRoot()).toBe(ROOT);
  });

  // MUTATION: drop the `assets/agents` branch of assetRootFrom — the installed
  // case resolves to nothing; drop the agents+prompts pair — the checkout's does.
  it("finds an installed package's assets/, and the checkout's root above the package", () => {
    const t = mkdtempSync(join(tmpdir(), "qcr-assetroot-"));
    try {
      const installed = join(t, "node_modules", "@quickchatai/pi-quickreview");
      mkdirSync(join(installed, "assets", "agents"), { recursive: true });
      mkdirSync(join(installed, "dist", "src"), { recursive: true });
      expect(assetRootFrom(join(installed, "dist", "src"))).toBe(join(installed, "assets"));
      const repo = join(t, "repo");
      for (const d of ["agents", "prompts", "packages/pi-plugin/src/engine"])
        mkdirSync(join(repo, d), { recursive: true });
      expect(assetRootFrom(join(repo, "packages/pi-plugin/src/engine"))).toBe(repo);
      // A pack in the checkout leaves a frozen, gitignored copy in the
      // package's assets/ (no extensions/, edits after the pack missing); the
      // checkout's own root still wins over it.
      // MUTATION: look for assets/agents before the checkout — this fails.
      mkdirSync(join(repo, "packages/pi-plugin/assets/agents"), { recursive: true });
      mkdirSync(join(repo, "packages/pi-plugin/dist/src"), { recursive: true });
      writeFileSync(join(repo, "packages/pi-plugin/package.json"), "{}\n");
      expect(assetRootFrom(join(repo, "packages/pi-plugin/dist/src"))).toBe(repo);
      // …reached through the workspace link under node_modules/ too
      const link = join(repo, "node_modules", CORE_NAME);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(join(repo, "packages/pi-plugin"), link);
      expect(assetRootFrom(join(link, "dist", "src"))).toBe(repo);
      // A package really installed in a node_modules/ reads its own assets/,
      // even when that node_modules/ is inside a checkout of this repo.
      // MUTATION: drop installedPackageAssets — this fails.
      const nested = join(repo, "node_modules", ".cache", "x", "node_modules", CORE_NAME);
      mkdirSync(join(nested, "assets", "agents"), { recursive: true });
      mkdirSync(join(nested, "dist", "src"), { recursive: true });
      writeFileSync(join(nested, "package.json"), "{}\n");
      expect(assetRootFrom(join(nested, "dist", "src"))).toBe(join(nested, "assets"));
      // agents/ alone is not the data root: prompts/ must be beside it.
      mkdirSync(join(t, "bare", "agents", "x"), { recursive: true });
      expect(() => assetRootFrom(join(t, "bare", "agents", "x"))).toThrow(/asset root not found/);
    } finally {
      rmSync(t, { recursive: true, force: true });
    }
  });
});
