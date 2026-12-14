// The release image's one entrypoint (docker/entrypoint.sh): mode dispatch,
// executed against a fake app root - a scratch /opt/qcr with stub dist files,
// a fake tmux and a scratch HOME - so no image, no docker and no model is
// involved. What it pins:
//   - the dispatch: cli is the default, every mode name selects its mode, and
//     the qcr verbs that share a mode's name (install where, companion up) go
//     to the cli;
//   - every mode refuses to start when config.toml [pi] version differs from
//     the installed pi package;
//   - the daemon mode carries the prune of the retired global bash-guard entry
//     and the 0444 reviewer stub, and no mode asks for a global pi CLI
//     (the image's one pi is node_modules/.bin/pi); the per-call cli mode registers no bash-guard and
//     instead runs the model's tools as another uid (the entrypoint's
//     privilege drop, the engine's setpriv launch, and - in a user namespace,
//     where available - the kernel refusing the tools the token holder's
//     /proc);
//   - <root>/state must be writable, and a cli mode's stdout is the command's.
import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config.js";
import { loginInPi } from "../src/scanbox.js";
import { toolIsolation } from "@quickchatai/pi-quickreview/src/engine/tooluid.js";
import { LoginLockHeld, acquireLoginLock } from "../src/loginrefresh/lock.js";
import { holdRefresher } from "../src/loginrefresh/handover.js";
import {
  LEGACY_LOCK_FILE,
  LOCK_FILE,
  LoginRefresher,
  type RefreshFn,
} from "../src/loginrefresh/refresher.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRYPOINT = join(root, "docker", "entrypoint.sh");
const read = (rel: string): string => readFileSync(join(root, rel), "utf8");
const cfg = parseConfig(read("config.example.toml"));
const PKG = cfg.pi.package;
const VERSION = cfg.pi.version;
const MODES = [
  "install",
  "mint",
  "cli",
  "daemon",
  "worker",
  "tui",
  "companion",
  "login",
  "home",
] as const;

interface Rig {
  dir: string;
  app: string;
  home: string;
  bin: string;
  env: NodeJS.ProcessEnv;
}

const rigs: Rig[] = [];
afterEach(() => {
  for (const r of rigs.splice(0)) {
    // what the namespace's uids created is owned by uids the test is not
    if (r.dir.startsWith(NS_BASE)) spawnSync(NS[0]!, [...NS.slice(1), "rm", "-rf", r.dir]);
    if (existsSync(join(r.app, "state"))) chmodSync(join(r.app, "state"), 0o755);
    rmSync(r.dir, { recursive: true, force: true });
  }
});

function put(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
}

/** A scratch /opt/qcr holding the real script's inputs and stub dist files. */
function rig(base = tmpdir()): Rig {
  const dir = mkdtempSync(join(base, "qcr-entrypoint-"));
  const app = join(dir, "opt-qcr");
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  for (const d of [app, home, bin]) mkdirSync(d, { recursive: true });
  mkdirSync(join(app, "state"));
  for (const f of [
    "scripts/install-locator.sh",
    "scripts/install-wrapper.sh",
    "scripts/launcher-common.sh",
    "scripts/image-from-package.mjs",
    "scripts/qcr-host.sh",
    "config.example.toml",
    "docker/vm/tmux.conf",
    "docker/pi-settings-lib.cjs",
  ]) {
    mkdirSync(dirname(join(app, f)), { recursive: true });
    copyFileSync(join(root, f), join(app, f));
  }
  copyFileSync(join(root, "deploy/reviewer/AGENTS.override.md"), join(dir, "stub.md"));
  // the installed pi (the pinned version, nothing else of pi's package is needed)
  put(join(app, "node_modules", PKG, "package.json"), JSON.stringify({ version: VERSION }));
  put(join(app, "extensions/cli/bash-guard.ts"), "// stub\n");
  // dist stubs: each reports who ran, with which argv, on which stdout
  put(
    join(app, "dist/src/cli.js"),
    `console.log(JSON.stringify({ ran: "cli", argv: process.argv.slice(2) }));\n`,
  );
  put(
    join(app, "dist/src/wire.js"),
    `console.log(JSON.stringify({ ran: "wire", argv: process.argv.slice(2), openai: process.env.OPENAI_API_KEY ?? null, names: Object.keys(process.env).sort() }));\n`,
  );
  put(
    join(app, "dist/src/scanbox.js"),
    `export const loginInPi = (p, pi) => ["sh", "-c", "echo login:" + (p ?? "none") + " " + pi];\n`,
  );
  put(join(app, "scripts/mint-token.sh"), "#!/bin/sh\necho ghs_faketoken\n", 0o755);
  put(
    join(app, "package.json"),
    JSON.stringify({
      version: "4.5.6",
      repository: { url: "git+https://github.com/Acme/Widgets.git" },
    }),
  );
  // a tmux that only says what it was asked, and has no session yet
  put(
    join(bin, "tmux"),
    `#!/bin/sh\necho "tmux $*" >> "${dir}/tmux.log"\n[ "$1" = has-session ] && exit 1\nexit 0\n`,
    0o755,
  );
  // the bot's setid helper, as a stand-in that switches nothing: it
  // records its switches and runs the command after `--`
  put(
    join(bin, "setid-helper"),
    `#!/bin/sh\necho "$*" >> "${dir}/helper.log"\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n`,
    0o755,
  );
  const r: Rig = {
    dir,
    app,
    home,
    bin,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      QCR_APP_ROOT: app,
      QCR_SETID_HELPER: join(bin, "setid-helper"),
      // the image's tool gid (docker/Dockerfile ENV): here the runner's own, a
      // group the "daemon" is in, as the run spec's --group-add makes it
      QCR_IMAGE_TOOL_GID: String(process.getgid?.() ?? 1000),
    },
  };
  rigs.push(r);
  return r;
}

