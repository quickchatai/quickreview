// [daemon home] A package-manager install's daemon keeps its home outside
// every tree a model-facing container mounts.
//
// The daemon home holds the sessions' pi home, where the reviewer's model
// login lives (a credential, which no model's tools may reach), and state.db,
// which the daemon trusts as its own record. The scan sandbox and the
// companion are model-facing: each mounts the install's state home
// read-write, and the companion its channels besides. So no mount source of
// either may be the daemon home, or hold it, its pi home or its state.db.
//
// The mounts are the real ones, built by the real code over one scratch
// install: the scan's are read off the `docker run` the real launch sends
// (src/scanbox.ts `dockerDetach`, through `scanMounts`), the companion's off
// its mount plan (src/tui/companion.ts `mountSpec`), on the clone route and on
// the host wrapper's. A source is read as the kernel mounts it, through its
// symlinks: a package install's `<root>/state` is a link into the daemon home.
//
// MUTATION: put the daemon home back under stateHome (src/homes.ts
// `daemonHome` returning `join(stateHome(env), "daemon")`) — the scan and the
// companion mount it with the state home, and this fails.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { isInside } from "@quickchatai/pi-quickreview/src/pathinside.js";
import { COMPANION_DEFAULTS, resolveCompanionPaths } from "../src/config.js";
import {
  daemonHome,
  operatorDir,
  operatorStateDir,
  placeDaemonState,
  stateHome,
} from "../src/homes.js";
import { SCANBOX, STARTED_FILE_ENV, dockerDetach, writeStartedFile } from "../src/scanbox.js";
import {
  CompanionLifecycle,
  type CompanionFs,
  type DockerResult,
  type DockerRunner,
} from "../src/tui/companion.js";
import { laptopLifecycle } from "../src/tui/companionplan.js";

