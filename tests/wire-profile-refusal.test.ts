// The daemon's assembly (src/wire.ts createProductionDaemon) loads the
// profile's ecosystem, heuristics and threat model once, before the daemon
// starts. A refusal of any of them refuses the config that named the profile:
// a ConfigError naming the config file, which the direct entry prints as one
// line (src/configrefusal.ts), as `qcr config check` reports it — never an
// unhandled exception. tests/cli-bin.test.ts runs the built entry on the
// overlay refusal that comes first (buildParts).
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError } from "@quickchatai/pi-quickreview/src/configerror.js";
import { parseConfig } from "../src/config.js";
import { DaemonStateRefusal, daemonHome } from "../src/homes.js";
import { buildParts, createProductionDaemon, type ProductionParts } from "../src/wire.js";

const FIXTURE = readFileSync(resolve(import.meta.dirname, "fixtures", "config.toml"), "utf8");
const ENV_KEYS = ["QCR_CONFIG", "QCR_CONFIG_HOME", "QCR_STATE_HOME", "XDG_STATE_HOME"] as const;

let dir: string;
let saved: Record<string, string | undefined>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qcr-wire-profile-"));
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

/** A config home whose profile `house` carries `files`, located as the live
 * config; and the assembly over it, on a scratch root. No part is used
 * before the profile loaders run. */
function assemble(files: Record<string, string>): { cfgFile: string; build: () => unknown } {
  const home = join(dir, "home");
  const profile = join(home, "profiles", "house");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "profile.toml"), "# house\n");
  for (const [name, body] of Object.entries(files)) {
    const at = join(profile, name);
    if (body === "<dir>") mkdirSync(at);
    else writeFileSync(at, body);
  }
  const toml = FIXTURE.replace(/^profile = ""$/m, 'profile = "house"');
  expect(toml).not.toBe(FIXTURE);
  const cfgFile = join(home, "config.toml");
  writeFileSync(cfgFile, toml);
  process.env["QCR_CONFIG_HOME"] = home;
  process.env["QCR_CONFIG"] = cfgFile;
  const root = join(dir, "root");
  mkdirSync(join(root, "state"), { recursive: true });
  const parts = {
    cfg: parseConfig(toml),
    root,
    minter: {},
    gate: {},
    adapter: {},
    sessions: {},
  } as unknown as ProductionParts;
  return { cfgFile, build: () => createProductionDaemon(parts) };
}

describe("the daemon's assembly refuses a profile as a config refusal", () => {
  // MUTATION: call loadProfileEcosystem, loadProfileHeuristics or
  // loadProfileThreatModel unwrapped in createProductionDaemon — that case
  // throws a plain Error and fails.
  it.each([
    ["ecosystem", { "profile.toml": 'ecosystem = "cobol"\n' }, /cobol/],
    ["heuristics", { "heuristics.toml": "this is = not [valid\n" }, /not valid TOML/],
    ["threat model", { "threat-model.md": "<dir>" }, /cannot read/],
  ] as const)("the profile's %s", (_what, files, said) => {
    const { cfgFile, build } = assemble(files);
    let err: unknown;
    try {
      build();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).file).toBe(cfgFile);
    expect((err as Error).message.startsWith(`${cfgFile}: `)).toBe(true);
    expect((err as Error).message).toMatch(said);
  });
});

// The parser accepts an empty `[github] repo` (the shipped example leaves it
// to fill in), but the daemon cannot review nothing: its assembly refuses it
// the way it refuses any other unusable config, a ConfigError naming the live
// config file, which the direct entry prints as one line — never the
// adapter's plain "bad repo" Error with a stack.
describe("the daemon's assembly refuses an unusable [github] repo as a config refusal", () => {
  // MUTATION: drop the requireReviewedRepo call from buildParts — the
  // adapter's plain Error comes out instead, and this fails.
  it.each(['""', '"example-org"', '"example-org/"', '"/example-app"', '"a/b/c"', '" o/r "'])(
    "repo = %s",
    (value) => {
      const toml = FIXTURE.replace(/^repo = ".*"$/m, `repo = ${value}`);
      expect(toml).not.toBe(FIXTURE);
      const cfgFile = join(dir, "config.toml");
      writeFileSync(cfgFile, toml);
      process.env["QCR_CONFIG_HOME"] = dir;
      process.env["QCR_CONFIG"] = cfgFile;
      const root = join(dir, "root");
      mkdirSync(join(root, "state"), { recursive: true });
      let err: unknown;
      try {
        buildParts(root, parseConfig(toml));
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).file).toBe(cfgFile);
      expect((err as Error).message).toMatch(
        new RegExp(
          `^${cfgFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: \\[github\\] repo must name`,
        ),
      );
    },
  );
});

// The daemon's state lives where the operator verbs, the TUI and compare read
// it (src/homes.ts operatorStateDir): the production assembly puts it there
// before it opens anything (placeDaemonState), so a daemon run from a
// package-manager install keeps its state.db in its daemon home.
describe("the daemon's assembly keeps its state where its readers open it", () => {
  /** A package-manager install's app root, and the daemon home it keeps. */
  function installed(): { root: string; home: string; parts: ProductionParts } {
    const root = join(dir, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
    mkdirSync(root, { recursive: true });
    process.env["QCR_STATE_HOME"] = join(dir, "state-home");
    process.env["XDG_STATE_HOME"] = join(dir, "xdg-state");
    const home = daemonHome();
    const parts = {
      cfg: parseConfig(FIXTURE),
      root,
      minter: {},
      gate: {},
      adapter: {},
      sessions: {},
    } as unknown as ProductionParts;
    return { root, home, parts };
  }

  // MUTATION: drop the placeDaemonState call from createProductionDaemon —
  // the store opens state.db inside the package, and this fails.
  it("its state.db is opened in the daemon home, reached from <root>/state as well", () => {
    const { root, home, parts } = installed();
    try {
      createProductionDaemon(parts);
    } catch {
      // stub parts: the assembly may stop past the store; the store is what is asked
    }
    expect(existsSync(join(home, "state.db"))).toBe(true);
    expect(lstatSync(join(root, "state")).isSymbolicLink()).toBe(true);
  });

  it("an install whose package holds a state/ directory is refused before anything opens", () => {
    const { root, home, parts } = installed();
    mkdirSync(join(root, "state"));
    expect(() => createProductionDaemon(parts)).toThrow(DaemonStateRefusal);
    expect(existsSync(join(root, "state", "state.db"))).toBe(false);
    expect(existsSync(join(home, "state.db"))).toBe(false);
  });
});