function run(
  r: Rig,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): { status: number | null; stdout: string; stderr: string } {
  const out = spawnSync(ENTRYPOINT, args, {
    env: { ...r.env, ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: out.status, stdout: out.stdout, stderr: out.stderr };
}

/** A daemon's config home: the example config, as the locator will find it. */
function withConfig(r: Rig, text = read("config.example.toml")): NodeJS.ProcessEnv {
  const file = join(r.dir, "config-home", "config.toml");
  put(file, text);
  return { QCR_CONFIG: file };
}

const settings = (r: Rig): { extensions: string[]; [k: string]: unknown } =>
  JSON.parse(readFileSync(join(r.home, ".pi/agent/settings.json"), "utf8")) as {
    extensions: string[];
  };
const GUARD = (r: Rig): string => join(r.app, "extensions/cli/bash-guard.ts");

describe("dispatch", () => {
  it("cli is the default, and stdout is the command's alone", () => {
    const r = rig();
    const out = run(r, ["version", "--json"]);
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({ ran: "cli", argv: ["version", "--json"] });
    // the provisioning said what it did, on stderr
    expect(out.stderr).toContain("pi extensions registered");
  });

  it("an explicit cli mode drops its own name; a flag first is still the cli", () => {
    const r = rig();
    expect(JSON.parse(run(r, ["cli", "review", "--preview"]).stdout).argv).toEqual([
      "review",
      "--preview",
    ]);
    expect(JSON.parse(run(r, ["--help"]).stdout).argv).toEqual(["--help"]);
  });

  it("the qcr verbs that share a mode's name go to the cli when they have arguments", () => {
    const r = rig();
    expect(JSON.parse(run(r, ["install", "where"]).stdout).argv).toEqual(["install", "where"]);
    expect(JSON.parse(run(r, ["install", "migrate"]).stdout).argv).toEqual(["install", "migrate"]);
    expect(JSON.parse(run(r, ["companion", "up"]).stdout).argv).toEqual(["companion", "up"]);
    // tui is both; it reaches the cli's tui verb with its arguments
    expect(JSON.parse(run(r, ["tui", "overseer"]).stdout).argv).toEqual(["tui", "overseer"]);
  });

  it("worker is a stub: nothing on stdout, a refusal on stderr", () => {
    const out = run(rig(), ["worker"]);
    expect(out.status).toBe(64);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("not shipped");
  });

  it("install prints the pinned installer on stdout and nothing else", () => {
    const out = run(rig(), ["install"]);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain("ghcr.io/acme/widgets:4.5.6");
    expect(out.stdout).toContain('mv -f "$tmp" "$dest/qcr"');
  });
  it("mint prints the token and nothing else, and touches no state", () => {
    const r = rig();
    rmSync(join(r.app, "state"), { recursive: true });
    const out = run(r, ["mint"]);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe("ghs_faketoken\n");
    expect(existsSync(join(r.app, "state"))).toBe(false);
  });

  it("login hands pi's /login script to sh, with the provider", () => {
    const r = rig();
    const pi = join(r.app, "node_modules/.bin/pi");
    expect(run(r, ["login"]).stdout).toBe(`login:none ${pi}\n`);
    expect(run(r, ["login", "openai-codex"]).stdout).toBe(`login:openai-codex ${pi}\n`);
  });

  // On a single box the daemon reads the login the stack mounts for it, not
  // its container's own pi home: a login made by hand here must land there.
  // MUTATION: drop the PI_CODING_AGENT_DIR export from mode_login — the
  // login's pi runs on the container's own home and this fails.
  it("login signs in where the daemon reads its login when the stack hands it one", () => {
    const r = rig();
    put(
      join(r.app, "dist/src/scanbox.js"),
      `export const loginInPi = () => ["sh", "-c", 'echo "agent:\${PI_CODING_AGENT_DIR:-own}"'];\n`,
    );
    const shared = join(r.dir, "shared-login");
    mkdirSync(shared);
    chmodSync(shared, 0o700);
    const out = run(r, ["login"], { QCR_LOGIN_DIR: shared });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe(`agent:${shared}\n`);
    expect(out.stderr).toContain(shared);
    // the person's own pi home on the host is not re-shared with the login group
    expect(statSync(shared).mode & 0o777).toBe(0o700);
    // with none handed over, the container's own pi home, as before
    expect(run(r, ["login"]).stdout).toBe("agent:own\n");
    // a relative value names nothing (src/loginrefresh/supervisor.ts loginDirOf)
    expect(run(r, ["login"], { QCR_LOGIN_DIR: "shared-login" }).stdout).toBe("agent:own\n");
    // one the caller cannot write is refused with the way that works
    const gone = run(r, ["login"], { QCR_LOGIN_DIR: join(r.dir, "missing") });
    expect(gone.status).not.toBe(0);
    expect(gone.stderr).toContain("qcr login");
  });

  // `docker exec` into a running bot: the daemon's tmux server is already up,
  // started with the daemon's environment, and a session made on it runs in
  // that environment (tmux copies only a few named variables from the
  // client), not the login's PI_CODING_AGENT_DIR. The fake tmux below plays
  // that server on the socket dir it was started under ($TMUX_TMPDIR), and on
  // the socket $TMUX names, which tmux prefers; a server on a socket dir of
  // its own is started from the caller's environment.
  // MUTATION: drop the TMUX_TMPDIR export from mode_login — the login's pi
  // runs on the daemon's server, signs in to the container's own pi home, and
  // this fails.
  it("login in a container whose tmux server already runs still signs in where the daemon reads its login", () => {
    const r = rig();
    const seen = join(r.dir, "tmux-dir");
    // where the daemon's tmux server keeps its socket
    const daemonTmux = join(r.dir, "tmux");
    mkdirSync(daemonTmux);
    put(
      join(r.bin, "tmux"),
      [
        "#!/bin/sh",
        `echo "\${TMUX_TMPDIR:-}" > ${JSON.stringify(seen)}`,
        `[ -z "\${TMUX:-}" ] && [ "\${TMUX_TMPDIR:-/tmp}" != ${JSON.stringify(daemonTmux)} ] && [ -d "$TMUX_TMPDIR" ] || unset PI_CODING_AGENT_DIR`,
        '[ "$1" = new-session ] || exit 0',
        "shift 4",
        'exec "$@"',
        "",
      ].join("\n"),
      0o755,
    );
    const script = `tmux new-session -d -s qcr-login sh -c 'echo "agent:\${PI_CODING_AGENT_DIR:-own}"'`;
    put(
      join(r.app, "dist/src/scanbox.js"),
      `export const loginInPi = () => ["sh", "-c", ${JSON.stringify(script)}];\n`,
    );
    const shared = join(r.dir, "shared-login");
    mkdirSync(shared);
    const out = run(r, ["login"], {
      QCR_LOGIN_DIR: shared,
      TMUX_TMPDIR: daemonTmux,
      TMUX: `${daemonTmux}/tmux-1000/default,1,0`,
    });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toBe(`agent:${shared}\n`);
    // the login's own server dir, under the daemon's, is gone once pi has exited
    const dir = readFileSync(seen, "utf8").trim();
    expect(dirname(dir)).toBe(daemonTmux);
    expect(existsSync(dir)).toBe(false);
  });

  it("login runs the script scanbox builds: pi's own /login in a tmux session", () => {
    // the stub above stands in for dist/src/scanbox.js; the real one:
    const [sh, c, script] = loginInPi("openai-codex");
    expect([sh, c]).toEqual(["sh", "-c"]);
    expect(script).toContain("tmux new-session -d -s");
    expect(script).toContain("/login openai-codex");
    expect(read("docker/entrypoint.sh")).toContain(
      'loginInPi(process.argv[2] || undefined, process.argv[1] + "/node_modules/.bin/pi")[2]',
    );
    // …on the image's one pi, never a pi on the PATH
    expect(loginInPi(undefined, "/opt/qcr/node_modules/.bin/pi")[2]).toContain(
      'tmux new-session -d -s "$s" /opt/qcr/node_modules/.bin/pi --no-approve ||',
    );
    // …and a pi path that is not plain is one quoted word: its shell words stay inert
    expect(loginInPi(undefined, "pi; rm -rf /")[2]).toContain(
      `tmux new-session -d -s "$s" 'pi; rm -rf /' --no-approve ||`,
    );
  });
});

// The home: a bare `qcr` on an image-only install (scripts/qcr-host.sh runs
// this mode with the login volume at pi's agent dir).
describe("home mode", () => {
  it("opens the home through the cli's home verb, unsplit, with pi's exit code", () => {
    const r = rig();
    put(
      join(r.app, "dist/src/cli.js"),
      `console.log(JSON.stringify({ argv: process.argv.slice(2), uid: process.env.QCR_TOOL_UID ?? null, req: process.env.QCR_TOOL_UID_REQUIRED ?? null }));\nprocess.exitCode = 3;\n`,
    );
    const out = run(r, ["home"]);
    expect(out.status, out.stderr).toBe(3);
    expect(JSON.parse(out.stdout)).toEqual({ argv: ["home"], uid: null, req: null });
  });

  // MUTATION: exec the cli in mode_home (no share_login after it) — this fails.
  it("shares a login the home's device login wrote with the login group, as the login mode does", () => {
    const r = rig();
    const auth = join(r.home, ".pi", "agent", "auth.json");
    put(
      join(r.app, "dist/src/cli.js"),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(auth)}, "{}", { mode: 0o600 });\nconsole.log("{}");\n`,
    );
    const out = run(r, ["home"]);
    expect(out.status, out.stderr).toBe(0);
    expect(statSync(auth).mode & 0o777).toBe(0o660);
  });

  // pi keeps programs of its own in its agent dir (the tools it fetches into
  // bin/): sharing the login opens them to the group without taking away
  // their execute bit, while the login's files lose any bit for others.
  // MUTATION: chmod every file 0660 in share_login again — the helper is no
  // longer executable and this fails.
  it("sharing the login keeps pi's own programs executable", () => {
    const r = rig();
    const agent = join(r.home, ".pi", "agent");
    const auth = join(agent, "auth.json");
    const tool = join(agent, "bin", "fd");
    put(
      join(r.app, "dist/src/cli.js"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        `mkdirSync(${JSON.stringify(join(agent, "bin"))}, { recursive: true });`,
        `writeFileSync(${JSON.stringify(auth)}, "{}", { mode: 0o644 });`,
        `writeFileSync(${JSON.stringify(tool)}, "#!/bin/sh\\n", { mode: 0o755 });`,
        'console.log("{}");',
        "",
      ].join("\n"),
    );
    const out = run(r, ["home"]);
    expect(out.status, out.stderr).toBe(0);
    expect(statSync(auth).mode & 0o777).toBe(0o660);
    expect(statSync(tool).mode & 0o777).toBe(0o770);
  });
});

describe("the pi pin", () => {
  it.each(MODES)("%s refuses to start when the installed pi is not the pinned version", (mode) => {
    const r = rig();
    put(join(r.app, "node_modules", PKG, "package.json"), JSON.stringify({ version: "9.9.9" }));
    const out = run(r, [mode], withConfig(r));
    expect(out.status, mode).not.toBe(0);
    expect(out.stderr).toContain("pi version mismatch");
    expect(out.stderr).toContain(`[pi] version is ${VERSION}`);
    expect(out.stderr).toContain("9.9.9 is installed");
    // nothing ran: no provisioning, no handover, no tmux
    expect(out.stdout).toBe("");
    expect(existsSync(join(r.home, ".pi"))).toBe(false);
    expect(existsSync(join(r.dir, "tmux.log"))).toBe(false);
  });

  it("the config that is read is the located one, not the baked example", () => {
    const r = rig();
    const bumped = read("config.example.toml").replace(
      `version = "${VERSION}"`,
      'version = "1.3.1"  # a config that moved ahead of the image',
    );
    expect(bumped).not.toBe(read("config.example.toml"));
    const bad = run(r, ["version"], withConfig(r, bumped));
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain("[pi] version is 1.3.1");
    // …and without a config at all, the baked example answers
    expect(run(r, ["version"]).status).toBe(0);
  });

  // TOML allows whitespace before a table header and inside its brackets.
  // MUTATION: match the header at column 0 only (`/^\[/`) in toml_pi — the
  // indented pin is skipped, the example's answers, and this fails.
  it("an indented [pi] header still names the pin, and an indented table after it ends it", () => {
    const r = rig();
    const example = read("config.example.toml");
    const indented = example
      .replace(/^\[pi\]$/m, "  [ pi ]  # indented")
      .replace(`version = "${VERSION}"`, 'version = "1.3.1"');
    expect(indented).not.toBe(example);
    const bad = run(r, ["version"], withConfig(r, indented));
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain("[pi] version is 1.3.1");
    // a [pi] with no version, then an indented table that has one: not pi's
    const borrowed = example
      .replace(`version = "${VERSION}"\n`, "")
      .replace(/^\[pi\]$/m, '[pi]\n  [other]\nversion = "1.3.1"\n[pi.more]');
    const ok = run(r, ["version"], withConfig(r, borrowed));
    expect(ok.status, ok.stderr).toBe(0);
  });

  // TOML's literal strings ('…') are as valid as basic ones ("…").
  // MUTATION: strip only double quotes in toml_pi — the quotes stay on the
  // value, the matching pin reads as a mismatch, and this fails.
  it("a pin spelled as TOML literal strings matches the installed pi", () => {
    const r = rig();
    const literal = read("config.example.toml")
      .replace(`version = "${VERSION}"`, `version = '${VERSION}'  # literal`)
      .replace(`package = "${PKG}"`, `package = '${PKG}'`);
    const out = run(r, ["version"], withConfig(r, literal));
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout).argv).toEqual(["version"]);
  });

  it("a missing pi is a refusal too", () => {
    const r = rig();
    rmSync(join(r.app, "node_modules", PKG), { recursive: true });
    const out = run(r, ["version"]);
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain("pi is not installed");
  });

  it("a package name that is not an npm name never becomes a path", () => {
    const r = rig();
    const evil = read("config.example.toml").replace(`package = "${PKG}"`, 'package = "../../x"');
    const out = run(r, ["version"], withConfig(r, evil));
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain("is not an npm package name");
  });

  it("the daemon names a config that is not there instead of falling back", () => {
    const r = rig();
    const out = run(r, ["daemon"], { QCR_CONFIG: join(r.dir, "nope", "config.toml") });
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain("FATAL: config not found");
    expect(out.stderr).toContain("nope/config.toml");
  });
});

