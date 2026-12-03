import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  COMPANION_DEFAULTS,
  parseConfig,
  resolveCompanionPaths,
  type CompanionConfig,
} from "../src/config.js";
import {
  companionGithubDir,
  configHome,
  legacySecretsDir,
  locateConfig,
  operatorHome,
  profileSearchDirs,
  secretsHome,
  stateHome,
} from "../src/install.js";
import {
  appImageBuildArgv,
  assembleReleaseContext,
  imageBuildProblem,
  realCompanionFs,
  releaseContextPaths,
  CompanionLifecycle,
  companionInjectDir,
  CONTAINER,
  DAY_OPEN_SUFFIX,
  MEMORY,
  mirrorConfigFile,
  PUBLIC_DNS,
  COMPANION_MODE,
  LENS,
  SSH,
  hostUser,
  type CompanionFs,
  type DockerResult,
  type DockerRunner,
} from "../src/tui/companion.js";
import { lensRunConfigFromEnv } from "@quickchatai/pi-quickreview/extensions/lens.js";
import type { PiHost } from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import { RETIRED_FILE_ENV } from "../extensions/vendor/openviking-pi/qcr-recall.js";
import { dayOpenFileName } from "../src/tui/rollover.js";
import { companionDown } from "../src/cli.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const CFG: CompanionConfig = resolveCompanionPaths(
  {
    ...COMPANION_DEFAULTS,
    repo_dir: "/host/review-sandbox",
    tracker_dir: "/host/tracker",
    tracker_docs_dir: "/host/tracker-docs",
    // A path that does not exist on any machine running this suite —
    // so the default lifecycle() (real fs) is the MISSING-checkout case, and
    // the present case is opted into explicitly via withRepo().
    reviewed_repo_dir: "/host/example-app",
    feed_dir: "/host/feed",
    alerts_dir: "/host/alerts",
    ssh_dir: "/host/.ssh",
  },
  root,
);

/** The lifecycle's install env — so the config/state home mounts are
 * derived from a HOME no machine has, never the operator's own. */
const HOST_ENV = { HOME: "/host/home" };
/** The host side of the install-home mounts under HOST_ENV. */
const HOMES = {
  profiles: "/host/home/.config/qcr/default/profiles",
  portrait: "/host/home/.config/qcr/default/portrait",
  configFile: "/host/home/.config/qcr/default/config.toml",
  configMirror: "/host/home/.local/state/qcr-operator/default/companion-config",
  state: "/host/home/.local/state/qcr/default",
  github: "/host/home/.local/state/qcr-operator/default/companion-github",
};

const OK: DockerResult = { ok: true, stdout: "", stderr: "", code: 0 };
const FAIL: DockerResult = {
  ok: false,
  stdout: "",
  stderr: "No such object: qcr-companion",
  code: 1,
};

/** Records every docker call and answers from a scripted table. */
function fakeDocker(answers: Array<(argv: string[]) => DockerResult | undefined>): {
  runner: DockerRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const runner: DockerRunner = async (argv) => {
    calls.push(argv);
    for (const a of answers) {
      const r = a(argv);
      if (r) return r;
    }
    return FAIL;
  };
  return { runner, calls };
}

const inspect = (running: boolean | "absent") => (argv: string[]) =>
  argv[0] === "inspect"
    ? running === "absent"
      ? FAIL
      : { ...OK, stdout: `${String(running)}\n` }
    : undefined;
const okFor = (verb: string) => (argv: string[]) => (argv[0] === verb ? OK : undefined);
const noDirs = (): void => {};

/** The host's real files, read-only: a lifecycle under test never writes
 * (its client leases included) under the HOST_ENV paths. */
const READ_ONLY_FS: CompanionFs = {
  exists: realCompanionFs.exists,
  read: realCompanionFs.read,
  mode: realCompanionFs.mode,
};

function lifecycle(answers: Parameters<typeof fakeDocker>[0], env: NodeJS.ProcessEnv = HOST_ENV) {
  const { runner, calls } = fakeDocker(answers);
  return { lc: new CompanionLifecycle(CFG, runner, env, noDirs, READ_ONLY_FS), calls };
}

/** Same, but with the reviewed-repo checkout PRESENT on the host.
 * The fs seam answers for that one path only, so nothing else changes. */
function withRepo(answers: Parameters<typeof fakeDocker>[0], env: NodeJS.ProcessEnv = HOST_ENV) {
  const { runner, calls } = fakeDocker(answers);
  const fs: CompanionFs = {
    exists: (p) => p === CFG.reviewed_repo_dir,
    read: () => undefined,
    mode: () => undefined,
  };
  return { lc: new CompanionLifecycle(CFG, runner, env, noDirs, fs), calls };
}

/** Same, with the release Dockerfile under the build context (the image
 * compiles the app itself) and the build stamp fixed, so a cold start may
 * build the image. */
function withBuiltApp(
  answers: Parameters<typeof fakeDocker>[0],
  env: NodeJS.ProcessEnv = HOST_ENV,
  assemble: (ctx: string) => string = (ctx) => ctx,
) {
  const { runner, calls } = fakeDocker(answers);
  const fs: CompanionFs = {
    // The build context is this checkout: every path its release context
    // admits is there, and the ignore file is the real one.
    exists: (p) => p.startsWith(`${CFG.build_context}/`) && existsSync(p),
    read: (p) =>
      p === resolve(CFG.build_context, "docker/Dockerfile.dockerignore")
        ? readFileSync(p, "utf8")
        : undefined,
    mode: () => undefined,
  };
  return {
    lc: new CompanionLifecycle(CFG, runner, env, noDirs, fs, () => "stamp", "docker", assemble),
    calls,
  };
}

/** ensureUp() resolves the memory wiring first (docker network …).
 * That is its own test file (companion-memory.test.ts); the lifecycle
 * assertions below are about the container, so the network calls are filtered
 * out rather than repeated in every expectation. */
const containerCalls = (calls: string[][]): string[][] => calls.filter((c) => c[0] !== "network");

const PI_BIN = `${CONTAINER.app}/node_modules/.bin/pi`;

describe("companion config", () => {
  it("defaults the whole [companion] section when config.toml omits the keys", () => {
    const cfg = parseConfig(
      readFileSync(resolve(root, "tests/fixtures/config.toml"), "utf8"),
    ).companion;
    expect(cfg.enabled).toBe(true);
    expect(cfg.container_name).toBe("qcr-companion");
    expect(cfg.image).toBe("qcr-companion:release");
    expect(cfg.pihome_volume).toBe("companion-pihome");
    expect(cfg.session).toBe("companion");
    expect(cfg.cooldown_min).toBe(20);
    expect(cfg.overdue_grace_min).toBe(30);
    expect(cfg.awaiting_age_h).toBe(24);
    expect(cfg.stale_alert_s).toBeGreaterThan(0);
  });

  it("derives empty host paths from the sandbox root and expands ~", () => {
    const cfg = resolveCompanionPaths({ ...COMPANION_DEFAULTS, tracker_dir: "~/t" }, "/root");
    expect(cfg.repo_dir).toBe("/root");
    expect(cfg.feed_dir).toBe("/root/state/companion/feed");
    expect(cfg.alerts_dir).toBe("/root/state/companion/alerts");
    expect(cfg.tracker_dir.startsWith("/")).toBe(true);
    expect(cfg.tracker_dir.endsWith("/t")).toBe(true);
  });

  it("honors an explicit [companion] override", () => {
    const base = readFileSync(resolve(root, "tests/fixtures/config.toml"), "utf8");
    // Inject into the [companion] table itself — appended bare keys would join
    // whatever table happens to be last in config.toml.
    const withOverrides = base.replace(
      "[companion]",
      `[companion]\ncontainer_name = "other"\nenabled = false\ncooldown_min = 5`,
    );
    const cfg = parseConfig(withOverrides).companion;
    expect(cfg.container_name).toBe("other");
    expect(cfg.enabled).toBe(false);
    expect(cfg.cooldown_min).toBe(5);
  });
});