const tmp = mkdtempSync(join(tmpdir(), "qcr-daemon-home-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const env = {
  HOME: join(tmp, "home"),
  XDG_CONFIG_HOME: join(tmp, "xdg-config"),
  XDG_STATE_HOME: join(tmp, "xdg-state"),
  XDG_DATA_HOME: join(tmp, "xdg-data"),
} as NodeJS.ProcessEnv;
const root = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
const repo = join(tmp, "reviewed");

const OK: DockerResult = { ok: true, stdout: "", stderr: "", code: 0 };

/** A path as a mount of it reaches it: its longest existing prefix through
 * its symlinks, the rest as written. */
function real(p: string): string {
  const rest: string[] = [];
  let at = resolve(p);
  for (;;) {
    try {
      return join(realpathSync(at), ...rest);
    } catch {
      const up = dirname(at);
      if (up === at) return resolve(p);
      rest.unshift(basename(at));
      at = up;
    }
  }
}

/** The daemon of a package install, booted as wire.ts boots it: its state
 * placed (the package's links made), a state.db, and a pi home holding a
 * login. Returns what no model-facing mount may reach. */
function bootDaemon(): string[] {
  mkdirSync(root, { recursive: true });
  const state = placeDaemonState(root, env);
  expect(state).toBe(operatorStateDir(root, env));
  const db = join(state, "state.db");
  writeFileSync(db, "");
  const pihome = operatorDir(root, "pihome", env);
  mkdirSync(join(pihome, ".pi", "agent"), { recursive: true });
  writeFileSync(join(pihome, ".pi", "agent", "auth.json"), "{}");
  return [daemonHome(env), pihome, db];
}

/** The host paths a `docker run` argv binds (`--mount type=bind,src=…`). */
function boundSources(argv: readonly string[]): string[] {
  const out: string[] = [];
  argv.forEach((a, i) => {
    if (a !== "--mount") return;
    const fields = new Map(
      (argv[i + 1] ?? "")
        .split(",")
        .map((kv) => [kv.split("=")[0]!, kv.slice(kv.indexOf("=") + 1)]),
    );
    if (fields.get("type") === "bind") out.push(fields.get("src")!);
  });
  return out;
}

/** Every host path the real scan launch binds into its container. */
async function scanSources(): Promise<string[]> {
  mkdirSync(repo, { recursive: true });
  const config = join(tmp, "config.toml");
  writeFileSync(config, "# the live config\n");
  const runs: string[][] = [];
  const docker: DockerRunner = async (argv) => {
    if (argv[0] === "image" && argv[1] === "inspect") return { ...OK, stdout: "s1\n" };
    if (argv[0] === "volume" && argv[1] === "inspect") return OK;
    if (argv[0] === "run" && argv.includes("--input-type=module"))
      return {
        ...OK,
        stdout: `${JSON.stringify({ "openai-codex": { type: "oauth", expires: 1e15 } })}\n`,
      };
    if (argv[0] === "run") {
      runs.push(argv);
      const inside = argv.find((a) => a.startsWith(`${STARTED_FILE_ENV}=`))!.split("=")[1]!;
      writeStartedFile(join(stateHome(env), inside.slice(`${SCANBOX.stateHome}/`.length)), {
        ok: false,
        errors: ["planted"],
      });
      return { ...OK, stdout: "c0ffee\n" };
    }
    return { ok: false, stdout: "", stderr: `unscripted: docker ${argv.join(" ")}`, code: 1 };
  };
  const out = await dockerDetach({
    docker,
    env,
    sandbox: {
      sandbox: "docker",
      sandbox_set: false,
      pihome_volume: "companion-pihome",
      image: "qcr-scan",
    },
    reviewedRepo: repo,
    appRoot: root,
    stamp: () => "s1",
    configSource: () => config,
    gitDirs: () => ({ ok: true, mounts: [] }),
    memory: async () => ({ network: "", endpoint: "", notes: [] }),
    token: () => "tok1",
    sleep: async () => {},
    now: () => 0,
  })(["start", "--key", "K"]);
  expect(out).toEqual({ ok: false, errors: ["planted"] });
  expect(runs).toHaveLength(1);
  return boundSources(runs[0]!);
}

/** Every host path a companion container mounts, on both routes: the clone
 * route's (`[companion]` defaults over this package's root, every optional
 * mount present) and the host wrapper's. */
function companionSources(): string[] {
  const everything: CompanionFs = {
    exists: () => true,
    read: () => undefined,
    mode: () => undefined,
  };
  const noDocker: DockerRunner = async () => ({ ...OK, ok: false, code: 1 });
  const cfg = resolveCompanionPaths(
    {
      ...COMPANION_DEFAULTS,
      reviewed_repo_dir: repo,
      tracker_dir: join(tmp, "tracker"),
      tracker_docs_dir: join(tmp, "tracker-docs"),
    },
    root,
    "acme/widget-app",
  );
  const clone = new CompanionLifecycle(cfg, noDocker, env, () => {}, everything);
  const wrapper = laptopLifecycle(
    {
      QCR_HOST_HOME: env.HOME,
      QCR_HOST_XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
      QCR_HOST_XDG_STATE_HOME: env.XDG_STATE_HOME,
    },
    noDocker,
  );
  return [...clone.mountSpec(), ...wrapper.mountSpec()]
    .map((m) => m.source)
    .filter((s) => s.startsWith("/"));
}

describe("a package-manager install's daemon home", () => {
  it("lies outside every tree the scan sandbox and the companion mount", async () => {
    const guarded = bootDaemon();
    const scan = await scanSources();
    const companion = companionSources();
    // Not vacuous: both containers do mount the state home, read-write.
    expect(scan.map(real)).toContain(real(stateHome(env)));
    expect(companion.map(real)).toContain(real(stateHome(env)));
    const exposed = [...scan, ...companion].flatMap((source) =>
      guarded
        .filter((g) => isInside(real(g), real(source)))
        .map((g) => `${source} (${real(source)}) holds ${g}`),
    );
    expect(exposed).toEqual([]);
  });
});
