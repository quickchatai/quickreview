// The scan sandbox (src/scanbox.ts): `qcr scan start` with `[scan] sandbox =
// "docker"` runs its driver in a throwaway container from the companion image.
// Docker is a port here — every call is recorded and answered from a script —
// so these tests pin the exact argv (the mount list above all), the env, every
// refusal, the started handshake over the state home, and the build stamp;
// `qcr scan login` / `doctor`, the image's build, its ignore list and its
// one-shot entrypoint mode are pinned beside them.
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COMPANION_DEFAULTS,
  loadConfig,
  parseConfig,
  SCAN_IMAGE_DEFAULT,
  resolveCompanionPaths,
  type ScanSandboxConfig,
} from "../src/config.js";
import { appStamp, BAKED_PATHS } from "../src/appstamp.js";
import {
  agentModelFlags,
  parseAgentFile,
  piCaseRunner,
  type SpawnFn,
} from "../src/setup/caserunner.js";
import {
  DRIVER_LOG_ENV,
  IN_SANDBOX_ENV,
  LOGIN_SCRIPT_TIMEOUT_MS,
  SCANBOX,
  SCANBOX_SCRATCH,
  askOnLogin,
  loginScriptArgv,
  STAMP_LABEL,
  STARTED_FILE_ENV,
  dockerDetach,
  buildScanImage,
  effectiveSandbox,
  hostPiProbe,
  hostProbeCommand,
  loginProblem,
  renderDoctor,
  scanDoctor,
  SCAN_AUTH_COPY_SCRIPT,
  LOGIN_SUMMARY_SCRIPT,
  loginInPi,
  scanLoginRoute,
  scanMounts,
  scanConfigSource,
  scanRunArgv,
  writeStartedFile,
  type DoctorRoute,
  type ScanBoxPlan,
} from "../src/scanbox.js";
import {
  PI_REFRESH_MARGIN_MS,
  SCAN_AUTH_PROVIDERS_ENV,
  SCAN_AUTH_SRC_ENV,
  SCAN_CASE_AUTH_BUDGET_MS,
  SCAN_COMPANION_LOGIN_ENV,
  scanProviders,
} from "@quickchatai/pi-quickreview/src/engine/auth.js";
import { HOST_CHECKOUT_ENV, scanOwnConfig } from "../src/scanenv.js";
import {
  SCAN_ROUTE_SCRIPT,
  checkoutOf,
  doctorRouteOf,
  foregroundMismatch,
  mountedCheckout,
  scanEnv,
  scanTranscriptsDir,
} from "../src/scancli.js";
import { repoScanHome, stateHome } from "../src/install.js";
import { CATALOG_FILES } from "@quickchatai/pi-quickreview/src/reviewhost.js";
import { piCliPath } from "../src/picli.js";
import {
  CompanionLifecycle,
  imageBuildProblem,
  IN_COMPANION_ENV,
  MEMORY,
  PUBLIC_DNS,
  type DockerResult,
  type DockerRunner,
} from "../src/tui/companion.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixtureToml = readFileSync(resolve(root, "tests/fixtures/config.toml"), "utf8");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qcr-scanbox-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const OK: DockerResult = { ok: true, stdout: "", stderr: "", code: 0 };
const fail = (stderr: string): DockerResult => ({ ok: false, stdout: "", stderr, code: 1 });

/** Records every docker call; answers from the first matching rule, else a
 * failure naming the call. */
function fakeDocker(rules: Array<(argv: string[]) => DockerResult | undefined>): {
  docker: DockerRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  return {
    calls,
    docker: async (argv) => {
      calls.push(argv);
      for (const r of rules) {
        const a = r(argv);
        if (a) return a;
      }
      return fail(`unscripted: docker ${argv.join(" ")}`);
    },
  };
}

const SANDBOX: ScanSandboxConfig = {
  sandbox: "docker",
  sandbox_set: false,
  pihome_volume: "companion-pihome",
  image: "qcr-companion",
};