describe("CompanionLifecycle argv", () => {
  const { lc } = lifecycle([]);

  // MUTATION: pass QCR_PI_DEFAULT_MODEL whatever `[companion] model` holds —
  // the shipped companion hands the entrypoint an empty default and this fails.
  it("hands the entrypoint a default model only when [companion] model pins one", () => {
    expect(COMPANION_DEFAULTS.model).toBe("");
    const argv = lc.runArgv();
    const envs = argv.filter((_, i) => argv[i - 1] === "--env");
    expect(envs.filter((e) => e.startsWith("QCR_PI_DEFAULT_MODEL"))).toEqual([]);
    expect(lc.piArgv()).not.toContain("--model");
    expect(lc.piArgv()).not.toContain("--thinking");
    // A level alone pins no model either: it is the level pi is started at.
    const withModel = (model: string): CompanionLifecycle =>
      new CompanionLifecycle({ ...CFG, model }, fakeDocker([]).runner, HOST_ENV, noDirs);
    const level = withModel(":low");
    expect(level.runArgv().filter((e) => e.startsWith("QCR_PI_DEFAULT_MODEL"))).toEqual([]);
    expect(level.piArgv()).toEqual(expect.arrayContaining(["--thinking", "low"]));
    expect(level.piArgv()).not.toContain("--model");

    const pinned = withModel("made-up/large-3:medium");
    const run = pinned.runArgv();
    expect(run.filter((_, i) => run[i - 1] === "--env")).toContain(
      "QCR_PI_DEFAULT_MODEL=made-up/large-3:medium",
    );
    expect(run.lastIndexOf("--env")).toBeLessThan(run.lastIndexOf(COMPANION_DEFAULTS.image));
    const pi = pinned.piArgv();
    expect(pi[pi.indexOf("--model") + 1]).toBe("made-up/large-3:medium");
    // the pin sits where the model always sat: after the extensions, before the session dir
    expect(pi.indexOf("--model")).toBe(pi.indexOf("--session-dir") - 2);
  });

  it("mounts pihome, repo, tracker, feed and alerts — and no credential", () => {
    const argv = lc.runArgv();
    expect(argv.slice(0, 4)).toEqual(["run", "--detach", "--name", "qcr-companion"]);
    const mounts = argv.filter((_, i) => argv[i - 1] === "--volume");
    // No ssh mount here: this host has no agent, config or known_hosts (the
    // fs seam says so), and ~/.ssh is never mounted whole.
    expect(mounts).toEqual([
      `companion-pihome:${CONTAINER.piHome}`,
      `/host/review-sandbox:${CONTAINER.workspace}:rw`,
      `/host/tracker:${CONTAINER.tracker}:rw`,
      // The tracker's protocol doc lives OUTSIDE tracker_dir, so it
      // needs its own mount — read-only, because the companion follows the
      // protocol and never rewrites it.
      `${CFG.tracker_docs_dir}:${CONTAINER.trackerDocs}:ro`,
      // The finished-round evidence store, read-only. The TUI holds
      // the VM access and writes it; the companion only reads.
      `${CFG.evidence_dir}:${CONTAINER.evidence}:ro`,
      `/host/feed:${CONTAINER.feed}:rw`,
      `/host/alerts:${CONTAINER.alerts}:rw`,
      // The config home's profiles/ (rw — setup writes the profile),
      // its portrait/ (rw — the portrait narrative), the config
      // mirror (ro), the state home (rw — survey and scan state) and the
      // read-only token dir.
      `${HOMES.profiles}:${CONTAINER.profiles}:rw`,
      `${HOMES.portrait}:${CONTAINER.portrait}:rw`,
      `${HOMES.configMirror}:${CONTAINER.configLive}:ro`,
      `${HOMES.state}:${CONTAINER.stateHome}:rw`,
      `${HOMES.github}:${CONTAINER.githubRead}:ro`,
    ]);
    // The image, then the release image's mode word, last.
    expect(argv.slice(-2)).toEqual([COMPANION_DEFAULTS.image, COMPANION_MODE]);
  });

  it("runs as the host user, in the checkout — the release image bakes neither", () => {
    const argv = lc.runArgv();
    expect(argv[argv.indexOf("--user") + 1]).toBe(hostUser());
    expect(hostUser()).toMatch(/^\d+:\d+$/);
    // The image's WORKDIR is its app root, whose reviewer stub is not the
    // companion's to load; pi starts in the repo it works on.
    expect(argv[argv.indexOf("--workdir") + 1]).toBe(CONTAINER.workspace);
    expect(argv.indexOf("--user")).toBeLessThan(argv.lastIndexOf(COMPANION_DEFAULTS.image));
    expect(argv.indexOf("--workdir")).toBeLessThan(argv.lastIndexOf(COMPANION_DEFAULTS.image));
  });

  it("gives the companion the host's ssh agent, config and known_hosts, read-only (rule 8: full ssh)", () => {
    const present = new Set(["/tmp/agent.sock", "/host/.ssh/config", "/host/.ssh/known_hosts"]);
    const fs: CompanionFs = {
      exists: (p) => present.has(p),
      read: () => undefined,
      mode: () => undefined,
    };
    const { runner } = fakeDocker([]);
    const withSsh = new CompanionLifecycle(
      CFG,
      runner,
      { ...HOST_ENV, SSH_AUTH_SOCK: "/tmp/agent.sock" },
      noDirs,
      fs,
    );
    const argv = withSsh.runArgv();
    const mounts = argv.filter((_, i) => argv[i - 1] === "--volume");
    expect(mounts.filter((m) => /ssh|agent/.test(m))).toEqual([
      `/tmp/agent.sock:${SSH.agent}:ro`,
      `/host/.ssh/config:${SSH.config}:ro`,
      `/host/.ssh/known_hosts:${SSH.knownHosts}:ro`,
    ]);
    expect(argv.filter((_, i) => argv[i - 1] === "--env")).toContain(`SSH_AUTH_SOCK=${SSH.agent}`);
    // never ~/.ssh whole, never a key file
    expect(mounts.some((m) => m.startsWith("/host/.ssh:"))).toBe(false);
    expect(argv.join(" ")).not.toMatch(/id_(rsa|ed25519|ecdsa)/);
    // the drift check expects them, so a container without them is recreated
    expect(withSsh.expectedMounts().get(SSH.agent)).toBe("/tmp/agent.sock");
  });

  it("a container on another LIVE agent socket is not drift; a dead one is", () => {
    const live = new Set(["/tmp/agent.sock", "/tmp/other-shell.sock"]);
    const fs: CompanionFs = {
      exists: (p) => live.has(p),
      read: () => undefined,
      mode: () => undefined,
    };
    const { runner } = fakeDocker([]);
    const lc2 = new CompanionLifecycle(
      CFG,
      runner,
      { ...HOST_ENV, SSH_AUTH_SOCK: "/tmp/agent.sock" },
      noDirs,
      fs,
    );
    const have = (agent: string | undefined): Map<string, string> => {
      const m = new Map(lc2.expectedMounts());
      if (agent === undefined) m.delete(SSH.agent);
      else m.set(SSH.agent, agent);
      return m;
    };
    expect(lc2.mountDrift(have("/tmp/agent.sock"))).toEqual([]);
    // started from another shell: its agent is live, the companion keeps it
    expect(lc2.mountDrift(have("/tmp/other-shell.sock"))).toEqual([]);
    // the old agent is gone: recreate onto the live one
    expect(lc2.mountDrift(have("/tmp/dead.sock"))).toEqual([
      `${SSH.agent} points at /tmp/dead.sock, expected /tmp/agent.sock`,
    ]);
    // no agent yet: the container gains one
    expect(lc2.mountDrift(have(undefined))).toEqual([`missing ${SSH.agent}`]);
  });

  it("mounts only the ssh sources the host has: a dead agent path is no mount", () => {
    const fs: CompanionFs = {
      exists: (p) => p === "/host/.ssh/known_hosts",
      read: () => undefined,
      mode: () => undefined,
    };
    const { runner } = fakeDocker([]);
    const lc2 = new CompanionLifecycle(
      CFG,
      runner,
      { ...HOST_ENV, SSH_AUTH_SOCK: "/tmp/gone.sock" },
      noDirs,
      fs,
    );
    const argv = lc2.runArgv().join(" ");
    expect(argv).toContain(`/host/.ssh/known_hosts:${SSH.knownHosts}:ro`);
    expect(argv).not.toContain("gone.sock");
    expect(argv).not.toContain("SSH_AUTH_SOCK");
  });

  it("spawns pi inside tmux with the QCR_* vars on the command line", () => {
    const argv = lc.spawnArgv();
    expect(argv.slice(0, 8)).toEqual([
      "exec",
      "qcr-companion",
      "tmux",
      "new-session",
      "-d",
      "-s",
      "companion",
      "env",
    ]);
    // tmux panes inherit the SERVER env — the vars must ride the argv itself.
    expect(argv).toContain(`QCR_ROOT=${CONTAINER.workspace}`);
    expect(argv).toContain(`QCR_ALERTS_DIR=${CONTAINER.alerts}`);
    expect(argv).toContain(`QCR_FEED_DIR=${CONTAINER.feed}`);
    expect(argv).toContain("QCR_SESSION=companion");
    // inject-bridge resolves its session name from this one.
    expect(argv).toContain("QCR_SESSION_NAME=companion");
    expect(argv).toContain(`QCR_INJECT_DIR=${CONTAINER.workspace}/inject/companion`);
    const pi = argv.slice(argv.indexOf(PI_BIN));
    // Every extension, the theme and the prompt are the IMAGE's, under
    // /opt/qcr — none comes off the /workspace mount.
    const app = CONTAINER.app;
    expect(pi).toEqual([
      PI_BIN,
      // The companion never blocks on pi's "Trust project folder?" modal
      // either. This is the same flag sessions.ts passes; without it the
      // companion prompts on every start.
      "--approve",
      // The vendored patched OpenViking extension: always in the image.
      "--extension",
      `${app}/extensions/vendor/openviking-pi/index.ts`,
      // Ambient feed changes stay in /feed and never become synthetic turns.
      "--extension",
      `${app}/extensions/cli/muted-theme.ts`,
      "--theme",
      `${app}/extensions/muted-theme.json`,
      // The login route, before the inject bridge: the day-open delivery meets
      // a model that has a credential, or the hint says how to sign in.
      "--extension",
      `${app}/extensions/cli/login-route.ts`,
      // The inject bridge delivers the day-open message.
      "--extension",
      `${app}/extensions/cli/inject-bridge.ts`,
      // The read-only tui_* tools over what the TUI published to
      // /feed. Reads only — it cannot fetch (see extensions/tui-view.ts).
      "--extension",
      `${app}/extensions/cli/tui-view.ts`,
      // Our lens tools (`lens`, `lens_wave`), in place of pi's example
      // subagent extension. Unconditional like every other extension.
      "--extension",
      `${app}/extensions/cli/lens.ts`,
      // The bright-line vetoes — frozen seeds, no-GitHub,
      // no-discard (extensions/companion-guard.ts). Unconditional.
      "--extension",
      `${app}/extensions/cli/companion-guard.ts`,
      // The setup & scan tool belt over the SetupEngine.
      "--extension",
      `${app}/extensions/cli/setup.ts`,
      // `!{cmd}` inline expansion, vendored from pi's examples.
      "--extension",
      `${app}/extensions/inline-bash.ts`,
      // No `--model`: the shipped companion pins none, and pi starts on its
      // own choice for the login it has.
      "--session-dir",
      `${CONTAINER.piHome}/agent/sessions/companion`,
      // The saved conversation is reopened (no day-open is waiting).
      "--continue",
      "--system-prompt",
      `${app}/prompts/companion.md`,
      "--name",
      "companion",
    ]);
    // …and none of it comes off the checkout.
    expect(pi.filter((a) => a.startsWith(`${CONTAINER.workspace}/`))).toEqual([]);
  });

  it("attaches locally through docker exec — no ssh in the argv", () => {
    expect(lc.attachArgv()).toEqual([
      "exec",
      "-it",
      "qcr-companion",
      "tmux",
      "attach",
      "-t",
      "companion",
    ]);
    expect(lc.attachArgv()).not.toContain("ssh");
  });
});

describe("the reviewed repo, read-only", () => {
  /** `docker inspect` — answers BOTH inspects ensureUp may issue, told apart
   * by the format argument: status() (running flag + mount lines) and
   * createdDns() (one server per line). */
  const inspectWith =
    (running: boolean, mounts: Record<string, string>, dns: string[] = PUBLIC_DNS) =>
    (argv: string[]) =>
      argv[0] !== "inspect"
        ? undefined
        : String(argv[2]).includes("HostConfig.Dns")
          ? { ...OK, stdout: dns.map((d) => `${d}\n`).join("") }
          : {
              ...OK,
              stdout: [
                String(running),
                ...Object.entries(mounts).map(([d, s]) => `${d}=${s}`),
                "",
              ].join("\n"),
            };

  const BASE: Record<string, string> = {
    [CONTAINER.piHome]: "companion-pihome",
    [CONTAINER.workspace]: "/host/review-sandbox",
    [CONTAINER.tracker]: "/host/tracker",
    [CONTAINER.trackerDocs]: CFG.tracker_docs_dir,
    // Read-only evidence store — part of the expected mount set, so a
    // container created before it drifts and is recreated.
    [CONTAINER.evidence]: CFG.evidence_dir,
    [CONTAINER.feed]: "/host/feed",
    [CONTAINER.alerts]: "/host/alerts",
    // The install homes and the token dir.
    [`${CONTAINER.profiles}`]: HOMES.profiles,
    [CONTAINER.portrait]: HOMES.portrait,
    [CONTAINER.configLive]: HOMES.configMirror,
    [CONTAINER.stateHome]: HOMES.state,
    [CONTAINER.githubRead]: HOMES.github,
  };

  it("mounts the reviewed repo READ-ONLY at a generic path when the checkout is there", () => {
    expect(CONTAINER.reviewedRepo).toBe("/reviewed-repo"); // generic: no repo's name
    const argv = withRepo([]).lc.runArgv();
    const mounts = argv.filter((_, i) => argv[i - 1] === "--volume");
    expect(mounts).toContain(`/host/example-app:${CONTAINER.reviewedRepo}:ro`);
    // `:ro` is the entire guarantee that reading the reviewed code can never
    // become writing it — rule 8's boundary is structural, not prompted.
    expect(mounts.some((m) => m.startsWith("/host/example-app:") && m.endsWith(":rw"))).toBe(false);
    expect(argv.slice(-2)).toEqual([COMPANION_DEFAULTS.image, COMPANION_MODE]); // image + mode still last
  });

  it("drops the mount when the checkout is missing — under-equipped, never broken", async () => {
    // Default lifecycle() runs on the real fs, and /host/example-app is not
    // on any machine: this IS the missing-checkout case.
    const { lc, calls } = lifecycle([inspect("absent"), okFor("image"), okFor("run")]);
    expect(lc.runArgv().join(" ")).not.toContain(CONTAINER.reviewedRepo);
    const progress: string[] = [];
    // The container still comes up — a missing checkout must never be fatal.
    expect(await lc.ensureUp((l) => progress.push(l))).toBe("created");
    expect(calls.some((c) => c[0] === "run")).toBe(true);
    // …and it says so at boot rather than leaving the gap implicit.
    expect(progress.some((l) => l.includes("no reviewed repo at /host/example-app"))).toBe(true);
  });

  it("says which way it went at boot when the checkout IS there", async () => {
    const { lc } = withRepo([inspect(true)]);
    const progress: string[] = [];
    await lc.ensureUp((l) => progress.push(l));
    expect(progress.some((l) => l.includes(`${CONTAINER.reviewedRepo} (read-only)`))).toBe(true);
  });

  it("recreates a container created BEFORE the mount existed", async () => {
    // Bind mounts freeze at creation, so an already-created container carries
    // the old set; `docker start` would silently resurrect a companion that
    // cannot read the reviewed code at all.
    const { lc, calls } = withRepo([
      inspectWith(true, BASE),
      okFor("rm"),
      okFor("image"),
      okFor("run"),
    ]);
    const progress: string[] = [];
    expect(await lc.ensureUp((l) => progress.push(l))).toBe("recreated");
    expect(containerCalls(calls).map((c) => c[0])).toEqual(["inspect", "rm", "image", "run"]);
    expect(progress.some((l) => l.includes(`missing ${CONTAINER.reviewedRepo}`))).toBe(true);
    // The recreate must actually carry the mount, or it recreates forever.
    expect(calls.find((c) => c[0] === "run")!).toContain(
      `/host/example-app:${CONTAINER.reviewedRepo}:ro`,
    );
  });

  it("adopts a container that already carries it — no recreate loop", async () => {
    const { lc, calls } = withRepo([
      inspectWith(true, { ...BASE, [CONTAINER.reviewedRepo]: "/host/example-app" }),
    ]);
    expect(await lc.ensureUp()).toBe("adopted");
    expect(containerCalls(calls).map((c) => c[0])).toEqual(["inspect", "inspect"]); // status + createdDns
  });

  it("recreates when the mount points at a different checkout", async () => {
    const { lc } = withRepo([
      inspectWith(false, { ...BASE, [CONTAINER.reviewedRepo]: "/host/old-example-app" }),
      okFor("rm"),
      okFor("image"),
      okFor("run"),
    ]);
    const progress: string[] = [];
    expect(await lc.ensureUp((l) => progress.push(l))).toBe("recreated");
    expect(progress.some((l) => l.includes("points at /host/old-example-app"))).toBe(true);
  });

  it("treats the mount as STALE once the checkout goes away", async () => {
    // Symmetry matters: expectedMounts() and runArgv() share one condition, so
    // a container holding a mount whose source no longer exists is drift too.
    const { lc } = lifecycle([
      inspectWith(false, { ...BASE, [CONTAINER.reviewedRepo]: "/host/example-app" }),
      okFor("rm"),
      okFor("image"),
      okFor("run"),
    ]);
    const progress: string[] = [];
    expect(await lc.ensureUp((l) => progress.push(l))).toBe("recreated");
    expect(progress.some((l) => l.includes(`stale ${CONTAINER.reviewedRepo}`))).toBe(true);
  });

  it("has no private default path, and expands ~ in a configured one", () => {
    // No private default: an install names its own checkout, or runs without one.
    expect(COMPANION_DEFAULTS.reviewed_repo_dir).toBe("");
    expect(COMPANION_DEFAULTS.tracker_dir).toBe("");
    expect(COMPANION_DEFAULTS.tracker_docs_dir).toBe("");
    const cfg = resolveCompanionPaths(
      { ...COMPANION_DEFAULTS, reviewed_repo_dir: "~/qc" },
      "/root",
    );
    expect(cfg.reviewed_repo_dir.startsWith("/")).toBe(true);
    expect(cfg.reviewed_repo_dir.endsWith("/qc")).toBe(true);
    // The config documents it as a commented default, like every other knob
    // (asserted on the fixture, which mirrors the shipped config's shape and
    // keeps operator edits to the live file out of the suite).
    expect(readFileSync(resolve(root, "tests/fixtures/config.toml"), "utf8")).toContain(
      "# reviewed_repo_dir =",
    );
  });

  it("the entrypoint reports the mount either way, and never fabricates it", () => {
    const entrypoint = readFileSync(resolve(root, "docker/companion/entrypoint.sh"), "utf8");
    expect(entrypoint).toContain(`${CONTAINER.reviewedRepo} is not mounted`);
    expect(entrypoint).toContain(`READ-ONLY at ${CONTAINER.reviewedRepo}`);
    // An invented empty dir reads as "the code says nothing" — worse than a
    // plainly absent mount. Never mkdir it.
    expect(entrypoint).not.toMatch(/mkdir[^\n]*\/reviewed-repo/);
    // No repo-named path in the image's boot text.
    expect(entrypoint).not.toContain("/example-app");
  });

  it("tells the companion it has it, and that it is read-only", () => {
    const prompt = readFileSync(resolve(root, "prompts/companion.md"), "utf8");
    expect(prompt).toContain(CONTAINER.reviewedRepo);
    expect(prompt).toMatch(/READ-ONLY at `\/reviewed-repo`/);
    expect(prompt).toMatch(/Never\*\* write to `\/reviewed-repo`/);
    expect(prompt).not.toContain("/example-app");
  });

  it("alert family 3 does not lean on the retired awaiting_human state", () => {
    const prompt = readFileSync(resolve(root, "prompts/companion.md"), "utf8");
    expect(prompt).not.toMatch(/sitting in `awaiting_human`/);
    expect(prompt).not.toContain("awaiting_human");
    // The live concept: repeated non-decision / the legacy tracked landing.
    expect(prompt).toContain("stuck on repeated non-decision");
  });
});