describe("state", () => {
  it.skipIf(process.getuid?.() === 0)(
    "an unwritable <root>/state is FATAL, in every mode that writes",
    () => {
      const r = rig();
      chmodSync(join(r.app, "state"), 0o555);
      const out = run(r, ["version"]);
      expect(out.status).not.toBe(0);
      expect(out.stderr).toContain("state is not writable");
    },
  );

  it("<root>/state is created when the app root lacks it, and no symlink is made", () => {
    const r = rig();
    rmSync(join(r.app, "state"), { recursive: true });
    expect(run(r, ["version"]).status).toBe(0);
    expect(statSync(join(r.app, "state")).isDirectory()).toBe(true);
  });
});

describe("daemon mode", () => {
  it("registers no extension in pi's global settings, pre-trusts the app root and execs wire.js", () => {
    const r = rig();
    const out = run(r, ["daemon"], withConfig(r));
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout)).toMatchObject({ ran: "wire", argv: [] });
    const s = settings(r);
    expect(s.extensions).toEqual([
      "-builtin:mcp",
      "-builtin:codemode",
      "-builtin:tool-search",
      "-builtin:llama.cpp",
    ]);
    expect(s.defaultProjectTrust).toBe("always");
    const trust = JSON.parse(readFileSync(join(r.home, ".pi/agent/trust.json"), "utf8")) as Record<
      string,
      boolean
    >;
    expect(trust[r.app]).toBe(true);
    // the lens tool's agent dir (<agent dir>/agents) -> the built agents
    expect(readlinkSync(join(r.home, ".pi/agent/agents"))).toBe(join(r.app, "state/agents"));
    expect(readFileSync(join(r.dir, "tmux.log"), "utf8")).toBe(
      "tmux start-server\ntmux has-session -t main\ntmux new-session -d -s main\n",
    );
  });

  it("is idempotent and prunes an extension that is no longer on disk", () => {
    const r = rig();
    put(
      join(r.home, ".pi/agent/settings.json"),
      JSON.stringify({ extensions: ["/gone/pi-memory/index.ts"], theme: "mine" }),
    );
    run(r, ["daemon"], withConfig(r));
    const first = settings(r);
    expect(first.extensions).not.toContain("/gone/pi-memory/index.ts");
    expect(first["theme"]).toBe("mine");
    run(r, ["daemon"], withConfig(r));
    expect(settings(r).extensions).toEqual(first.extensions);
  });

  it("prunes the global bash-guard entry an older image merged onto the pihome volume", () => {
    const r = rig();
    put(
      join(r.home, ".pi/agent/settings.json"),
      JSON.stringify({ extensions: [GUARD(r), "/gone/other.ts"], theme: "mine" }),
    );
    const out = run(r, ["daemon"], withConfig(r));
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout + out.stderr).toContain("bash-guard is no longer global");
    const s = settings(r);
    expect(s.extensions).not.toContain(GUARD(r));
    expect(s["theme"]).toBe("mine");
    // the guard rides the sessions as a factory, so its file is no boot requirement
    rmSync(GUARD(r));
    expect(run(r, ["daemon"], withConfig(r)).status).toBe(0);
  });

  it("boots without pi's examples: the lens tool is ours, nothing of pi's package but the pin is asked for", () => {
    const r = rig();
    expect(existsSync(join(r.app, "node_modules", PKG, "examples"))).toBe(false);
    const out = run(r, ["daemon"], withConfig(r));
    expect(out.stderr).not.toContain("examples/extensions/subagent");
  });

  it("asks for no global pi CLI: the one pi is node_modules'", () => {
    const r = rig();
    const out = run(r, ["daemon"], withConfig(r));
    expect(out.status, out.stderr).toBe(0);
    const ep = read("docker/entrypoint.sh");
    expect(ep).not.toContain("npm root -g");
    expect(ep).not.toContain("global pi CLI");
  });

  it("installs the reviewer context stub 0444 into the app root, never anywhere else", () => {
    const r = rig();
    const src = join(r.app, "deploy/reviewer/AGENTS.override.md");
    mkdirSync(dirname(src), { recursive: true });
    copyFileSync(join(r.dir, "stub.md"), src);
    const out = run(r, ["daemon"], withConfig(r));
    expect(out.status, out.stderr).toBe(0);
    const dest = join(r.app, "AGENTS.override.md");
    expect(readFileSync(dest, "utf8")).toBe(read("deploy/reviewer/AGENTS.override.md"));
    expect(statSync(dest).mode & 0o777).toBe(0o444);
    // a stale copy is replaced; one already right is left alone
    chmodSync(dest, 0o644);
    writeFileSync(dest, "stale\n");
    run(r, ["daemon"], withConfig(r));
    expect(readFileSync(dest, "utf8")).toBe(read("deploy/reviewer/AGENTS.override.md"));
    expect(statSync(dest).mode & 0o777).toBe(0o444);
    const before = statSync(dest).mtimeMs;
    run(r, ["daemon"], withConfig(r));
    expect(statSync(dest).mtimeMs).toBe(before);
    expect(existsSync(join(r.app, "AGENTS.md"))).toBe(false);
  });

  it("an image that baked the stub in place (read-only, same bytes) boots without touching it", () => {
    const r = rig();
    const dest = join(r.app, "AGENTS.override.md");
    copyFileSync(join(r.dir, "stub.md"), dest);
    chmodSync(dest, 0o444);
    chmodSync(r.app, 0o555);
    try {
      const out = run(r, ["daemon"], withConfig(r));
      expect(out.status, out.stderr).toBe(0);
      expect(out.stderr).not.toContain("WARNING: reviewer context stub");
    } finally {
      chmodSync(r.app, 0o755);
    }
  });

  it("with no stub anywhere it says so and boots (sessions load the full guide)", () => {
    const r = rig();
    const out = run(r, ["daemon"], withConfig(r));
    expect(out.status, out.stderr).toBe(0);
    expect(out.stderr).toContain("WARNING: reviewer context stub not found");
  });

  it("wires the git credential helper to mint-token.sh and the OpenAI key from the secrets mount", () => {
    const r = rig();
    const secrets = join(r.dir, "secrets");
    put(join(secrets, "openai_api_key"), "sk-test\n");
    const out = run(r, ["daemon"], { ...withConfig(r), QCR_SECRETS_MOUNT: secrets });
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout).openai).toBe("sk-test");
    const gitconfig = readFileSync(join(r.home, ".gitconfig"), "utf8");
    expect(gitconfig).toContain(`${r.app}/scripts/mint-token.sh`);
    // <config home>/secrets -> the mount, where the install locator looks
    expect(readlinkSync(join(r.home, ".config/qcr/default/secrets"))).toBe(secrets);
  });

  // A model key under secrets/model-env is the daemon's loader's to read
  // (src/modelenv.ts) and a worker's own process's to hold: an export here
  // would put it in the tmux server and the login refresher too.
  // MUTATION: add a loop to mode_daemon that exports every file under
  // "$secrets/model-env" by its name — PROV_API_KEY is in the daemon's
  // environment and this fails.
  it("exports no variable of the secrets dir's model env: the older key file alone, as it always was", () => {
    const r = rig();
    const secrets = join(r.dir, "secrets");
    put(join(secrets, "openai_api_key"), "sk-test\n");
    put(join(secrets, "model-env", "PROV_API_KEY"), "value-one\n");
    put(join(secrets, "model-env", "PROV_REGION"), "eu-north-1\n");
    const out = run(r, ["daemon"], { ...withConfig(r), QCR_SECRETS_MOUNT: secrets });
    expect(out.status, out.stderr).toBe(0);
    const ran = JSON.parse(out.stdout) as { openai: string | null; names: string[] };
    expect(ran.openai).toBe("sk-test");
    expect(ran.names).not.toContain("PROV_API_KEY");
    expect(ran.names).not.toContain("PROV_REGION");
    expect(out.stdout + out.stderr).not.toContain("value-one");
    // and the script reads that directory nowhere: it names it in comments only
    const code = read("docker/entrypoint.sh")
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    expect(code).not.toContain("model-env");
    expect(code.match(/^[ \t]*export [A-Z_]*API_KEY\b.*$/gm)).toEqual([
      "    export OPENAI_API_KEY",
    ]);
  });

  it("starts no OpenViking and builds nothing at boot", () => {
    const text = read("docker/entrypoint.sh");
    expect(text).not.toMatch(/openviking-server|openviking-provision|openviking-reembed/);
    expect(text).not.toMatch(/npm (ci|run build|install)/);
    expect(text).not.toMatch(/\bln\b[^\n]*\bstate\b/);
  });
});

