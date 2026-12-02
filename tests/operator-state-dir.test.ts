// Where the operator verbs keep the state database. An app installed by a
// package manager keeps it in the state home, never inside the package (a
// root-owned global prefix refuses the write; an update replaces the package
// directory); a checkout and the release image keep `<root>/state`, where
// their daemon writes it. A filesystem refusal is read into one line naming
// the path (the bin's use of it: tests/qcrbin-fs-denied.test.ts).
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { liveTreeRefusal } from "../src/archive/extract.js";
import { listLiveTree } from "../src/archive/prfiles.js";
import { cmdInstall } from "../src/cli.js";
import { INBOX_REL_DIR, companionInboxDir } from "../src/companioninbox.js";
import { githubCloneDir, loadConfig } from "../src/config.js";
import { gitConfigWatchPaths, roundIntegrityOpts } from "../src/execboundary.js";
import { PiSessionManager } from "../src/sessions.js";
import { fsDeniedLine } from "../src/fsdenied.js";
import {
  DAEMON_RUNTIME_DIRS,
  DaemonStateRefusal,
  baseCloneDir,
  operatorDir,
  operatorReportsDir,
  operatorStateDir,
  placeDaemonState,
  stateHome,
} from "../src/homes.js";
import { COMPANION_COMMANDS_DIR } from "../src/install.js";