describe("mount drift", () => {
  /** `docker inspect` — answers BOTH inspects ensureUp may issue, told apart
   * by the format argument: status() (running flag on line 1, then one
   * `dest=source` line per mount) and createdDns() (one server per line).
   * Takes the dns so drift cases can render a pre-pin container. */
  const inspectWith =
    (running: boolean, mounts: Record<string, string>, dns: string[] = PUBLIC_DNS) =>
    (argv: string[]) =>
      argv[0] !== "inspect"
        ? undefined
        : String(argv[2]).includes("HostConfig.Dns")
          ? { ...OK, stdout: dns.map((d) => `${d}\n`).join("") }
          : {
              ...OK,
              stdout: [
                String(running),
                ...Object.entries(mounts).map(([dest, source]) => `${dest}=${source}`),
                "",
              ].join("\n"),
            };

  const CURRENT: Record<string, string> = {
    [CONTAINER.piHome]: "companion-pihome",
    [CONTAINER.workspace]: "/host/review-sandbox",
    [CONTAINER.tracker]: "/host/tracker",
    [CONTAINER.trackerDocs]: CFG.tracker_docs_dir,
    // Read-only evidence store — part of the expected mount set, so a
    // container created before it drifts and is recreated.
    [CONTAINER.evidence]: CFG.evidence_dir,
    [CONTAINER.feed]: "/host/feed",
    [CONTAINER.alerts]: "/host/alerts",
    // The install homes and the token dir.
    [`${CONTAINER.profiles}`]: HOMES.profiles,
    [CONTAINER.portrait]: HOMES.portrait,
    [CONTAINER.configLive]: HOMES.configMirror,
    [CONTAINER.stateHome]: HOMES.state,
    [CONTAINER.githubRead]: HOMES.github,
  };

  it("adopts a running container whose mounts already match", async () => {
    const { lc, calls } = lifecycle([inspectWith(true, CURRENT)]);
    expect(await lc.ensureUp()).toBe("adopted");
    expect(containerCalls(calls).map((c) => c[0])).toEqual(["inspect", "inspect"]); // status + createdDns
  });

  it("recreates a RUNNING container that is missing a mount", async () => {
    const { [CONTAINER.trackerDocs]: _gone, ...stale } = CURRENT;
    const { lc, calls } = lifecycle([
      inspectWith(true, stale),
      okFor("rm"),
      okFor("image"),
      okFor("run"),
    ]);
    const progress: string[] = [];
    expect(await lc.ensureUp((l) => progress.push(l))).toBe("recreated");
    expect(containerCalls(calls).map((c) => c[0])).toEqual(["inspect", "rm", "image", "run"]);
    expect(progress.some((l) => l.includes(`missing ${CONTAINER.trackerDocs}`))).toBe(true);
  });

  it("recreates a container carrying a STALE mount — the old ssh mount case", async () => {
    // A container created with ~/.ssh + an agent socket bound in must be
    // recreated: `docker start` would resurrect that boundary breach silently,
    // and rule 8 is meant to be structural.
    const { lc, calls } = lifecycle([
      inspectWith(false, {
        ...CURRENT,
        "/home/companion/.ssh": "/home/user/.ssh",
        "/ssh-agent": "/tmp/a.sock",
      }),
      okFor("rm"),
      okFor("image"),
      okFor("run"),
    ]);
    const progress: string[] = [];
    expect(await lc.ensureUp((l) => progress.push(l))).toBe("recreated");
    expect(containerCalls(calls).map((c) => c[0])).toEqual(["inspect", "rm", "image", "run"]);
    expect(progress.some((l) => l.includes("stale /home/companion/.ssh"))).toBe(true);
    expect(progress.some((l) => l.includes("stale /ssh-agent"))).toBe(true);
  });

  it("recreates when a mount points at the wrong host path", async () => {
    const { lc } = lifecycle([
      inspectWith(false, { ...CURRENT, [CONTAINER.tracker]: "/host/old-tracker" }),
      okFor("rm"),
      okFor("image"),
      okFor("run"),
    ]);
    const progress: string[] = [];
    expect(await lc.ensureUp((l) => progress.push(l))).toBe("recreated");
    expect(progress.some((l) => l.includes("points at /host/old-tracker"))).toBe(true);
  });

  it("compares a NAMED VOLUME by name, not by its _data path", async () => {
    // Docker reports a volume's Source as /var/lib/docker/volumes/<name>/_data
    // (or the daemon's data-root), which never equals the NAME the run argv
    // asks for. Comparing Source would make drift fire on EVERY start: the
    // container would be recreated each time, and the docker exec that follows
    // would race the fresh container ("is not running") and report the
    // companion down.
    const asDockerReports = (running: boolean) => (argv: string[]) =>
      argv[0] !== "inspect"
        ? undefined
        : String(argv[2]).includes("HostConfig.Dns")
          ? { ...OK, stdout: PUBLIC_DNS.map((d) => `${d}\n`).join("") }
          : {
              ...OK,
              // The format string asks for `.Name` on volumes, so a correct
              // implementation sees the NAME here.
              stdout: [
                String(running),
                `${CONTAINER.piHome}=companion-pihome`,
                `${CONTAINER.workspace}=/host/review-sandbox`,
                `${CONTAINER.tracker}=/host/tracker`,
                `${CONTAINER.trackerDocs}=${CFG.tracker_docs_dir}`,
                `${CONTAINER.evidence}=${CFG.evidence_dir}`,
                `${CONTAINER.feed}=/host/feed`,
                `${CONTAINER.alerts}=/host/alerts`,
                `${CONTAINER.profiles}=${HOMES.profiles}`,
                `${CONTAINER.portrait}=${HOMES.portrait}`,
                `${CONTAINER.configLive}=${HOMES.configMirror}`,
                `${CONTAINER.stateHome}=${HOMES.state}`,
                `${CONTAINER.githubRead}=${HOMES.github}`,
                "",
              ].join("\n"),
            };
    const { lc, calls } = lifecycle([asDockerReports(true)]);
    expect(await lc.ensureUp()).toBe("adopted"); // NOT "recreated"
    expect(containerCalls(calls).map((c) => c[0])).toEqual(["inspect", "inspect"]); // status + createdDns
    // And the format string is the mechanism — assert it asks for the name.
    const fmt = calls.find((c) => c[0] === "inspect")![2]!;
    expect(fmt).toContain("{{if .Name}}{{.Name}}{{else}}{{.Source}}{{end}}");
  });

  it("never concludes 'drifted' from an inspect it could not read", async () => {
    // A format change, an old docker, a truncated answer: seeing nothing must
    // mean 'no opinion', never 'recreate'. Destroying a container on a parse
    // failure would be far worse than running one with a stale mount.
    const { lc, calls } = lifecycle([inspect(true)]);
    expect(await lc.ensureUp()).toBe("adopted");
    expect(containerCalls(calls).map((c) => c[0])).toEqual(["inspect"]);
    expect(lc.mountDrift(new Map())).toEqual([]);
  });

  it("recreates a container made by the retired companion image (pi home at /home/companion/.pi) and builds the release image", async () => {
    // A release moved the pi home to the release image's /home/qcr. An existing PC
    // has a container with the old layout and an image under the old name: the
    // drift check recreates it, and the new image tag has to be built (the
    // volume, and the login on it, are kept).
    const { [CONTAINER.piHome]: pihome, ...rest } = CURRENT;
    const { lc, calls } = withBuiltApp([
      inspectWith(true, { ...rest, "/home/companion/.pi": pihome! }),
      okFor("rm"),
      (argv) =>
        argv[0] === "image"
          ? { ok: false, stdout: "", stderr: "No such image", code: 1 }
          : undefined,
      okFor("build"),
      okFor("run"),
    ]);
    const progress: string[] = [];
    expect(await lc.ensureUp((l) => progress.push(l))).toBe("recreated");
    expect(progress.some((l) => l.includes(`missing ${CONTAINER.piHome}`))).toBe(true);
    expect(progress.some((l) => l.includes("stale /home/companion/.pi"))).toBe(true);
    expect(containerCalls(calls).map((c) => c[0])).toEqual([
      "inspect",
      "rm",
      "image",
      "build",
      "run",
    ]);
    // The pi home volume is mounted again, at the new place.
    expect(calls.find((c) => c[0] === "run")!).toContain(
      `${CFG.pihome_volume}:${CONTAINER.piHome}`,
    );
  });

  describe("pinned DNS (network roaming)", () => {
    // Docker's embedded DNS forwards to the upstream the HOST had at
    // container creation. That upstream is network-specific, so the first
    // network change after a long-lived start kills every lookup in the
    // container (pi: "Error: fetch failed"). Pinning public resolvers makes
    // the container network-agnostic.
    it("runs the container with public DNS pinned", () => {
      const argv = lifecycle([]).lc.runArgv();
      for (const ip of PUBLIC_DNS) {
        const at = argv.indexOf(ip);
        expect(argv[at - 1]).toBe("--dns");
      }
      expect(argv.slice(-2)).toEqual([COMPANION_DEFAULTS.image, COMPANION_MODE]); // image + mode still last
    });

    it("asks a SEPARATE inspect for the created DNS — never folded into status()", async () => {
      // On docker 29, `.HostConfig` in the same template as the mounts'
      // `{{if .Name}}` drops execution to the raw JSON map, where a bind
      // mount has no "Name" key and the whole inspect errors. Two calls, each
      // with a format that works.
      const { lc, calls } = lifecycle([inspectWith(true, CURRENT, ["9.9.9.9"])]);
      expect(await lc.createdDns()).toEqual(["9.9.9.9"]);
      const fmt = String(calls.find((c) => c[0] === "inspect")![2]);
      expect(fmt).toContain("{{range .HostConfig.Dns}}");
      expect(fmt).not.toContain(".Name");
    });

    it("recreates a container created BEFORE the pin — DNS-less, mounts fine", async () => {
      // A pre-pin container: mounts all current, HostConfig.Dns empty.
      // `docker start` would resurrect the network-change failure silently.
      const { lc, calls } = lifecycle([
        inspectWith(true, CURRENT, []),
        okFor("rm"),
        okFor("image"),
        okFor("run"),
      ]);
      const progress: string[] = [];
      expect(await lc.ensureUp((l) => progress.push(l))).toBe("recreated");
      expect(containerCalls(calls).map((c) => c[0])).toEqual([
        "inspect",
        "inspect",
        "rm",
        "image",
        "run",
      ]);
      expect(progress.some((l) => l.includes(`expected [${PUBLIC_DNS.join(", ")}]`))).toBe(true);
      // The recreate must actually carry the pin, or it recreates forever.
      const run = calls.find((c) => c[0] === "run")!;
      expect(run).toContain("--dns");
    });

    it("adopts when the created DNS already matches — no recreate loop", async () => {
      const { lc, calls } = lifecycle([inspectWith(true, CURRENT, PUBLIC_DNS)]);
      expect(await lc.ensureUp()).toBe("adopted");
      expect(containerCalls(calls).map((c) => c[0])).toEqual(["inspect", "inspect"]);
    });

    it("has no DNS opinion when it could not really look", async () => {
      // Same principle as mountDrift on an empty map: an unreadable answer
      // means "no opinion", never "destroy the container". Two gates:
      // ensureUp only asks createdDns() after status() yielded mounts (the
      // "never concludes 'drifted'" adoption test above pins that), and an
      // unreadable createdDns() is undefined, which ensureUp treats as clean.
      const { lc } = lifecycle([]);
      expect(lc.dnsDrift([])).not.toEqual([]); // the raw check itself flags
      return lc.createdDns().then((dns) => expect(dns).toBeUndefined());
    });
  });
});