// The always-on bot runs the model's tools as another uid. It starts
// as its own uid (so `docker exec` keeps landing as it) and reaches the tool uid
// through the image's setid helper, which the rig stands in for: a script that
// records its switches and runs the command after `--`.
describe("daemon mode: the model's tools run as another uid", () => {
  const report = (r: Rig): void =>
    put(
      join(r.app, "dist/src/wire.js"),
      `console.log(JSON.stringify({ ran: "wire", uid: process.env.QCR_TOOL_UID ?? null, gid: process.env.QCR_TOOL_GID ?? null, bin: process.env.QCR_SETPRIV_BIN ?? null, req: process.env.QCR_TOOL_UID_REQUIRED ?? null, umask: process.umask() }));\n`,
    );
  const gid = String(process.getgid?.() ?? 1000);

  it("probes the helper, then exports the tool uid, the image's tool gid and the helper", () => {
    const r = rig();
    report(r);
    const out = run(r, ["daemon"], { ...withConfig(r), QCR_TOOL_UID: "1", QCR_SETPRIV_BIN: "/x" });
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({
      ran: "wire",
      uid: "65534",
      gid,
      bin: join(r.bin, "setid-helper"),
      req: null,
      // the daemon keeps its umask: what it writes for a session stays its own
      umask: process.umask(),
    });
    // the probe: the tool uid, this gid, no groups, no capability, no new privileges
    expect(readFileSync(join(r.dir, "helper.log"), "utf8").trim()).toBe(
      `--reuid=65534 --regid=${gid} --clear-groups --inh-caps=-all --ambient-caps=-all --no-new-privs -- true`,
    );
    expect(out.stderr).toContain("the model's tools run as uid 65534");
    // QCR_TOOLS_AS names another tool uid
    const other = run(r, ["daemon"], { ...withConfig(r), QCR_TOOLS_AS: "4242" });
    expect(JSON.parse(other.stdout).uid).toBe("4242");
  });

  it("opens the directories the model's scripts write to its group, and nothing else", () => {
    const r = rig();
    report(r);
    for (const d of ["verdict", "commands", "wt"]) mkdirSync(join(r.app, d), { mode: 0o755 });
    chmodSync(join(r.app, "state"), 0o755);
    expect(run(r, ["daemon"], withConfig(r)).status).toBe(0);
    for (const d of ["state", "state/findings", "state/ledgers", "verdict", "commands"]) {
      const st = statSync(join(r.app, d));
      expect(st.mode & 0o070, d).toBe(0o070);
      // setgid: what either side makes there stays in the tool gid
      expect(st.mode & 0o2000, d).toBe(0o2000);
      expect(st.gid, d).toBe(process.getgid?.());
    }
    // sticky where the tool uid must not rename the daemon's entries (state.db,
    // the IPC run dir, the operator channel); not verdict/, where
    // commit-verdict.sh renames what the session's write tool staged
    for (const d of ["state", "commands"])
      expect(statSync(join(r.app, d)).mode & 0o1000, d).toBe(0o1000);
    expect(statSync(join(r.app, "verdict")).mode & 0o1000).toBe(0);
    // the worktrees stay the daemon's
    expect(statSync(join(r.app, "wt")).mode & 0o020).toBe(0);
  });

  it("refuses to start when the daemon is not in the image's tool gid", () => {
    // MUTATION: drop the `id -G` membership check — this fails
    const r = rig();
    report(r);
    const groups = new Set((process.getgroups?.() ?? []).map(String));
    let outside = 4749;
    while (groups.has(String(outside))) outside++;
    const out = run(r, ["daemon"], { ...withConfig(r), QCR_IMAGE_TOOL_GID: String(outside) });
    expect(out.status).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain(`not in the tool gid ${outside}`);
    expect(out.stderr).toContain(`--group-add ${outside}`);
  });

  it("refuses to start when the helper cannot switch, and runs nothing", () => {
    // MUTATION: make daemon_setid_helper return 0 when the probe fails — this fails
    const r = rig();
    report(r);
    put(join(r.bin, "setid-helper"), "#!/bin/sh\necho 'setresuid failed' >&2\nexit 1\n", 0o755);
    const out = run(r, ["daemon"], withConfig(r));
    expect(out.status).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("cannot run as another uid");
    expect(out.stderr).toContain("--group-add 4748");
    // a missing helper too
    const gone = run(r, ["daemon"], { ...withConfig(r), QCR_SETID_HELPER: join(r.dir, "nope") });
    expect(gone.status).toBe(1);
    expect(gone.stdout).toBe("");
  });

  it("the owner's explicit acceptance of the shared uid starts it, loudly, with no tool uid", () => {
    const r = rig();
    report(r);
    const out = run(r, ["daemon"], {
      ...withConfig(r),
      QCR_SETID_HELPER: join(r.dir, "nope"),
      QCR_ALLOW_SHARED_TOOL_UID: "1",
    });
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout)).toMatchObject({ uid: null, bin: null });
    expect(out.stderr).toContain("WARNING: the model's tools run as the daemon's own uid");
  });

  it("a tool uid equal to the daemon's, or not a number, is refused", () => {
    const r = rig();
    report(r);
    const me = String(process.getuid?.() ?? 1000);
    expect(run(r, ["daemon"], { ...withConfig(r), QCR_TOOLS_AS: me }).stderr).toContain(
      "must differ from the daemon's uid",
    );
    expect(run(r, ["daemon"], { ...withConfig(r), QCR_TOOLS_AS: "0" }).status).toBe(1);
  });

  it("`daemon --preflight` reads mounts and runs no model: no probe, no split", () => {
    const r = rig();
    put(
      join(r.app, "dist/src/preflight.js"),
      `console.log(JSON.stringify({ ran: "preflight" }));\n`,
    );
    put(join(r.bin, "setid-helper"), "#!/bin/sh\nexit 1\n", 0o755);
    const out = run(r, ["daemon", "--preflight"], withConfig(r));
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({ ran: "preflight" });
  });

  // The preflight's model check reads the secrets dir's model env with the
  // daemon's loader, in a container the daemon mode never set up.
  // MUTATION: exec the preflight without QCR_SECRETS_MOUNT — this fails.
  it("`daemon --preflight` is told where the secrets are mounted, as the daemon is", () => {
    const r = rig();
    put(
      join(r.app, "dist/src/preflight.js"),
      `console.log(JSON.stringify({ mount: process.env.QCR_SECRETS_MOUNT ?? null, openai: process.env.OPENAI_API_KEY ?? null }));\n`,
    );
    const secrets = join(r.dir, "secrets");
    put(join(secrets, "openai_api_key"), "sk-test\n");
    expect(JSON.parse(run(r, ["daemon", "--preflight"], withConfig(r)).stdout)).toEqual({
      mount: "/opt/quickreview/secrets",
      openai: null,
    });
    expect(
      JSON.parse(
        run(r, ["daemon", "--preflight"], { ...withConfig(r), QCR_SECRETS_MOUNT: secrets }).stdout,
      ),
    ).toEqual({ mount: secrets, openai: null });
  });
});

describe("per-call modes register no bash-guard (the uid split is checked below)", () => {
  it.each([
    ["cli", ["version"]],
    ["login", ["login"]],
    ["home", ["home"]],
  ] as const)("%s registers only the built-in disables", (_name, args) => {
    const r = rig();
    expect(run(r, [...args]).status).toBe(0);
    const s = settings(r);
    expect(s.extensions).toEqual([
      "-builtin:mcp",
      "-builtin:codemode",
      "-builtin:tool-search",
      "-builtin:llama.cpp",
    ]);
    expect(s.defaultProjectTrust).toBe("always");
    expect(s["tuiMode"]).toBe("regular");
  });

  it("no mode registers an extension globally", () => {
    const text = read("docker/entrypoint.sh");
    expect(text).not.toContain("QCR_PI_REQUIRE_EXT");
    expect(text).not.toContain("FATAL: pi extension missing");
  });
});

// A user namespace in which this test process is root and a range of other uids
// exists, so the privilege drop and the setpriv launch run for real. Absent on
// a host that forbids unprivileged namespaces: those tests skip.
const NS = [
  "unshare",
  "--user",
  "--map-user=0",
  "--map-users=auto",
  "--map-group=0",
  "--map-groups=auto",
  "--",
];
const hasNs = ((): boolean => {
  if (!existsSync("/dev/shm")) return false;
  const o = spawnSync(
    NS[0]!,
    [...NS.slice(1), "setpriv", "--reuid=1000", "--regid=1000", "--clear-groups", "id", "-u"],
    {
      encoding: "utf8",
    },
  );
  return o.status === 0 && o.stdout.trim() === "1000";
})();

/** Where a namespace rig lives: the namespace's uids cannot walk the test tmp
 * dir's path (it sits under a home directory), but they can walk /dev/shm. */
const NS_BASE = "/dev/shm";
const nsRig = (): Rig => {
  const r = rig(NS_BASE);
  // the test runner's PATH may lead through a home directory they cannot walk
  r.env["PATH"] = `${r.bin}:/usr/local/bin:/usr/bin:/bin`;
  return r;
};

/** The script, copied inside the rig, which the namespace's uids must traverse. */
function nsEntrypoint(r: Rig): string {
  chmodSync(r.dir, 0o755);
  const copy = join(r.app, "docker/entrypoint.sh");
  copyFileSync(ENTRYPOINT, copy);
  chmodSync(copy, 0o755);
  return copy;
}