describe("[scan] sandbox, pihome_volume and image", () => {
  it("default to the docker sandbox, the companion's pi home volume and the scan image", () => {
    const cfg = parseConfig(fixtureToml);
    expect(cfg.scan_sandbox).toEqual({
      sandbox: "docker",
      sandbox_set: false,
      pihome_volume: cfg.companion.pihome_volume,
      image: SCAN_IMAGE_DEFAULT,
    });
    // Not the companion's image: that is the release image in companion mode
    //, which the sandbox's one-shot entrypoint does not serve.
    expect(SCAN_IMAGE_DEFAULT).not.toBe(cfg.companion.image);
    expect(cfg.scan_sandbox.pihome_volume).toBe("companion-pihome");
  });

  it("follow the install's companion pi home when [companion] pihome_volume is renamed and [scan]'s is not", () => {
    const toml = fixtureToml.replace(
      "[companion]",
      '[companion]\npihome_volume = "companion-pihome-selfscan"',
    );
    expect(parseConfig(toml).scan_sandbox.pihome_volume).toBe("companion-pihome-selfscan");
  });

  it("keep the scan image when [companion] image is renamed", () => {
    const toml = fixtureToml.replace("[companion]", '[companion]\nimage = "my-companion"');
    expect(parseConfig(toml).scan_sandbox.image).toBe(SCAN_IMAGE_DEFAULT);
  });

  it("are read from [scan], beside its other keys, and kept out of the scan settings", () => {
    const cfg = parseConfig(
      `${fixtureToml}\n[scan]\nsandbox = "host"\npihome_volume = "v2"\nimage = "img:1"\ndepth = "deep"\n`,
    );
    expect(cfg.scan_sandbox).toEqual({
      sandbox: "host",
      sandbox_set: true,
      pihome_volume: "v2",
      image: "img:1",
    });
    expect(cfg.scan.depth).toBe("deep");
    expect(cfg.scan).not.toHaveProperty("sandbox");
    expect(cfg.scan).not.toHaveProperty("pihome_volume");
    expect(cfg.scan).not.toHaveProperty("image");
  });

  it("refuse a sandbox that is neither docker nor host, and an empty name", () => {
    expect(() => parseConfig(`${fixtureToml}\n[scan]\nsandbox = "vm"\n`)).toThrow(
      /\[scan\] sandbox must be "docker" or "host"/,
    );
    expect(() => parseConfig(`${fixtureToml}\n[scan]\npihome_volume = ""\n`)).toThrow(
      /\[scan\] pihome_volume must be a non-empty name/,
    );
    expect(() => parseConfig(`${fixtureToml}\n[scan]\nimage = 3\n`)).toThrow(
      /\[scan\] image must be a non-empty name/,
    );
  });

  it("are documented in config.example.toml's [scan]", () => {
    const example = readFileSync(resolve(root, "config.example.toml"), "utf8");
    const scan = example.slice(example.indexOf("\n[scan]\n"));
    const table = scan.slice(0, scan.indexOf("\n[", 2));
    expect(table).toMatch(/^sandbox = "docker"/m);
    expect(table).toMatch(/^#\s*pihome_volume = /m);
    expect(table).not.toContain("scan-pihome");
    expect(table).toMatch(/^#\s*image = /m);
    // And the example still parses with them.
    expect(parseConfig(example).scan_sandbox.sandbox).toBe("docker");
  });
});

describe("the build stamp", () => {
  function app(): string {
    const a = join(dir, "app");
    for (const [p, t] of Object.entries({
      "package.json": "{}",
      "dist/src/cli.js": "x",
      "agents/pass-a.md": "a",
      "prompts/p.md": "p",
      "node_modules/x/index.js": "ignored",
      "state/run.json": "ignored",
    })) {
      mkdirSync(dirname(join(a, p)), { recursive: true });
      writeFileSync(join(a, p), t);
    }
    return a;
  }

  it("is the same for the same baked files, and moves when one of them does", () => {
    const a = app();
    const s1 = appStamp(a);
    expect(s1).toMatch(/^[0-9a-f]{16}$/);
    expect(appStamp(a)).toBe(s1);
    writeFileSync(join(a, "node_modules/x/index.js"), "changed");
    writeFileSync(join(a, "state/run.json"), "changed");
    expect(appStamp(a)).toBe(s1);
    writeFileSync(join(a, "dist/src/cli.js"), "y");
    expect(appStamp(a)).not.toBe(s1);
  });

  it("covers what the image copies, and the image's ignore list admits exactly that", () => {
    expect([...BAKED_PATHS]).toEqual(
      expect.arrayContaining(["package.json", "package-lock.json", "dist", "agents", "prompts"]),
    );
    const ignore = readFileSync(resolve(root, ".dockerignore"), "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "" && !l.startsWith("#"));
    expect(ignore[0]).toBe("*");
    expect(ignore.filter((l) => l.startsWith("!")).sort()).toEqual(
      BAKED_PATHS.map((p) => `!${p}`).sort(),
    );
    // What the stamp never descends, the image never copies.
    expect(ignore.slice(-2)).toEqual(["**/node_modules", "**/.git"]);
    const dockerfile = readFileSync(resolve(root, "docker/companion/Dockerfile"), "utf8");
    for (const p of BAKED_PATHS.filter((x) => x !== "docker/companion"))
      expect(dockerfile, p).toMatch(new RegExp(`^COPY [^\\n]*\\b${p}\\b`, "m"));
    expect(dockerfile).toContain(`LABEL ${STAMP_LABEL}="\${BUILD_SHA}"`);
    expect(dockerfile).toContain(`WORKDIR /workspace`);
    expect(dockerfile).toMatch(/npm ci --omit=dev/);
  });

  // pi's grep and find run ripgrep and fd from the PATH, and otherwise
  // download them into the pi home, which in a scan is a tmpfs they cannot
  // run from.
  // MUTATION: drop `ripgrep` or `fd-find` from the image's apt line — this fails.
  it("carries ripgrep and fd from the distro, so pi's grep and find never fetch helpers", () => {
    const dockerfile = readFileSync(resolve(root, "docker/companion/Dockerfile"), "utf8");
    const packages = dockerfile
      .replace(/\\\n/g, " ")
      .split("\n")
      .filter((l) => /^RUN apt-get update && apt-get install /.test(l))
      .join(" ")
      .split(/\s+/);
    expect(packages).toContain("ripgrep");
    expect(packages).toContain("fd-find");
  });
});

describe("the companion image build", () => {
  const cfg = resolveCompanionPaths({ ...COMPANION_DEFAULTS, repo_dir: "/host/rs" }, "/host/rs");

  // The companion is the release image: the scan sandbox's image is a
  // separate build (`qcr scan rebuild`, below), so a companion rebuild can
  // never replace the image the sandbox's one-shot entrypoint needs.
  it("builds from the app root with the release Dockerfile, stamped, with no uid baked in", async () => {
    expect(cfg.build_context).toBe("/host/rs");
    const { docker, calls } = fakeDocker([(a) => (a[0] === "build" ? OK : undefined)]);
    const lc = new CompanionLifecycle(
      cfg,
      docker,
      { HOME: "/host/home" },
      () => {},
      {
        exists: () => true,
        read: (p) =>
          p === "/host/rs/docker/Dockerfile.dockerignore"
            ? readFileSync(resolve(root, "docker/Dockerfile.dockerignore"), "utf8")
            : undefined,
        mode: () => undefined,
      },
      () => "0123456789abcdef",
      "docker",
      // The assembled release context is the checkout itself here, so the
      // argv names the app root (the copy is tui-companion.test.ts's case).
      (ctx) => ctx,
    );
    await lc.buildImage();
    expect(calls).toEqual([
      [
        "build",
        "-t",
        COMPANION_DEFAULTS.image,
        "-f",
        "/host/rs/docker/Dockerfile",
        "--build-arg",
        "BUILD_SHA=0123456789abcdef",
        "/host/rs",
      ],
    ]);
  });

  it("refuses to build when the release Dockerfile is not under the build context", async () => {
    const { docker, calls } = fakeDocker([]);
    const lc = new CompanionLifecycle(
      cfg,
      docker,
      { HOME: "/host/home" },
      () => {},
      { exists: () => false, read: () => undefined, mode: () => undefined },
      () => "s",
    );
    expect(() => lc.checkBuildable()).toThrow(/release Dockerfile.*docker\/Dockerfile/);
    await expect(lc.buildImage()).rejects.toThrow(/release Dockerfile/);
    expect(calls).toEqual([]);
  });

  it("needs no host build: the release image compiles the app itself", () => {
    // A checkout's context, nothing built: no dist/, no node_modules.
    const ignore = readFileSync(resolve(root, "docker/Dockerfile.dockerignore"), "utf8");
    expect(
      imageBuildProblem("/ctx", {
        exists: (p) => p.startsWith("/ctx/") && !/\/(dist|node_modules)(\/|$)/.test(p),
        read: (p) => (p === "/ctx/docker/Dockerfile.dockerignore" ? ignore : undefined),
      }),
    ).toBeNull();
  });
});

describe("the one-shot entrypoint mode", () => {
  const entrypoint = readFileSync(resolve(root, "docker/companion/entrypoint.sh"), "utf8");

  it("with a command: merges pi's settings, then execs it — no tmux, no sleep", () => {
    expect(entrypoint).toMatch(/if \[ "\$#" -gt 0 \]; then\s*\n\s*ENTRY_MODE=oneshot/);
    const exec = entrypoint.indexOf('exec "$@"');
    expect(exec).toBeGreaterThan(
      entrypoint.indexOf("PI_EXT_MERGE\n", entrypoint.indexOf("node <<")),
    );
    expect(exec).toBeLessThan(entrypoint.indexOf("tmux start-server"));
    expect(entrypoint).toContain(`"\${${DRIVER_LOG_ENV}:-}"`);
  });

  it("the pi-home durability guard is the companion's: a scan's tmpfs pi home is meant to vanish", () => {
    const guard = entrypoint.indexOf("if ! awk");
    const opener = entrypoint.lastIndexOf('if [ "$ENTRY_MODE" = companion ]; then', guard);
    expect(opener).toBeGreaterThan(-1);
    expect(entrypoint.slice(opener, guard)).not.toMatch(/\nfi\n/);
  });

  it("the one-shot merge skips the /workspace skills, agents and trust", () => {
    const m = /node <<'PI_EXT_MERGE'\n([\s\S]*?)\nPI_EXT_MERGE\n/.exec(entrypoint)!;
    const home = join(dir, "home");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    execFileSync(process.execPath, ["-"], {
      input: m[1],
      env: { PATH: process.env.PATH ?? "", HOME: home, QCR_ENTRY_MODE: "oneshot" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const settings = JSON.parse(
      readFileSync(join(home, ".pi", "agent", "settings.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(settings["defaultProjectTrust"]).toBe("always");
    expect(settings["extensions"]).toContain("-builtin:mcp");
    expect(settings["skills"] ?? []).toEqual([]);
    expect(existsSync(join(home, ".pi", "agent", "agents"))).toBe(false);
    expect(existsSync(join(home, ".pi", "agent", "trust.json"))).toBe(false);
  });
});

// ---- the container --------------------------------------------------------------

const PLAN: ScanBoxPlan = {
  name: "qcr-scan-default-tok1",
  image: "qcr-companion",
  pihomeVolume: "companion-pihome",
  reviewedRepo: "/host/app",
  gitDirs: [],
  stateHome: "/host/state",
  configMirror: "/host/opstate/scan-config",
  profiles: "/host/config/profiles",
  install: "default",
  token: "tok1",
  keysFile: "/host/opstate/scan-memory-keys.env",
  memory: {
    network: MEMORY.network,
    endpoint: "http://198.51.100.1:1933",
    keysFile: "/host/keys.env",
    notes: [],
  },
};

describe("the scan container's argv", () => {
  it("mounts the reviewed repo read-only, the state home, the companion's login read-only and the config — nothing else", () => {
    expect(scanMounts(PLAN)).toEqual([
      { dest: "/reviewed-repo", source: "/host/app", mode: "ro" },
      { dest: "/qcr-state", source: "/host/state", mode: "rw" },
      // The companion's commands/ (forwarded at its tier, rule 8) is covered:
      // a scan's models can never drop a command there.
      { dest: "/qcr-state/commands", source: "", tmpfs: true },
      { dest: "/pi-agent-src", source: "companion-pihome", subpath: "agent", mode: "ro" },
      { dest: "/pi-agent-src/sessions", source: "", tmpfs: true },
      { dest: "/home/companion/.pi", source: "", tmpfs: true, tmpfsMode: "1777" },
      { dest: "/qcr-config/live", source: "/host/opstate/scan-config", mode: "ro" },
      { dest: "/qcr-config/profiles", source: "/host/config/profiles", mode: "ro" },
    ]);
    // The companion's pi home is mounted read-only at the source path, and
    // never at the pi home: no mount of it can be written.
    const vols = scanMounts(PLAN).filter((m) => m.source === "companion-pihome");
    expect(vols).toEqual([expect.objectContaining({ dest: "/pi-agent-src", mode: "ro" })]);
    const dests = scanMounts(PLAN).map((m) => m.dest);
    for (const never of ["/workspace", "/tracker", "/github-read", "/evidence", "/feed", "/alerts"])
      expect(dests).not.toContain(never);
  });

  it("a worktree's git dir is mounted read-only where it sits, so git resolves it", () => {
    const m = scanMounts({ ...PLAN, gitDirs: ["/host/main/.git"] });
    expect(m[1]).toEqual({ dest: "/host/main/.git", source: "/host/main/.git", mode: "ro" });
    expect(m).toHaveLength(9);
  });

  it("runs the foreground driver in a removed-at-exit container, on the memory network", () => {
    const argv = scanRunArgv(PLAN, ["start", "--key", "K", "--sha", "abc"]);
    expect(argv).toEqual([
      "run",
      "--rm",
      "--detach",
      "--init",
      "--name",
      "qcr-scan-default-tok1",
      "--label",
      "qcr.scan=default",
      "--network",
      MEMORY.network,
      ...PUBLIC_DNS.flatMap((d) => ["--dns", d]),
      "--mount",
      "type=bind,src=/host/app,dst=/reviewed-repo,readonly",
      "--mount",
      "type=bind,src=/host/state,dst=/qcr-state",
      "--mount",
      "type=tmpfs,dst=/qcr-state/commands",
      "--mount",
      "type=volume,src=companion-pihome,dst=/pi-agent-src,volume-subpath=agent,readonly",
      "--mount",
      "type=tmpfs,dst=/pi-agent-src/sessions",
      "--mount",
      "type=tmpfs,dst=/home/companion/.pi,tmpfs-mode=1777",
      "--mount",
      "type=bind,src=/host/opstate/scan-config,dst=/qcr-config/live,readonly",
      "--mount",
      "type=bind,src=/host/config/profiles,dst=/qcr-config/profiles,readonly",
      "--env",
      "QCR_ROOT=/opt/qcr",
      "--env",
      "QCR_CONFIG=/qcr-config/live/config.toml",
      "--env",
      "QCR_CONFIG_HOME=/qcr-config",
      "--env",
      "QCR_STATE_HOME=/qcr-state",
      "--env",
      "QCR_REVIEWED_REPO=/reviewed-repo",
      "--env",
      "QCR_INSTALL=default",
      "--env",
      `${IN_SANDBOX_ENV}=1`,
      "--env",
      `${STARTED_FILE_ENV}=/qcr-state/scan/started/tok1.json`,
      "--env",
      `${DRIVER_LOG_ENV}=/qcr-state/scan/driver.log`,
      "--env",
      `${SCAN_AUTH_SRC_ENV}=/pi-agent-src`,
      "--env",
      "PI_CODING_AGENT_DIR=/home/companion/.pi/agent",
      // the login is the companion's: its refusals name `qcr scan login`
      "--env",
      `${SCAN_COMPANION_LOGIN_ENV}=1`,
      "--env",
      "OPENVIKING_URL=http://198.51.100.1:1933",
      "--env",
      "OPENVIKING_BASE_URL=http://198.51.100.1:1933",
      "--env",
      `OPENVIKING_USER=${MEMORY.user}`,
      "--env",
      `OPENVIKING_PEER_ID=${MEMORY.peerId}`,
      "--env",
      "QCR_MEMORY_ENDPOINT=http://198.51.100.1:1933",
      "--env",
      "QCR_MEMORY_ALERTS_DIR=/alerts",
      // The reviewer key alone, never the companion's whole key file.
      "--env-file",
      "/host/opstate/scan-memory-keys.env",
      "qcr-companion",
      "node",
      SCANBOX.cli,
      "scan",
      "start",
      "--key",
      "K",
      "--sha",
      "abc",
      "--foreground",
      "--json",
    ]);
    // No GitHub token, no ssh, no tracker reach the container.
    const flat = argv.join(" ");
    expect(flat).not.toMatch(/GITHUB|\.ssh|SSH_AUTH_SOCK|QCR_TRACKER_DIR|\/workspace/);
    expect(argv).not.toContain("/host/keys.env");
    expect(argv).not.toContain("--volume");
  });

  it("memory-less wiring: no network, no memory env — the scan still runs", () => {
    const argv = scanRunArgv(
      { ...PLAN, keysFile: undefined, memory: { network: "", endpoint: "", notes: [] } },
      ["start", "--key", "K"],
    );
    expect(argv).not.toContain("--network");
    expect(argv.join(" ")).not.toMatch(/OPENVIKING|--env-file/);
  });

  // The shipped companion pins no model.
  const companionOf = {
    container_name: "qcr-companion",
    pihome_volume: "companion-pihome",
    model: "",
  };
  const LOGIN = loginInPi();
  const companionDocker =
    (state: string | null): DockerRunner =>
    async (a) =>
      a[0] === "inspect"
        ? state === null
          ? fail("Error: No such object: qcr-companion")
          : { ...OK, stdout: `${state}\n` }
        : fail("unscripted");

  it("`qcr scan login` opens pi with /login already typed and sent: every login pi offers", () => {
    const [sh, c, script] = loginInPi();
    expect([sh, c]).toEqual(["sh", "-c"]);
    expect(script).toMatch(/tmux new-session -d -s "\$s" pi/);
    // Keys go in while pi's input box (between its two editor borders) is
    // empty or still holds them, never on a menu, whatever its title; what a
    // key does on each screen is tests/pilogin.test.ts.
    expect(script).toContain("/──────────/");
    expect(script).not.toContain("Select");
    expect(script).toMatch(/tmux send-keys -t "\$s" -l '\/login'/);
    expect(script).not.toContain("/ commands");
    expect(script).toContain('tmux attach -t "$s" || { tmux kill-session -t "$s"');
  });

  it("`qcr scan login --provider P` types /login P; a provider that is not a plain name is refused", () => {
    expect(loginInPi("anthropic")[2]).toMatch(/send-keys -t "\$s" -l '\/login anthropic'/);
    expect(() => loginInPi("x'; rm -rf /")).toThrow(/provider/);
  });

  // The running companion is the release image, which carries no pi on the
  // PATH (docker/Dockerfile asserts that): the login runs the image's one pi.
  // MUTATION: build the exec route's script with `loginInPi(provider)` — this fails.
  it("`qcr scan login` with the companion running: the release image's own pi inside the companion", async () => {
    const r = await scanLoginRoute(companionDocker("true"), SANDBOX, companionOf);
    expect(r.route).toBe("exec");
    expect(r.argv).toEqual([
      "exec",
      "-it",
      "qcr-companion",
      ...loginInPi(undefined, "/opt/qcr/node_modules/.bin/pi"),
    ]);
    expect(r.argv.at(-1)).toMatch(
      /tmux new-session -d -s "\$s" \/opt\/qcr\/node_modules\/\.bin\/pi /,
    );
    expect(r.say).toMatch(/running/);
    expect(r.say).toMatch(/qcr-companion/);
  });

  it("`qcr scan login` with the companion stopped or absent: pi in a throwaway container over its pi home, read-write", async () => {
    for (const state of ["false", null]) {
      const r = await scanLoginRoute(companionDocker(state), SANDBOX, companionOf);
      expect(r.route).toBe("run");
      expect(r.argv).toEqual([
        "run",
        "--rm",
        "-it",
        ...PUBLIC_DNS.flatMap((d) => ["--dns", d]),
        "--mount",
        "type=volume,src=companion-pihome,dst=/home/companion/.pi",
        "qcr-companion",
        ...LOGIN,
      ]);
      expect(r.say).toMatch(/not running/);
      expect(r.say).toMatch(/companion-pihome/);
    }
  });

  // A scan case in the sandbox is a child pi (src/setup/caserunner.ts): what
  // its agent file says of a model becomes that child's flags.
  // MUTATION: push `--model agent.model` whenever the field is set — an agent
  // whose model line names only a level starts the child on a model called
  // ":low" and this fails.
  it("a case's child pi is told a model only when its agent file pins one, else only the level", () => {
    const file = (front: string): string =>
      `---\nname: pass-x\ndescription: x\n${front}tools: read\n---\nYou are pass-x.\n`;
    const flags = (front: string): string[] => {
      const text = file(front);
      return agentModelFlags(parseAgentFile(text)!, text);
    };
    expect(flags("model: made-up/large-3:low\n")).toEqual(["--model", "made-up/large-3:low"]);
    expect(flags("model: made-up/large-3\nthinking: high\n")).toEqual([
      "--model",
      "made-up/large-3",
    ]);
    // An unpinned tier's built agent: no `model:` line, its level in `thinking:`.
    expect(flags("thinking: high\n")).toEqual(["--thinking", "high"]);
    expect(flags('thinking: "medium"\n')).toEqual(["--thinking", "medium"]);
    // A model line that names only a level (an agent built before the line was dropped).
    expect(flags("model: :low\n")).toEqual(["--thinking", "low"]);
    // Neither, or a level pi does not know: the child runs on its own defaults.
    expect(flags("")).toEqual([]);
    expect(flags("thinking: loud\n")).toEqual([]);
    // A `thinking:` in the body is prose, not the field.
    expect(agentModelFlags({ model: null }, `${file("")}thinking: high\n`)).toEqual([]);
  });

  // A child pi has no host to resolve the run's route: it is handed the
  // literal spec, the route's at the file's level.
  // MUTATION: ignore `route` in agentModelFlags — an unpinned file's child is
  // told only a level and runs on pi's own choice; this fails.
  // MUTATION: let the route replace a file's own model — the pinned case fails.
  it("with the run's route, a file that pins no model runs on it at the file's level", () => {
    const route = { spec: "made-up/route-9" };
    const file = (name: string, front: string): string =>
      `---\nname: ${name}\ndescription: x\n${front}tools: read\n---\nbody\n`;
    const flags = (name: string, front: string): string[] => {
      const text = file(name, front);
      return agentModelFlags(parseAgentFile(text)!, text, route);
    };
    expect(flags("pass-x--deep", "thinking: low\n")).toEqual(["--model", "made-up/route-9:low"]);
    expect(flags("pass-x--deep", "model: :medium\n")).toEqual([
      "--model",
      "made-up/route-9:medium",
    ]);
    // No level in the file: the level of the tier its name ends in, in
    // either spelling of the tier.
    expect(flags("pass-x--deep", "")).toEqual(["--model", "made-up/route-9:high"]);
    expect(flags("pass-x--sol-high", "")).toEqual(["--model", "made-up/route-9:high"]);
    expect(flags("pass-x--standard", "thinking: loud\n")).toEqual([
      "--model",
      "made-up/route-9:medium",
    ]);
    // No tier either: the route's model, at pi's own level.
    expect(flags("pass-survey", "")).toEqual(["--model", "made-up/route-9"]);
    // A file's own model stands.
    expect(flags("pass-x--deep", "model: made-up/large-3:low\n")).toEqual([
      "--model",
      "made-up/large-3:low",
    ]);
  });

  // MUTATION: drop `opts.route?.()` from piCaseRunner's argv — the child is
  // started with `--thinking` alone, and this fails.
  it("the child case runner hands each case the run's route, asked per case", async () => {
    const agentsDir = join(dir, "agents");
    mkdirSync(agentsDir);
    writeFileSync(
      join(agentsDir, "pass-x--deep.md"),
      "---\nname: pass-x--deep\ndescription: x\nthinking: high\ntools: read\n---\nbody\n",
    );
    const started: string[][] = [];
    const spawn: SpawnFn = (_command, args) => {
      started.push(args);
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        kill: () => boolean;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      setImmediate(() => child.emit("close", 0));
      return child as unknown as ReturnType<SpawnFn>;
    };
    let route: { spec: string } | undefined = { spec: "made-up/route-9" };
    const runner = piCaseRunner({
      agentsDir,
      cwd: dir,
      spawn,
      invocation: { command: "pi", prefix: [] },
      route: () => route,
    });
    const spec = { id: "c1", unit: "u", agent: "pass-x--deep", files: [], prompt: "p" };
    await runner.run(spec, new AbortController().signal);
    route = undefined;
    await runner.run(spec, new AbortController().signal);
    const model = (args: string[]): string[] => {
      const at = args.findIndex((a) => a === "--model" || a === "--thinking");
      return args.slice(at, at + 2);
    };
    expect(started.map(model)).toEqual([
      ["--model", "made-up/route-9:high"],
      ["--thinking", "high"],
    ]);
  });

  // MUTATION: pass QCR_PI_DEFAULT_MODEL whatever `[companion] model` holds —
  // the shipped companion's login container gets an empty default (the case
  // above) and this fails with it.
  it("`qcr scan login` hands the throwaway container a default model only when [companion] model pins one", async () => {
    const pinned = await scanLoginRoute(companionDocker("false"), SANDBOX, {
      ...companionOf,
      model: "made-up/large-3:medium",
    });
    const at = pinned.argv.indexOf("--env");
    expect(pinned.argv.slice(at, at + 2)).toEqual([
      "--env",
      "QCR_PI_DEFAULT_MODEL=made-up/large-3:medium",
    ]);
    expect(at).toBeLessThan(pinned.argv.indexOf("qcr-companion"));
    // A level alone names no model: nothing is handed over.
    const level = await scanLoginRoute(companionDocker("false"), SANDBOX, {
      ...companionOf,
      model: ":medium",
    });
    expect(level.argv.join(" ")).not.toContain("QCR_PI_DEFAULT_MODEL");
  });

  it("`qcr scan login` over an overridden [scan] pihome_volume never execs into the companion", async () => {
    const r = await scanLoginRoute(
      companionDocker("true"),
      { ...SANDBOX, pihome_volume: "other-pihome" },
      companionOf,
      "anthropic",
    );
    expect(r.route).toBe("run");
    expect(r.argv).toContain("type=volume,src=other-pihome,dst=/home/companion/.pi");
    expect(r.argv.slice(-3)).toEqual(loginInPi("anthropic"));
  });
});

// ---- asking the image ------------------------------------------------------------

describe("asking the scan image over the companion's login", () => {
  const stamped = (stamp: string) => (a: string[]) =>
    a[0] === "image" && a[1] === "inspect" ? { ...OK, stdout: `${stamp}\n` } : undefined;
  const volume = (a: string[]): DockerResult | undefined =>
    a[0] === "volume" && a[1] === "inspect" ? OK : undefined;
  const ask = (docker: DockerRunner, stamp = "s1") =>
    askOnLogin(docker, {
      sandbox: SANDBOX,
      stamp: () => stamp,
      script: "SCRIPT",
      args: ["one", "", "three"],
    });

  // MUTATION: mount the pi home volume writable in loginScriptArgv, or drop
  // `--network none` — this fails.
  it("runs one script over the login read-only, with the driver's login env, no network and nothing else", () => {
    const argv = loginScriptArgv("img", "vol", "SCRIPT", ["a", ""]);
    expect(argv.slice(0, 4)).toEqual(["run", "--rm", "--network", "none"]);
    const mounts = argv.filter((_, i) => argv[i - 1] === "--mount");
    expect(mounts).toEqual([
      "type=volume,src=vol,dst=/pi-agent-src,volume-subpath=agent,readonly",
      "type=tmpfs,dst=/pi-agent-src/sessions",
      "type=tmpfs,dst=/home/companion/.pi,tmpfs-mode=1777",
    ]);
    const envs = argv.filter((_, i) => argv[i - 1] === "--env");
    expect(envs).toEqual([
      `${SCAN_AUTH_SRC_ENV}=/pi-agent-src`,
      "PI_CODING_AGENT_DIR=/home/companion/.pi/agent",
      `${SCAN_COMPANION_LOGIN_ENV}=1`,
    ]);
    // The script's own arguments follow it, empty ones kept in place.
    expect(argv.slice(argv.indexOf("img"))).toEqual([
      "img",
      "node",
      "--input-type=module",
      "-e",
      "SCRIPT",
      "a",
      "",
    ]);
    // What a script may write is on the private tmpfs, never the login.
    expect(SCANBOX_SCRATCH.startsWith(`${SCANBOX.piHome}/`)).toBe(true);
  });

  it("answers with the JSON value on the script's last output line", async () => {
    const { docker, calls } = fakeDocker([
      stamped("s1"),
      volume,
      (a) =>
        a[0] === "run" ? { ...OK, stdout: 'a warning\n{"result":{"ok":true}}\n' } : undefined,
    ]);
    expect(await ask(docker)).toEqual({ ok: true, answer: { result: { ok: true } } });
    const run = calls.find((c) => c[0] === "run")!;
    expect(run.slice(-4)).toEqual(["SCRIPT", "one", "", "three"]);
    expect(LOGIN_SCRIPT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  // MUTATION: drop the volume check in askOnLogin — docker would make the
  // volume, empty, and the image would answer "never logged in"; this fails.
  it("is not asked over an image of other code, or a pi home volume that does not exist", async () => {
    const other = fakeDocker([stamped("s0"), volume]);
    const stale = await ask(other.docker);
    expect(stale).toMatchObject({ ok: false });
    expect(!stale.ok && stale.error).toMatch(/built from other code.*qcr scan rebuild/);
    expect(other.calls.some((c) => c[0] === "run")).toBe(false);
    const missing = fakeDocker([
      stamped("s1"),
      (a) => (a[0] === "volume" ? fail("Error: no such volume") : undefined),
    ]);
    const none = await ask(missing.docker);
    expect(!none.ok && none.error).toMatch(
      /volume companion-pihome does not exist.*qcr scan login/,
    );
    expect(missing.calls.some((c) => c[0] === "run")).toBe(false);
  });

  it("a run that fails, or prints no JSON, is an error and never an answer", async () => {
    const failed = fakeDocker([
      stamped("s1"),
      volume,
      (a) => (a[0] === "run" ? fail("boom") : undefined),
    ]);
    expect(await ask(failed.docker)).toEqual({ ok: false, error: "boom" });
    const noise = fakeDocker([
      stamped("s1"),
      volume,
      (a) => (a[0] === "run" ? { ...OK, stdout: "not json\n" } : undefined),
    ]);
    const r = await ask(noise.docker);
    expect(!r.ok && r.error).toMatch(/could not be read: not json/);
  });

  // The script the image runs for the scan's route, run by node itself, the
  // built module it imports stood in for by a stub that answers what it was
  // handed.
  // MUTATION: read the arguments from `process.argv.slice(2)` in
  // SCAN_ROUTE_SCRIPT — the scratch dir is read as the pin, and this fails.
  describe("the route script", () => {
    const target = `${SCANBOX.app}/dist/src/engine/caserunner-sdk.js`;
    function run(stub: string, args: string[]): unknown {
      const file = join(dir, "stub.mjs");
      writeFileSync(file, stub);
      expect(SCAN_ROUTE_SCRIPT).toContain(`import("${target}")`);
      const out = execFileSync(
        process.execPath,
        ["--input-type=module", "-e", SCAN_ROUTE_SCRIPT.replace(target, file), ...args],
        { encoding: "utf8", env: { PATH: process.env["PATH"], [SCAN_AUTH_SRC_ENV]: "/src" } },
      );
      return JSON.parse(out.trim().split("\n").pop()!);
    }
    const ECHO =
      "export async function scanRoute(o) { return { seen: { tmpDir: o.tmpDir, pin: o.pin ?? null, " +
      `configPath: o.configPath, src: o.env.${SCAN_AUTH_SRC_ENV} } }; }\n`;

    it("calls the driver's own resolver, which the built app exports", () => {
      const source = readFileSync(join(root, "src/engine/caserunner-sdk.ts"), "utf8");
      expect(source).toMatch(/^export async function scanRoute\(/m);
      expect(existsSync(join(root, "src/engine/caserunner-sdk.ts"))).toBe(true);
    });

    it("hands it the scratch dir, the pin with where it is from, the config path and the env", () => {
      expect(run(ECHO, ["/scratch", "some/model:high", "config", "/etc/config.toml"])).toEqual({
        seen: {
          tmpDir: "/scratch",
          pin: { text: "some/model:high", from: "config" },
          configPath: "/etc/config.toml",
          src: "/src",
        },
      });
      expect(run(ECHO, ["/scratch", "some/model", "flag", ""])).toEqual({
        seen: {
          tmpDir: "/scratch",
          pin: { text: "some/model", from: "flag" },
          configPath: null,
          src: "/src",
        },
      });
      // No pin: the two places are empty, and no pin is handed over.
      expect(run(ECHO, ["/scratch", "", "", ""])).toMatchObject({ seen: { pin: null } });
    });

    it("a login that cannot be read is an error line, never a stack and never a route", () => {
      expect(
        run(
          'export async function scanRoute() { throw new Error("auth.json cannot be read"); }\n',
          ["/scratch", "", "", ""],
        ),
      ).toEqual({ error: "auth.json cannot be read" });
    });
  });
});

// ---- the launch -----------------------------------------------------------------

/** The launch tests' clock: their sleep advances it, a rule may too. */
const clock = { t: 0 };

/** The driver's `docker run`, not the read of the companion's login. */
const isDriverRun = (c: string[]): boolean => c[0] === "run" && c.includes("--detach");
/** The read of the companion's login: a one-shot over its pi home, read-only. */
const isLoginRead = (c: string[]): boolean => c[0] === "run" && c.includes("--input-type=module");
const loginAnswer =
  (summary: unknown) =>
  (a: string[]): DockerResult | undefined =>
    isLoginRead(a) ? { ...OK, stdout: `${JSON.stringify(summary)}\n` } : undefined;
const GOOD_LOGIN = { "openai-codex": { type: "oauth", expires: 1e15 } };

describe("the sandboxed launch", () => {
  const RUN = { id: "scan-1", mode: "stage1", sha: "a".repeat(40), cases: [], cap_usd: 1 };

  function setup(
    rules: Array<(argv: string[]) => DockerResult | undefined>,
    over: Partial<Parameters<typeof dockerDetach>[0]> = {},
    login: unknown = GOOD_LOGIN,
  ) {
    const env = { HOME: dir } as NodeJS.ProcessEnv;
    const home = join(dir, ".local/state/qcr/default");
    const repo = join(dir, "app");
    mkdirSync(repo, { recursive: true });
    const config = join(dir, "config.toml");
    writeFileSync(config, "# the live config\n");
    // The pi home volume exists unless a test's own rule says otherwise.
    const { docker, calls } = fakeDocker([
      loginAnswer(login),
      ...rules,
      (a) => (a[0] === "volume" && a[1] === "inspect" ? OK : undefined),
    ]);
    clock.t = 0;
    const detach = dockerDetach({
      docker,
      env,
      sandbox: SANDBOX,
      reviewedRepo: repo,
      appRoot: root,
      stamp: () => "s1",
      configSource: () => config,
      gitDirs: () => ({ ok: true, mounts: [] }),
      memory: async () => ({ network: "", endpoint: "", notes: [] }),
      token: () => "tok1",
      sleep: async (ms) => {
        clock.t += ms;
      },
      now: () => clock.t,
      timeoutMs: 10_000,
      pollMs: 500,
      ...over,
    });
    return { env, home, repo, calls, detach };
  }

  const stamped = (stamp: string) => (a: string[]) =>
    a[0] === "image" && a[1] === "inspect" ? { ...OK, stdout: `${stamp}\n` } : undefined;

  it("returns the driver's own started outcome, written to the state home, with the host log", async () => {
    let started = "";
    const { home, calls, detach } = setup([
      stamped("s1"),
      (a) => {
        if (a[0] !== "run") return undefined;
        // The driver inside writes its outcome where its env says.
        const inside = a.find((x) => x.startsWith(`${STARTED_FILE_ENV}=`))!.split("=")[1]!;
        started = join(home, inside.slice("/qcr-state/".length));
        writeStartedFile(started, {
          ok: true,
          run: RUN as never,
          log: "/qcr-state/scan/driver.log",
        });
        return { ...OK, stdout: "c0ffee\n" };
      },
    ]);
    const r = await detach(["start", "--key", "K"]);
    expect(r).toEqual({
      ok: true,
      run: RUN,
      log: join(home, "scan/driver.log"),
      container: "qcr-scan-default-tok1",
    });
    expect(existsSync(started)).toBe(false);
    expect(calls[0]).toEqual([
      "image",
      "inspect",
      "--format",
      `{{index .Config.Labels "${STAMP_LABEL}"}}`,
      "qcr-companion",
    ]);
    const run = calls.find(isDriverRun)!;
    expect(run.slice(-6)).toEqual(["scan", "start", "--key", "K", "--foreground", "--json"]);
    // The config the container reads is a copy of the live one.
    expect(
      readFileSync(join(dir, ".local/state/qcr-operator/default/scan-config/config.toml"), "utf8"),
    ).toBe("# the live config\n");
  });

  it("waits for the outcome while the container runs", async () => {
    let polls = 0;
    const { home, detach } = setup([
      stamped("s1"),
      (a) => (a[0] === "run" ? OK : undefined),
      (a) => {
        if (a[0] !== "inspect") return undefined;
        if (++polls === 3)
          writeStartedFile(join(home, "scan/started/tok1.json"), {
            ok: false,
            errors: ["the key does not match"],
          });
        return { ...OK, stdout: "true\n" };
      },
    ]);
    expect(await detach(["start", "--key", "K"])).toEqual({
      ok: false,
      errors: ["the key does not match"],
    });
    expect(polls).toBeGreaterThanOrEqual(3);
  });

  it("a container gone before it said it started is a refusal naming the driver log", async () => {
    const { home, detach } = setup([
      stamped("s1"),
      (a) => (a[0] === "run" ? OK : undefined),
      (a) =>
        a[0] === "inspect" ? fail("Error: No such object: qcr-scan-default-tok1") : undefined,
    ]);
    expect(await detach(["start", "--key", "K"])).toEqual({
      ok: false,
      errors: [
        `the scan container qcr-scan-default-tok1 exited before the driver started — see ${join(home, "scan/driver.log")}`,
      ],
    });
  });

  it("a driver silent past the timeout has its container removed, and is refused", async () => {
    const { calls, detach } = setup([
      stamped("s1"),
      (a) => (a[0] === "run" ? OK : undefined),
      (a) => (a[0] === "inspect" ? { ...OK, stdout: "true\n" } : undefined),
      (a) => (a[0] === "rm" ? OK : undefined),
    ]);
    const r = await detach(["start", "--key", "K"]);
    expect(r).toMatchObject({
      ok: false,
      errors: [
        expect.stringMatching(/did not say it started within 10s — its container was removed/),
      ],
    });
    expect(calls.at(-1)).toEqual(["rm", "-f", "qcr-scan-default-tok1"]);
  });

  // The deadline is judged after an inspect, which takes time of its own: the
  // driver may say it started while docker is being asked whether it runs.
  // MUTATION: remove the read before `rm -f` at the deadline — the driver
  // that answered in time has its container removed and this fails.
  it("a driver whose outcome landed while the last inspect ran is not removed: its outcome stands", async () => {
    const { home, calls, detach } = setup([
      stamped("s1"),
      (a) => (a[0] === "run" ? OK : undefined),
      (a) => {
        if (a[0] !== "inspect") return undefined;
        // This inspect crosses the deadline; the driver answers during it.
        clock.t += 10_000;
        writeStartedFile(join(home, "scan/started/tok1.json"), {
          ok: true,
          run: RUN as never,
          log: "/qcr-state/scan/driver.log",
        });
        return { ...OK, stdout: "true\n" };
      },
      (a) => (a[0] === "rm" ? OK : undefined),
    ]);
    expect(await detach(["start", "--key", "K"])).toEqual({
      ok: true,
      run: RUN,
      log: join(home, "scan/driver.log"),
      container: "qcr-scan-default-tok1",
    });
    expect(calls.some((c) => c[0] === "rm")).toBe(false);
  });

  // Honest-unknown: a removal docker did not confirm is not reported as one.
  // MUTATION: ignore the `rm -f` result at the deadline — the refusal says
  // "its container was removed" over a failed removal and this fails.
  it("a container the deadline could not remove is said to be possibly still running, with the command", async () => {
    const { calls, detach } = setup([
      stamped("s1"),
      (a) => (a[0] === "run" ? OK : undefined),
      (a) => (a[0] === "inspect" ? { ...OK, stdout: "true\n" } : undefined),
      (a) =>
        a[0] === "rm" ? fail("Error response from daemon: cannot remove: device busy") : undefined,
    ]);
    const r = await detach(["start", "--key", "K"]);
    expect(r).toMatchObject({ ok: false });
    const why = (r as { errors: string[] }).errors[0]!;
    expect(why).toMatch(/did not say it started within 10s/);
    expect(why).not.toMatch(/was removed/);
    expect(why).toMatch(
      /could not be removed \(Error response from daemon: cannot remove: device busy\)/,
    );
    expect(why).toMatch(/may still be running/);
    expect(why).toMatch(/docker rm -f qcr-scan-default-tok1/);
    expect(calls.at(-1)).toEqual(["rm", "-f", "qcr-scan-default-tok1"]);
  });

  // A removal that failed leaves a driver that said it started in the
  // meantime running: its run is the outcome, not a refusal.
  it("a driver that says it started while its removal failed is the outcome", async () => {
    const { home, detach } = setup([
      stamped("s1"),
      (a) => (a[0] === "run" ? OK : undefined),
      (a) => (a[0] === "inspect" ? { ...OK, stdout: "true\n" } : undefined),
      (a) => {
        if (a[0] !== "rm") return undefined;
        writeStartedFile(join(home, "scan/started/tok1.json"), {
          ok: true,
          run: RUN as never,
          log: "/qcr-state/scan/driver.log",
        });
        return fail("docker timed out after 20000 ms");
      },
    ]);
    expect(await detach(["start", "--key", "K"])).toMatchObject({ ok: true, run: RUN });
  });

  // Sibling of the deadline: a `docker run` that failed may still have made
  // its container, and a removal docker refused leaves it there.
  // MUTATION: ignore the `rm -f` result after a failed `docker run` — the
  // refusal never says a container may be left, and this fails.
  it("a failed docker run whose container could not be removed says so; one that made none does not", async () => {
    const left = setup([
      stamped("s1"),
      (a) =>
        a[0] === "run" && a.includes("--detach")
          ? fail("docker timed out after 10000 ms")
          : undefined,
      (a) => (a[0] === "rm" ? fail("Cannot connect to the Docker daemon") : undefined),
    ]);
    const r = await left.detach(["start", "--key", "K"]);
    expect((r as { errors: string[] }).errors[0]).toMatch(
      /could not start: docker timed out .*qcr-scan-default-tok1 could not be removed \(Cannot connect to the Docker daemon\).*docker rm -f qcr-scan-default-tok1/,
    );
    const none = setup([
      stamped("s1"),
      (a) => (a[0] === "run" && a.includes("--detach") ? fail("invalid mount config") : undefined),
      (a) => (a[0] === "rm" ? fail("Error: No such container: qcr-scan-default-tok1") : undefined),
    ]);
    expect(await none.detach(["start", "--key", "K"])).toEqual({
      ok: false,
      errors: ["the scan container could not start: invalid mount config"],
    });
  });

  it("refuses an image built from other code, and says how to rebuild it", async () => {
    const { calls, detach } = setup([stamped("old0")]);
    const r = await detach(["start", "--key", "K"]);
    expect(r).toEqual({
      ok: false,
      errors: [
        "the image qcr-companion was built from other code (stamp old0; this checkout is s1) — run `qcr scan rebuild`",
      ],
    });
    expect(calls.some((c) => c[0] === "run")).toBe(false);
  });

  it("refuses an image with no stamp, a missing image and an unreachable docker", async () => {
    expect(await setup([stamped("<no value>")]).detach(["start", "--key", "K"])).toEqual({
      ok: false,
      errors: ["the image qcr-companion carries no build stamp — run `qcr scan rebuild`"],
    });
    const missing = setup([
      (a) => (a[0] === "image" ? fail("Error: No such image: qcr-companion") : undefined),
    ]);
    expect(await missing.detach(["start", "--key", "K"])).toEqual({
      ok: false,
      errors: ["the image qcr-companion is not built — run `qcr scan rebuild`"],
    });
    const down = setup([
      (a) =>
        a[0] === "image"
          ? fail("Cannot connect to the Docker daemon at unix:///var/run/docker.sock")
          : undefined,
    ]);
    expect(await down.detach(["start", "--key", "K"])).toEqual({
      ok: false,
      errors: [
        'docker is not reachable (Cannot connect to the Docker daemon at unix:///var/run/docker.sock) — the scan sandbox needs it; or set [scan] sandbox = "host"',
      ],
    });
  });

  it("refuses without a reviewed repo, or a live config — before any docker call", async () => {
    const gone = setup([], { reviewedRepo: join(dir, "nowhere") });
    expect(await gone.detach(["start", "--key", "K"])).toEqual({
      ok: false,
      errors: [
        `no reviewed repo at ${join(dir, "nowhere")} — set [companion] reviewed_repo_dir (or QCR_REVIEWED_REPO)`,
      ],
    });
    expect(gone.calls).toEqual([]);
    const unset = setup([], { reviewedRepo: "" });
    expect((await unset.detach(["start", "--key", "K"])) as { errors: string[] }).toMatchObject({
      ok: false,
      errors: [expect.stringMatching(/^no reviewed repo is set/)],
    });
    const noConfig = setup([], {
      configSource: () => ({ error: "no config at /x/config.toml (named by QCR_CONFIG)" }),
    });
    expect(await noConfig.detach(["start", "--key", "K"])).toEqual({
      ok: false,
      errors: ["no config at /x/config.toml (named by QCR_CONFIG)"],
    });
    expect(noConfig.calls).toEqual([]);
  });

  // An install with no config of its own scans on the shipped defaults: the
  // preview prices that, so the start runs it too. The container is handed no
  // config (a stale copy is cleared), and reads its own image's shipped
  // defaults, exactly as the host's scan reads them.
  // MUTATION: refuse a null configSource in dockerDetach again ("no live
  // config to hand the scan container") — this fails.
  it("with no config of the install's own, starts on the shipped defaults, handing the container none", async () => {
    const mirror = join(dir, ".local/state/qcr-operator/default/scan-config");
    mkdirSync(mirror, { recursive: true });
    writeFileSync(join(mirror, "config.toml"), "# a stale copy\n");
    const { home, calls, detach } = setup(
      [
        stamped("s1"),
        (a) => {
          if (!isDriverRun(a)) return undefined;
          const inside = a.find((x) => x.startsWith(`${STARTED_FILE_ENV}=`))!.split("=")[1]!;
          writeStartedFile(join(home, inside.slice("/qcr-state/".length)), {
            ok: true,
            run: RUN as never,
            log: "/qcr-state/scan/driver.log",
          });
          return OK;
        },
      ],
      { configSource: () => null },
    );
    expect(await detach(["start", "--key", "K"])).toMatchObject({ ok: true, run: RUN });
    const run = calls.find(isDriverRun)!;
    expect(run.filter((x) => x.startsWith("QCR_CONFIG="))).toEqual([]);
    expect(existsSync(join(mirror, "config.toml"))).toBe(false);
  });

  // The host side of the same rule: the config a scan container is handed is
  // the one the host's scan reads (oneShotConfigFile).
  // MUTATION: answer `existsSync(located) ? located : undefined` again in
  // scanConfigSource — the zero-config case is no longer null and this fails.
  it("scanConfigSource: the install's own file, null for the shipped defaults, or why there is none", () => {
    const configHome = join(dir, "cfg");
    mkdirSync(configHome, { recursive: true });
    const env = { HOME: dir, QCR_CONFIG_HOME: configHome };
    expect(scanConfigSource(env, root)).toBeNull();
    writeFileSync(join(configHome, "config.toml"), "");
    expect(scanConfigSource(env, root)).toBe(join(configHome, "config.toml"));
    expect(scanConfigSource({ ...env, QCR_CONFIG: join(dir, "missing.toml") }, root)).toEqual({
      error: expect.stringMatching(/named by QCR_CONFIG/),
    });
  });

  it("a refused docker run is a refusal with docker's reason", async () => {
    const { detach } = setup([
      stamped("s1"),
      (a) => (a[0] === "run" ? fail("docker: Error response from daemon: Conflict.") : undefined),
      // A refused run made no container: docker's answer to its removal.
      (a) => (a[0] === "rm" ? fail("Error: No such container: qcr-scan-default-tok1") : undefined),
    ]);
    expect(await detach(["start", "--key", "K"])).toEqual({
      ok: false,
      errors: ["the scan container could not start: docker: Error response from daemon: Conflict."],
    });
  });

  it("names the container after the install and the token", async () => {
    const { calls, detach } = setup(
      [
        stamped("s1"),
        (a) => (a[0] === "run" ? OK : undefined),
        (a) => (a[0] === "inspect" ? fail("No such object") : undefined),
      ],
      { env: { HOME: dir, QCR_INSTALL: "work" } as NodeJS.ProcessEnv },
    );
    await detach(["start", "--key", "K"]);
    const run = calls.find(isDriverRun)!;
    expect(run[run.indexOf("--name") + 1]).toBe("qcr-scan-work-tok1");
  });

  it("refuses while the companion's pi home volume does not exist — never lets docker make it empty", async () => {
    const { calls, detach } = setup([
      stamped("s1"),
      (a) =>
        a[0] === "volume"
          ? fail("Error response from daemon: get companion-pihome: no such volume")
          : undefined,
    ]);
    expect(await detach(["start", "--key", "K"])).toEqual({
      ok: false,
      errors: [
        "the companion's pi home volume companion-pihome does not exist — run `qcr scan login` to log the companion's pi in",
      ],
    });
    expect(calls.some((c) => c[0] === "run")).toBe(false);
  });

  it("reads the companion's login read-only at the source path, never mounting it writable", async () => {
    const { calls, detach } = setup([
      stamped("s1"),
      (a) => (isDriverRun(a) ? OK : undefined),
      (a) => (a[0] === "inspect" ? fail("No such object") : undefined),
    ]);
    await detach(["start", "--key", "K"]);
    const read = calls.find(isLoginRead)!;
    expect(read).toBeDefined();
    const mounts = calls
      .filter((c) => c[0] === "run")
      .flatMap((c) => c.filter((_, i) => c[i - 1] === "--mount"))
      .filter((m) => m.includes("src=companion-pihome"));
    expect(mounts.length).toBeGreaterThanOrEqual(2);
    for (const m of mounts) {
      expect(m).toContain("dst=/pi-agent-src");
      expect(m.split(",")).toContain("readonly");
    }
    // The login read comes before the driver's run.
    expect(calls.findIndex(isLoginRead)).toBeLessThan(calls.findIndex(isDriverRun));
  });

  it("refuses when the companion's pi home holds no login, naming the fix", async () => {
    const { calls, detach } = setup([stamped("s1")], {}, {});
    const r = await detach(["start", "--key", "K"]);
    expect(r).toMatchObject({ ok: false });
    expect((r as { errors: string[] }).errors[0]).toMatch(/no pi login.*qcr scan login/);
    expect(calls.some(isDriverRun)).toBe(false);
  });

  it("refuses when the access token would not outlive a case, telling the operator to let the companion refresh", async () => {
    const { calls, detach } = setup(
      [stamped("s1")],
      {},
      { "openai-codex": { type: "oauth", expires: SCAN_CASE_AUTH_BUDGET_MS - 1 } },
    );
    const r = await detach(["start", "--key", "K"]);
    expect(r).toMatchObject({ ok: false });
    const why = (r as { errors: string[] }).errors[0]!;
    expect(why).toMatch(/never refreshes/);
    expect(why).toMatch(/open the companion/i);
    expect(why).toMatch(/qcr scan login/);
    expect(calls.some(isDriverRun)).toBe(false);
  });

  // Honest-unknown: only a login file that is not there is no login. One that
  // is there and cannot be read is an error, which the launch and the doctor
  // report as "cannot be read", never as "no pi login — run qcr scan login".
  // MUTATION: swallow every read error in LOGIN_SUMMARY_SCRIPT (`catch {}`)
  // — the unreadable file prints `{}` and this fails.
  it("the login summary script reads a missing auth.json as no login, an unreadable one as an error", () => {
    const stub = join(dir, "app");
    mkdirSync(join(stub, "dist/src"), { recursive: true });
    writeFileSync(
      join(stub, "dist/src/piauthcopy.js"),
      "export function loginSummary(raw) { return JSON.parse(raw); }\n",
    );
    const script = LOGIN_SUMMARY_SCRIPT.replace(SCANBOX.app, stub);
    const summary = (agentDir: string) => {
      try {
        const stdout = execFileSync("node", ["--input-type=module", "-e", script, agentDir], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        return { ok: true, stdout: stdout.trim(), stderr: "" };
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string };
        return { ok: false, stdout: String(e.stdout ?? "").trim(), stderr: String(e.stderr ?? "") };
      }
    };
    const none = join(dir, "no-login");
    mkdirSync(none);
    expect(summary(none)).toEqual({ ok: true, stdout: "{}", stderr: "" });
    // A file that is there and cannot be read (here: a directory by its name).
    const unreadable = join(dir, "unreadable");
    mkdirSync(join(unreadable, "auth.json"), { recursive: true });
    const r = summary(unreadable);
    expect(r.ok).toBe(false);
    expect(r.stdout).toBe("");
    expect(r.stderr.trim().split("\n").at(-1)).toMatch(/auth\.json cannot be read: .*EISDIR/);
  });

  // The route the probe asks was resolved over the login's whole catalog
  // (packages/pi-plugin/src/reviewhost.ts `CATALOG_FILES`, the person's own
  // providers and the models pi learned since its build): the probe's pi reads
  // the same one, or it may not know the model the route named.
  // MUTATION: copy only models.json in SCAN_AUTH_COPY_SCRIPT — the learned
  // models' overlay is missing from the probe's agent dir and this fails.
  it("the doctor's probe copy brings the login's whole catalog along, as the route and the SDK runner read it", () => {
    const stub = join(dir, "app");
    mkdirSync(join(stub, "dist/src"), { recursive: true });
    writeFileSync(join(stub, "dist/src/scanauth.js"), "export function syncScanAuthFromEnv() {}\n");
    const src = join(dir, "login-src");
    const dst = join(dir, "login-dst");
    mkdirSync(src);
    mkdirSync(dst);
    expect(CATALOG_FILES.length).toBeGreaterThan(1);
    for (const name of CATALOG_FILES) writeFileSync(join(src, name), `{"from":"${name}"}`);
    const script = SCAN_AUTH_COPY_SCRIPT.replace(SCANBOX.app, stub);
    execFileSync("node", ["--input-type=module", "-e", script], {
      env: { ...process.env, [SCAN_AUTH_SRC_ENV]: src, PI_CODING_AGENT_DIR: dst },
    });
    for (const name of CATALOG_FILES)
      expect(readFileSync(join(dst, name), "utf8"), name).toBe(`{"from":"${name}"}`);
    // A catalog file the login does not have is simply not there.
    const bare = join(dir, "login-bare");
    const bareDst = join(dir, "login-bare-dst");
    mkdirSync(bare);
    mkdirSync(bareDst);
    execFileSync("node", ["--input-type=module", "-e", script], {
      env: { ...process.env, [SCAN_AUTH_SRC_ENV]: bare, PI_CODING_AGENT_DIR: bareDst },
    });
    expect(readdirSync(bareDst)).toEqual([]);
  });

  it("mounts the profiles beside an explicit QCR_CONFIG where the container's config looks for them", async () => {
    const adjacent = join(dir, "profiles");
    mkdirSync(adjacent, { recursive: true });
    const { calls, detach } = setup(
      [
        stamped("s1"),
        (a) => (a[0] === "run" ? OK : undefined),
        (a) => (a[0] === "inspect" ? fail("No such object") : undefined),
      ],
      { env: { HOME: dir, QCR_CONFIG: join(dir, "config.toml") } as NodeJS.ProcessEnv },
    );
    await detach(["start", "--key", "K"]);
    expect(calls.find(isDriverRun)).toContain(
      `type=bind,src=${adjacent},dst=/qcr-config/live/profiles,readonly`,
    );
  });

  it("refuses a token the SDK runner would refuse: inside a case's budget plus pi's refresh margin", async () => {
    const { calls, detach } = setup(
      [stamped("s1")],
      {},
      {
        "openai-codex": {
          type: "oauth",
          expires: SCAN_CASE_AUTH_BUDGET_MS + PI_REFRESH_MARGIN_MS - 1,
        },
      },
    );
    const r = await detach(["start", "--key", "K"]);
    expect(r).toMatchObject({ ok: false });
    expect((r as { errors: string[] }).errors[0]).toMatch(/never refreshes/);
    expect(calls.some(isDriverRun)).toBe(false);
  });

  // The launch judges the logins the scan's models are on, once a route is
  // known for the start: another provider's login decides nothing.
  describe("with the route's providers known", () => {
    const SHORT = { type: "oauth", expires: SCAN_CASE_AUTH_BUDGET_MS - 1 };
    const LONG = { type: "oauth", expires: 1e15 };

    // MUTATION: drop the `providers` argument of loginProblem in dockerDetach —
    // the other provider's short login refuses the launch and this fails.
    it("another provider's short login does not refuse the launch", async () => {
      const asked: string[][] = [];
      const { calls, detach } = setup(
        [stamped("s1")],
        {
          providers: (argv) => {
            asked.push([...argv]);
            return ["made-up"];
          },
        },
        { "made-up": LONG, "other-one": SHORT },
      );
      const r = await detach(["start", "--key", "K", "--model", "made-up/large-3"]);
      expect((r as { errors?: string[] }).errors?.[0] ?? "").not.toMatch(/never refreshes/);
      // It is asked with the start's own arguments, its --model among them.
      expect(asked).toEqual([["start", "--key", "K", "--model", "made-up/large-3"]]);
      expect(calls.some(isDriverRun)).toBe(true);
    });

    it("the route's own short login still refuses, and names that provider", async () => {
      const { calls, detach } = setup(
        [stamped("s1")],
        { providers: async () => ["made-up"] },
        { "made-up": SHORT, "other-one": LONG },
      );
      const r = await detach(["start", "--key", "K"]);
      expect(r).toMatchObject({ ok: false });
      const why = (r as { errors: string[] }).errors[0]!;
      expect(why).toMatch(/made-up access token/);
      expect(why).toMatch(/never refreshes/);
      expect(calls.some(isDriverRun)).toBe(false);
    });

    it("a route on a credential the login file does not hold is not refused for an empty login", async () => {
      const { calls, detach } = setup([stamped("s1")], { providers: () => ["made-up"] }, {});
      const r = await detach(["start", "--key", "K"]);
      expect((r as { errors?: string[] }).errors?.[0] ?? "").not.toMatch(/no pi login/);
      expect(calls.some(isDriverRun)).toBe(true);
    });

    it("no route known: the whole login is judged, as before", async () => {
      const { calls, detach } = setup(
        [stamped("s1")],
        { providers: () => undefined },
        { "made-up": LONG, "other-one": SHORT },
      );
      const r = await detach(["start", "--key", "K"]);
      expect(r).toMatchObject({ ok: false });
      expect((r as { errors: string[] }).errors[0]).toMatch(/other-one access token/);
      expect(calls.some(isDriverRun)).toBe(false);
    });
  });

  describe("loginProblem and the providers a scan's models are on", () => {
    const NEED = SCAN_CASE_AUTH_BUDGET_MS + PI_REFRESH_MARGIN_MS;
    const login = {
      "made-up": { type: "oauth", expires: 10 * NEED },
      "other-one": { type: "oauth", expires: NEED - 1 },
      keyed: { type: "api_key", expires: null },
    };

    it("judges only the providers it is given", () => {
      expect(loginProblem(login, 0)).toMatch(/other-one access token/);
      expect(loginProblem(login, 0, ["made-up"])).toBeNull();
      expect(loginProblem(login, 0, ["made-up", "keyed"])).toBeNull();
      expect(loginProblem(login, 0, ["other-one"])).toMatch(/other-one access token/);
      // A provider the file does not hold has no token to expire.
      expect(loginProblem(login, 0, ["elsewhere"])).toBeNull();
      expect(loginProblem({}, 0, ["elsewhere"])).toBeNull();
      expect(loginProblem({}, 0)).toMatch(/no pi login/);
    });

    it("the providers are the route's and those of every tier and lens pinned to a model", () => {
      expect(scanProviders({ provider: "made-up" })).toEqual(["made-up"]);
      expect(
        scanProviders(
          { provider: "made-up" },
          {
            tiers: {
              light: ":low",
              standard: "made-up/large-3:medium",
              deep: "other-one/big:high",
            },
            pass_models: { "pass-x": "third/one", "pass-y": ":high" },
          },
        ).sort(),
      ).toEqual(["made-up", "other-one", "third"]);
    });
  });

  it("hands the container the reviewer key alone, in a 0600 file of its own", async () => {
    const keys = join(dir, "keys.env");
    writeFileSync(
      keys,
      "OPENVIKING_API_KEY=root\nOPENVIKING_COMPANION_KEY=comp\nOPENVIKING_REVIEWER_KEY=rev\n",
    );
    const { calls, detach } = setup(
      [
        stamped("s1"),
        (a) => (a[0] === "run" ? OK : undefined),
        (a) => (a[0] === "inspect" ? fail("No such object") : undefined),
      ],
      {
        memory: async () => ({
          network: MEMORY.network,
          endpoint: "http://198.51.100.1:1933",
          keysFile: keys,
          notes: [],
        }),
      },
    );
    await detach(["start", "--key", "K"]);
    const run = calls.find(isDriverRun)!;
    expect(run).not.toContain(keys);
    const file = run[run.indexOf("--env-file") + 1]!;
    expect(file).toBe(join(dir, ".local/state/qcr-operator/default/scan-memory-keys.env"));
    expect(readFileSync(file, "utf8")).toBe("OPENVIKING_REVIEWER_KEY=rev\n");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(run.join(" ")).toContain(`OPENVIKING_URL=http://198.51.100.1:1933`);
    expect(run.join(" ")).not.toMatch(/root|comp\b/);
  });

  it("no reviewer key: no env file at all", async () => {
    const keys = join(dir, "keys.env");
    writeFileSync(keys, "OPENVIKING_API_KEY=root\n");
    const { calls, detach } = setup(
      [
        stamped("s1"),
        (a) => (a[0] === "run" ? OK : undefined),
        (a) => (a[0] === "inspect" ? fail("No such object") : undefined),
      ],
      {
        memory: async () => ({ network: "", endpoint: "http://x:1", keysFile: keys, notes: [] }),
      },
    );
    await detach(["start", "--key", "K"]);
    expect(calls.find(isDriverRun)).not.toContain("--env-file");
  });

  it("a transient inspect failure is not a confirmed exit: the launch keeps waiting for the driver", async () => {
    let inspects = 0;
    const { home, detach } = setup([
      stamped("s1"),
      (a) => (a[0] === "run" ? OK : undefined),
      (a) => {
        if (a[0] !== "inspect") return undefined;
        inspects += 1;
        if (inspects === 1) return fail("context deadline exceeded");
        writeStartedFile(join(home, "scan/started/tok1.json"), {
          ok: true,
          run: RUN as never,
          log: "/qcr-state/scan/driver.log",
        });
        return { ...OK, stdout: "true\n" };
      },
    ]);
    expect(await detach(["start", "--key", "K"])).toMatchObject({ ok: true });
  });

  it("an outcome written as the timeout struck is still the answer", async () => {
    const { home, detach } = setup([
      stamped("s1"),
      (a) => (a[0] === "run" ? OK : undefined),
      (a) => (a[0] === "inspect" ? { ...OK, stdout: "true\n" } : undefined),
      (a) => {
        if (a[0] !== "rm") return undefined;
        writeStartedFile(join(home, "scan/started/tok1.json"), { ok: false, errors: ["late"] });
        return OK;
      },
    ]);
    expect(await detach(["start", "--key", "K"])).toEqual({ ok: false, errors: ["late"] });
  });

  it("refuses a late successful receipt after forcibly removing its driver", async () => {
    const { home, detach } = setup([
      stamped("s1"),
      (a) => (a[0] === "run" ? OK : undefined),
      (a) => (a[0] === "inspect" ? { ...OK, stdout: "true\n" } : undefined),
      (a) => {
        if (a[0] !== "rm") return undefined;
        writeStartedFile(join(home, "scan/started/tok1.json"), {
          ok: true,
          run: { id: "late" },
        } as never);
        return OK;
      },
    ]);
    const outcome = await detach(["start", "--key", "K"]);
    expect(outcome.ok).toBe(false);
    expect(JSON.stringify(outcome)).toMatch(/removed/);
  });

  it("sweeps started files no launch can still be waiting for", async () => {
    const { home, detach } = setup([
      stamped("s1"),
      (a) => (a[0] === "run" ? fail("nope") : undefined),
    ]);
    const dirOf = join(home, "scan/started");
    mkdirSync(dirOf, { recursive: true });
    writeFileSync(join(dirOf, "old.json"), "{}");
    writeFileSync(join(dirOf, "old.json.7.tmp"), "{");
    writeFileSync(join(dirOf, "fresh.json"), "{}");
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(dirOf, "old.json"), old, old);
    utimesSync(join(dirOf, "old.json.7.tmp"), old, old);
    await detach(["start", "--key", "K"]);
    expect(readdirSync(dirOf)).toEqual(["fresh.json"]);
  });

  it("bounds the whole launch — docker run and the wait — to the timeout", async () => {
    const { calls, detach } = setup([
      stamped("s1"),
      (a) => {
        if (a[0] !== "run") return undefined;
        clock.t += 8_000; // a slow docker run
        return OK;
      },
      (a) => (a[0] === "inspect" ? { ...OK, stdout: "true\n" } : undefined),
      (a) => (a[0] === "rm" ? OK : undefined),
    ]);
    const r = await detach(["start", "--key", "K"]);
    expect(r).toMatchObject({ ok: false, errors: [expect.stringMatching(/within 10s/)] });
    expect(clock.t).toBeLessThanOrEqual(10_500);
    expect(calls.at(-1)).toEqual(["rm", "-f", "qcr-scan-default-tok1"]);
  });

  it("gives docker run only what is left of the bound, and removes a run that failed", async () => {
    const seen: Array<number | undefined> = [];
    const calls: string[][] = [];
    const { detach } = setup([], {
      docker: async (argv, o) => {
        calls.push(argv);
        if (argv[0] === "image") return { ...OK, stdout: "s1\n" };
        if (isLoginRead(argv)) return { ...OK, stdout: JSON.stringify(GOOD_LOGIN) };
        if (argv[0] === "run") {
          seen.push(o?.timeoutMs);
          return fail("docker timed out after 10000 ms");
        }
        return OK;
      },
    });
    expect(await detach(["start", "--key", "K"])).toMatchObject({ ok: false });
    expect(seen).toEqual([10_000]);
    expect(calls.at(-1)).toEqual(["rm", "-f", "qcr-scan-default-tok1"]);
  });

  // `--mount` reads a source that is not absolute as a volume name: a
  // relative checkout the host found must reach the container as a bind of
  // that same checkout, never a volume docker invents by that name.
  // MUTATION: take `deps.reviewedRepo.trim()` as given in dockerDetach — this fails.
  it("binds a relative checkout path as the absolute checkout it names", async () => {
    const asked: string[] = [];
    const repo = join(dir, "app");
    const rel = relative(process.cwd(), repo);
    const { calls, detach } = setup([stamped("s1"), (a) => (a[0] === "run" ? OK : undefined)], {
      reviewedRepo: rel,
      gitDirs: (r) => {
        asked.push(r);
        return { ok: true, mounts: [] };
      },
      timeoutMs: 1_000,
    });
    await detach(["start", "--key", "K"]);
    const run = calls.find(isDriverRun)!;
    expect(run).toContain(`type=bind,src=${repo},dst=/reviewed-repo,readonly`);
    expect(run.some((a) => a.startsWith("type=volume,src=") && a.includes(rel))).toBe(false);
    expect(asked).toEqual([repo]);
  });

  it("refuses a host path docker's --mount cannot spell", async () => {
    const repo = join(dir, "a,b");
    mkdirSync(repo, { recursive: true });
    const { calls, detach } = setup([stamped("s1")], { reviewedRepo: repo });
    expect(await detach(["start", "--key", "K"])).toEqual({
      ok: false,
      errors: [
        `the path ${repo} holds a comma, which docker's --mount cannot take — move or link it`,
      ],
    });
    expect(calls.some((c) => c[0] === "run")).toBe(false);
  });
});

describe("the driver inside the sandbox", () => {
  it("assembles over the env the container set — never the [companion] tracker or checkout", () => {
    const env = scanEnv(
      {
        [IN_SANDBOX_ENV]: "1",
        QCR_REVIEWED_REPO: "/reviewed-repo",
        QCR_ROOT: "/opt/qcr",
      },
      "/reviewed-repo",
      () => ({ reviewed_repo_dir: "/host/app", tracker_dir: "/host/tracker" }),
    );
    expect(env.QCR_REVIEWED_REPO).toBe("/reviewed-repo");
    expect(env.QCR_TRACKER_DIR).toBeUndefined();
  });

  // The release image's wrapper runs every repository's scan in a container
  // of its own, each checkout mounted at /repo, over one state volume. The
  // wrapper names the host checkout it mounted, and that keys the repo's own
  // scan home under the volume's state home: `qcr scan findings` in one
  // checkout never reads another's. The clone route's scan container names
  // none: its host already mounted that repo's own home.
  // MUTATION: drop HOST_CHECKOUT_ENV from scanEnv's sandbox branch — the two
  // repos share one state home and this fails.
  it("in the release wrapper's container, each host checkout keeps its own scan home under the volume", () => {
    const volume = {
      [IN_SANDBOX_ENV]: "1",
      QCR_REVIEWED_REPO: "/repo",
      QCR_ROOT: "/opt/qcr",
      QCR_STATE_HOME: "/opt/qcr/state/home",
      HOME: "/home/qcr",
    };
    const at = (host: string) =>
      scanEnv({ ...volume, [HOST_CHECKOUT_ENV]: host }, "/reviewed-repo", () => ({
        reviewed_repo_dir: "",
        tracker_dir: "",
      }));
    const a = at("/home/u/src/app");
    const b = at("/home/u/src/other");
    expect(a.QCR_REVIEWED_REPO).toBe("/repo");
    expect(a.QCR_STATE_HOME).toBe(repoScanHome(volume, "/home/u/src/app"));
    expect(a.QCR_STATE_HOME!.startsWith("/opt/qcr/state/home/repos/app-")).toBe(true);
    expect(b.QCR_STATE_HOME).not.toBe(a.QCR_STATE_HOME);
    // the clone route's container: the state home its host mounted, as given
    expect(scanEnv(volume, "/reviewed-repo").QCR_STATE_HOME).toBe("/opt/qcr/state/home");
    // `qcr open scan` through the wrapper (no sandbox marker) reads where the
    // scan wrote
    const { [IN_SANDBOX_ENV]: _marker, QCR_REVIEWED_REPO: _repo, ...openEnv } = volume;
    expect(
      scanTranscriptsDir(
        { ...openEnv, [HOST_CHECKOUT_ENV]: "/home/u/src/app" },
        "/reviewed-repo",
        () => ({ reviewed_repo_dir: "", tracker_dir: "" }),
        () => "/repo",
      ),
    ).toBe(join(a.QCR_STATE_HOME!, "scan", "transcripts"));
  });

  // A scan reads none of Slack: the Slack token files `loadConfig` demands
  // must not put a valid config's scan sandbox, login volume and companion
  // checkout on the defaults (the companion does not even mount them).
  // MUTATION: read `loadConfig` again in scanOwnConfig (or as scanEnv's
  // default companionOf) — Slack's missing token refuses the whole config,
  // the defaults stand in, and this fails.
  it("a Slack set up halfway leaves the scan's own config in force", () => {
    const configHome = join(dir, "cfg");
    mkdirSync(configHome, { recursive: true });
    const theirs = join(dir, "repo-a");
    mkdirSync(theirs);
    writeFileSync(
      join(configHome, "config.toml"),
      [
        "[owner]",
        'slack_id = "U1"',
        "[slack]",
        "enabled = true",
        'channel = "C1"',
        "[slack.users]",
        'U1 = "someone"',
        "[scan]",
        'sandbox = "host"',
        'pihome_volume = "my-pihome"',
        "[companion]",
        `reviewed_repo_dir = ${JSON.stringify(theirs)}`,
        "",
      ].join("\n"),
    );
    const host = {
      QCR_ROOT: root,
      HOME: dir,
      XDG_STATE_HOME: join(dir, "state"),
      QCR_CONFIG_HOME: configHome,
    };
    // the daemon's loader refuses it: no Slack token file
    expect(() => loadConfig(join(configHome, "config.toml"))).toThrow(/token file/);
    const cfg = scanOwnConfig(host, root);
    expect(cfg?.scan_sandbox).toMatchObject({ sandbox: "host", pihome_volume: "my-pihome" });
    // scanEnv's own read of [companion]: outside any checkout, its checkout
    expect(scanEnv(host, "/reviewed-repo", undefined, () => null).QCR_REVIEWED_REPO).toBe(theirs);
    // no config of the install's own: none, and the shipped defaults stand in
    expect(scanOwnConfig({ ...host, QCR_CONFIG_HOME: join(dir, "none") }, root)).toBeNull();
  });

  it("on the host outside any checkout the [companion] checkout and tracker still fill in", () => {
    const env = scanEnv(
      { QCR_ROOT: "/r" },
      "/reviewed-repo",
      () => ({
        reviewed_repo_dir: "/host/app",
        tracker_dir: "/host/tracker",
      }),
      () => null,
    );
    expect(env.QCR_REVIEWED_REPO).toBe("/host/app");
    expect(env.QCR_TRACKER_DIR).toBe("/host/tracker");
  });

  // A host plugin's /qcr:scan runs `qcr scan` from inside the person's repo,
  // on an npm install with no config: that checkout is the one scanned, and
  // its state is its own.
  // MUTATION: drop the `here()` fallback in scanEnv (back to defaultRepo) —
  // this fails.
  it("on a host with no config, or an empty [companion] reviewed_repo_dir, scans the checkout it runs in, with that repo's own state home", () => {
    const repo = join(dir, "my-repo");
    mkdirSync(join(repo, "src", "deep"), { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    const top = realpathSync(repo);
    const host = { QCR_ROOT: "/r", HOME: dir, XDG_STATE_HOME: join(dir, "state") };
    const noConfig = (): never => {
      throw new Error("no config");
    };
    const here = (): string => checkoutOf(join(repo, "src", "deep"));
    expect(here()).toBe(top);
    for (const companionOf of [noConfig, () => ({ reviewed_repo_dir: "", tracker_dir: "" })]) {
      const env = scanEnv(host, "/reviewed-repo", companionOf, here);
      expect(env.QCR_REVIEWED_REPO).toBe(top);
      expect(env.QCR_STATE_HOME).toBe(repoScanHome(host, top));
      expect(env.QCR_STATE_HOME!.startsWith(join(dir, "state", "qcr", "default", "repos"))).toBe(
        true,
      );
    }
    // two repos never share a state home
    const other = join(dir, "other-repo");
    mkdirSync(other);
    execFileSync("git", ["init", "-q", other]);
    const otherEnv = scanEnv(host, "/reviewed-repo", noConfig, () => checkoutOf(other));
    expect(otherEnv.QCR_STATE_HOME).not.toBe(repoScanHome(host, top));
    // a state home the person named is kept
    const named = scanEnv({ ...host, QCR_STATE_HOME: "/mine" }, "/reviewed-repo", noConfig, here);
    expect(named.QCR_STATE_HOME).toBe("/mine");
    // a relative one names nothing (the locator ignores it): the repo's own
    // MUTATION: test `env.QCR_STATE_HOME?.trim()` again in scanEnv's `own` —
    // this fails.
    const relative = scanEnv(
      { ...host, QCR_STATE_HOME: "rel/state" },
      "/reviewed-repo",
      noConfig,
      here,
    );
    expect(relative.QCR_STATE_HOME).toBe(repoScanHome(host, top));
    // a checkout the env names wins, over the global home
    const set = scanEnv(
      { ...host, QCR_REVIEWED_REPO: "/host/app" },
      "/reviewed-repo",
      noConfig,
      here,
    );
    expect(set.QCR_REVIEWED_REPO).toBe("/host/app");
    expect(set.QCR_STATE_HOME).toBeUndefined();
  });

  // `qcr open scan[:RUN]` reads the transcripts where the scan wrote them.
  // MUTATION: return `join(stateHome(args[0]), SCAN_TRANSCRIPTS_DIR)` from
  // scanTranscriptsDir (the global home) — this fails.
  it("the scan transcripts dir follows the scan's state home: the checkout's own, else the global one", () => {
    const repo = join(dir, "my-repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", repo]);
    const top = realpathSync(repo);
    const host = { QCR_ROOT: "/r", HOME: dir, XDG_STATE_HOME: join(dir, "state") };
    const noConfig = (): never => {
      throw new Error("no config");
    };
    expect(scanTranscriptsDir(host, "/reviewed-repo", noConfig, () => top)).toBe(
      join(repoScanHome(host, top), "scan", "transcripts"),
    );
    // the companion's own repo keeps the shared, global home
    const companion = () => ({ reviewed_repo_dir: top, tracker_dir: "" });
    expect(scanTranscriptsDir(host, "/reviewed-repo", companion, () => top)).toBe(
      join(stateHome(host), "scan", "transcripts"),
    );
  });

  // An App user's config names the companion's repo; a /qcr:scan typed in
  // another repo scans the repo it is typed in, never the companion's.
  // MUTATION: read `[companion] reviewed_repo_dir` before `here()` in
  // scanEnv again — this fails.
  it("on the host inside a checkout, scans that checkout even when [companion] names another repo", () => {
    const mine = join(dir, "repo-b");
    const theirs = join(dir, "repo-a");
    for (const r of [mine, theirs]) {
      mkdirSync(r, { recursive: true });
      execFileSync("git", ["init", "-q", r]);
    }
    const host = { QCR_ROOT: "/r", HOME: dir, XDG_STATE_HOME: join(dir, "state") };
    const companionOf = () => ({ reviewed_repo_dir: theirs, tracker_dir: "" });
    const top = checkoutOf(mine);
    const env = scanEnv(host, "/reviewed-repo", companionOf, () => top);
    expect(env.QCR_REVIEWED_REPO).toBe(top);
    expect(env.QCR_STATE_HOME).toBe(repoScanHome(host, top));
    // inside the companion its own config decides, as before
    const inCompanion = scanEnv(
      { ...host, [IN_COMPANION_ENV]: "1" },
      "/reviewed-repo",
      companionOf,
      () => top,
    );
    expect(inCompanion.QCR_REVIEWED_REPO).toBe(theirs);
  });

  // The companion's repo, from its checkout or a worktree of it, keeps the
  // companion's checkout and shared state home: the TUI and the companion
  // read that run.
  // MUTATION: drop the same-repository check in scanEnv (always `own(top)`)
  // — this fails.
  it("on the host inside the [companion] repo or a worktree of it, keeps the companion's checkout and state", () => {
    const theirs = join(dir, "repo-a");
    mkdirSync(theirs, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", theirs]);
    execFileSync("git", [
      "-C",
      theirs,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "base",
    ]);
    const tree = join(dir, "repo-a-tree");
    execFileSync("git", ["-C", theirs, "worktree", "add", "-q", "-b", "side", tree]);
    const host = { QCR_ROOT: "/r", HOME: dir, XDG_STATE_HOME: join(dir, "state") };
    const companionOf = () => ({ reviewed_repo_dir: theirs, tracker_dir: "" });
    for (const at of [theirs, tree]) {
      const env = scanEnv(host, "/reviewed-repo", companionOf, () => checkoutOf(at));
      expect(env.QCR_REVIEWED_REPO).toBe(theirs);
      expect(env.QCR_STATE_HOME).toBeUndefined();
    }
  });

  // `qcr scan --sandbox docker` mounts the checkout scanEnv chose: on a host
  // with no config, the one the command runs in.
  // MUTATION: have mountedCheckout read process.env.QCR_REVIEWED_REPO or the
  // config's reviewed_repo_dir instead of the env it is given — this fails.
  it("the docker sandbox mounts the checkout scanEnv chose", () => {
    const repo = join(dir, "mounted");
    mkdirSync(join(repo, "src"), { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    const top = checkoutOf(join(repo, "src"));
    const noConfig = (): never => {
      throw new Error("no config");
    };
    const host = { QCR_ROOT: "/r", HOME: dir, XDG_STATE_HOME: join(dir, "state") };
    expect(mountedCheckout(scanEnv(host, "/reviewed-repo", noConfig, () => top))).toBe(top);
  });

  it("writes its started outcome atomically, whole", () => {
    const f = join(dir, "scan/started/t.json");
    writeStartedFile(f, { ok: false, errors: ["x"] });
    expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({ ok: false, errors: ["x"] });
  });
});

// ---- doctor ---------------------------------------------------------------------

describe("qcr scan doctor", () => {
  function doctor(
    rules: Array<(argv: string[]) => DockerResult | undefined>,
    over: Partial<Parameters<typeof scanDoctor>[0]> = {},
  ) {
    const { docker, calls } = fakeDocker(rules);
    const repo = join(dir, "app");
    mkdirSync(repo, { recursive: true });
    return {
      calls,
      report: scanDoctor({
        sandbox: SANDBOX,
        docker,
        stamp: () => "s1",
        reviewedRepo: repo,
        gitDirs: () => ({ ok: true, mounts: [] }),
        cut: () => ({ saved: true, problems: [] }),
        route: async () => ROUTE,
        now: () => 0,
        ...over,
      }),
      repo,
    };
  }
  const HOUR = 3_600_000;
  // The scan's route, as the doctor is handed it: a provider nothing in the
  // product knows by name.
  const ROUTE: DoctorRoute = {
    ok: true,
    model: "made-up/large-3:medium",
    provider: "made-up",
    providerName: "Made Up",
    credential: "signed in with pi",
    providers: ["made-up"],
  };
  const all = [
    (a: string[]) => (a[0] === "version" ? { ...OK, stdout: "27.1.0\n" } : undefined),
    (a: string[]) => (a[0] === "image" ? { ...OK, stdout: "s1\n" } : undefined),
    (a: string[]) => (a[0] === "volume" ? { ...OK, stdout: "[]" } : undefined),
    loginAnswer({ "made-up": { type: "oauth", expires: 3 * HOUR + 12 * 60_000 } }),
    (a: string[]) => (a[0] === "run" ? { ...OK, stdout: "OK\n" } : undefined),
  ];
  const probeOf = (calls: string[][]) => calls.find((c) => c[0] === "run" && !isLoginRead(c));
  // The probe's pi reads nothing but its one line: no session, extension,
  // tool, context file, skill, prompt template or MCP server.
  // MUTATION: drop `--no-context-files` from probeArgv — an AGENTS.md beside
  // the probe would reach the model, and both probe argv pins fail.
  const PROBE_ISOLATION = [
    "-p",
    "--no-session",
    "--no-extensions",
    "--no-tools",
    "--no-context-files",
    "--no-skills",
    "--no-prompt-templates",
    "--no-mcp",
  ];

  it("passes every check on a ready machine, and says what it probed", async () => {
    const { report, calls, repo } = doctor(all);
    const r = await report;
    expect(r.ok).toBe(true);
    expect(r.sandbox).toBe("docker");
    expect(r.reviewed_repo).toBe(repo);
    expect(r.checks.map((c) => [c.check, c.ok])).toEqual([
      ["docker", true],
      ["image", true],
      ["pihome", true],
      ["reviewed_repo", true],
      ["unit_cut", true],
    ]);
    // The pi home check reports the login and its remaining life.
    const pihome = r.checks.find((c) => c.check === "pihome")!;
    expect(pihome.detail).toMatch(/companion-pihome/);
    expect(pihome.detail).toMatch(/Made Up/);
    expect(pihome.detail).toMatch(/3h 12m/);
    expect(pihome.detail).toMatch(/answers on made-up\/large-3:medium/);
    // The login is read over a read-only mount at the source path.
    const read = calls.find(isLoginRead)!;
    expect(read).toContain(
      "type=volume,src=companion-pihome,dst=/pi-agent-src,volume-subpath=agent,readonly",
    );
    // The probe runs on a private, refresh-disabled copy — the scan's own route.
    expect(probeOf(calls)).toEqual([
      "run",
      "--rm",
      ...PUBLIC_DNS.flatMap((d) => ["--dns", d]),
      "--mount",
      "type=volume,src=companion-pihome,dst=/pi-agent-src,volume-subpath=agent,readonly",
      "--mount",
      "type=tmpfs,dst=/pi-agent-src/sessions",
      "--mount",
      "type=tmpfs,dst=/home/companion/.pi,tmpfs-mode=1777",
      "--env",
      `${SCAN_AUTH_SRC_ENV}=/pi-agent-src`,
      "--env",
      "PI_CODING_AGENT_DIR=/home/companion/.pi/agent",
      // the login is the companion's: its refusals name `qcr scan login`
      "--env",
      `${SCAN_COMPANION_LOGIN_ENV}=1`,
      // the copy judges the route's logins only, as the check before it does
      "--env",
      `${SCAN_AUTH_PROVIDERS_ENV}=["made-up"]`,
      "qcr-companion",
      "sh",
      "-c",
      'node --input-type=module -e "$0" && exec pi "$@"',
      SCAN_AUTH_COPY_SCRIPT,
      ...PROBE_ISOLATION,
      "--model",
      "made-up/large-3:medium",
      "Reply with the single word OK.",
    ]);
    // No probe ever mounts the companion's pi home writable.
    for (const c of calls.filter((x) => x[0] === "run"))
      for (const m of c.filter((_, i) => c[i - 1] === "--mount"))
        if (m.includes("src=companion-pihome")) expect(m.split(",")).toContain("readonly");
    expect(renderDoctor(r)).toMatch(/^✓ docker/m);
    expect(renderDoctor(r)).toMatch(/all checks pass/i);
  });

  it("a stamp mismatch fails the image check with the rebuild fix", async () => {
    const r = await doctor([
      all[0]!,
      (a) => (a[0] === "image" ? { ...OK, stdout: "s0\n" } : undefined),
      ...all.slice(2),
    ]).report;
    const image = r.checks.find((c) => c.check === "image")!;
    expect(r.ok).toBe(false);
    expect(image).toMatchObject({ ok: false, fix: "qcr scan rebuild" });
  });

  it("no volume yet is not logged in — and no container is run to find out", async () => {
    const { report, calls } = doctor([
      all[0]!,
      all[1]!,
      (a) => (a[0] === "volume" ? fail("Error: no such volume: companion-pihome") : undefined),
    ]);
    const r = await report;
    expect(r.checks.find((c) => c.check === "pihome")).toMatchObject({
      ok: false,
      fix: "qcr scan login",
    });
    expect(calls.some((c) => c[0] === "run")).toBe(false);
  });

  // Honest-unknown: an inspect that failed for another reason (docker's
  // permissions, a daemon that timed out) says nothing of whether the volume
  // exists, so it is never "never logged in" with the login fix.
  // MUTATION: report every failed `volume inspect` in pihomeCheck as a
  // missing volume — this fails.
  it("a volume docker could not inspect is said so, never read as never logged in", async () => {
    const { report, calls } = doctor([
      all[0]!,
      all[1]!,
      (a) =>
        a[0] === "volume"
          ? fail("permission denied while trying to connect to the Docker daemon socket")
          : undefined,
    ]);
    const pihome = (await report).checks.find((c) => c.check === "pihome")!;
    expect(pihome.ok).toBe(false);
    expect(pihome.detail).toMatch(
      /companion-pihome cannot be inspected: permission denied while trying to connect/,
    );
    expect(pihome.detail).not.toMatch(/never logged in|does not exist/);
    expect(pihome.fix).not.toBe("qcr scan login");
    expect(calls.some((c) => c[0] === "run")).toBe(false);
  });

  // MUTATION: probe `d.sandbox`'s configured tier spec (or any literal) in
  // pihomeCheck instead of `route.model` — the probe names another model and
  // this fails.
  it("probes the route's model, whatever provider it is on", async () => {
    const { report, calls } = doctor(
      [
        ...all.slice(0, 3),
        loginAnswer({ "third-party": { type: "api_key", expires: null } }),
        ...all.slice(4),
      ],
      {
        route: async () => ({
          ok: true,
          model: "third-party/small-9:low",
          provider: "third-party",
          providerName: "Third Party",
          credential: "an API key stored in pi",
          providers: ["third-party"],
        }),
      },
    );
    const r = await report;
    const pihome = r.checks.find((c) => c.check === "pihome")!;
    expect(pihome).toMatchObject({ ok: true });
    expect(pihome.detail).toMatch(/Third Party a api_key login \(no expiry\)/);
    const probe = probeOf(calls)!;
    expect(probe.slice(probe.indexOf("--model"), probe.indexOf("--model") + 2)).toEqual([
      "--model",
      "third-party/small-9:low",
    ]);
  });

  it("no route on the login fails with the route's own words, and no probe is run", async () => {
    const { report, calls } = doctor(all, {
      route: async () => ({ ok: false, error: "no model credential: qcr scan login" }),
    });
    const r = await report;
    expect(r.checks.find((c) => c.check === "pihome")).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/no model for a scan on this login: no model credential/),
      fix: "qcr scan login",
    });
    expect(probeOf(calls)).toBeUndefined();
  });

  it("a route that cannot be asked is a failed check, never a throw and never a guess", async () => {
    const { report, calls } = doctor(all, {
      route: async () => {
        throw new Error("auth.json cannot be read");
      },
    });
    const r = await report;
    expect(r.checks.find((c) => c.check === "pihome")).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/auth\.json cannot be read/),
    });
    expect(probeOf(calls)).toBeUndefined();
  });

  // MUTATION: restore the `read.summary[provider] === undefined` refusal in
  // pihomeCheck — a route on a key outside the login file fails and this fails.
  it("a route on a credential the login file does not hold is probed, not refused", async () => {
    const { report, calls } = doctor([...all.slice(0, 3), loginAnswer({}), ...all.slice(4)], {
      route: async () => ({ ...ROUTE, credential: "MADE_UP_API_KEY" }) as DoctorRoute,
    });
    const r = await report;
    const pihome = r.checks.find((c) => c.check === "pihome")!;
    expect(pihome.ok).toBe(true);
    expect(pihome.detail).toMatch(/Made Up MADE_UP_API_KEY/);
    expect(probeOf(calls)).toBeDefined();
  });

  it("another provider's short login in the same pi home does not fail the check", async () => {
    const r = await doctor([
      ...all.slice(0, 3),
      loginAnswer({
        "made-up": { type: "oauth", expires: 1e15 },
        "other-one": { type: "oauth", expires: SCAN_CASE_AUTH_BUDGET_MS - 1 },
      }),
      ...all.slice(4),
    ]).report;
    expect(r.checks.find((c) => c.check === "pihome")).toMatchObject({ ok: true });
  });

  it("an access token that would not outlive a case fails, saying to let the companion refresh", async () => {
    const r = await doctor([
      ...all.slice(0, 3),
      loginAnswer({ "made-up": { type: "oauth", expires: SCAN_CASE_AUTH_BUDGET_MS - 1 } }),
      ...all.slice(4),
    ]).report;
    const pihome = r.checks.find((c) => c.check === "pihome")!;
    expect(pihome.ok).toBe(false);
    expect(pihome.fix).toMatch(/open the companion/i);
    expect(pihome.fix).toMatch(/qcr scan login/);
  });

  it("a pi that does not answer is not logged in", async () => {
    const r = await doctor([
      ...all.slice(0, 4),
      (a) => (a[0] === "run" ? fail("No API key found for made-up") : undefined),
    ]).report;
    expect(r.checks.find((c) => c.check === "pihome")).toMatchObject({
      ok: false,
      fix: "qcr scan login",
    });
  });

  it("docker down: docker fails, image and pihome are not checked, the rest still are", async () => {
    const r = await doctor([
      (a) => (a[0] === "version" ? fail("Cannot connect to the Docker daemon") : undefined),
    ]).report;
    expect(r.checks.map((c) => [c.check, c.ok])).toEqual([
      ["docker", false],
      ["image", false],
      ["pihome", false],
      ["reviewed_repo", true],
      ["unit_cut", true],
    ]);
    expect(r.checks[1]!.detail).toMatch(/not checked/);
  });

  // The doctor checks, and names, the checkout a launch would mount.
  // MUTATION: take `d.reviewedRepo.trim()` as given in repoCheck — this fails.
  it("checks a relative checkout path as the absolute checkout it names", async () => {
    const asked: string[] = [];
    const repo = join(dir, "app");
    mkdirSync(repo, { recursive: true });
    const r = await doctor(all, {
      reviewedRepo: relative(process.cwd(), repo),
      gitDirs: (p) => {
        asked.push(p);
        return { ok: true, mounts: [] };
      },
    }).report;
    expect(asked).toEqual([repo]);
    expect(r.reviewed_repo).toBe(repo);
    expect(r.checks.find((c) => c.check === "reviewed_repo")).toMatchObject({
      ok: true,
      detail: repo,
    });
  });

  it("no reviewed repo, a repo git cannot read, and no saved cut each fail with their fix", async () => {
    const r1 = await doctor(all, { reviewedRepo: "" }).report;
    expect(r1.checks.find((c) => c.check === "reviewed_repo")).toMatchObject({ ok: false });
    const r2 = await doctor(all, { gitDirs: () => ({ ok: false, error: "not a git repository" }) })
      .report;
    expect(r2.checks.find((c) => c.check === "reviewed_repo")).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/not a git repository/),
    });
    const r3 = await doctor(all, { cut: () => ({ saved: false, problems: [] }) }).report;
    expect(r3.checks.find((c) => c.check === "unit_cut")).toMatchObject({
      ok: false,
      fix: "qcr scan units propose, then qcr scan units show and qcr scan units save",
    });
  });

  it("with sandbox = host: pi on this machine is probed instead of docker", async () => {
    const pis: string[][] = [];
    const r = await doctor([], {
      sandbox: { ...SANDBOX, sandbox: "host" },
      hostPi: async (argv) => {
        pis.push(argv);
        return { ...OK, stdout: "OK" };
      },
    }).report;
    expect(r.checks.map((c) => c.check)).toEqual(["pi", "reviewed_repo", "unit_cut"]);
    expect(r.ok).toBe(true);
    expect(pis[0]).toEqual([
      ...PROBE_ISOLATION,
      "--model",
      "made-up/large-3:medium",
      "Reply with the single word OK.",
    ]);
    expect(r.checks[0]!.detail).toMatch(/made-up\/large-3:medium \(Made Up, signed in with pi\)/);
  });

  // The default host probe runs pi in the environment the route was resolved
  // over, so a key held only in the secrets dir's model env reaches it; this
  // process's own environment never holds the value.
  // MUTATION: drop `env` from hostPiProbe's runCommand call — the child
  // prints "unset" and this fails.
  it("the host probe's pi runs in the environment it is handed, which this process never takes on", async () => {
    const name = "QCR_TEST_PROBE_MODEL_KEY";
    const print = ["-e", `process.stdout.write(process.env.${name} ?? "unset")`];
    const probe = hostPiProbe({ PATH: process.env.PATH ?? "", [name]: "held" }, process.execPath);
    expect((await probe(print, { timeoutMs: 20_000 })).stdout).toBe("held");
    expect(process.env[name]).toBeUndefined();
    // with none handed, the child has this process's own
    const plain = hostPiProbe(undefined, process.execPath);
    expect((await plain(print, { timeoutMs: 20_000 })).stdout).toBe("unset");
  });

  // The scan runs the pinned pi (src/picli.ts: the SDK it imports, and that
  // package's own bin for a child): the probe asks that pi, never one that
  // happens to be on the PATH (none at all in the release image).
  // MUTATION: default hostPiProbe's command to `pi` (a PATH lookup) — the
  // PATH's stand-in answers "path-pi" and this fails.
  it("the host probe runs the pinned pi under this node, never a pi on the PATH", async () => {
    expect(hostProbeCommand()).toEqual({ command: process.execPath, prefix: [piCliPath()] });
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "pi"), "#!/bin/sh\necho path-pi\n", { mode: 0o755 });
    const pinned = join(dir, "pinned-cli.mjs");
    writeFileSync(pinned, 'process.stdout.write("pinned " + process.argv.slice(2).join(" "));\n');
    const probe = hostPiProbe(
      { PATH: `${bin}:${process.env.PATH ?? ""}` },
      undefined,
      () => pinned,
    );
    const r = await probe(["--version"], { timeoutMs: 20_000 });
    expect(r).toMatchObject({ ok: true, stdout: "pinned --version" });
    // Not installed: an answer naming why, never a throw.
    const missing = hostPiProbe(undefined, undefined, () => {
      throw new Error("pi SDK package not found");
    });
    expect(await missing(["--version"], { timeoutMs: 20_000 })).toMatchObject({
      ok: false,
      stderr: expect.stringMatching(/the pinned pi cannot be found: pi SDK package not found/),
    });
  });

  // The probe sends a model one fixed line: nothing of the checkout the
  // doctor was typed in (its AGENTS.md, .pi/ settings, skills, prompts) may
  // reach that model, and it gets no tool to act with.
  // MUTATION: drop `cwd` from hostPiProbe's runCommand call — the child runs
  // in this process's cwd and this fails.
  it("the host probe's pi runs in an empty private directory, removed after", async () => {
    const script = join(dir, "where.mjs");
    writeFileSync(
      script,
      'import { readdirSync } from "node:fs";\n' +
        "process.stdout.write(JSON.stringify({ cwd: process.cwd(), entries: readdirSync(process.cwd()) }));\n",
    );
    const probe = hostPiProbe(undefined, undefined, () => script);
    const r = await probe([], { timeoutMs: 20_000 });
    expect(r.ok).toBe(true);
    const seen = JSON.parse(r.stdout) as { cwd: string; entries: string[] };
    expect(seen.entries).toEqual([]);
    expect(seen.cwd).not.toBe(process.cwd());
    expect(seen.cwd).toMatch(/qcr-scan-probe-[^/]+$/);
    expect(existsSync(seen.cwd)).toBe(false);
  });

  it("with sandbox = host and no route: the check fails with the reason, and pi is not run", async () => {
    let ran = 0;
    const r = await doctor([], {
      sandbox: { ...SANDBOX, sandbox: "host" },
      route: async () => ({ ok: false, error: "no model credential: qcr login" }),
      hostPi: async () => {
        ran += 1;
        return { ...OK, stdout: "OK" };
      },
    }).report;
    expect(r.checks[0]).toMatchObject({
      check: "pi",
      ok: false,
      detail: expect.stringMatching(/no model for a scan on this machine: no model credential/),
    });
    expect(ran).toBe(0);
  });

  describe("the route the doctor is handed (doctorRouteOf)", () => {
    const route = {
      spec: "made-up/large-3",
      provider: "made-up",
      providerName: "Made Up",
      credential: { kind: "oauth", origin: "stored", subscription: false },
    } as unknown as Extract<
      NonNullable<Parameters<typeof doctorRouteOf>[0]["result"]>,
      { ok: true }
    >["route"];

    // MUTATION: return `route.spec` for every tier in doctorRouteOf — the
    // probe ignores a tier pinned to a model of its own and this fails.
    it("is stage 1's spec as it will run, and the providers the scan's models are on", () => {
      const got = doctorRouteOf(
        {
          result: { ok: true, route },
          surface: "app",
          tiers: {
            light: "made-up/large-3:low",
            standard: "other-one/big:medium",
            deep: "made-up/large-3:high",
          },
        },
        "standard",
        { tiers: { light: ":low", standard: "other-one/big:medium", deep: ":high" } },
      );
      // The provider and credential are the probed model's: nothing the
      // route knows of its own provider is said of another.
      // MUTATION: return the route's provider, providerName and credential
      // whatever the tier's spec names — this fails, and the doctor shows one
      // provider's token life beside another provider's model.
      expect(got).toEqual({
        ok: true,
        model: "other-one/big:medium",
        provider: "other-one",
        providerName: "other-one",
        credential: "credential unknown",
        providers: ["made-up", "other-one"],
      });
      // a tier on the route's own provider keeps the route's words
      expect(
        doctorRouteOf(
          {
            result: { ok: true, route },
            surface: "app",
            tiers: { light: "x", standard: "made-up/large-3:medium", deep: "y" },
          },
          "standard",
        ),
      ).toMatchObject({
        provider: "made-up",
        providerName: "Made Up",
        credential: "signed in with pi",
      });
    });

    it("with no tier specs it is the route's own model", () => {
      expect(
        doctorRouteOf({ result: { ok: true, route }, surface: "app" }, "standard"),
      ).toMatchObject({
        ok: true,
        model: "made-up/large-3",
        providers: ["made-up"],
      });
    });

    it("an unknown route and a refused one are their reasons, never a model", () => {
      expect(
        doctorRouteOf(
          { result: null, surface: "app", refusal: "the scan sandbox could not be asked: x" },
          "standard",
        ),
      ).toEqual({ ok: false, error: "the scan sandbox could not be asked: x" });
      expect(
        doctorRouteOf(
          {
            result: { ok: false, refusal: { code: "no-credential" } },
            surface: "app",
            refusal: "no pi login in the companion's pi home",
          },
          "standard",
        ),
      ).toEqual({ ok: false, error: "no pi login in the companion's pi home" });
    });
  });

  it("a foreground start on another model than the sandbox's plan says why and what to do", () => {
    const cred = { kind: "api_key", origin: "stored", subscription: false } as const;
    const text = foregroundMismatch(
      { spec: "made-up/large-3", providerName: "Made Up", credential: cred },
      { spec: "other-one/big", providerName: "Other One", credential: cred },
    );
    expect(text).toMatch(/this machine's pi login, where it runs on made-up\/large-3 \(Made Up/);
    expect(text).toMatch(/companion's login and runs on other-one\/big \(Other One/);
    expect(text).toMatch(/without --foreground/);
    expect(text).toMatch(/--sandbox host/);
  });
});

describe("where the sandbox defaults to the host", () => {
  const docker =
    (up: boolean): DockerRunner =>
    async (a) =>
      a[0] === "version" ? (up ? { ...OK, stdout: "27\n" } : fail("Cannot connect")) : fail("x");

  it("inside the companion container (its env says so): host, with the reason", async () => {
    expect(
      await effectiveSandbox(SANDBOX, {
        env: { [IN_COMPANION_ENV]: "1" },
        exists: () => false,
        docker: docker(true),
      }),
    ).toEqual({
      sandbox: { ...SANDBOX, sandbox: "host" },
      note: "inside the companion container — [scan] sandbox defaults to host there",
    });
  });

  it("no docker and a /workspace mount: the companion container too", async () => {
    const r = await effectiveSandbox(SANDBOX, {
      env: {},
      exists: (p) => p === "/workspace",
      docker: docker(false),
    });
    expect(r.sandbox.sandbox).toBe("host");
    expect(r.note).toMatch(/companion container/);
  });

  it("docker reachable, or no /workspace: the configured default stands", async () => {
    expect(
      (await effectiveSandbox(SANDBOX, { env: {}, exists: () => true, docker: docker(true) }))
        .sandbox.sandbox,
    ).toBe("docker");
    expect(
      (await effectiveSandbox(SANDBOX, { env: {}, exists: () => false, docker: docker(false) }))
        .sandbox.sandbox,
    ).toBe("docker");
  });

  it("an explicit [scan] sandbox is never overridden", async () => {
    const set = { ...SANDBOX, sandbox_set: true };
    expect(
      await effectiveSandbox(set, {
        env: { [IN_COMPANION_ENV]: "1" },
        exists: () => true,
        docker: docker(false),
      }),
    ).toEqual({ sandbox: set });
  });

  it("the doctor says why", () => {
    const text = renderDoctor({
      ok: true,
      sandbox: "host",
      note: "inside the companion container — [scan] sandbox defaults to host there",
      reviewed_repo: "/r",
      checks: [],
    });
    expect(text.split("\n")[0]).toBe(
      "Scan sandbox: host (inside the companion container — [scan] sandbox defaults to host there)",
    );
  });

  it("the companion's pi carries the env that says so", () => {
    const cfg = resolveCompanionPaths({ ...COMPANION_DEFAULTS, repo_dir: "/host/rs" }, "/host/rs");
    const lc = new CompanionLifecycle(
      cfg,
      async () => OK,
      { HOME: "/host/home" },
      () => {},
    );
    expect(lc.piEnvPrefix()).toContain(`${IN_COMPANION_ENV}=1`);
  });
});

describe("qcr scan rebuild", () => {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;

  it("builds [scan] image alone, stamped — no container is removed, stopped or started", async () => {
    const { docker, calls } = fakeDocker([(a) => (a[0] === "build" ? OK : undefined)]);
    const r = await buildScanImage({
      docker,
      image: "qcr-companion",
      buildContext: "/host/rs",
      exists: () => true,
      stamp: () => "abcd",
    });
    expect(r).toEqual({ ok: true, image: "qcr-companion", stamp: "abcd" });
    expect(calls).toEqual([
      [
        "build",
        "-t",
        "qcr-companion",
        "-f",
        "/host/rs/docker/companion/Dockerfile",
        "--build-arg",
        `COMPANION_UID=${uid}`,
        "--build-arg",
        "BUILD_SHA=abcd",
        "/host/rs",
      ],
    ]);
  });

  it("refuses before docker when the app is not built", async () => {
    const { docker, calls } = fakeDocker([]);
    const r = await buildScanImage({
      docker,
      image: "img",
      buildContext: "/host/rs",
      exists: () => false,
      stamp: () => "abcd",
    });
    expect(r).toMatchObject({ ok: false, errors: [expect.stringMatching(/npm run build/)] });
    expect(calls).toEqual([]);
  });

  it("a failed build is a refusal with docker's reason", async () => {
    const { docker } = fakeDocker([(a) => (a[0] === "build" ? fail("no space left") : undefined)]);
    expect(
      await buildScanImage({
        docker,
        image: "img",
        buildContext: "/c",
        exists: () => true,
        stamp: () => "s",
      }),
    ).toEqual({ ok: false, errors: ["docker build img failed: no space left"] });
  });
});