describe("CompanionLifecycle state machine", () => {
  it("adopts a running container without touching it", async () => {
    const { lc, calls } = lifecycle([inspect(true)]);
    expect(await lc.ensureUp()).toBe("adopted");
    expect(containerCalls(calls)).toHaveLength(1);
    expect(containerCalls(calls)[0]![0]).toBe("inspect");
  });

  it("starts an existing stopped container", async () => {
    const { lc, calls } = lifecycle([inspect(false), okFor("start")]);
    expect(await lc.ensureUp()).toBe("started");
    expect(containerCalls(calls).map((c) => c[0])).toEqual(["inspect", "start"]);
    expect(containerCalls(calls)[1]).toEqual(["start", "qcr-companion"]);
  });

  it("recreates an unstartable container (stale bind mounts after a reboot)", async () => {
    // The ssh-agent socket path is random per boot; after a crash
    // `docker start` would fail forever on the recorded mount.
    const { lc, calls } = lifecycle([
      inspect(false),
      (argv) =>
        argv[0] === "start"
          ? {
              ok: false,
              stdout: "",
              stderr: "error mounting /home/user/.ssh/agent/s.dead to rootfs: not a directory",
              code: 1,
            }
          : undefined,
      okFor("rm"),
      okFor("image"),
      okFor("run"),
    ]);
    const progress: string[] = [];
    expect(await lc.ensureUp((l) => progress.push(l))).toBe("recreated");
    expect(containerCalls(calls).map((c) => c[0])).toEqual([
      "inspect",
      "start",
      "rm",
      "image",
      "run",
    ]);
    expect(calls.find((c) => c[0] === "rm")).toEqual(["rm", "-f", "qcr-companion"]);
    expect(progress.some((l) => l.includes("recreating"))).toBe(true);
  });

  it("runs a fresh container when none exists (image already built)", async () => {
    const { lc, calls } = lifecycle([inspect("absent"), okFor("image"), okFor("run")]);
    expect(await lc.ensureUp()).toBe("created");
    expect(containerCalls(calls).map((c) => c[0])).toEqual(["inspect", "image", "run"]);
  });

  it("self-heals a missing image: builds it, then runs — never fails on first launch", async () => {
    const { lc, calls } = withBuiltApp([
      inspect("absent"),
      (argv) =>
        argv[0] === "image"
          ? { ok: false, stdout: "", stderr: "No such image", code: 1 }
          : undefined,
      okFor("build"),
      okFor("run"),
    ]);
    const progress: string[] = [];
    expect(await lc.ensureUp((l) => progress.push(l))).toBe("created");
    expect(containerCalls(calls).map((c) => c[0])).toEqual(["inspect", "image", "build", "run"]);
    const build = calls.find((c) => c[0] === "build")!;
    expect(build).toContain("-t");
    expect(build).toContain(COMPANION_DEFAULTS.image);
    expect(build).toContain("BUILD_SHA=stamp");
    expect(build[build.indexOf("-f") + 1]).toBe(resolve(CFG.build_context, "docker/Dockerfile"));
    // No uid is baked: the container is started as the host user instead.
    expect(build.some((a) => a.startsWith("COMPANION_UID="))).toBe(false);
    expect(progress.some((l) => l.includes("building"))).toBe(true);
  });

  it("on a compose box runs the already-pulled release image instead of building one", async () => {
    const release = "ghcr.io/quickchatai/quickreview:1.1.0";
    const { lc, calls } = withBuiltApp([
      inspect("absent"),
      // No local build of the default image; the release image is pulled.
      (argv) =>
        argv[0] === "image" && argv[2] === COMPANION_DEFAULTS.image
          ? { ok: false, stdout: "", stderr: "No such image", code: 1 }
          : undefined,
      (argv) => (argv[0] === "image" && argv[2] === release ? OK : undefined),
      okFor("run"),
    ]);
    lc.preferredImage = release;
    const progress: string[] = [];
    expect(await lc.ensureUp((l) => progress.push(l))).toBe("created");
    expect(containerCalls(calls).map((c) => c[0])).toEqual(["inspect", "image", "image", "run"]);
    expect(calls.some((c) => c[0] === "build")).toBe(false);
    const run = calls.find((c) => c[0] === "run")!;
    expect(run[run.length - 2]).toBe(release);
    expect(lc.image).toBe(release);
    expect(progress.some((l) => l.includes(`using the release image ${release}`))).toBe(true);
  });

  it("a local build of the default image, or an explicit image, still wins over the pulled one", async () => {
    const release = "ghcr.io/quickchatai/quickreview:1.1.0";
    const built = withBuiltApp([inspect("absent"), okFor("image"), okFor("run")]);
    built.lc.preferredImage = release;
    await built.lc.ensureUp();
    expect(built.calls.filter((c) => c[0] === "image").map((c) => c[2])).toEqual([
      COMPANION_DEFAULTS.image,
    ]);
    // An absent release image falls back to the build, as before.
    const none = withBuiltApp([
      inspect("absent"),
      (argv) =>
        argv[0] === "image"
          ? { ok: false, stdout: "", stderr: "No such image", code: 1 }
          : undefined,
      okFor("build"),
      okFor("run"),
    ]);
    none.lc.preferredImage = release;
    await none.lc.ensureUp();
    expect(containerCalls(none.calls).map((c) => c[0])).toEqual([
      "inspect",
      "image",
      "image",
      "build",
      "run",
    ]);
  });

  it("a configured release image is pulled when absent, and never built over", async () => {
    const release = "ghcr.io/quickchatai/quickreview:1.1.0";
    const { runner, calls } = fakeDocker([
      inspect("absent"),
      (argv) =>
        argv[0] === "image"
          ? { ok: false, stdout: "", stderr: "No such image", code: 1 }
          : undefined,
      okFor("pull"),
      okFor("run"),
    ]);
    const lc = new CompanionLifecycle(
      { ...CFG, image: release },
      runner,
      HOST_ENV,
      noDirs,
      READ_ONLY_FS,
    );
    await lc.ensureUp();
    expect(containerCalls(calls).map((c) => c[0])).toEqual(["inspect", "image", "pull", "run"]);
    expect(() => lc.checkBuildable()).toThrow(/published release image .* never built over/);
  });

  it("builds from an assembled release context, so a Docker without buildx works", async () => {
    const { lc, calls } = withBuiltApp(
      [
        inspect("absent"),
        (argv) =>
          argv[0] === "image"
            ? { ok: false, stdout: "", stderr: "No such image", code: 1 }
            : undefined,
        okFor("build"),
        okFor("run"),
      ],
      HOST_ENV,
      () => "/assembled",
    );
    await lc.ensureUp();
    const build = calls.find((c) => c[0] === "build")!;
    expect(build[build.indexOf("-f") + 1]).toBe("/assembled/docker/Dockerfile");
    expect(build[build.length - 1]).toBe("/assembled");
    // The stamp is still the checkout's.
    expect(build).toContain("BUILD_SHA=stamp");
  });

  it("is idempotent: a second TUI adopts, it never twins", async () => {
    let running = false;
    const { lc, calls } = lifecycle([
      (argv) => (argv[0] === "inspect" ? { ...OK, stdout: `${String(running)}\n` } : undefined),
      (argv) => {
        if (argv[0] !== "start") return undefined;
        running = true;
        return OK;
      },
    ]);
    expect(await lc.ensureUp()).toBe("started");
    expect(await lc.ensureUp()).toBe("adopted");
    expect(await lc.ensureUp()).toBe("adopted");
    expect(calls.filter((c) => c[0] === "run")).toHaveLength(0);
    expect(calls.filter((c) => c[0] === "start")).toHaveLength(1);
  });

  // Two starts (a second TUI, `qcr companion up`) can both see no container
  // before a minutes-long first build; the first `docker run` claims the
  // name. The loser's conflict is the winner's companion, adopted the way
  // spawnPi adopts a session another start created. MUTATION: throw on every
  // failed run — red.
  it("a cold start that loses the container name to another start adopts the winner", async () => {
    let created = false;
    const conflict = {
      ok: false,
      stdout: "",
      stderr:
        'docker: Error response from daemon: Conflict. The container name "/qcr-companion" is already in use by container "4f2a". You have to remove (or rename) that container to be able to reuse that name.\n',
      code: 125,
    };
    const { lc, calls } = withBuiltApp([
      (argv) =>
        argv[0] === "inspect" ? (created ? { ...OK, stdout: "true\n" } : FAIL) : undefined,
      okFor("image"),
      (argv) => {
        if (argv[0] !== "run") return undefined;
        created = true; // the other start's run landed first
        return conflict;
      },
    ]);
    expect(await lc.ensureUp()).toBe("adopted");
    expect(calls.filter((c) => c[0] === "run")).toHaveLength(1);
    expect(calls.some((c) => c[0] === "rm")).toBe(false);
  });

  it("a name conflict with no container behind it is still a failure", async () => {
    const { lc } = withBuiltApp([
      inspect("absent"),
      okFor("image"),
      (argv) =>
        argv[0] === "run"
          ? { ...FAIL, stderr: 'Conflict. The container name "/qcr-companion" is already in use\n' }
          : undefined,
    ]);
    await expect(lc.ensureUp()).rejects.toThrow(/docker run .* failed: Conflict/);
  });

  it("reports a docker run failure with the stderr tail", async () => {
    const { lc } = withBuiltApp([
      inspect("absent"),
      () => ({ ...FAIL, stderr: "boom: no image\n" }),
    ]);
    await expect(lc.ensureUp()).rejects.toThrow(/boom: no image/);
  });

  it("leaves a live pi session strictly alone", async () => {
    const { lc, calls } = lifecycle([
      (argv) => (argv[1] === "qcr-companion" && argv[2] === "tmux" ? OK : undefined),
    ]);
    expect(await lc.spawnPi()).toBe(false);
    expect(calls).toHaveLength(1); // has-session only
  });

  it("spawns pi when the session is missing", async () => {
    const { lc, calls } = lifecycle([
      (argv) => (argv.includes("has-session") ? FAIL : undefined),
      (argv) => (argv.includes("new-session") ? OK : undefined),
    ]);
    expect(await lc.spawnPi()).toBe(true);
    expect(calls[1]).toContain("new-session");
  });

  it("adopts the session another TUI created between the check and the spawn", async () => {
    let checks = 0;
    const { lc, calls } = lifecycle([
      (argv) => (argv.includes("has-session") ? (++checks === 1 ? FAIL : OK) : undefined),
      (argv) =>
        argv.includes("new-session")
          ? { ok: false, stdout: "", stderr: "duplicate session: qcr-companion", code: 1 }
          : undefined,
    ]);
    expect(await lc.spawnPi()).toBe(false);
    expect(calls.filter((c) => c.includes("new-session"))).toHaveLength(1);
  });

  it("a spawn failure that leaves no session is still raised", async () => {
    const { lc } = lifecycle([
      (argv) => (argv.includes("has-session") ? FAIL : undefined),
      (argv) =>
        argv.includes("new-session")
          ? { ok: false, stdout: "", stderr: "no server running", code: 1 }
          : undefined,
    ]);
    await expect(lc.spawnPi()).rejects.toThrow(/no server running/);
  });

  it("a binary that cannot be spawned names its cause, never 'exit null'", async () => {
    const { runCommand, dockerFailureLine } = await import("../src/tui/companion.js");
    const res = await runCommand("/nonexistent/qcr-no-such-binary", ["ps"]);
    expect(res.ok).toBe(false);
    expect(dockerFailureLine(res)).toContain("ENOENT");
    expect(dockerFailureLine(res)).not.toBe("exit null");
  });

  it("stops gracefully with docker stop", async () => {
    const { lc, calls } = lifecycle([inspect(true), okFor("stop")]);
    await lc.gracefulStop();
    expect(containerCalls(calls)[1]).toEqual(["stop", "qcr-companion"]);
  });

  it("stopping an already-stopped container is a no-op (never a kill)", async () => {
    const { lc, calls } = lifecycle([inspect(false)]);
    await lc.gracefulStop();
    expect(containerCalls(calls)).toHaveLength(1);
    expect(calls.some((c) => c[0] === "kill" || c[0] === "rm")).toBe(false);
  });

  it("status distinguishes absent / stopped / running", async () => {
    const none = new Map<string, string>();
    expect(await lifecycle([inspect("absent")]).lc.status()).toEqual({
      exists: false,
      running: false,
      mounts: none,
    });
    expect(await lifecycle([inspect(false)]).lc.status()).toEqual({
      exists: true,
      running: false,
      mounts: none,
    });
    expect(await lifecycle([inspect(true)]).lc.status()).toEqual({
      exists: true,
      running: true,
      mounts: none,
    });
  });
});