describe("the model's tools run as another uid", () => {
  const ALLOW = { QCR_ALLOW_SHARED_TOOL_UID: "" };

  it("a cli start that is not root cannot split: it marks the uid as required and exports no tool uid", () => {
    const r = rig();
    put(
      join(r.app, "dist/src/cli.js"),
      `console.log(JSON.stringify({ uid: process.env.QCR_TOOL_UID ?? null, req: process.env.QCR_TOOL_UID_REQUIRED ?? null }));\n`,
    );
    const out = run(r, ["review"], { QCR_TOOL_UID: "1234", QCR_TOOL_GID: "1234", ...ALLOW });
    expect(out.status, out.stderr).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({ uid: null, req: "1" });
  });

  it("the cli and the daemon ask for the split; the companion, tui and login do not", () => {
    const text = read("docker/entrypoint.sh");
    expect(text).toMatch(
      /case "\$mode" in\n\s+cli\) ;;\n\s+daemon\) \[ "\$\{1:-\}" != --preflight \] \|\| return 0 ;;\n\s+\*\) return 0 ;;/,
    );
    const r = rig();
    put(
      join(r.app, "dist/src/cli.js"),
      `console.log(JSON.stringify({ uid: process.env.QCR_TOOL_UID ?? null, req: process.env.QCR_TOOL_UID_REQUIRED ?? null }));\n`,
    );
    // the companion mode never reaches cli.js; tui reaches it unsplit
    expect(JSON.parse(run(r, ["tui"]).stdout)).toEqual({ uid: null, req: null });
  });

  it("the engine's launch: setpriv to the tool uid, no capabilities, no new privileges", () => {
    const env = { QCR_TOOL_UID: "65534", QCR_TOOL_GID: "1000" };
    expect(
      toolIsolation("pi", ["-p", "--mode", "json"], env, (p) => p === "/usr/bin/setpriv"),
    ).toEqual({
      bin: "/usr/bin/setpriv",
      isolated: true,
      argv: [
        "--reuid=65534",
        "--regid=1000",
        "--clear-groups",
        "--inh-caps=-all",
        "--ambient-caps=-all",
        "--no-new-privs",
        "--",
        "pi",
        "-p",
        "--mode",
        "json",
      ],
    });
  });

  it("without the split nothing changes; with it required and absent, pi is refused", () => {
    expect(toolIsolation("pi", ["-p"], {})).toEqual({ bin: "pi", argv: ["-p"], isolated: false });
    const refused = toolIsolation("pi", ["-p"], { QCR_TOOL_UID_REQUIRED: "1" });
    expect(refused).toHaveProperty("refused");
    expect((refused as { refused: string }).refused).toContain("--cap-add SETUID");
    // the owner's explicit acceptance of the shared uid
    expect(
      toolIsolation("pi", ["-p"], { QCR_TOOL_UID_REQUIRED: "1", QCR_ALLOW_SHARED_TOOL_UID: "1" }),
    ).toEqual({ bin: "pi", argv: ["-p"], isolated: false });
  });

  it("a tool id that is not a non-zero number is refused, never passed to setpriv", () => {
    for (const bad of [
      { QCR_TOOL_UID: "0", QCR_TOOL_GID: "1000" },
      { QCR_TOOL_UID: "x", QCR_TOOL_GID: "1" },
      { QCR_TOOL_UID: "5" },
    ]) {
      expect(toolIsolation("pi", [], bad)).toHaveProperty("refused");
    }
  });

  it.skipIf(!hasNs)(
    "started as root it drops to the run uid with ambient setuid/setgid and exports the tool uid",
    () => {
      const r = nsRig();
      // the namespace's uids are not the test's own: the rig must be writable by them
      for (const d of [r.app, r.home, join(r.app, "state")]) chmodSync(d, 0o1777);
      const script = nsEntrypoint(r);
      put(
        join(r.app, "dist/src/cli.js"),
        `import { readFileSync } from "node:fs";
const status = readFileSync("/proc/self/status", "utf8");
const cap = (k) => status.split("\\n").find((l) => l.startsWith(k + ":")).split(/[ \t]+/)[1];
console.log(JSON.stringify({
  uid: process.getuid(), gid: process.getgid(), groups: process.getgroups(),
  toolUid: process.env.QCR_TOOL_UID, toolGid: process.env.QCR_TOOL_GID,
  required: process.env.QCR_TOOL_UID_REQUIRED ?? null, capAmb: cap("CapAmb"),
}));\n`,
      );
      const out = spawnSync(NS[0]!, [...NS.slice(1), script, "review"], {
        cwd: r.dir,
        env: { ...r.env, QCR_RUN_UID: "1000", QCR_RUN_GID: "1000", QCR_TOOL_UID: "0" },
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(out.status, out.stderr).toBe(0);
      const seen = JSON.parse(out.stdout) as Record<string, unknown>;
      expect(seen).toMatchObject({
        uid: 1000,
        gid: 1000,
        toolUid: "65534",
        toolGid: "1000",
        required: null,
      });
      // its gid, and the login group - nothing else
      expect(seen["groups"]).toEqual([4747, 1000]);
      expect(seen["capAmb"]).toBe("00000000000000c0"); // CAP_SETGID (6) and CAP_SETUID (7)
      // the files it provisioned are reachable by the tool uid through the shared gid
      expect(statSync(join(r.home, ".pi/agent/settings.json")).mode & 0o060).toBe(0o060);
    },
  );

  it.skipIf(!hasNs)("a tool uid equal to the run uid is refused at boot", () => {
    const r = nsRig();
    const out = spawnSync(NS[0]!, [...NS.slice(1), nsEntrypoint(r), "review"], {
      cwd: r.dir,
      env: { ...r.env, QCR_RUN_UID: "1000", QCR_RUN_GID: "1000", QCR_TOOLS_AS: "1000" },
      encoding: "utf8",
    });
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain("must differ from the run uid");
  });

  // The point of it all, end to end: a process like the Node one (run uid,
  // holding a secret in its environment, ambient setuid/setgid) starts "pi" the
  // way the engine does, and what pi runs cannot read that process.
  it.skipIf(!hasNs)("the kernel refuses the tools the token holder's /proc", () => {
    const probe =
      'echo "uid=$(id -u)"; grep -E "^(CapEff|CapPrm|CapAmb|NoNewPrivs):" /proc/self/status | tr -s "\\t " " "; ' +
      'cat "/proc/$HOLDER/environ" 2>&1 | head -c 200; echo; head -c 4 "/proc/$HOLDER/mem" 2>&1 | head -c 100';
    const iso = toolIsolation("sh", ["-c", probe], { QCR_TOOL_UID: "1001", QCR_TOOL_GID: "1000" });
    if ("refused" in iso) throw new Error(iso.refused);
    const holder = (launch: string[]): { status: number | null; stdout: string } => {
      const o = spawnSync(
        NS[0]!,
        [
          ...NS.slice(1),
          "setpriv",
          "--reuid=1000",
          "--regid=1000",
          "--clear-groups",
          "--inh-caps=+setuid,+setgid",
          "--ambient-caps=+setuid,+setgid",
          "--",
          "sh",
          "-c",
          // $$ is the holder, whose environment holds the secret; the launch
          // runs as its child, as pi does (the `;` stops sh exec'ing it)
          'HOLDER=$$ "$@"; exit $?',
          "holder",
          ...launch,
        ],
        {
          cwd: "/",
          env: { PATH: "/usr/bin:/bin", GITHUB_TOKEN: "ghs_secret" },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      return { status: o.status, stdout: o.stdout };
    };
    // control: the same probe, same uid as the holder - the secret is readable
    const same = holder(["sh", "-c", probe]);
    expect(same.stdout).toContain("uid=1000");
    expect(same.stdout).toContain("ghs_secret");
    // the split: other uid, nothing readable, no capabilities, no new privileges
    const split = holder([iso.bin, ...iso.argv]);
    expect(split.stdout).toContain("uid=1001");
    expect(split.stdout).not.toContain("ghs_secret");
    expect(split.stdout).toMatch(/Permission denied/);
    for (const cap of ["CapEff", "CapPrm", "CapAmb"])
      expect(split.stdout).toContain(`${cap}: 0000000000000000`);
    expect(split.stdout).toContain("NoNewPrivs: 1");
  });
});

describe("companion mode", () => {
  it("provisions pi, starts the tmux server, stays alive, and stops promptly on SIGTERM", async () => {
    const r = rig();
    const child = spawn(ENTRYPOINT, ["companion"], {
      env: { ...r.env, QCR_PI_DEFAULT_MODEL: "made-up/large-5:high" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const exited = new Promise<number | null>((res) => child.on("exit", (code) => res(code)));
    const log = join(r.dir, "tmux.log");
    for (let i = 0; i < 200 && !existsSync(log); i++) await new Promise((r2) => setTimeout(r2, 50));
    expect(existsSync(log), stderr).toBe(true);
    // The default-socket server stays up with no session, as the socket one does: the
    // companion e2e (scripts/companion-e2e.sh) and `tmux` over `docker exec` need it answering.
    // MUTATION: drop `\; set -s exit-empty off` from the default-socket branch — this fails.
    expect(readFileSync(log, "utf8")).toContain("tmux start-server ; set -s exit-empty off");
    const s = settings(r) as {
      extensions: string[];
      defaultModel?: string;
      enableSkillCommands?: boolean;
    };
    // the companion registers no global extension: companion-guard rides argv
    expect(s.extensions).toEqual([
      "-builtin:mcp",
      "-builtin:codemode",
      "-builtin:tool-search",
      "-builtin:llama.cpp",
    ]);
    expect(s.defaultModel).toBe("large-5");
    expect(s.enableSkillCommands).toBe(true);
    expect(readFileSync(join(r.home, ".tmux.conf"), "utf8")).toContain(
      "extended-keys-format csi-u",
    );
    expect(child.exitCode).toBeNull();
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
  });

  /** Start the companion mode with `model` as QCR_PI_DEFAULT_MODEL (or unset)
   * over a pi home seeded with `seed`, and read back the settings it left. */
  const companionSettings = async (
    model: string | undefined,
    seed: { auth?: unknown; settings?: unknown } = {},
  ): Promise<Record<string, unknown>> => {
    const r = rig();
    if (seed.auth !== undefined)
      put(join(r.home, ".pi/agent/auth.json"), JSON.stringify(seed.auth));
    if (seed.settings !== undefined)
      put(join(r.home, ".pi/agent/settings.json"), JSON.stringify(seed.settings));
    const env = { ...r.env };
    if (model !== undefined) env["QCR_PI_DEFAULT_MODEL"] = model;
    const child = spawn(ENTRYPOINT, ["companion"], { env, stdio: ["ignore", "ignore", "pipe"] });
    const exited = new Promise<number | null>((res) => child.on("exit", (code) => res(code)));
    const log = join(r.dir, "tmux.log");
    for (let i = 0; i < 200 && !existsSync(log); i++) await new Promise((r2) => setTimeout(r2, 50));
    const s = settings(r);
    child.kill("SIGTERM");
    await exited;
    return s;
  };

  // MUTATION: put fs.writeFileSync(trustFile, ...) back in PI_COMPANION_MERGE — the
  // file keeps its inode (written in place, truncatable by an interrupted
  // boot) and this fails.
  it("publishes the companion's settings and trust files by rename, leaving no temp file", async () => {
    const r = rig();
    const agent = join(r.home, ".pi/agent");
    put(join(agent, "settings.json"), JSON.stringify({ keep: 1 }));
    put(join(agent, "trust.json"), JSON.stringify({}));
    // A second link keeps each original inode alive, so a freed inode cannot
    // be handed back to the replacement file.
    mkdirSync(join(r.dir, "keep"), { recursive: true });
    for (const f of ["settings.json", "trust.json"])
      linkSync(join(agent, f), join(r.dir, "keep", f));
    const before = ["settings.json", "trust.json"].map((f) => statSync(join(agent, f)).ino);
    const child = spawn(ENTRYPOINT, ["companion"], {
      env: r.env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const exited = new Promise<number | null>((res) => child.on("exit", (code) => res(code)));
    const log = join(r.dir, "tmux.log");
    for (let i = 0; i < 200 && !existsSync(log); i++) await new Promise((r2) => setTimeout(r2, 50));
    const after = ["settings.json", "trust.json"].map((f) => statSync(join(agent, f)).ino);
    child.kill("SIGTERM");
    await exited;
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
    expect(readdirSync(agent).filter((f) => f.includes(".tmp-"))).toEqual([]);
    expect(settings(r)["keep"]).toBe(1);
  });

  // No twin: the entrypoint holds no credential logic. A pin is written as
  // pinned whatever the login file holds; which provider can serve it is the
  // route's to say, inside pi.
  // MUTATION: restore the twin branch in PI_COMPANION_MERGE (a default on a
  // provider with no login moves to another that has one) — the first row's
  // provider is no longer the pinned one and this fails.
  it.each([
    ["a login under another provider", { other: { type: "oauth", refresh: "r", access: "a" } }],
    ["a stored key under another provider", { other: { type: "api_key", key: "k-test" } }],
    ["the pinned provider's own login", { "made-up": { type: "oauth" } }],
    ["no login at all", {}],
  ])("a pinned model is pi's default as pinned, whatever is logged in: %s", async (_name, auth) => {
    const s = await companionSettings("made-up/large-3:medium", { auth });
    expect(s["defaultProvider"]).toBe("made-up");
    expect(s["defaultModel"]).toBe("large-3");
    expect(s["defaultThinkingLevel"]).toBe("medium");
  });

  // MUTATION: split QCR_PI_DEFAULT_MODEL at its last ":" whatever follows —
  // the id loses ":free" and the second row fails.
  it.each([
    ["made-up/large-3:xhigh", "made-up", "large-3", "xhigh"],
    ["made-up/large-3:free", "made-up", "large-3:free", undefined],
    ["made-up/vendor/large-3:free:low", "made-up", "vendor/large-3:free", "low"],
    ["made-up/large-3", "made-up", "large-3", undefined],
  ])(
    "the spec is split by the known thinking levels only: %s",
    async (spec, provider, model, level) => {
      const s = await companionSettings(spec);
      expect(s["defaultProvider"]).toBe(provider);
      expect(s["defaultModel"]).toBe(model);
      expect(s["defaultThinkingLevel"]).toBe(level);
    },
  );

  // MUTATION: delete cfg.defaultProvider and cfg.defaultModel when
  // QCR_PI_DEFAULT_MODEL is unset — the stored default is gone and this fails.
  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["a level and no model", ":high"],
  ])(
    "with no pin (%s) nothing is written about a default model and nothing is removed",
    async (_name, spec) => {
      const fresh = await companionSettings(spec);
      for (const k of ["defaultProvider", "defaultModel", "defaultThinkingLevel"])
        expect(fresh).not.toHaveProperty(k);
      const kept = await companionSettings(spec, {
        settings: { defaultProvider: "kept", defaultModel: "kept-1", defaultThinkingLevel: "low" },
      });
      expect(kept["defaultProvider"]).toBe("kept");
      expect(kept["defaultModel"]).toBe("kept-1");
      expect(kept["defaultThinkingLevel"]).toBe("low");
    },
  );

  it("runs the image's code: agents linked at the image's agent set", async () => {
    const r = rig();
    const child = spawn(ENTRYPOINT, ["companion"], {
      env: r.env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const exited = new Promise<number | null>((res) => child.on("exit", (code) => res(code)));
    const log = join(r.dir, "tmux.log");
    for (let i = 0; i < 200 && !existsSync(log); i++) await new Promise((r2) => setTimeout(r2, 50));
    expect(existsSync(log), stderr).toBe(true);
    // The lens tool reads <agent dir>/agents; it is the image's set, not /workspace's.
    expect(readlinkSync(join(r.home, ".pi/agent/agents"))).toBe(
      join(r.app, "docker/companion/agents"),
    );
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
  });
});

describe("the tmux socket and the TUI's identity", () => {
  it("companion mode with QCR_TMUX_SOCKET starts the server on that socket and keeps it up with no session", async () => {
    const r = rig();
    const socket = join(r.dir, "tmux", "companion.sock");
    const child = spawn(ENTRYPOINT, ["companion"], {
      env: { ...r.env, QCR_TMUX_SOCKET: socket },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const exited = new Promise<number | null>((res) => child.on("exit", (code) => res(code)));
    const log = join(r.dir, "tmux.log");
    for (let i = 0; i < 200 && !existsSync(log); i++) await new Promise((r2) => setTimeout(r2, 50));
    expect(existsSync(log)).toBe(true);
    // one invocation: the server and the option that stops it exiting empty
    expect(readFileSync(log, "utf8")).toContain(
      `tmux -S ${socket} start-server ; set -s exit-empty off`,
    );
    expect(readFileSync(log, "utf8")).not.toContain("tmux start-server");
    expect(existsSync(dirname(socket))).toBe(true);
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
  });

  it("a stale socket left in the volume by an earlier run is removed before the server starts", async () => {
    const r = rig();
    const socket = join(r.dir, "tmux", "companion.sock");
    put(socket, "stale");
    const child = spawn(ENTRYPOINT, ["companion"], {
      env: { ...r.env, QCR_TMUX_SOCKET: socket },
      stdio: ["ignore", "ignore", "ignore"],
    });
    const exited = new Promise<number | null>((res) => child.on("exit", (code) => res(code)));
    const log = join(r.dir, "tmux.log");
    for (let i = 0; i < 200 && !existsSync(log); i++) await new Promise((r2) => setTimeout(r2, 50));
    expect(existsSync(socket)).toBe(false);
    child.kill("SIGTERM");
    await exited;
  });

  // the cli stub of a rig prints argv only; this one prints what the TUI would see
  const seeIdentity = (r: Rig): void =>
    put(
      join(r.app, "dist/src/cli.js"),
      `console.log(JSON.stringify({ argv: process.argv.slice(2), preload: process.env.LD_PRELOAD ?? null, passwd: process.env.NSS_WRAPPER_PASSWD ?? null, group: process.env.NSS_WRAPPER_GROUP ?? null }));\n`,
    );
  /** A getent that knows nobody, as the image does for a caller's own uid. */
  const unknownUid = (r: Rig): void => put(join(r.bin, "getent"), "#!/bin/sh\nexit 2\n", 0o755);

  it("the tui mode gives ssh a passwd entry for a uid the image does not know", () => {
    const r = rig();
    seeIdentity(r);
    unknownUid(r);
    const lib = join(r.dir, "libnss_wrapper.so");
    put(lib, "");
    const out = run(r, ["tui", "--no-reload"], { QCR_NSS_WRAPPER_LIB: lib });
    expect(out.status, out.stderr).toBe(0);
    const seen = JSON.parse(out.stdout) as Record<string, string | string[] | null>;
    expect(seen["argv"]).toEqual(["tui", "--no-reload"]);
    expect(seen["preload"]).toBe(lib);
    const passwd = readFileSync(String(seen["passwd"]), "utf8");
    // the home the wrapper mounts ~/.ssh under, and the caller's own ids
    expect(passwd).toContain(
      `qcr:x:${process.getuid!()}:${process.getgid!()}:qcr:${r.home}:/bin/sh`,
    );
    expect(readFileSync(String(seen["group"]), "utf8")).toContain(`qcr:x:${process.getgid!()}:`);
  });

  /** A getent that answers the caller's uid with an entry whose home is `home`. */
  const knownUid = (r: Rig, name: string, home: string): void =>
    put(
      join(r.bin, "getent"),
      `#!/bin/sh\nprintf '%s\\n' '${name}:x:${process.getuid!()}:${process.getgid!()}::${home}:/bin/bash'\n`,
      0o755,
    );

  it("replaces the base image's own user at the uid, whose home is not this HOME", () => {
    // uid 1000 is node in the release image, home /home/node: ssh would read
    // ~/.ssh there and never see the config mounted under HOME
    const r = rig();
    seeIdentity(r);
    knownUid(r, "node", "/home/node");
    const lib = join(r.dir, "libnss_wrapper.so");
    put(lib, "");
    const seen = JSON.parse(run(r, ["tui"], { QCR_NSS_WRAPPER_LIB: lib }).stdout) as Record<
      string,
      unknown
    >;
    expect(seen["preload"]).toBe(lib);
    const passwd = readFileSync(String(seen["passwd"]), "utf8").split("\n");
    const mine = passwd.filter((l) => l.split(":")[2] === String(process.getuid!()));
    expect(mine).toEqual([`qcr:x:${process.getuid!()}:${process.getgid!()}:qcr:${r.home}:/bin/sh`]);
  });

  it("does nothing when the uid is already known at this HOME, and says so when the library is missing", () => {
    const r = rig();
    seeIdentity(r);
    knownUid(r, "qcr", r.home);
    const known = JSON.parse(run(r, ["tui"]).stdout) as Record<string, unknown>;
    expect(known["preload"]).toBeNull();
    unknownUid(r);
    const none = run(r, ["tui"], { QCR_NSS_WRAPPER_LIB: join(r.dir, "missing.so") });
    // never fatal, never a LD_PRELOAD of a file that is not there, and said
    expect(none.status, none.stderr).toBe(0);
    expect((JSON.parse(none.stdout) as Record<string, unknown>)["preload"]).toBeNull();
    expect(none.stderr).toContain("nss_wrapper is not usable");
  });

  it("only the tui mode asks for it: the cli mode never preloads anything", () => {
    const r = rig();
    seeIdentity(r);
    unknownUid(r);
    const lib = join(r.dir, "libnss_wrapper.so");
    put(lib, "");
    const out = JSON.parse(run(r, ["review"], { QCR_NSS_WRAPPER_LIB: lib }).stdout) as Record<
      string,
      unknown
    >;
    expect(out["preload"]).toBeNull();
  });

  it("the Dockerfile ships nss_wrapper and the tmux socket dir, writable by any uid", () => {
    const df = read("docker/Dockerfile");
    expect(df).toContain("libnss-wrapper");
    expect(df).toContain("install -d -m 1777 /run/qcr-tmux");
    expect(df).not.toMatch(/docker\.sock/);
  });
});

describe("the image wires it", () => {
  it("the Dockerfile bakes the entrypoint executable, the tmux config and a writable state dir", () => {
    const df = read("docker/Dockerfile");
    expect(df).toContain("COPY docker/entrypoint.sh ./docker/entrypoint.sh");
    expect(df).toContain("COPY docker/vm/tmux.conf ./docker/vm/tmux.conf");
    expect(df).toContain("install -d -m 1777 /opt/qcr/state");
    expect(df).toContain("chmod 0555 /opt/qcr/docker/entrypoint.sh");
    expect(df).toMatch(/^ENTRYPOINT \["\/opt\/qcr\/docker\/entrypoint\.sh"\]$/m);
    expect(statSync(ENTRYPOINT).mode & 0o111).not.toBe(0);
  });

  it("the state dir is created after the tree is made read-only, so the chmod does not strip it", () => {
    const df = read("docker/Dockerfile");
    expect(df.indexOf("install -d -m 1777 /opt/qcr/state")).toBeGreaterThan(
      df.indexOf("chmod -R a+rX,go-w /opt/qcr"),
    );
  });
});

describe("the token handoff", () => {
  it("records Yama's ptrace_scope in the debug log, and only there", () => {
    const r = rig();
    const quiet = run(r, ["version"]);
    expect(quiet.stderr).not.toContain("ptrace_scope");
    const loud = run(r, ["version"], { QCR_DEBUG: "1" });
    expect(loud.stderr).toMatch(/debug: kernel\.yama\.ptrace_scope=(\d+|absent)/);
    expect(loud.stdout).not.toContain("ptrace_scope");
  });

  it("never reads, prints or exports the token file's path: the Node process takes it", () => {
    const r = rig();
    const out = run(r, ["version"], { QCR_GH_TOKEN_FILE: join(r.dir, "does-not-exist") });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stderr).not.toContain("does-not-exist");
  });

  it("the image carries no GitHub token env: not in the Dockerfile, not in the entrypoint", () => {
    for (const f of ["docker/Dockerfile", "docker/entrypoint.sh"]) {
      const text = read(f).replace(/^\s*#.*$/gm, "");
      expect(text, f).not.toMatch(/\b(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN)\b/);
    }
  });
});

const hasDist = existsSync(join(root, "dist/src/cli.js"));
describe.skipIf(!hasDist)("the real cli, through the entrypoint (no model)", () => {
  it("review --preview --json on a fixture repo", () => {
    const r = rig();
    const repo = join(r.dir, "repo");
    mkdirSync(repo);
    const git = (...a: string[]): void => {
      const o = spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" });
      if (o.status !== 0) throw new Error(`git ${a.join(" ")}: ${o.stderr}`);
    };
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    writeFileSync(join(repo, "a.txt"), "a\n");
    git("add", ".");
    git("commit", "-qm", "base");
    git("checkout", "-qb", "feat");
    writeFileSync(join(repo, "a.txt"), "a\nb\n");
    git("commit", "-qam", "feat");
    // the real app root: the built dist, the real pi in node_modules
    const out = spawnSync(ENTRYPOINT, ["review", "--preview", "--json"], {
      cwd: repo,
      env: {
        PATH: process.env.PATH,
        HOME: r.home,
        QCR_APP_ROOT: root,
        QCR_CONFIG: join(root, "config.example.toml"),
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(out.status, out.stderr).toBe(0);
    const payload = JSON.parse(out.stdout) as {
      schema_version: number;
      ok: boolean;
      preview: { branch: string };
    };
    // The review family's current schema: a payload asked for with no
    // --schema is printed in it.
    expect(payload.schema_version).toBe(2);
    expect(payload.ok).toBe(true);
    expect(payload.preview.branch).toBe("feat");
  });
});

// The login volume outlives the uid that wrote it: `qcr login` runs as
// the caller, a review later runs as whichever uid the wrapper hands it. The
// login mode leaves every entry in the fixed login group (4747) at 0660/2770,
// and the cli mode keeps that group, so no uid change loses the OAuth login.
describe("the login volume is shared through a fixed group", () => {
  const GROUP = 4747;
  const ls = (path: string): string[] => ["sh", "-c", `stat -c '%u:%g:%a' ${path}`];

  /** A rig whose pi home is the login volume: a new volume copies the image's
   * agent dir, which the Dockerfile makes 0777 so any uid can log in. */
  function loginRig(): { r: Rig; script: string; agent: string } {
    const r = nsRig();
    for (const d of [r.app, r.home, join(r.app, "state")]) chmodSync(d, 0o1777);
    const agent = join(r.home, ".pi/agent");
    mkdirSync(agent, { recursive: true });
    for (const d of [join(r.home, ".pi"), agent]) chmodSync(d, 0o777);
    // what pi does on a login: a 0600 credential file, and a subdirectory
    put(
      join(r.app, "dist/src/scanbox.js"),
      `export const loginInPi = () => ["sh", "-c",
  "umask 077; echo '{\\"openai-codex\\":{\\"type\\":\\"oauth\\",\\"by\\":'$(id -u)'}}' > $HOME/.pi/agent/auth.json; mkdir -p $HOME/.pi/agent/sessions; echo s > $HOME/.pi/agent/sessions/one"];\n`,
    );
    return { r, script: nsEntrypoint(r), agent };
  }

  /** Run `argv` inside the namespace as uid:gid with the login group (or none). */
  const as = (
    uid: number,
    argv: string[],
    groups: string = String(GROUP),
    cwd?: string,
  ): { status: number | null; stdout: string; stderr: string } => {
    const o = spawnSync(
      NS[0]!,
      [
        ...NS.slice(1),
        "setpriv",
        `--reuid=${uid}`,
        `--regid=${uid}`,
        groups ? `--groups=${groups}` : "--clear-groups",
        ...argv,
      ],
      { encoding: "utf8", timeout: 30_000, cwd },
    );
    return { status: o.status, stdout: o.stdout, stderr: o.stderr };
  };

  /** `qcr login` under `uid`, in the login group, as the wrapper starts it. */
  const loginAs = (uid: number, rig: { r: Rig; script: string }): void => {
    const { r, script } = rig;
    const env = ["env", `HOME=${r.home}`, `PATH=${r.env["PATH"]}`, `QCR_APP_ROOT=${r.app}`];
    const o = as(uid, [...env, script, "login"], String(GROUP), r.dir);
    expect(o.status, o.stderr).toBe(0);
  };

  it.skipIf(!hasNs)(
    "a login under uid A is readable by a run under uid B, and re-loginable by uid C",
    () => {
      const rg = loginRig();
      const auth = join(rg.agent, "auth.json");
      // uid A logs in: pi writes 0600, owned by A, in A's own group
      loginAs(1000, rg);
      expect(as(1000, ls(auth)).stdout.trim()).toBe(`1000:${GROUP}:660`);
      expect(as(1000, ls(join(rg.agent, "sessions"))).stdout.trim()).toBe(`1000:${GROUP}:2770`);
      expect(as(1000, ls(join(rg.agent, "sessions/one"))).stdout.trim()).toBe(`1000:${GROUP}:660`);
      // a run under uid B, which holds the login group, reads it
      const read = as(1001, ["cat", auth]);
      expect(read.status, read.stderr).toBe(0);
      expect(read.stdout).toContain("openai-codex");
      // without the group nothing reads it: the tools' uid, any other uid
      expect(as(1001, ["cat", auth], "").status).not.toBe(0);
      expect(as(1002, ["cat", auth], "").status).not.toBe(0);
      // uid C logs in again over A's files: the volume survives a uid change
      loginAs(1002, rg);
      expect(as(1002, ls(auth)).stdout.trim()).toBe(`1000:${GROUP}:660`);
      expect(as(1001, ["cat", auth]).stdout).toContain('"by":1002');
    },
  );

  it.skipIf(!hasNs)(
    "the cli mode, started as root and dropped to uid B, keeps the login group",
    () => {
      const rg = loginRig();
      loginAs(1000, rg);
      put(
        join(rg.r.app, "dist/src/cli.js"),
        `import { readFileSync } from "node:fs";
console.log(JSON.stringify({ uid: process.getuid(), groups: process.getgroups(),
  auth: readFileSync(process.env.HOME + "/.pi/agent/auth.json", "utf8").length > 0 }));\n`,
      );
      const out = spawnSync(NS[0]!, [...NS.slice(1), rg.script, "review"], {
        cwd: rg.r.dir,
        env: { ...rg.r.env, QCR_RUN_UID: "1001", QCR_RUN_GID: "1001" },
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(out.status, out.stderr).toBe(0);
      const seen = JSON.parse(out.stdout) as { uid: number; groups: number[]; auth: boolean };
      expect(seen.uid).toBe(1001);
      expect(seen.groups).toContain(GROUP);
      expect(seen.auth).toBe(true);
    },
  );

  it("a login group that is not a non-zero number is refused at boot", () => {
    const text = read("docker/entrypoint.sh");
    expect(text).toContain('LOGIN_GID="${QCR_LOGIN_GID:-4747}"');
    const r = rig();
    const out = run(r, ["login"], { QCR_LOGIN_GID: "login" });
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain("QCR_LOGIN_GID");
  });
});

// The bot container's login refresher holds a flock on
// <agent>/loginrefresh.lock for its whole life. The login mode hands over to it:
// it writes <agent>/auth.json.pause, waits for `"paused": true` in the
// refresher's status file, runs pi's /login, and removes the pause file
// afterwards. The refresher is the real one (src/loginrefresh/), in this
// process, on a scratch agent dir; the login is a stub that writes a new
// auth.json the way pi does; the terminal is a pty (util-linux script).
describe("the login mode's handover to the bot's login refresher", () => {
  const hasPty = spawnSync("script", ["-qec", "true", "/dev/null"]).status === 0;
  const HOUR = 3_600_000;
  const logins: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const stop of logins.splice(0)) await stop();
  });

  function agentOf(r: Rig): string {
    const agent = join(r.home, ".pi/agent");
    mkdirSync(agent, { recursive: true });
    return agent;
  }

  const authText = (o: { access: string; refresh: string; expires: number }): string =>
    JSON.stringify({ "openai-codex": { type: "oauth", ...o } }) + "\n";

  /** A login stub in place of pi: records what it saw, then writes a new login. */
  function stubLogin(r: Rig, agent: string, newLogin: string): string {
    const out = join(r.dir, "stub.out");
    put(join(r.dir, "new-auth.json"), newLogin);
    put(
      join(r.dir, "login-stub.sh"),
      [
        "#!/bin/sh",
        `A="${agent}"`,
        `flock -n -E 75 "$A/${LOCK_FILE}" true; echo "lockrc=$?" > "${out}"`,
        `grep -c '"paused": true' "$A/loginrefresh.status.json" >> "${out}"`,
        `[ -e "$A/auth.json.pause" ] && echo pause-present >> "${out}"`,
        // With STUB_GATE set, /login stays open until that file is there: a
        // login still in progress while another one comes and goes.
        'if [ -n "${STUB_GATE:-}" ]; then : > "$STUB_GATE.in"; i=0; ' +
          'while [ ! -e "$STUB_GATE" ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done; fi',
        // what pi does: its own file, 0600
        `(umask 077; cat "${join(r.dir, "new-auth.json")}" > "$A/auth.json")`,
        "",
      ].join("\n"),
      0o755,
    );
    put(
      join(r.app, "dist/src/scanbox.js"),
      `export const loginInPi = () => ["sh", "-c", "sh ${join(r.dir, "login-stub.sh")}"];\n`,
    );
    return out;
  }

  /** The entrypoint's login mode, in a pty, resolving with its exit status and output. */
  function loginInPty(
    r: Rig,
    env: NodeJS.ProcessEnv = {},
  ): Promise<{ status: number | null; output: string }> {
    return new Promise((res) => {
      const child = spawn("script", ["-qefc", `${ENTRYPOINT} login`, "/dev/null"], {
        env: { ...r.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (c: unknown) => (output += String(c)));
      child.stderr.on("data", (c: unknown) => (output += String(c)));
      child.once("exit", (status) => res({ status, output }));
    });
  }

  async function startRefresher(agent: string, seen: string[]): Promise<LoginRefresher> {
    const refresh: RefreshFn = async (_p, cred) => {
      seen.push(cred.refresh);
      return {
        access: "refreshed-access",
        refresh: "refreshed-refresh",
        expires: Date.now() + 10 * HOUR,
      };
    };
    const refresher = await LoginRefresher.start({
      agentDir: agent,
      refresh,
      marginMs: 90 * 60_000,
      pollMs: 100,
      log: () => undefined,
    });
    logins.push(() => refresher.stop());
    return refresher;
  }

  const until = async (ok: () => boolean, ms = 10_000): Promise<void> => {
    const t0 = Date.now();
    while (!ok()) {
      if (Date.now() - t0 > ms) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const status = (agent: string): { paused: boolean; expires_at: string | null } =>
    JSON.parse(readFileSync(join(agent, "loginrefresh.status.json"), "utf8"));

  it.skipIf(!hasPty)(
    "pauses the refresher (the lock stays held), writes a new login, and the refresher resumes on it",
    async () => {
      const r = rig();
      const agent = agentOf(r);
      const seen: string[] = [];
      put(
        join(agent, "auth.json"),
        authText({ access: "old", refresh: "old-refresh", expires: Date.now() + 24 * HOUR }),
        0o660,
      );
      const out = stubLogin(
        r,
        agent,
        // inside the refresh window: the refresher must refresh it once it resumes
        authText({
          access: "login-access",
          refresh: "login-refresh",
          expires: Date.now() + 30 * 60_000,
        }),
      );
      await startRefresher(agent, seen);
      expect(status(agent).paused).toBe(false);

      const done = await loginInPty(r);
      expect(done.status, done.output).toBe(0);

      // while pi's /login ran: the lock was still held, the refresher paused, the pause file there
      expect(readFileSync(out, "utf8").split("\n").filter(Boolean)).toEqual([
        "lockrc=75",
        "1",
        "pause-present",
      ]);
      expect(done.output).toContain("asking it to pause");
      // the entrypoint removed the pause file
      expect(existsSync(join(agent, "auth.json.pause"))).toBe(false);
      // the refresher resumed, re-read the NEW file and refreshed with the NEW refresh token
      await until(() => seen.length > 0 && !status(agent).paused);
      expect(seen).toEqual(["login-refresh"]);
      await until(
        () =>
          JSON.parse(readFileSync(join(agent, "auth.json"), "utf8"))["openai-codex"].access ===
          "refreshed-access",
      );
      expect(statSync(join(agent, "auth.json")).mode & 0o777).toBe(0o660);
      // and it never let go of the lock
      await expect(acquireLoginLock(join(agent, LOCK_FILE))).rejects.toBeInstanceOf(LoginLockHeld);
    },
  );

  /** The shared pause file and every login's own mark beside it. */
  const pauses = (agent: string): string[] =>
    readdirSync(agent)
      .filter((n) => n.startsWith("auth.json.pause"))
      .sort();
  const longLogin = (): string =>
    authText({ access: "a", refresh: "b", expires: Date.now() + 24 * HOUR });

  // MUTATION: have login_handover_end remove the shared pause file whatever
  // marks are left (or write no mark in login_handover_begin) — the login
  // that ends first lifts the pause of the one still in pi's /login, and
  // this fails.
  it.skipIf(!hasPty)(
    "two logins at once: the one that ends first leaves the other's pause in place",
    async () => {
      const r = rig();
      const agent = agentOf(r);
      put(join(agent, "auth.json"), longLogin(), 0o660);
      stubLogin(r, agent, longLogin());
      await startRefresher(agent, []);
      const gate = join(r.dir, "gate-first");
      const first = loginInPty(r, { STUB_GATE: gate });
      await until(() => existsSync(`${gate}.in`)); // the first login's /login is open
      const second = await loginInPty(r);
      expect(second.status, second.output).toBe(0);
      // the first login still holds: its own mark and the shared file
      expect(pauses(agent)).toHaveLength(2);
      expect(pauses(agent)).toContain("auth.json.pause");
      expect(status(agent).paused).toBe(true);
      writeFileSync(gate, "");
      const done = await first;
      expect(done.status, done.output).toBe(0);
      expect(pauses(agent)).toEqual([]);
      await until(() => !status(agent).paused);
    },
  );

  // MUTATION: as above — a login here ends during the home's re-login
  // (src/loginrefresh/handover.ts), or the home's ends during one here, and
  // the pause is lifted under the other; this fails.
  it.skipIf(!hasPty)(
    "a login here and the home's re-login: neither one's end lifts the other's pause",
    async () => {
      const r = rig();
      const agent = agentOf(r);
      put(join(agent, "auth.json"), longLogin(), 0o660);
      stubLogin(r, agent, longLogin());
      await startRefresher(agent, []);
      // the home's re-login holds; a login here comes and goes
      const home = await holdRefresher(agent, { pollMs: 50 });
      expect(home).toMatchObject({ ok: true, held: true });
      const here = await loginInPty(r);
      expect(here.status, here.output).toBe(0);
      expect(pauses(agent)).toContain("auth.json.pause");
      expect(status(agent).paused).toBe(true);
      if (home.ok) home.release();
      expect(pauses(agent)).toEqual([]);
      await until(() => !status(agent).paused);
      // a login here holds; the home's re-login comes and goes
      const gate = join(r.dir, "gate-here");
      const held = loginInPty(r, { STUB_GATE: gate });
      await until(() => existsSync(`${gate}.in`));
      const again = await holdRefresher(agent, { pollMs: 50 });
      expect(again).toMatchObject({ ok: true, held: true });
      if (again.ok) again.release();
      expect(pauses(agent)).toHaveLength(2); // the login here: its mark and the shared file
      expect(pauses(agent)).toContain("auth.json.pause");
      expect(status(agent).paused).toBe(true);
      writeFileSync(gate, "");
      const done = await held;
      expect(done.status, done.output).toBe(0);
      expect(pauses(agent)).toEqual([]);
      await until(() => !status(agent).paused);
    },
  );

  it.skipIf(!hasPty)(
    "does nothing when no refresher holds the lock (a laptop, the companion)",
    async () => {
      const r = rig();
      const agent = agentOf(r);
      put(join(agent, LOCK_FILE), "", 0o660); // a lock file nobody holds
      const out = stubLogin(
        r,
        agent,
        authText({ access: "a", refresh: "b", expires: Date.now() + HOUR }),
      );
      const done = await loginInPty(r);
      expect(done.status, done.output).toBe(0);
      expect(done.output).not.toContain("pause");
      expect(readFileSync(out, "utf8")).toContain("lockrc=0");
      expect(existsSync(join(agent, "auth.json.pause"))).toBe(false);
    },
  );

  // MUTATION: drop the `login_clear_legacy_lock "$dir"` call from
  // login_handover_begin — the first case fails (the file is still there).
  it.skipIf(!hasPty)(
    "removes the plain lock file an earlier build left at pi's lock path before pi starts",
    async () => {
      const r = rig();
      const agent = agentOf(r);
      put(join(agent, LEGACY_LOCK_FILE), "", 0o660); // what an earlier refresher left
      const out = stubLogin(
        r,
        agent,
        authText({ access: "a", refresh: "b", expires: Date.now() + HOUR }),
      );
      const done = await loginInPty(r);
      expect(done.status, done.output).toBe(0);
      expect(existsSync(out)).toBe(true); // pi's /login ran
      expect(existsSync(join(agent, LEGACY_LOCK_FILE))).toBe(false);
      expect(done.output).toContain("removed the old lock file");
    },
  );

  it.skipIf(!hasPty)(
    "leaves a directory at pi's lock path alone: that is pi's live lock",
    async () => {
      const r = rig();
      const agent = agentOf(r);
      mkdirSync(join(agent, LEGACY_LOCK_FILE));
      stubLogin(r, agent, authText({ access: "a", refresh: "b", expires: Date.now() + HOUR }));
      const done = await loginInPty(r);
      expect(done.status, done.output).toBe(0);
      expect(statSync(join(agent, LEGACY_LOCK_FILE)).isDirectory()).toBe(true);
      expect(done.output).not.toContain("removed the old lock file");
    },
  );

  it.skipIf(!hasPty)(
    "refuses to log in beside a lock holder that never pauses, and cleans up its pause file",
    async () => {
      const r = rig();
      const agent = agentOf(r);
      const lock = await acquireLoginLock(join(agent, LOCK_FILE)); // held, but nothing answers the pause
      logins.push(() => lock.release());
      const out = stubLogin(
        r,
        agent,
        authText({ access: "a", refresh: "b", expires: Date.now() + HOUR }),
      );
      const done = await loginInPty(r, { QCR_LOGIN_PAUSE_WAIT_S: "1" });
      expect(done.status).not.toBe(0);
      expect(done.output).toContain("did not pause within 1s");
      expect(existsSync(join(agent, "auth.json.pause"))).toBe(false);
      expect(existsSync(out)).toBe(false); // pi's /login never ran
    },
  );
});