const tmp = mkdtempSync(join(tmpdir(), "qcr-opstate-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const env = { HOME: join(tmp, "home"), XDG_STATE_HOME: join(tmp, "xdg-state") };

// The operator verbs' reports (`qcr compare`, `qcr regression`): beside the
// code in a checkout; under the operator state dir wherever the app root is
// read-only at run time (the release image) or must not be written (an
// installed package).
describe("operatorReportsDir", () => {
  // MUTATION: return join(root, "reports") for every kind — the image and the install fail.
  it("is a checkout's reports/, else reports/ under the operator state dir", () => {
    const checkout = join(tmp, "checkout");
    expect(operatorReportsDir(checkout, join(checkout, "state"), env)).toBe(
      join(checkout, "reports"),
    );
    expect(operatorReportsDir("/opt/qcr", operatorStateDir("/opt/qcr", env), env)).toBe(
      join("/opt/qcr", "state", "reports"),
    );
    const global = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
    expect(operatorReportsDir(global, operatorStateDir(global, env), env)).toBe(
      join(stateHome(env), "reports"),
    );
  });
});

describe("operatorStateDir", () => {
  // MUTATION: return `join(root, "state")` for every kind — the global and
  // local installs below fail.
  it("is the state home for a global or local package-manager install", () => {
    const global = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
    const local = join(tmp, "proj", "node_modules", "@quickchatai", "quickreview");
    expect(operatorStateDir(global, env)).toBe(stateHome(env));
    expect(operatorStateDir(local, env)).toBe(stateHome(env));
    expect(stateHome(env).startsWith(join(tmp, "xdg-state"))).toBe(true);
  });

  it("follows QCR_STATE_HOME, as `qcr install where` does", () => {
    const global = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
    const set = { ...env, QCR_STATE_HOME: join(tmp, "elsewhere") };
    expect(operatorStateDir(global, set)).toBe(join(tmp, "elsewhere"));
  });

  // MUTATION: return `stateHome(env)` for every kind — the checkout and the
  // image below fail.
  it("is `<root>/state` for a checkout and for the image", () => {
    const checkout = join(tmp, "checkout");
    expect(operatorStateDir(checkout, env)).toBe(join(checkout, "state"));
    expect(operatorStateDir("/opt/qcr", env)).toBe(join("/opt/qcr", "state"));
    // the image's entrypoint marker wins over a node_modules path
    const nm = join(tmp, "x", "node_modules", "@quickchatai", "quickreview");
    expect(operatorStateDir(nm, { ...env, QCR_IMAGE_TOOL_UID: "1001" })).toBe(join(nm, "state"));
  });

  it("`qcr install where` names the state database the operator verbs open", () => {
    const global = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
    const out: string[] = [];
    expect(cmdInstall(["where"], { root: global, env, log: (l) => out.push(l) })).toBe(0);
    expect(out.join("\n")).toContain(`state db    ${join(stateHome(env), "state.db")}`);
    out.length = 0;
    const checkout = join(tmp, "checkout");
    cmdInstall(["where"], { root: checkout, env, log: (l) => out.push(l) });
    expect(out.join("\n")).toContain(`state db    ${join(checkout, "state", "state.db")}`);
  });

  // MUTATION: put `return join(sandboxRoot(), "state");` back in cli.ts's
  // stateDir — this fails.
  it("is the one place the CLI's state directory comes from", () => {
    const src = readFileSync(resolve(import.meta.dirname, "..", "src", "cli.ts"), "utf8");
    expect(src).toMatch(
      /function stateDir\(\): string \{\s*return operatorStateDir\(sandboxRoot\(\)\);/,
    );
    expect(src).not.toMatch(/join\(sandboxRoot\(\), "state"/);
  });
});

// The daemon's other runtime dirs live where its state does: inside the
// package, an update would take the verdicts, digests, archive, worktrees and
// wake drop-boxes with it.
describe("operatorDir", () => {
  // MUTATION: return join(root, name) for every kind — the installs below fail.
  it("is <name> in the state home for a package-manager install, <root>/<name> for a checkout and the image", () => {
    const global = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
    const local = join(tmp, "proj", "node_modules", "@quickchatai", "quickreview");
    const checkout = join(tmp, "checkout");
    expect(DAEMON_RUNTIME_DIRS).toEqual(["verdict", "digest", "archive", "wt", "commands"]);
    for (const name of [...DAEMON_RUNTIME_DIRS, "inject", "pihome"]) {
      const home = name === "commands" ? "daemon-commands" : name;
      expect(operatorDir(global, name, env)).toBe(join(stateHome(env), home));
      expect(operatorDir(local, name, env)).toBe(join(stateHome(env), home));
      expect(operatorDir(checkout, name, env)).toBe(join(checkout, name));
      expect(operatorDir("/opt/qcr", name, env)).toBe(join("/opt/qcr", name));
    }
  });

  // The state home's own commands/ is the companion's channel: the TUI
  // forwards every file in it as a command of the companion's tier. The
  // daemon's channel, which its sessions write, must never be that directory.
  // MUTATION: drop the commands → daemon-commands name in operatorDir — the
  // daemon's channel is the companion's, and this fails.
  it("keeps the daemon's command channel apart from the companion's in the state home", () => {
    const global = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
    expect(operatorDir(global, "commands", env)).not.toBe(
      join(stateHome(env), COMPANION_COMMANDS_DIR),
    );
  });
});

// The base clone is named after the reviewed repository, so in the state home
// it sits in a directory of its own: a repository named like one of the state
// home's dirs (`review`, `docs`, `commands`, …) must not take that dir.
describe("baseCloneDir", () => {
  // MUTATION: return join(root, cloneDir) for every kind — the installs below fail.
  it("is clones/<name> in the state home for a package-manager install, <root>/<name> for a checkout and the image", () => {
    const global = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
    const local = join(tmp, "proj", "node_modules", "@quickchatai", "quickreview");
    const checkout = join(tmp, "checkout");
    for (const name of ["widget-app", "review", "commands"]) {
      expect(baseCloneDir(global, name, env)).toBe(join(stateHome(env), "clones", name));
      expect(baseCloneDir(local, name, env)).toBe(join(stateHome(env), "clones", name));
      expect(baseCloneDir(checkout, name, env)).toBe(join(checkout, name));
      expect(baseCloneDir("/opt/qcr", name, env)).toBe(join("/opt/qcr", name));
    }
  });
});

// The daemon's state lives where the operator verbs, the TUI and compare read
// it: `operatorStateDir`, the one rule. A checkout and the image keep
// `<root>/state`; a package-manager install keeps it in the state home, and
// `<root>/state` (where the sessions write `state/…` relative to their cwd,
// the app root, and the daemon's modules address it) is made a link to it.
describe("placeDaemonState", () => {
  /** A package-manager install's app root under a scratch prefix, made. */
  const installed = (name: string): string => {
    const root = join(tmp, name, "lib", "node_modules", "@quickchatai", "quickreview");
    mkdirSync(root, { recursive: true });
    return root;
  };
  const envOf = (name: string) => ({ ...env, QCR_STATE_HOME: join(tmp, name, "state-home") });

  // MUTATION: return join(root, "state") from placeDaemonState for every kind
  // — the daemon's state.db lands inside the package, not where the
  // operator verbs open it, and this fails.
  it("a package-manager install: the daemon's state is the operator state dir, reached from <root>/state too", () => {
    const root = installed("pm1");
    const e = envOf("pm1");
    const dir = placeDaemonState(root, e);
    expect(dir).toBe(operatorStateDir(root, e));
    expect(dir).toBe(join(tmp, "pm1", "state-home"));
    expect(lstatSync(join(root, "state")).isSymbolicLink()).toBe(true);
    // What the daemon writes under <root>/state is what the readers open.
    writeFileSync(join(root, "state", "status.json"), "{}");
    expect(readFileSync(join(dir, "status.json"), "utf8")).toBe("{}");
    // Booting again (the link already there) places it the same way.
    expect(placeDaemonState(root, e)).toBe(dir);
  });

  // MUTATION: link <root>/state for every kind in placeDaemonState — the
  // checkout's own state/ is replaced by a link, and this fails.
  it("a checkout and the image keep <root>/state, as it was", () => {
    const checkout = join(tmp, "co1");
    mkdirSync(checkout, { recursive: true });
    expect(placeDaemonState(checkout, env)).toBe(join(checkout, "state"));
    expect(existsSync(join(checkout, "state"))).toBe(false);
    const nm = installed("img1");
    expect(placeDaemonState(nm, { ...env, QCR_IMAGE_TOOL_UID: "1001" })).toBe(join(nm, "state"));
    expect(existsSync(join(nm, "state"))).toBe(false);
    for (const name of DAEMON_RUNTIME_DIRS) {
      expect(existsSync(join(checkout, name)), name).toBe(false);
      expect(existsSync(join(nm, name)), name).toBe(false);
    }
  });

  // The sessions write verdict/… and read wt/… relative to the app root, and
  // the daemon's modules address each runtime dir as <root>/<name>.
  // MUTATION: link only <root>/state in placeDaemonState — a verdict written
  // under <root>/verdict lands inside the package, and this fails.
  it("a package-manager install: each runtime dir is its dir in the state home, reached from <root>/<name> too", () => {
    const root = installed("pm5");
    const e = envOf("pm5");
    placeDaemonState(root, e);
    for (const name of DAEMON_RUNTIME_DIRS) {
      expect(lstatSync(join(root, name)).isSymbolicLink(), name).toBe(true);
      writeFileSync(join(root, name, "probe"), name);
      expect(readFileSync(join(operatorDir(root, name, e), "probe"), "utf8")).toBe(name);
    }
    // Booting again (the links already there) places them the same way.
    expect(placeDaemonState(root, e)).toBe(operatorStateDir(root, e));
    // The wake drop-boxes, the pi home and the base clone are opened by the
    // rule alone: no link, nothing inside the package.
    expect(existsSync(join(root, "inject"))).toBe(false);
    expect(existsSync(join(root, "pihome"))).toBe(false);
    // A session's command file, written relative to its cwd, lands in the
    // daemon's channel, never in the companion's.
    writeFileSync(join(root, "commands", "c.json"), "{}");
    expect(existsSync(join(operatorDir(root, "commands", e), "c.json"))).toBe(true);
    expect(existsSync(join(stateHome(e), COMPANION_COMMANDS_DIR, "c.json"))).toBe(false);
  });

  // MUTATION: replace a real <root>/wt with the link in placeDaemonState —
  // worktrees a daemon made inside the package are set aside, and this fails.
  it("refuses a runtime dir that is a directory inside the package, and moves nothing", () => {
    const root = installed("pm6");
    mkdirSync(join(root, "wt", "pr-1"), { recursive: true });
    writeFileSync(join(root, "wt", "pr-1", "f"), "old");
    expect(() => placeDaemonState(root, envOf("pm6"))).toThrow(DaemonStateRefusal);
    expect(() => placeDaemonState(root, envOf("pm6"))).toThrow(
      new RegExp(`${join(root, "wt")} is a directory inside the package`),
    );
    expect(readFileSync(join(root, "wt", "pr-1", "f"), "utf8")).toBe("old");
  });

  // MUTATION: replace a real <root>/state with the link in placeDaemonState —
  // state a daemon wrote inside the package is set aside unread, and this fails.
  it("refuses a <root>/state that holds state written inside the package, and moves nothing", () => {
    const root = installed("pm2");
    mkdirSync(join(root, "state"));
    writeFileSync(join(root, "state", "state.db"), "old");
    expect(() => placeDaemonState(root, envOf("pm2"))).toThrow(DaemonStateRefusal);
    expect(() => placeDaemonState(root, envOf("pm2"))).toThrow(/is a directory inside the package/);
    expect(readFileSync(join(root, "state", "state.db"), "utf8")).toBe("old");
  });

  it("refuses a <root>/state that links anywhere but the state home", () => {
    const root = installed("pm3");
    mkdirSync(join(tmp, "pm3", "elsewhere"), { recursive: true });
    symlinkSync(join(tmp, "pm3", "elsewhere"), join(root, "state"), "dir");
    expect(() => placeDaemonState(root, envOf("pm3"))).toThrow(/links to .*elsewhere/);
  });

  it.skipIf(process.getuid?.() === 0)(
    "refuses, in one line, a package dir the daemon may not write",
    () => {
      const root = installed("pm4");
      chmodSync(root, 0o500);
      try {
        let err: unknown;
        try {
          placeDaemonState(root, envOf("pm4"));
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(DaemonStateRefusal);
        expect((err as Error).message).toContain(join(root, "state"));
        expect((err as Error).message.split("\n")).toHaveLength(1);
      } finally {
        chmodSync(root, 0o700);
      }
    },
  );
});

// The operator's readers of the daemon's dirs open them by the rule, not
// through the links: those exist only once a daemon has run from the package.
describe("the archive's readers open the daemon's dirs where the rule puts them", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const installedAt = (name: string): { root: string; home: string } => {
    const root = join(tmp, name, "lib", "node_modules", "@quickchatai", "quickreview");
    mkdirSync(root, { recursive: true });
    const home = join(tmp, name, "state-home");
    vi.stubEnv("QCR_STATE_HOME", home);
    return { root, home };
  };

  // MUTATION: list join(root, "state") or join(root, "inject") in listLiveTree
  // again — a package-manager install's plan finds nothing, and this fails.
  it("listLiveTree, in a package-manager install no daemon has linked", async () => {
    const { root, home } = installedAt("rd1");
    mkdirSync(join(home, "round-prompts"), { recursive: true });
    writeFileSync(join(home, "round-prompts", "pr-5-round-1.md"), "x");
    mkdirSync(join(home, "inject", "pr-5"), { recursive: true });
    mkdirSync(join(home, "archive", "pr-6"), { recursive: true });
    mkdirSync(join(home, "verdict", "processed"), { recursive: true });
    writeFileSync(join(home, "verdict", "processed", "2026-01-01-pr-5-round-1.json"), "{}");
    const listing = await listLiveTree(root, join(home, "pi-sessions"));
    expect([...listing.injectDirs.keys()]).toEqual([5]);
    expect([...listing.archiveDirs.keys()]).toEqual([6]);
    const prsOf = (cls: string): number[] => [
      ...(listing.flat.find(([c]) => c === cls)?.[1].keys() ?? []),
    ];
    expect(prsOf("round_prompts")).toEqual([5]);
    expect(prsOf("verdicts")).toEqual([5]);
  });

  // MUTATION: name join(root, "archive") among liveTreeRefusal's trees again —
  // an extraction into the live archive is let through, and this fails.
  it("an extraction is refused into the live archive and state of a package-manager install", async () => {
    const { root, home } = installedAt("rd2");
    mkdirSync(join(home, "archive"), { recursive: true });
    expect(await liveTreeRefusal(join(home, "archive", "out"), root, join(home, "s"))).toMatch(
      /inside archive\//,
    );
    expect(await liveTreeRefusal(join(home, "agents", "out"), root, join(home, "s"))).toMatch(
      /inside state\//,
    );
  });
});

// The wake drop-boxes are built only by their sanctioned modules
// (tests/single-shepherd.test.ts), and each opens them by the rule: a
// session's own and the companion inbox. Inside the package, an update would
// drop the wakes still queued there.
describe("the wake drop-boxes are where the rule keeps them", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // MUTATION: return join(root, INBOX_REL_DIR) from companionInboxDir again —
  // a package-manager install's inbox is written inside the package, and this fails.
  it("the companion inbox", () => {
    const pkg = join(tmp, "cib", "lib", "node_modules", "@quickchatai", "quickreview");
    vi.stubEnv("QCR_STATE_HOME", join(tmp, "cib", "state-home"));
    expect(companionInboxDir(pkg)).toBe(
      join(tmp, "cib", "state-home", "inject", "companion-inbox"),
    );
    const checkout = join(tmp, "checkout");
    expect(companionInboxDir(checkout)).toBe(join(checkout, INBOX_REL_DIR));
  });

  // MUTATION: return join(this.root, "inject", session) from
  // PiSessionManager.injectDir again — this fails.
  it("a session's drop-box", () => {
    const pkg = join(tmp, "sib", "lib", "node_modules", "@quickchatai", "quickreview");
    vi.stubEnv("QCR_STATE_HOME", join(tmp, "sib", "state-home"));
    const cfg = loadConfig(resolve(import.meta.dirname, "fixtures", "config.toml"));
    const exec = async () => ({ code: 1, stdout: "", stderr: "" });
    const sessions = new PiSessionManager({ cfg, root: pkg, exec });
    expect(sessions.injectDir("pr-7")).toBe(join(tmp, "sib", "state-home", "inject", "pr-7"));
    const checkout = join(tmp, "checkout");
    expect(new PiSessionManager({ cfg, root: checkout, exec }).injectDir("pr-7")).toBe(
      join(checkout, "inject", "pr-7"),
    );
  });
});

// A session's HOME is its pi home, and its git config scope is pinned to that
// home's `.gitconfig` (layer 1, sessions.ts `sessionGitConfigPins`); its
// worktrees hang off the base clone. Layer 4 (execboundary.ts
// `roundIntegrityOpts`) must hash the very files those are: in a
// package-manager install, where the rule keeps them in the state home, and
// never by a name the daemon's cwd would resolve.
describe("the session's pi home and base clone, and the integrity layer that watches them", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const cfg = loadConfig(resolve(import.meta.dirname, "fixtures", "config.toml"));
  const exec = async () => ({ code: 1, stdout: "", stderr: "" });

  // MUTATION: return join(opts.root, "pihome") from PiSessionManager's pi home
  // again, or join(opts.root, cloneDir) from WorktreeManager's base path, or
  // join(root, "pihome") / the bare clone name from roundIntegrityOpts — this fails.
  it("a package-manager install keeps both in the state home, and layer 4 watches them there", () => {
    const pkg = join(tmp, "phb", "lib", "node_modules", "@quickchatai", "quickreview");
    const home = join(tmp, "phb", "state-home");
    vi.stubEnv("QCR_STATE_HOME", home);
    const sessions = new PiSessionManager({ cfg, root: pkg, exec });
    const sessionEnv = sessions.buildEnv("pr-7", {}, {});
    expect(sessionEnv.HOME).toBe(join(home, "pihome"));
    expect(sessionEnv.GIT_CONFIG_GLOBAL).toBe(join(home, "pihome", ".gitconfig"));
    expect(sessions.worktrees.basePath).toBe(join(home, "clones", githubCloneDir(cfg.github)));
    const watched = roundIntegrityOpts(githubCloneDir(cfg.github), pkg, "wt/pr-7");
    expect(watched.clonePath).toBe(sessions.worktrees.basePath);
    expect(watched.piHome).toBe(sessionEnv.HOME);
    const paths = gitConfigWatchPaths(watched);
    expect(paths).toContain(sessionEnv.GIT_CONFIG_GLOBAL);
    expect(paths).toContain(join(sessions.worktrees.basePath, ".git", "config"));
  });

  it("a checkout keeps both under its root, and layer 4 watches them by their full paths", () => {
    const checkout = join(tmp, "checkout");
    const sessions = new PiSessionManager({ cfg, root: checkout, exec });
    const sessionEnv = sessions.buildEnv("pr-7", {}, {});
    expect(sessionEnv.HOME).toBe(join(checkout, "pihome"));
    expect(sessions.worktrees.basePath).toBe(join(checkout, githubCloneDir(cfg.github)));
    const watched = roundIntegrityOpts(githubCloneDir(cfg.github), checkout, "wt/pr-7");
    expect(watched.clonePath).toBe(sessions.worktrees.basePath);
    expect(watched.piHome).toBe(sessionEnv.HOME);
  });
});

describe("fsDeniedLine", () => {
  const refusal = (code: string, path?: string, syscall = "mkdir") =>
    Object.assign(new Error(`${code}: refused, ${syscall} '${path}'`), { code, path, syscall });

  it("is one line naming the path for EACCES, EPERM and EROFS", () => {
    const p = "/usr/lib/node_modules/@quickchatai/quickreview/state";
    for (const code of ["EACCES", "EPERM", "EROFS"]) {
      const line = fsDeniedLine("today", refusal(code, p));
      expect(line).not.toBeNull();
      expect(line).toContain(`qcr today: ${p}:`);
      expect(line).toContain(code);
      expect(line!.split("\n")).toHaveLength(1);
    }
    expect(fsDeniedLine("today", refusal("EROFS", p))).toContain("read-only file system");
  });

  it("is null for any other error, and for a refusal with no path", () => {
    expect(fsDeniedLine("today", refusal("ENOENT", "/x"))).toBeNull();
    expect(fsDeniedLine("today", refusal("EACCES"))).toBeNull();
    expect(fsDeniedLine("today", new Error("boom"))).toBeNull();
    expect(fsDeniedLine("today", "EACCES")).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)("reads the real error a read-only directory raises", () => {
    const ro = join(tmp, "ro");
    mkdirSync(ro);
    chmodSync(ro, 0o500);
    try {
      let err: unknown = null;
      try {
        mkdirSync(join(ro, "state"), { recursive: true });
      } catch (e) {
        err = e;
      }
      expect(fsDeniedLine("spend", err)).toContain(
        `qcr spend: ${join(ro, "state")}: permission denied`,
      );
    } finally {
      chmodSync(ro, 0o700);
    }
  });
});