describe("quit: the last TUI out stops the companion", () => {
  /** One host's files, in memory, shared by every TUI the test runs. */
  function sharedFs(): CompanionFs & { files: Map<string, string> } {
    const files = new Map<string, string>();
    return {
      files,
      exists: (p) => files.has(p),
      read: (p) => files.get(p),
      mode: () => undefined,
      list: (dir) =>
        [...files.keys()].filter((p) => dirname(p) === dir).map((p) => p.slice(dir.length + 1)),
      write: (p, text) => void files.set(p, text),
      remove: (p) => void files.delete(p),
    };
  }
  /** A direct-mode TUI: its own pid, the shared files, one docker. */
  function tui(pid: number, fs: CompanionFs, alive: Set<number>, calls: string[][]) {
    const runner: DockerRunner = async (argv) => {
      calls.push(argv);
      if (argv[0] === "inspect") return { ...OK, stdout: "true\n" };
      return argv[0] === "stop" ? OK : FAIL;
    };
    const lc = new CompanionLifecycle(CFG, runner, HOST_ENV, noDirs, fs);
    lc.pid = pid;
    lc.isAlive = (p) => alive.has(p);
    return lc;
  }

  // Two TUIs attach to one companion (the second adopts). Either one's clean
  // quit used to `docker stop` it under the other. MUTATION: stop
  // unconditionally in gracefulStop — red.
  it("quitting one of two TUIs leaves the companion running; the second's quit stops it", async () => {
    const fs = sharedFs();
    const alive = new Set([101, 102]);
    const calls: string[][] = [];
    const a = tui(101, fs, alive, calls);
    const b = tui(102, fs, alive, calls);
    expect(await a.ensureUp()).toBe("adopted");
    expect(await b.ensureUp()).toBe("adopted");
    await a.gracefulStop();
    alive.delete(101);
    expect(calls.some((c) => c[0] === "stop")).toBe(false);
    await b.gracefulStop();
    expect(calls.filter((c) => c[0] === "stop")).toEqual([["stop", CFG.container_name]]);
    expect([...fs.files.keys()]).toEqual([]);
  });

  it("a crashed TUI's lease is swept, never mistaken for a live one", async () => {
    const fs = sharedFs();
    const alive = new Set([102]); // 101 crashed with its lease on disk
    const calls: string[][] = [];
    await tui(101, fs, new Set([101]), calls).ensureUp();
    const b = tui(102, fs, alive, calls);
    await b.ensureUp();
    await b.gracefulStop();
    expect(calls.some((c) => c[0] === "stop")).toBe(true);
    expect([...fs.files.keys()]).toEqual([]);
  });

  it("`qcr companion down` stops it whoever still uses it", async () => {
    const fs = sharedFs();
    const alive = new Set([101, 102]);
    const calls: string[][] = [];
    const a = tui(101, fs, alive, calls);
    await a.ensureUp();
    await tui(102, fs, alive, calls).ensureUp();
    await companionDown(a);
    expect(calls.some((c) => c[0] === "stop")).toBe(true);
  });

  it("leases live in the operator state home, one per process, under the container's name", async () => {
    const fs = sharedFs();
    const lc = tui(4242, fs, new Set([4242]), []);
    await lc.ensureUp();
    expect([...fs.files.keys()]).toEqual([
      join(
        HOST_ENV.HOME,
        ".local/state/qcr-operator/default/companion-clients",
        CFG.container_name,
        "4242",
      ),
    ]);
  });
});

describe("companion status when docker cannot be asked (selfscan)", () => {
  it("an inspect that fails for any reason but 'no such' is UNKNOWN, never absent", async () => {
    const { companionStateWord } = await import("../src/tui/companion.js");
    const denied = (argv: string[]) =>
      argv[0] === "inspect"
        ? {
            ok: false,
            stdout: "",
            stderr: "permission denied while trying to connect to the Docker daemon socket",
            code: 1,
          }
        : undefined;
    const st = await lifecycle([denied]).lc.status();
    expect(st).toMatchObject({ exists: false, running: false });
    expect(st.unknown).toMatch(/permission denied/);
    expect(companionStateWord(st)).toMatch(/^unknown — .*permission denied/);
    const absent = await lifecycle([inspect("absent")]).lc.status();
    expect(companionStateWord(absent)).toBe("absent");
    expect(companionStateWord(await lifecycle([inspect(true)]).lc.status())).toBe("running");
    expect(companionStateWord(await lifecycle([inspect(false)]).lc.status())).toBe("stopped");
  });

  it("a stop when docker cannot be asked fails rather than reporting a stop that never happened", async () => {
    const denied = (argv: string[]) =>
      argv[0] === "inspect"
        ? { ok: false, stdout: "", stderr: "permission denied", code: 1 }
        : undefined;
    const { lc, calls } = lifecycle([denied]);
    await expect(lc.gracefulStop()).rejects.toThrow(
      /cannot tell .*permission denied.*nothing was stopped/,
    );
    expect(calls.some((c) => c[0] === "stop")).toBe(false);
  });
});

describe("qcr tui args", () => {
  it(
    "defaults to companion on + reload on with no target",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const { parseTuiArgs } = await import("../src/tui/index.js");
      expect(parseTuiArgs([])).toEqual({
        target: undefined,
        companion: true,
        reload: true,
        resumeState: undefined,
        help: false,
      });
    },
  );

  it("separates flags from the deep-link target", { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const { parseTuiArgs } = await import("../src/tui/index.js");
    expect(parseTuiArgs(["5012", "--no-companion"])).toMatchObject({
      target: "5012",
      companion: false,
      reload: true,
    });
    expect(parseTuiArgs(["--no-reload", "overseer"])).toMatchObject({
      target: "overseer",
      reload: false,
    });
    expect(parseTuiArgs(["--resume-state", "/s.json"])).toMatchObject({
      target: undefined,
      resumeState: "/s.json",
    });
    expect(parseTuiArgs(["-h"]).help).toBe(true);
  });
});

// The companion is the release image (docker/Dockerfile) in `companion` mode
// (docker/entrypoint.sh): there is no companion Dockerfile any more. Its mode is
// the bash function from `mode_companion() {` to the next top-level function.
describe("companion image", () => {
  const dockerfile = readFileSync(resolve(root, "docker/Dockerfile"), "utf8");
  const image = readFileSync(resolve(root, "docker/entrypoint.sh"), "utf8");
  /** The companion's own provisioning and mode, without the daemon's or the common merge. */
  const entrypoint = image.slice(
    image.indexOf("provision_companion_settings() {"),
    image.indexOf("mode_login() {"),
  );
  const noFs: CompanionFs = { exists: () => false, read: () => undefined, mode: () => undefined };
  // The root's pi pin lives under `qcrPi`, never `pi`: pi would read a `pi`
  // key as a package manifest, and the app root is not a pi package.
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
    pi?: unknown;
    qcrPi: { package: string; version: string; extensions?: Record<string, string> };
  };

  it("is the release image: built from docker/Dockerfile, no companion Dockerfile in the build", () => {
    expect(dockerfile).toMatch(/^ENTRYPOINT \["\/opt\/qcr\/docker\/entrypoint\.sh"\]$/m);
    expect(image).toMatch(/\n {2}companion\)\n {4}mode_companion\n/);
    expect(appImageBuildArgv("qcr-companion", "/ctx", "s")).toEqual([
      "build",
      "-t",
      "qcr-companion",
      "-f",
      "/ctx/docker/Dockerfile",
      "--build-arg",
      "BUILD_SHA=s",
      "/ctx",
    ]);
  });

  it("pins pi to the same version as package.json", () => {
    expect(pkg.pi).toBeUndefined();
    expect(dockerfile).toContain(`PI_VERSION=${pkg.qcrPi.version}`);
    expect(dockerfile).toContain(`PI_PACKAGE=${pkg.qcrPi.package}`);
  });

  // No second memory engine in the companion: pi-memory and qmd are not
  // installed. Installing either would put a SECOND memory engine there:
  // one writing a local MEMORY.md nobody reads, and one hooking
  // `session_before_compact`, which packages/pi-plugin/extensions/ledger-pin.ts must own alone.
  it("installs NO memory extension — memory is OpenViking over the host forward", () => {
    expect(pkg.qcrPi.extensions?.["pi-memory"]).toBeUndefined();
    // Mechanism, not mention: a comment explaining why they are absent may
    // name them; an install layer may not.
    const installs = dockerfile.split("\n").filter((l) => /^\s*(RUN|&&)\s+npm install/.test(l));
    expect(installs.join("\n")).not.toMatch(/pi-memory|qmd/i);
    expect(dockerfile).not.toMatch(/^ARG (PI_MEMORY_SPEC|QMD_SPEC)=/m);
    // The one memory extension a companion pi loads is the vendored, patched
    // fork — passed per spawn from the image's own extensions/ tree.
    expect(dockerfile).toContain("COPY extensions ./extensions");
    expect(existsSync(join(root, MEMORY.extension.slice(CONTAINER.app.length)))).toBe(true);
  });

  // Rule 7: the reviewer never blocks on interactive pi input — and neither
  // does the companion. All three layers, or the "Trust project folder?" modal
  // comes back the moment one regresses.
  it("carries all three trust layers, and pre-trusts /workspace not /opt/quickreview", () => {
    // ② the settings belt (the common merge every mode runs)
    expect(image).toContain('settings.defaultProjectTrust = "always"');
    // ③ the trust-store braces, at the path the repo is ACTUALLY mounted on
    // here — seeding the VM's path would look right and fix nothing.
    expect(entrypoint).toContain('trust["/workspace"] = true');
    expect(entrypoint).not.toContain('trust["/opt/quickreview"]');
    // ① the spawn flag
    expect(new CompanionLifecycle(CFG, async () => OK, {}, noDirs, noFs).piArgv()).toContain(
      "--approve",
    );
  });

  it("launches the image's own pi bin, never a pi looked up on the PATH", () => {
    const argv = new CompanionLifecycle(CFG, async () => OK, {}, noDirs, noFs).piArgv();
    expect(argv[0]).toBe(PI_BIN);
  });

  // The image's HOME and the code's mount destination are ONE fact split
  // across two files. If they drift, pi's OAuth token lands on the writable
  // layer, where a recreate destroys it.
  it("mounts the pihome volume at the HOME pi actually uses", () => {
    expect(dockerfile).toMatch(/^ENV HOME=\/home\/qcr$/m);
    expect(CONTAINER.home).toBe("/home/qcr");
    // …and the volume must sit INSIDE that home, or auth.json misses it again.
    expect(CONTAINER.piHome.startsWith(`${CONTAINER.home}/`)).toBe(true);
    // The image has the mount point, writable by whatever uid runs (a volume
    // takes its mode from it).
    expect(dockerfile).toContain(`install -d -m 1777 ${CONTAINER.home} ${CONTAINER.piHome}`);
    const mounts = new CompanionLifecycle(CFG, async () => OK, HOST_ENV, noDirs, noFs)
      .runArgv()
      .filter((_, i, a) => a[i - 1] === "--volume");
    expect(mounts).toContain(`companion-pihome:${CONTAINER.piHome}`);
    // The session dir the spawn names must be on the volume too, so the
    // conversation survives a recreate.
    const pi = new CompanionLifecycle(CFG, async () => OK, {}, noDirs, noFs).piArgv();
    const sessionDir = pi[pi.indexOf("--session-dir") + 1]!;
    expect(sessionDir.startsWith(`${CONTAINER.piHome}/`)).toBe(true);
    // And the entrypoint says so out loud when it is not a mount point.
    expect(entrypoint).toContain("/proc/mounts");
    expect(entrypoint).toContain("NOT a mount point");
  });

  // The vendored skill set is REGISTERED, not just readable. `.claude/skills`
  // is not one of pi's own lookup paths, so without the settings `skills`
  // array the skills are plain files the system prompt has to name one at a
  // time — no descriptions in context, no invocation, no progressive
  // disclosure. The skills are DATA of the checkout, so they stay on /workspace.
  const settingsPolicy = readFileSync(resolve(root, "docker/pi-settings-lib.cjs"), "utf8");

  it("registers the vendored skill set with pi, guarded on the dir existing", () => {
    expect(entrypoint).toContain(
      'lib.registerSkillDirs(cfg, ["/workspace/.claude/skills", "/workspace/skills/companion"]',
    );
    expect(settingsPolicy).toMatch(/if \(!Array\.isArray\(cfg\.skills\)\) cfg\.skills = \[\]/);
    // Degrade, never wedge: an unmounted /workspace leaves the companion
    // under-equipped, not unable to start.
    expect(settingsPolicy).toMatch(/fs\.existsSync\(d\)/);
    // Dedupe — the volume carries settings.json across every restart.
    expect(settingsPolicy).toMatch(/cfg\.skills\.includes\(d\)/);
    expect(settingsPolicy).toMatch(/cfg\.skills\.push\(d\)/);
    // `/skill:<name>` from pi's own input line: the companion column is a
    // terminal, so the operator's `/` commands land in pi. Unconditional,
    // because seed-only-if-absent stops landing keys once pi writes settings.
    expect(entrypoint).toContain("cfg.enableSkillCommands = true");
    // The configured model is pi's default on every start, so a login (or a
    // bare `pi`) never falls back to a model an older login stored.
    expect(entrypoint).toMatch(/process\.env\.QCR_PI_DEFAULT_MODEL/);
    for (const k of ["defaultProvider", "defaultModel", "defaultThinkingLevel"])
      expect(entrypoint).toContain(`cfg.${k} =`);
    // Registered before the file is written.
    expect(entrypoint.indexOf("atomicJsonWrite(file, cfg)")).toBeGreaterThan(
      entrypoint.indexOf("lib.registerSkillDirs(cfg,"),
    );
  });

  // A registration pointing at nothing is worse than none: it reads as done.
  it.skipIf(!existsSync(resolve(root, ".claude/skills")))(
    "points at a directory that really carries SKILL.md folders",
    () => {
      const dir = resolve(root, ".claude/skills");
      expect(existsSync(dir)).toBe(true);
      const skills = readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .filter((e) => existsSync(resolve(dir, e.name, "SKILL.md")));
      expect(skills.length).toBeGreaterThan(20);
      expect(skills.map((e) => e.name)).toContain("wayfinder");
      // The two wayfinder leans on, named in prompts/companion.md.
      expect(skills.map((e) => e.name)).toEqual(
        expect.arrayContaining(["grilling", "domain-modeling"]),
      );
    },
  );

  // Our OWN skills are a SECOND registered directory. `.claude/skills`
  // is a pinned vendored copy re-copied wholesale on an upstream bump, so a
  // companion skill we author cannot live there.
  it("registers our own skills tree as a second entry, guarded independently", () => {
    expect(entrypoint).toContain('"/workspace/skills/companion"');
    // Each missing dir says so on its own line: the two degrade independently.
    expect(settingsPolicy).toContain('is missing - " + missingNote');
    expect(entrypoint).toContain('"its skills are not registered."');
  });

  // A registration pointing at nothing is worse than none (same rule as the
  // vendored set): the directory has to really carry the skill.
  it("ships the adjudicate skill in the directory it registers", () => {
    const dir = resolve(root, "skills/companion");
    expect(existsSync(dir)).toBe(true);
    const skill = resolve(dir, "adjudicate/SKILL.md");
    expect(existsSync(skill)).toBe(true);
    const body = readFileSync(skill, "utf8");
    // pi selects a skill from its description alone.
    expect(body).toMatch(/^---\nname: adjudicate\ndescription: .+/);
    // The doctrine's load-bearing rules, pinned so a rewrite cannot quietly
    // drop one. Prose is hard-wrapped, so match on a flattened copy
    // — a phrase pin must not fail on where the line happened to break.
    const flat = body.replace(/\s+/g, " ");
    expect(flat).toMatch(/survive contact with the code/i);
    expect(flat).toMatch(/falsifier/i);
    expect(flat).toMatch(/never a confidence number/i);
    expect(flat).toMatch(/counter-case is mandatory/i);
    expect(flat).toMatch(/#adjudication/);
    // The ratifying turn, and that it dies with the session.
    expect(flat).toMatch(/void at session end/i);
  });

  // Rule 9: lens passes are leaves. A charting/planning skill set is nothing a
  // reviewer session should be able to reach for mid-round, so the VM image
  // deliberately does NOT get this registration.
  it("keeps the skill set off the VM image — reviewer passes are leaves", () => {
    // The release image's entrypoint serves the VM (daemon mode) and the
    // companion; the companion's registration is its own function, which the
    // daemon mode never calls.
    const vmEntrypoint = image.slice(0, image.indexOf("provision_companion_settings() {"));
    expect(vmEntrypoint).not.toMatch(/settings\.skills/);
    expect(vmEntrypoint).not.toMatch(/enableSkillCommands/);
    expect(vmEntrypoint).not.toMatch(/\.claude\/skills/);
    const daemon = image.slice(
      image.indexOf("mode_daemon() {"),
      image.indexOf("provision_companion_settings() {"),
    );
    expect(daemon).not.toContain("provision_companion_settings");
  });

  it("registers no memory extension in the entrypoint either", () => {
    expect(entrypoint).not.toMatch(/require\.resolve\("pi-memory"/);
    expect(entrypoint).not.toMatch(/extensions\.push/);
    // The VM image carries no such registration either.
    expect(image).not.toMatch(/require\.resolve\("pi-memory"/);
    expect(dockerfile).not.toMatch(/npm install -g \S*pi-memory/);
    expect(dockerfile).not.toMatch(/npm install -g \S*qmd/);
    const gv = readFileSync(resolve(root, "deploy/ansible/group_vars/all.yml"), "utf8");
    expect(gv).not.toMatch(/^pi_memory_version:/m);
    expect(gv).not.toMatch(/^qmd_version:/m);
  });

  it("takes its uid from the host user — bind mounts are written, not just read", () => {
    // An image that bakes a fixed uid (e.g. 1001) fails "Permission denied"
    // writing /alerts. The release image bakes none; the run asks for the host's.
    const instructions = dockerfile.split("\n").filter((l) => !/^\s*#/.test(l));
    expect(instructions.join("\n")).not.toMatch(/COMPANION_UID|useradd/);
    const argv = new CompanionLifecycle(CFG, async () => OK, HOST_ENV, noDirs, noFs).runArgv();
    expect(argv[argv.indexOf("--user") + 1]).toBe(hostUser());
  });

  it("writes the csi-u tmux config before starting the server", () => {
    const conf = readFileSync(resolve(root, "docker/vm/tmux.conf"), "utf8");
    expect(conf).toContain("extended-keys-format csi-u");
    expect(conf).toContain("set -g extended-keys on");
    expect(conf).toContain("terminal-features 'xterm*:extkeys'");
    const copy = entrypoint.indexOf('cp "$APP/docker/vm/tmux.conf" "$HOME/.tmux.conf"');
    const start = entrypoint.indexOf("tmux start-server");
    expect(copy).toBeGreaterThan(0);
    expect(start).toBeGreaterThan(copy);
  });

  it("keeps the container alive rather than owning pi as PID 1", () => {
    expect(entrypoint).toMatch(/wait "\$child" \|\| true/);
    expect(entrypoint.trimEnd().endsWith("exit 0\n}")).toBe(true);
    expect(entrypoint).not.toContain("exec pi");
  });

  // PID 1 has NO default signal dispositions, so `exec sleep infinity` would
  // ignore SIGTERM outright and every `docker stop` would burn its full 10s
  // timeout before SIGKILL. The TUI runs that stop after restoring the
  // terminal, so it would read as a hung shell on every quit.
  it("gives PID 1 a SIGTERM handler, so `docker stop` is immediate", () => {
    expect(entrypoint).toMatch(/trap term TERM INT/);
    expect(entrypoint).toMatch(/sleep infinity &/);
    // `exec sleep` is the regression: it makes sleep PID 1, and sleep installs
    // no handler, so the signal is ignored rather than defaulted. Mechanism,
    // not mention — a comment explaining why it is avoided may name it; a
    // command line using it may not.
    const commands = entrypoint.split("\n").filter((l) => !/^\s*#/.test(l));
    expect(commands.join("\n")).not.toContain("exec sleep");
  });

  it("runs the image's code, not the checkout's: no mode needs a pi subagent example", () => {
    // Every route loads our lens tool (below), and no mode checks a global pi
    // CLI: the release image has only node_modules' pi.
    const mode = entrypoint.slice(entrypoint.indexOf("mode_companion() {"));
    expect(mode).not.toContain("assert_subagent_example");
    expect(mode).not.toContain("assert_pinned_pi_cli");
    const daemon = image.slice(image.indexOf("mode_daemon() {"));
    expect(daemon).not.toContain("assert_subagent_example");
    expect(image).not.toContain("assert_pinned_pi_cli");
  });
});

// Lens passes in the companion — our lens tools (`lens`, `lens_wave`), loaded
// from the image (packages/pi-plugin/extensions/lens.ts), stand where pi's example subagent
// extension stood. A pass is an SDK session of the companion's own pi; the
// agents are the companion agent set, linked by the entrypoint into pi's agent
// dir, which the tool reads. Nothing is vendored (a third-party pi-subagents
// copy is unlicensed and must not be re-vendored).
describe("lens tools (companion)", () => {
  const agentsDir = resolve(root, "docker/companion/agents");
  const tmpDirs: string[] = [];
  afterAll(() => {
    for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  });
  const noFs: CompanionFs = { exists: () => false, read: () => undefined, mode: () => undefined };

  it("lens.ts rides piArgv from the image — first-party, unconditional", () => {
    const argv = new CompanionLifecycle(CFG, async () => OK, {}, noDirs, noFs).piArgv();
    const at = argv.indexOf(LENS.extension);
    expect(at).toBeGreaterThan(0);
    expect(argv[at - 1]).toBe("--extension");
    // In-container path, off the image's app root — never the /workspace mount.
    expect(LENS.extension).toBe(`${CONTAINER.app}/extensions/cli/lens.ts`);
    expect(existsSync(resolve(root, "extensions/cli/lens.ts"))).toBe(true);
    // …and the example subagent glue is gone from the companion.
    expect(argv.join(" ")).not.toContain("subagents.ts");
  });

  it("the vendored third-party copy stays deleted", () => {
    expect(existsSync(resolve(root, "extensions/vendor/pi-subagents"))).toBe(false);
    const groupVars = readFileSync(resolve(root, "deploy/ansible/group_vars/all.yml"), "utf8");
    expect(/^pi_subagents_commit:/m.test(groupVars)).toBe(false);
    expect(/^pi_subagents_repo:/m.test(groupVars)).toBe(false);
    // And the build carries no exclusion for a vendored copy.
    expect(readFileSync(resolve(root, "tsconfig.json"), "utf8")).not.toContain(
      "extensions/vendor/pi-subagents",
    );
  });

  it("carries the companion agent set in its first-party home", () => {
    const agents = readdirSync(agentsDir).sort();
    // pass-survey is the setup survey's lens, launched by the
    // setup engine's case runner — named apart from the `survey` skill.
    expect(agents).toEqual(["evidence.md", "explore.md", "pass-survey.md", "study.md"]);
    for (const file of agents) {
      const body = readFileSync(resolve(agentsDir, file), "utf8");
      // The registry requires string name + description or it silently
      // skips the file — pin both.
      expect(body).toMatch(new RegExp(`^name: ${file.replace(/\.md$/, "")}$`, "m"));
      expect(body).toMatch(/^description: .+$/m);
      // An agent names no model: it runs on the model pi itself picks for
      // whatever credential the companion holds, so a companion signed in to
      // any provider can run it. The level alone is the agent's own.
      // MUTATION: put `model: <provider>/<id>:low` back into explore.md - this fails.
      expect(body).not.toMatch(/^model:/m);
      expect(body).toMatch(/^thinking: (off|minimal|low|medium|high)$/m);
      expect(body).not.toMatch(/web_search|web_fetch/);
      // Read-only leaves: no write/edit, no bash, and no nested fan-out.
      expect(/^tools: .*(write|edit|bash)/m.test(body)).toBe(false);
      expect(body).not.toMatch(/^tools: .*(subagent|launch_plan|\blens\b|lens_wave)/m);
      expect(body).not.toMatch(/^subagent_agents:/m);
    }
  });

  it("the entrypoint links the agents dir at the IMAGE's agent set (symlink-or-absent only)", () => {
    const entry = readFileSync(resolve(root, "docker/entrypoint.sh"), "utf8");
    expect(entry).toContain(
      'QCR_COMPANION_AGENTS="${QCR_COMPANION_AGENTS:-$APP/docker/companion/agents}"',
    );
    expect(entry).toContain("lib.linkAgentsDir(agentsLink, companionAgents)");
    const policy = readFileSync(resolve(root, "docker/pi-settings-lib.cjs"), "utf8");
    expect(policy).toContain("fs.symlinkSync(target, link)");
    expect(policy).toContain("st && !st.isSymbolicLink()");
    expect(policy).toContain("is not a symlink - NOT touching it");
    // The image carries the set, so the link target exists in a container.
    const dockerfile = readFileSync(resolve(root, "docker/Dockerfile"), "utf8");
    expect(dockerfile).toContain("COPY docker/companion/agents ./docker/companion/agents");
  });

  it("raises the companion's cap to 8 and pins it on the pi command line", () => {
    // Survey and scan fan out one case per unit, so the desktop default of 4
    // is raised. Like every QCR_* var it rides the env prefix of the tmux
    // command — never the client env, which tmux panes do not inherit.
    expect(LENS.maxConcurrency).toBe(8);
    const lc = new CompanionLifecycle(CFG, async () => OK, HOST_ENV, noDirs, noFs);
    const argv = lc.spawnArgv();
    expect(argv).toContain("QCR_SUBAGENT_MAX_CONCURRENCY=8");
    expect(argv.indexOf("QCR_SUBAGENT_MAX_CONCURRENCY=8")).toBeLessThan(argv.indexOf(PI_BIN));
    // The tool parses it as a valid cap (strict digits, 1..64).
    expect(lc.piArgv().join(" ")).not.toContain("QCR_SUBAGENT_MAX_CONCURRENCY");
  });

  it("the companion's env drives the lens shim: absolute agent dir, cap 8, the real agent set loads", () => {
    const lc = new CompanionLifecycle(CFG, async () => OK, HOST_ENV, noDirs, noFs);
    const prefix = lc.piEnvPrefix().slice(1);
    const env = Object.fromEntries(
      prefix.map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]),
    );
    // pi's own agent dir, named explicitly: the shim refuses a relative or absent one.
    expect(env["PI_CODING_AGENT_DIR"]).toBe(`${CONTAINER.piHome}/agent`);
    // What the entrypoint does at boot: link <agent dir>/agents at the set.
    const agentDir = mkdtempSync(join(tmpdir(), "qcr-companion-agentdir-"));
    tmpDirs.push(agentDir);
    symlinkSync(agentsDir, join(agentDir, "agents"));
    const cfg = lensRunConfigFromEnv(
      { ...env, PI_CODING_AGENT_DIR: agentDir },
      {} as PiHost,
      CONTAINER.workspace,
    );
    expect(cfg.permits).toBe(8);
    expect(cfg.registry.names()).toEqual(["evidence", "explore", "pass-survey", "study"]);
    expect(cfg.registry.skipped).toEqual([]);
    // The companion's agents list no lens tool: they are leaves.
    for (const name of cfg.registry.names())
      expect(cfg.registry.get(name)!.tools).not.toContain("lens");
  });
});

describe("the install's homes and the read-only GitHub token", () => {
  /** A lifecycle whose fs answers `exists` for the given paths only. */
  const withFiles = (
    present: string[],
    answers: Parameters<typeof fakeDocker>[0] = [],
    env: NodeJS.ProcessEnv = HOST_ENV,
  ) => {
    const { runner, calls } = fakeDocker(answers);
    const fs: CompanionFs = {
      exists: (p) => present.includes(p),
      read: () => undefined,
      mode: () => undefined,
    };
    const dirs: string[][] = [];
    return {
      lc: new CompanionLifecycle(CFG, runner, env, (p) => dirs.push(p), fs),
      calls,
      dirs,
    };
  };
  const volumes = (argv: string[]) => argv.filter((_, i) => argv[i - 1] === "--volume");

  it("mounts the live config as a READ-ONLY MIRROR dir, never as a file bind, and names it to pi", () => {
    // A file bind pins the inode: config.toml rewritten by rename (the
    // onboarding wizard, most editors) would read stale inside forever.
    for (const present of [[HOMES.configFile], []]) {
      const { lc } = withFiles(present);
      const vols = volumes(lc.runArgv());
      expect(vols).toContain(`${HOMES.configMirror}:${CONTAINER.configLive}:ro`);
      expect(vols.some((v) => v.startsWith(`${HOMES.configFile}:`))).toBe(false);
      expect(lc.spawnArgv()).toContain(`QCR_CONFIG=${CONTAINER.configFile}`);
      expect(lc.expectedMounts().get(CONTAINER.configLive)).toBe(HOMES.configMirror);
      expect(lc.expectedMounts().has(CONTAINER.configFile)).toBe(false);
    }
    expect(CONTAINER.configFile).toBe(`${CONTAINER.configLive}/config.toml`);
  });

  it("the mirror follows the locator: home or QCR_CONFIG — never the checkout's", () => {
    expect(withFiles([HOMES.configFile]).lc.hostHomes().configFile).toBe(HOMES.configFile);
    const stranded = `${CFG.repo_dir}/config.toml`;
    expect(withFiles([stranded]).lc.hostHomes().configFile).toBeUndefined();
    const { lc: pinned } = withFiles(["/elsewhere/c.toml"], [], {
      ...HOST_ENV,
      QCR_CONFIG: "/elsewhere/c.toml",
    });
    expect(pinned.hostHomes().configFile).toBe("/elsewhere/c.toml");
    expect(withFiles([]).lc.hostHomes().configFile).toBeUndefined();
  });

  it("never mounts a secret: not the config home whole, not secrets/, not the operator home", () => {
    const { lc } = withFiles([HOMES.configFile, CFG.reviewed_repo_dir]);
    const sources = volumes(lc.runArgv()).map((v) => v.split(":")[0]!);
    const forbidden = [secretsHome(HOST_ENV), legacySecretsDir(HOST_ENV), operatorHome(HOST_ENV)];
    for (const src of sources) {
      for (const bad of forbidden)
        expect(src === bad || src.startsWith(`${bad}/`), `${src} under ${bad}`).toBe(false);
      // The config home itself holds secrets/ — only named pieces of it go in.
      expect(src).not.toBe("/host/home/.config/qcr/default");
    }
    // The token dir is the operator side's, mounted read-only and alone.
    expect(companionGithubDir(HOST_ENV)).toBe(HOMES.github);
    expect(volumes(lc.runArgv())).toContain(`${HOMES.github}:${CONTAINER.githubRead}:ro`);
    // The token itself never rides an argv: only the path of its env file.
    expect(lc.runArgv().join(" ")).not.toMatch(/QCR_GITHUB_READ_TOKEN|GH_TOKEN|GITHUB_TOKEN/);
    expect(lc.spawnArgv()).toContain(`QCR_GITHUB_READ_ENV=${CONTAINER.githubRead}/github-read.env`);
  });

  it("tells the companion's recall where the TUI publishes its retired memories", () => {
    const argv = withFiles([]).lc.spawnArgv();
    // The extension's own variable name, at the state-home mount — where the
    // TUI's store writes `MEMORY.retiredFile` on the host side.
    expect(RETIRED_FILE_ENV).toBe("QCR_OV_RETIRED_FILE");
    const set = `${RETIRED_FILE_ENV}=${CONTAINER.stateHome}/${MEMORY.retiredFile}`;
    expect(argv).toContain(set);
    expect(argv.indexOf(set)).toBeLessThan(argv.indexOf(PI_BIN));
    expect(MEMORY.retiredFile).toBe("openviking/companion-retired-uris.json");
  });

  it("tells pi where the homes are — in variables the install locator actually reads", () => {
    const argv = withFiles([]).lc.spawnArgv();
    expect(argv).toContain(`QCR_CONFIG_HOME=${CONTAINER.configHome}`);
    expect(argv).toContain(`QCR_STATE_HOME=${CONTAINER.stateHome}`);
    // The setup tools read the reviewed checkout where it is mounted.
    expect(argv).toContain(`QCR_REVIEWED_REPO=${CONTAINER.reviewedRepo}`);
    // The seam: code run in the container resolves the MOUNTED homes, with
    // the container user's own HOME beside them.
    const inContainer = {
      HOME: "/home/qcr",
      QCR_CONFIG_HOME: CONTAINER.configHome,
      QCR_STATE_HOME: CONTAINER.stateHome,
      QCR_CONFIG: CONTAINER.configFile,
    };
    expect(configHome(inContainer)).toBe(CONTAINER.configHome);
    expect(stateHome(inContainer)).toBe(CONTAINER.stateHome);
    expect(profileSearchDirs({ root: "/workspace", env: inContainer })[0]).toBe(CONTAINER.profiles);
    expect(locateConfig({ env: inContainer }).path).toBe(CONTAINER.configFile);
  });

  it("creates the homes and the token dir before a cold run, never secrets/", async () => {
    const { lc, dirs } = withFiles([], [inspect("absent"), okFor("image"), okFor("run")]);
    expect(await lc.ensureUp()).toBe("created");
    const made = dirs.flat();
    expect(made).toEqual(
      expect.arrayContaining([
        HOMES.profiles,
        HOMES.portrait,
        HOMES.configMirror,
        HOMES.state,
        HOMES.github,
      ]),
    );
    expect(made.some((d) => d.includes("secrets"))).toBe(false);
  });

  it("mount drift covers them: a container without these mounts is recreated", async () => {
    // A container with the old repo-named reviewed-repo mount, and none of
    // the homes.
    const OLD: Record<string, string> = {
      [CONTAINER.piHome]: "companion-pihome",
      [CONTAINER.workspace]: "/host/review-sandbox",
      [CONTAINER.tracker]: "/host/tracker",
      [CONTAINER.trackerDocs]: CFG.tracker_docs_dir,
      [CONTAINER.evidence]: CFG.evidence_dir,
      [CONTAINER.feed]: "/host/feed",
      [CONTAINER.alerts]: "/host/alerts",
      "/example-app": "/host/example-app",
    };
    const inspectOld = (argv: string[]) =>
      argv[0] === "inspect"
        ? {
            ...OK,
            stdout: ["true", ...Object.entries(OLD).map(([d, src]) => `${d}=${src}`), ""].join(
              "\n",
            ),
          }
        : undefined;
    const { lc, calls } = withFiles(
      [CFG.reviewed_repo_dir, HOMES.configFile],
      [inspectOld, okFor("rm"), okFor("image"), okFor("run")],
    );
    const drift = lc.mountDrift(new Map(Object.entries(OLD)));
    expect(drift).toEqual(
      expect.arrayContaining([
        `missing ${CONTAINER.reviewedRepo}`,
        `missing ${CONTAINER.profiles}`,
        `missing ${CONTAINER.portrait}`,
        `missing ${CONTAINER.configLive}`,
        `missing ${CONTAINER.stateHome}`,
        `missing ${CONTAINER.githubRead}`,
        "stale /example-app",
      ]),
    );
    expect(await lc.ensureUp()).toBe("recreated");
    expect(calls.find((c) => c[0] === "run")!).toContain(
      `${HOMES.state}:${CONTAINER.stateHome}:rw`,
    );
  });

  it("the portrait narrative's dir is its own rw mount under the config home — a container without it drifts", () => {
    const { lc } = withFiles([HOMES.configFile]);
    expect(CONTAINER.portrait).toBe(`${CONTAINER.configHome}/portrait`);
    expect(lc.hostHomes().portrait).toBe(HOMES.portrait);
    expect(volumes(lc.runArgv())).toContain(`${HOMES.portrait}:${CONTAINER.portrait}:rw`);
    const before = new Map(lc.expectedMounts());
    before.delete(CONTAINER.portrait);
    expect(lc.mountDrift(before)).toEqual([`missing ${CONTAINER.portrait}`]);
  });

  it("a config file created or removed later is NOT drift — the mirror dir is always mounted", () => {
    const without = withFiles([]).lc.expectedMounts();
    const withCfg = withFiles([HOMES.configFile]).lc.expectedMounts();
    expect([...withCfg.entries()]).toEqual([...without.entries()]);
    // …and a container with a config file bind drifts and is recreated onto
    // the mirror.
    const { lc } = withFiles([HOMES.configFile]);
    const old = new Map(lc.expectedMounts());
    old.delete(CONTAINER.configLive);
    old.set("/qcr-config/config.toml", HOMES.configFile);
    expect(lc.mountDrift(old)).toEqual(
      expect.arrayContaining([`missing ${CONTAINER.configLive}`, "stale /qcr-config/config.toml"]),
    );
  });
});

describe("the config mirror", () => {
  const base = mkdtempSync(join(tmpdir(), "qcr-cfg-mirror-"));
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it("copies the live config, sees a rename-replace, and removes the copy when the config goes", () => {
    const src = join(base, "config.toml");
    const dir = join(base, "mirror");
    writeFileSync(src, "a = 1\n");
    expect(mirrorConfigFile(src, dir)).toBe("copied");
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe("a = 1\n");
    expect(mirrorConfigFile(src, dir)).toBe("unchanged");
    // The writer every onboarding step uses: tmp + rename — a NEW inode.
    writeFileSync(`${src}.tmp`, "a = 2\n");
    renameSync(`${src}.tmp`, src);
    expect(mirrorConfigFile(src, dir)).toBe("copied");
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe("a = 2\n");
    expect(mirrorConfigFile(undefined, dir)).toBe("removed");
    expect(existsSync(join(dir, "config.toml"))).toBe(false);
    expect(mirrorConfigFile(undefined, dir)).toBe("absent");
  });

  it("is total: an unreadable source is an outcome, never a throw", () => {
    const out = mirrorConfigFile(join(base, "nope.toml"), join(base, "mirror2"));
    expect(typeof out === "object" && "failed" in out).toBe(true);
  });
});

it("refuses removal when inspect cannot establish container absence", async () => {
  const { lc, calls } = lifecycle([
    (argv) => (argv[0] === "inspect" ? { ...FAIL, stderr: "cannot connect to Docker" } : undefined),
  ]);
  await expect(lc.removeContainer()).rejects.toThrow(/unknown|inspect|connect/i);
  expect(calls.some((argv) => argv[0] === "rm")).toBe(false);
});

it("mounts supported profiles beside an explicit config override", () => {
  const config = "/custom/config.toml";
  const fs: CompanionFs = {
    exists: (p) => [config, "/custom/profiles"].includes(p),
    read: () => undefined,
    mode: () => undefined,
  };
  const lc = new CompanionLifecycle(
    CFG,
    async () => OK,
    { ...HOST_ENV, QCR_CONFIG: config },
    noDirs,
    fs,
  );
  expect(lc.expectedMounts().get(`${CONTAINER.configLive}/profiles`)).toBe("/custom/profiles");
  expect(lc.expectedMounts().get(CONTAINER.profiles)).toBe(HOMES.profiles);
});

describe("a restart resumes the conversation; only a rolled day starts a fresh one", () => {
  /** A lifecycle whose host inject dir lists `pending`. */
  function withInject(pending: string[]) {
    const fs: CompanionFs = {
      exists: () => false,
      read: () => undefined,
      mode: () => undefined,
      list: (dir) => (dir === companionInjectDir(CFG) ? pending : undefined),
    };
    return new CompanionLifecycle(CFG, async () => OK, HOST_ENV, noDirs, fs);
  }
  const continues = (argv: string[]): boolean =>
    argv[argv.indexOf("--session-dir") + 2] === "--continue";

  // A clean quit stops the container and its pi; the transcript stays on the
  // pihome volume, and pi reopens it only when asked to. MUTATION: drop
  // `--continue` from piArgv — red.
  it("a same-day restart asks pi to continue the newest conversation", () => {
    expect(continues(withInject([]).piArgv())).toBe(true);
    // Another wake waiting (a setup request, a delivered day-open) is no new day.
    expect(continues(withInject(["2026-12-02T10-00-00-setup.md", ".done"]).piArgv())).toBe(true);
    expect(continues(withInject([]).spawnArgv())).toBe(true);
  });

  // The rollover kills yesterday's session and queues the day-open; the pi
  // that drains it must be a NEW conversation — and stays so on a retry
  // after a failed spawn, because the day-open is still waiting. MUTATION:
  // pass `--continue` unconditionally — red.
  it("a day-open still waiting means the day rolled: pi starts a fresh conversation", () => {
    const pending = [dayOpenFileName("2026-12-02"), ".done"];
    expect(dayOpenFileName("2026-12-02").endsWith(DAY_OPEN_SUFFIX)).toBe(true);
    const lc = withInject(pending);
    expect(lc.piArgv()).not.toContain("--continue");
    expect(lc.spawnArgv()).not.toContain("--continue");
  });

  it("an inject dir that cannot be listed is no new day — the conversation resumes", () => {
    expect(
      continues(
        new CompanionLifecycle(CFG, async () => OK, HOST_ENV, noDirs, {
          exists: () => false,
          read: () => undefined,
          mode: () => undefined,
        }).piArgv(),
      ),
    ).toBe(true);
  });
});

describe("releaseContextPaths — the release image's context, from its own ignore file", () => {
  it("is the Dockerfile, its ignore file, then every admitted path", () => {
    const text = "# comment\n*\n!package.json\n!src\n!/scripts\n**/node_modules\n";
    expect(releaseContextPaths(text)).toEqual([
      "docker/Dockerfile",
      "docker/Dockerfile.dockerignore",
      "package.json",
      "src",
      "scripts",
    ]);
  });

  it("admits tsconfig.json from the real release ignore file", () => {
    const real = readFileSync(resolve(root, "docker", "Dockerfile.dockerignore"), "utf8");
    expect(releaseContextPaths(real)).toContain("tsconfig.json");
  });
});

describe("the build preflight — only a qcr checkout can build the image", () => {
  const IGNORE = readFileSync(resolve(root, "docker", "Dockerfile.dockerignore"), "utf8");

  it("passes this checkout", () => {
    expect(imageBuildProblem(root, realCompanionFs)).toBeNull();
  });

  // The default build context is the app's package root, and the published
  // npm package ships docker/ but not every path the Dockerfile copies (the
  // lockfile, the root tsconfig.json, packages/). `qcr companion rebuild`
  // asks this preflight BEFORE it removes the working container (src/cli.ts
  // rebuildCompanion), so a source that cannot build must be refused here.
  // MUTATION: check only docker/Dockerfile — red.
  it("refuses the published npm package, naming what it lacks, before anything is removed", async () => {
    const files = (
      JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { files: string[] }
    ).files.filter((f) => !f.startsWith("!"));
    const ships = (rel: string): boolean =>
      rel === "package.json" ||
      files.some((f) => {
        const base = f.replace(/\/+$/, "");
        return rel === base || rel.startsWith(`${base}/`);
      });
    const ctx = "/pkg/node_modules/@quickchatai/quickreview";
    const npmPackage = {
      exists: (p: string) => p.startsWith(`${ctx}/`) && ships(relative(ctx, p)),
      read: (p: string) => (p === `${ctx}/docker/Dockerfile.dockerignore` ? IGNORE : undefined),
      mode: () => undefined,
    };
    const problem = imageBuildProblem(ctx, npmPackage);
    expect(problem).not.toBeNull();
    for (const missing of ["package-lock.json", "tsconfig.json", "packages"])
      expect(problem).toContain(missing);
    expect(problem).not.toContain("src,"); // shipped paths are not named

    const { runner, calls } = fakeDocker([]);
    const lc = new CompanionLifecycle(
      { ...CFG, build_context: ctx },
      runner,
      HOST_ENV,
      noDirs,
      npmPackage,
    );
    expect(() => lc.checkBuildable()).toThrow(/lacks .*tsconfig\.json/);
    await expect(lc.buildImage()).rejects.toThrow(/lacks/);
    expect(calls).toEqual([]);
  });

  it("refuses a context whose release ignore file is missing", () => {
    const fs = {
      exists: (p: string) => p === "/ctx/docker/Dockerfile",
      read: () => undefined,
      mode: () => undefined,
    };
    expect(imageBuildProblem("/ctx", fs)).toMatch(/Dockerfile\.dockerignore/);
  });
});

describe("assembleReleaseContext — the same context the release ignore file gives BuildKit", () => {
  const made: string[] = [];
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });

  // The legacy builder gets no ignore file, so the assembly IS the filter: a
  // nested path the release ignore file excludes (an agent instruction file,
  // a package's stale build output, its packed assets) must not ride in.
  // MUTATION: filter only node_modules/.git — red (scripts/CLAUDE.md and
  // packages/pi-plugin/dist are staged).
  it("admits the ignore file's paths and applies its exclusions below them", () => {
    const ctx = mkdtempSync(join(tmpdir(), "qcr-ctx-src-"));
    made.push(ctx);
    const put = (rel: string, text = "x\n"): void => {
      mkdirSync(dirname(join(ctx, rel)), { recursive: true });
      writeFileSync(join(ctx, rel), text);
    };
    put("docker/Dockerfile", "FROM scratch\n");
    put(
      "docker/Dockerfile.dockerignore",
      readFileSync(resolve(root, "docker/Dockerfile.dockerignore"), "utf8"),
    );
    put("docker/entrypoint.sh");
    put("docker/scan/Dockerfile"); // under docker/, never admitted
    put("scripts/verify-dist.mjs");
    put("scripts/CLAUDE.md");
    put("src/cli.ts");
    put("src/tui/CLAUDE.md");
    put("packages/pi-plugin/package.json");
    put("packages/pi-plugin/src/gate.ts");
    put("packages/pi-plugin/dist/gate.js");
    put("packages/pi-plugin/assets/seed.md");
    put("packages/pi-plugin/skills/x/SKILL.md");
    put("packages/pi-plugin/node_modules/dep/index.js");
    put("README.md");
    const out = assembleReleaseContext(ctx);
    made.push(out);
    const staged = (rel: string): boolean => existsSync(join(out, rel));
    for (const rel of [
      "docker/Dockerfile",
      "docker/Dockerfile.dockerignore",
      "docker/entrypoint.sh",
      "scripts/verify-dist.mjs",
      "src/cli.ts",
      "packages/pi-plugin/package.json",
      "packages/pi-plugin/src/gate.ts",
    ])
      expect(staged(rel), rel).toBe(true);
    for (const rel of [
      "docker/scan/Dockerfile",
      "scripts/CLAUDE.md",
      "src/tui/CLAUDE.md",
      "packages/pi-plugin/dist",
      "packages/pi-plugin/assets",
      "packages/pi-plugin/skills",
      "packages/pi-plugin/node_modules",
      "README.md",
    ])
      expect(staged(rel), rel).toBe(false);
  });
});

// A daemon run from a checkout keeps its state, the sessions' pi home (the
// reviewer's login), its wake drop-boxes and the rest under that checkout, and
// the companion's workspace is the checkout by default, read-write. Each of the
// daemon's dirs that is a directory there is covered by an empty tmpfs; the
// companion's own channels inside one are bound back over the cover.
describe("the daemon's dirs under the workspace", () => {
  const base = mkdtempSync(join(tmpdir(), "companion-covers-"));
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  /** The host's files, read-only, telling a directory from a link. */
  const FS: CompanionFs = { ...READ_ONLY_FS, isDir: realCompanionFs.isDir! };

  /** A checkout a daemon ran from: `dirs` made, `wt` a link (a dev's big disk). */
  function checkout(name: string, dirs: string[]): string {
    const ws = join(base, name);
    for (const d of dirs) mkdirSync(join(ws, d), { recursive: true });
    mkdirSync(join(base, `${name}-elsewhere`), { recursive: true });
    symlinkSync(join(base, `${name}-elsewhere`), join(ws, "wt"));
    return ws;
  }

  function over(
    ws: string,
    answers: Parameters<typeof fakeDocker>[0] = [],
    ensureDirs: (paths: string[]) => void = noDirs,
  ) {
    const { runner, calls } = fakeDocker(answers);
    const lc = new CompanionLifecycle({ ...CFG, repo_dir: ws }, runner, HOST_ENV, ensureDirs, FS);
    lc.daemonCloneDir = "widget-app";
    return { lc, calls };
  }

  const tmpfsOf = (argv: string[]): string[] => argv.filter((_, i) => argv[i - 1] === "--mount");
  const volumesOf = (argv: string[]): string[] => argv.filter((_, i) => argv[i - 1] === "--volume");

  // MUTATION: render a cover as `--volume :<dest>` in runArgv (drop the tmpfs
  // branch) — docker would read an empty source as a volume name, and this fails.
  it("covers each one that is a directory with an empty tmpfs, and binds the companion's channels back", () => {
    const ws = checkout("ws1", ["state", "pihome", "inject/pr-7", "verdict", "widget-app/.git"]);
    const argv = over(ws).lc.runArgv();
    // in the daemon's own order (daemonDirNames); docker makes a
    // tmpfs root's, 0755: only root can write it
    expect(tmpfsOf(argv)).toEqual(
      ["state", "verdict", "pihome", "inject", "widget-app"].map(
        (n) => `type=tmpfs,dst=${CONTAINER.workspace}/${n}`,
      ),
    );
    // its inject dir (the TUI's day-open and inbox items) and the rubric
    // proposal store (its `land` skill writes, the TUI's feedback tab reads)
    expect(volumesOf(argv)).toEqual(
      expect.arrayContaining([
        `${ws}/inject/${CFG.session}:${CONTAINER.workspace}/inject/${CFG.session}:rw`,
        `${ws}/state/rubric:${CONTAINER.workspace}/state/rubric:rw`,
      ]),
    );
    // the checkout itself is still the workspace, read-write
    expect(volumesOf(argv)).toContain(`${ws}:${CONTAINER.workspace}:rw`);
  });

  // Docker makes a missing mount point on the host, root-owned (verified), and
  // a package install's `<root>/<name>` must stay a link: placeDaemonState
  // refuses a directory there. A tmpfs over a link lands on the link's target
  // inside the container and leaves the link in view (verified), so a link is
  // no cover either.
  it("covers nothing that is absent or a link, and binds back no channel of an uncovered dir", () => {
    const ws = checkout("ws2", ["pihome"]);
    const argv = over(ws).lc.runArgv();
    expect(tmpfsOf(argv)).toEqual([`type=tmpfs,dst=${CONTAINER.workspace}/pihome`]);
    expect(volumesOf(argv).filter((v) => v.includes(`${CONTAINER.workspace}/`))).toEqual([]);
    // a workspace no daemon ran in (the default lifecycle's) gets no cover at all
    expect(tmpfsOf(lifecycle([]).lc.runArgv())).toEqual([]);
  });

  it("makes the channels it binds back as the user before a cold run, never leaving them to docker", async () => {
    const ws = checkout("ws3", ["state", "inject"]);
    const made: string[] = [];
    const { lc, calls } = over(ws, [inspect("absent"), okFor("image"), okFor("run")], (p) =>
      made.push(...p),
    );
    expect(await lc.ensureUp()).toBe("created");
    const run = calls.find((c) => c[0] === "run")!;
    expect(made).toEqual(
      expect.arrayContaining([`${ws}/inject/${CFG.session}`, `${ws}/state/rubric`]),
    );
    expect(volumesOf(run)).toContain(`${ws}/state/rubric:${CONTAINER.workspace}/state/rubric:rw`);
  });

  // Bind mounts freeze at creation: a daemon dir made after the container was is
  // in view until a recreate, so it counts as drift and the next start recreates.
  it("treats a daemon dir that appeared after the container was made as mount drift", () => {
    const ws = checkout("ws4", ["state"]);
    const { lc } = over(ws);
    const created = new Map(lc.expectedMounts());
    expect(lc.mountDrift(created)).toEqual([]);
    mkdirSync(join(ws, "pihome"));
    expect(lc.mountDrift(created)).toEqual([`missing ${CONTAINER.workspace}/pihome`]);
  });
});
