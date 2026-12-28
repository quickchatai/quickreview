// The `qcr` bin's front door and the verbs an npm install adds: where each
// argv goes (src/qcrbin.ts; the home's own launch is tests/home-launch.test.ts), `qcr pi`, `qcr login` and `qcr update`
// (src/npmverbs.ts), and the SQLite hint (src/sqlitehint.ts). Every child is
// a fake: nothing here starts pi, tmux or a package manager.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BIN_HELP, binRoute } from "../src/qcrbin.js";
import {
  APP_PI_EXTENSIONS,
  cmdLogin,
  cmdPi,
  cmdUpdate,
  detectInstall,
  pluginPackageDir,
  updateCommand,
  type NpmVerbDeps,
} from "../src/npmverbs.js";
import { isSqliteUnavailable, sqliteHint } from "../src/sqlitehint.js";

const ROOT = resolve(import.meta.dirname, "..");
mkdirSync(join(ROOT, "node_modules", ".cache"), { recursive: true });
const tmp = mkdtempSync(join(ROOT, "node_modules", ".cache", "qcr-bin-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

interface Ran {
  cmd: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
}

function fakeDeps(o: {
  env?: Record<string, string | undefined>;
  pkgRoot?: string;
  interactive?: boolean;
  onRun?: (r: Ran) => number | null;
  holdLogin?: NpmVerbDeps["holdLogin"];
  /** How long the child stays open: `run` holds the thread that long, as a
   * child under spawnSync does; `runInteractive` lets it turn. */
  openMs?: number;
}): { deps: NpmVerbDeps; ran: Ran[]; out: string[]; err: string[] } {
  const ran: Ran[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const child = (cmd: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
    const r: Ran = { cmd, args, ...(opts.env ? { env: opts.env } : {}) };
    ran.push(r);
    return { status: o.onRun ? o.onRun(r) : 0 };
  };
  const deps: NpmVerbDeps = {
    env: o.env ?? { PATH: join(tmp, "empty-path"), HOME: join(tmp, "home") },
    pkgRoot: o.pkgRoot ?? "/usr/lib/node_modules/@quickchatai/quickreview",
    piCli: () => "/pkg/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    pluginDir: () => "/pkg/node_modules/@quickchatai/pi-quickreview",
    run: (cmd, args, opts) => {
      if (o.openMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, o.openMs);
      return child(cmd, args, opts);
    },
    runInteractive: async (cmd, args, opts) => {
      if (o.openMs) await new Promise((res) => setTimeout(res, o.openMs));
      return child(cmd, args, opts);
    },
    interactive: o.interactive ?? true,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    execPath: "/usr/bin/node",
    holdLogin:
      o.holdLogin ??
      (() =>
        Promise.resolve({
          ok: true,
          held: false,
          release: () => {},
          resumed: () => Promise.resolve(true),
        })),
  };
  return { deps, ran, out, err };
}

/** A login store in `agentDir` holding `providers` (no token worth the name). */
function storeLogins(agentDir: string, providers: readonly string[]): void {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "auth.json"),
    JSON.stringify(Object.fromEntries(providers.map((p) => [p, { type: "oauth", expires: 1 }]))),
  );
}

describe("the bin's routes", () => {
  // MUTATION: route the empty argv to the TUI again — this fails.
  it("a bare qcr opens the home, and qcr home does too", () => {
    expect(binRoute([])).toEqual({ route: "home" });
    expect(binRoute(["home"])).toEqual({ route: "home" });
  });

  // MUTATION: put `case "onboard"` back into src/cli.ts main — this fails.
  it("qcr onboard is gone: the door is the home, and onboard is an unknown verb", () => {
    expect(binRoute(["onboard"])).toEqual({ route: "app", argv: ["onboard"] });
    const cli = readFileSync(join(ROOT, "src", "cli.ts"), "utf8");
    // the app's main has no reader of the verb, and its usage names none
    expect(cli).not.toMatch(/case "onboard"/);
    expect(cli).not.toMatch(/\|onboard\|/);
    expect(cli).toMatch(/case "home": \{/);
    expect(BIN_HELP).not.toMatch(/onboard/);
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(Object.values(pkg.scripts).join("\n")).not.toMatch(/\bonboard\b/);
  });

  it("qcr tui still opens the admin TUI, through the app's main", () => {
    expect(binRoute(["tui"])).toEqual({ route: "app", argv: ["tui"] });
    expect(binRoute(["tui", "12"])).toEqual({ route: "app", argv: ["tui", "12"] });
  });

  it("the npm verbs are its own, with --json taken off", () => {
    expect(binRoute(["version", "--json"])).toEqual({ route: "version", args: [], json: true });
    expect(binRoute(["--json", "review", "--preview"])).toEqual({
      route: "review",
      args: ["--preview"],
      json: true,
    });
    expect(binRoute(["login", "anthropic"])).toEqual({
      route: "login",
      args: ["anthropic"],
      json: false,
    });
    expect(binRoute(["update"])).toEqual({ route: "update", args: [], json: false });
  });

  // MUTATION: drop `cmd === "model"` from binRoute — the verb goes to the
  // app's main, which knows none, and this fails.
  it("qcr model is the bin's own verb, with its subcommand and --json taken off", () => {
    expect(binRoute(["model"])).toEqual({ route: "model", args: [], json: false });
    expect(binRoute(["model", "--json"])).toEqual({ route: "model", args: [], json: true });
    expect(binRoute(["model", "use", "anthropic/claude", "--json"])).toEqual({
      route: "model",
      args: ["use", "anthropic/claude"],
      json: true,
    });
    expect(binRoute(["model", "reset"])).toEqual({ route: "model", args: ["reset"], json: false });
    expect(BIN_HELP).toMatch(/^ {2}qcr model \[use\|reset\] /m);
  });

  // MUTATION: drop the SETUP_SCHEMA_VERBS test from binRoute's `setup`: the
  // companion's own setup, `validate` and `commit` never reach the app.
  it("of qcr setup only check and profile are the bin's, the rest is the app's", () => {
    expect(binRoute(["setup", "check", "--engine", "x", "--json"])).toEqual({
      route: "setup",
      args: ["check", "--engine", "x"],
      json: true,
    });
    expect(binRoute(["setup", "profile"])).toEqual({
      route: "setup",
      args: ["profile"],
      json: false,
    });
    for (const argv of [
      ["setup"],
      ["setup", "--json"],
      ["setup", "validate", "tok"],
      ["setup", "commit", "tok"],
    ])
      expect(binRoute(argv)).toEqual({ route: "app", argv });
    expect(BIN_HELP).toMatch(/^ {2}qcr setup check /m);
  });

  // The image's `qcr` is the app's main, never this front door, and the
  // wizard and the scan sandbox ask it there.
  // MUTATION: delete `case "model"` from src/cli.ts main — in the image the
  // verb prints the app's usage, and this fails.
  it("the app's main runs the same verb, for the image", () => {
    const cli = readFileSync(join(ROOT, "src", "cli.ts"), "utf8");
    expect(cli).toMatch(/case "model": \{[\s\S]{0,500}?runModelCli\(rest, json\)/);
    expect(cli).toMatch(/usage: qcr <version\|model \[use /);
  });

  // MUTATION: strip --json before the pi route — pi loses its own flag.
  it("qcr pi passes every argument to pi, --json included", () => {
    expect(binRoute(["pi", "--mode", "json", "--json"])).toEqual({
      route: "pi",
      args: ["--mode", "json", "--json"],
    });
  });

  it("every other verb goes to the app's main as it came", () => {
    expect(binRoute(["status"])).toEqual({ route: "app", argv: ["status"] });
    expect(binRoute(["why", "7", "--json"])).toEqual({
      route: "app",
      argv: ["why", "7", "--json"],
    });
    expect(binRoute(["message", "7", "--json", "words"])).toEqual({
      route: "app",
      argv: ["message", "7", "--json", "words"],
    });
    expect(binRoute(["--help"])).toEqual({ route: "help" });
  });
});

describe("qcr pi", () => {
  // The plugin carries /qcr-review, /qcr-scan and /qcr-setup; /selfimprove
  // is the app's, loaded beside it (ADR 0001). MUTATION: drop either -e — pi
  // starts without the plugin, or without /selfimprove, and this fails.
  it("runs the pinned pi with the plugin and the app's /selfimprove preloaded, and the args passed on", () => {
    const f = fakeDeps({ onRun: () => 3 });
    expect(cmdPi(["--model", "x/y", "hello"], f.deps)).toBe(3);
    expect(f.ran).toEqual([
      {
        cmd: "/usr/bin/node",
        args: [
          "/pkg/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
          "-e",
          "/pkg/node_modules/@quickchatai/pi-quickreview",
          "-e",
          "/usr/lib/node_modules/@quickchatai/quickreview/extensions/cli/selfimprove.ts",
          "--model",
          "x/y",
          "hello",
        ],
      },
    ]);
  });

  // The path is under the package root an npm install ships (`files` holds
  // extensions/). MUTATION: name a shim that does not exist — this fails.
  it("names app extensions that exist in the package", () => {
    expect(APP_PI_EXTENSIONS.length).toBeGreaterThan(0);
    for (const e of APP_PI_EXTENSIONS) expect(existsSync(join(ROOT, e)), e).toBe(true);
  });

  it("says so when pi is not installed", () => {
    const f = fakeDeps({});
    f.deps.piCli = () => {
      throw new Error("pi SDK package not found");
    };
    expect(cmdPi([], f.deps)).toBe(1);
    expect(f.err.join("\n")).toMatch(/qcr pi: pi SDK package not found/);
    expect(f.ran).toEqual([]);
  });

  it("finds the plugin package this CLI depends on", () => {
    expect(realpathSync(pluginPackageDir())).toBe(
      realpathSync(join(ROOT, "packages", "pi-plugin")),
    );
  });
});

describe("qcr login", () => {
  it("is interactive: with no terminal it starts nothing", async () => {
    const f = fakeDeps({ interactive: false });
    expect(await cmdLogin([], f.deps)).toBe(1);
    expect(f.err.join("\n")).toMatch(/interactive/);
    expect(f.ran).toEqual([]);
  });

  it("refuses a provider that is not a plain name", async () => {
    const f = fakeDeps({});
    expect(await cmdLogin(["x'; rm -rf /"], f.deps)).toBe(2);
    expect(f.ran).toEqual([]);
  });

  // Without tmux, pi opens in the terminal and the person types /login; the
  // login lands in pi's agent dir, which the verb then reads.
  it("opens the pinned pi into the user's agent dir and reports the login", async () => {
    const home = join(tmp, "login-home");
    const agentDir = join(home, ".pi", "agent");
    const f = fakeDeps({
      env: { PATH: join(tmp, "no-tmux"), HOME: home },
      onRun: () => {
        mkdirSync(agentDir, { recursive: true });
        writeFileSync(
          join(agentDir, "auth.json"),
          JSON.stringify({ "openai-codex": { type: "oauth", expires: 1, access: "SECRET" } }),
        );
        return 0;
      },
    });
    expect(await cmdLogin([], f.deps)).toBe(0);
    // MUTATION: drop "--no-approve" from cmdLogin's no-tmux run — this fails.
    expect(f.ran).toEqual([{ cmd: "/usr/bin/node", args: [f.deps.piCli(), "--no-approve"] }]);
    const said = f.out.join("\n");
    expect(said).toMatch(/type \/login/);
    expect(said).toMatch(/logged in to openai-codex/);
    expect(said).not.toContain("SECRET");
  });

  // MUTATION: drop the holdLogin call from cmdLogin — the login races the
  // refresher's write, and this fails.
  it("pauses auto-review's login refresher before pi starts, and releases it after", async () => {
    const order: string[] = [];
    const home = join(tmp, "held-home");
    const f = fakeDeps({
      env: { PATH: join(tmp, "no-tmux"), HOME: home },
      holdLogin: (dir) => {
        order.push(`hold ${dir}`);
        return Promise.resolve({
          ok: true,
          held: true,
          release: () => order.push("release"),
          resumed: () => Promise.resolve(true),
        });
      },
      onRun: () => {
        order.push("pi");
        return 1;
      },
    });
    expect(await cmdLogin([], f.deps)).toBe(1);
    expect(order).toEqual([`hold ${join(home, ".pi", "agent")}`, "pi", "release"]);
    expect(f.out.join("\n")).toMatch(/refresher is paused/);
  });

  // MUTATION: run the login's pi through the blocking `run` (spawnSync) again
  // — the hold's renewal timer cannot fire while pi is open, the refresher
  // lifts a pause file 15 minutes old in the middle of a long login, and this
  // fails.
  it("keeps this process turning while pi is open, so the hold renews its pause", async () => {
    let renewals = 0;
    const f = fakeDeps({
      env: { PATH: join(tmp, "no-tmux"), HOME: join(tmp, "renew-home") },
      holdLogin: () => {
        const renew = setInterval(() => (renewals += 1), 5);
        return Promise.resolve({
          ok: true,
          held: true,
          release: () => clearInterval(renew),
          resumed: () => Promise.resolve(true),
        });
      },
      openMs: 100,
    });
    await cmdLogin([], f.deps);
    expect(f.ran).toHaveLength(1);
    expect(renewals).toBeGreaterThan(0);
  });

  it("starts nothing when the refresher cannot be paused", async () => {
    const f = fakeDeps({
      env: { PATH: join(tmp, "no-tmux"), HOME: join(tmp, "unheld-home") },
      holdLogin: () =>
        Promise.resolve({
          ok: false,
          why: "auto-review's login refresher did not pause within 60 s",
        }),
    });
    expect(await cmdLogin([], f.deps)).toBe(1);
    expect(f.ran).toEqual([]);
    expect(f.err.join("\n")).toMatch(/did not pause.*nothing was changed/);
  });

  it("fails when pi was quit without a login", async () => {
    const f = fakeDeps({ env: { PATH: join(tmp, "no-tmux"), HOME: join(tmp, "nologin-home") } });
    expect(await cmdLogin([], f.deps)).toBe(1);
    expect(f.err.join("\n")).toMatch(/no login/);
  });

  it("with tmux on the PATH, types /login for the person outside any tmux it runs in", async () => {
    const bin = join(tmp, "tmux-path");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "tmux"), "");
    const home = join(tmp, "tmux-home");
    const agentDir = join(home, ".pi", "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "oauth" } }));
    const f = fakeDeps({ env: { PATH: bin, HOME: home, TMUX: "/tmp/tmux-1/default,1,0" } });
    expect(await cmdLogin(["anthropic"], f.deps)).toBe(0);
    expect(f.ran).toHaveLength(1);
    expect(f.ran[0]!.cmd).toBe("sh");
    expect(f.ran[0]!.args[1]).toContain("@earendil-works/pi-coding-agent/dist/bundle/cli.js");
    expect(f.ran[0]!.args[1]).toMatch(/\/login anthropic/);
    expect(f.ran[0]!.env?.["TMUX"]).toBeUndefined();
    // A tmux server already running would start pi in ITS environment: the
    // agent dir this verb paused and reads is named on pi's own command line.
    // MUTATION: call `loginInPi(provider, pi)` without the agent dir — this fails.
    expect(f.ran[0]!.args[1]).toContain(`PI_CODING_AGENT_DIR=${agentDir}`);
  });

  // MUTATION: drop the named-provider check from runLogin (src/npmverbs.ts)
  // — `qcr login anthropic` quit with only an openai-codex login in the store
  // says "pi holds logins for openai-codex" and exits 0, and this fails.
  it("a named provider's login is what succeeds: another provider's in the store is not it", async () => {
    const home = join(tmp, "named-home");
    const agentDir = join(home, ".pi", "agent");
    storeLogins(agentDir, ["openai-codex"]);
    const f = fakeDeps({ env: { PATH: join(tmp, "no-tmux"), HOME: home } });
    expect(await cmdLogin(["anthropic"], f.deps)).toBe(1);
    expect(f.err.join("\n")).toMatch(/pi holds no anthropic login/);
    expect(f.err.join("\n")).toMatch(/openai-codex/);
    expect(f.out.join("\n")).not.toMatch(/pi holds logins for/);
    // the provider asked for, once pi holds it (pi matches a name in any case)
    const g = fakeDeps({
      env: { PATH: join(tmp, "no-tmux"), HOME: home },
      onRun: () => {
        storeLogins(agentDir, ["openai-codex", "anthropic"]);
        return 0;
      },
    });
    expect(await cmdLogin(["Anthropic"], g.deps)).toBe(0);
    expect(g.out.join("\n")).toMatch(/logged in to anthropic/);
  });

  // MUTATION: map a signalled child (status null) to 0 again in runLogin —
  // a pi killed mid-login reports the earlier login as this one's success,
  // and this fails.
  it("a pi stopped by a signal is no login, whatever an earlier login left in the store", async () => {
    const home = join(tmp, "signalled-home");
    storeLogins(join(home, ".pi", "agent"), ["anthropic"]);
    const f = fakeDeps({ env: { PATH: join(tmp, "no-tmux"), HOME: home }, onRun: () => null });
    expect(await cmdLogin([], f.deps)).toBe(1);
    expect(f.err.join("\n")).toMatch(/pi was stopped before it quit/);
    expect(f.out.join("\n")).not.toMatch(/pi holds logins for|logged in to/);
  });

  // MUTATION: say the route inside cmdLogin's hold again (before release, or
  // without waiting for `resumed`) — the route is judged while the refresher's
  // status says it is paused, as if nothing renewed the login, and this fails.
  it("says the route only once the refresher is released and has resumed", async () => {
    const order: string[] = [];
    const home = join(tmp, "route-home");
    const agentDir = join(home, ".pi", "agent");
    let resumes = true;
    const f = fakeDeps({
      env: { PATH: join(tmp, "no-tmux"), HOME: home },
      holdLogin: () =>
        Promise.resolve({
          ok: true,
          held: true,
          release: () => order.push("release"),
          resumed: () => {
            order.push("resumed");
            return Promise.resolve(resumes);
          },
        }),
      onRun: () => {
        storeLogins(agentDir, ["anthropic"]);
        return 0;
      },
    });
    f.deps.routeLines = () => {
      order.push("route");
      return Promise.resolve(["model: anthropic/x"]);
    };
    expect(await cmdLogin([], f.deps)).toBe(0);
    expect(order).toEqual(["release", "resumed", "route"]);
    expect(f.out.at(-1)).toBe("model: anthropic/x");
    // a refresher that has not resumed: the route is not judged at all
    order.length = 0;
    resumes = false;
    const said: string[] = [];
    const g = { ...f.deps, out: (l: string) => said.push(l) };
    expect(await cmdLogin([], g)).toBe(0);
    expect(order).toEqual(["release", "resumed"]);
    expect(said.at(-1)).toMatch(/has not resumed yet.*`qcr model`/);
  });
});

describe("qcr update", () => {
  const env = {};
  it("knows the package manager from where qcr is installed", () => {
    expect(detectInstall("/usr/lib/node_modules/@quickchatai/quickreview", env)).toEqual({
      kind: "global",
      installer: "npm",
      root: "/usr/lib/node_modules/@quickchatai/quickreview",
    });
    expect(
      detectInstall(
        "/home/u/.local/share/pnpm/global/5/node_modules/@quickchatai/quickreview",
        env,
      ),
    ).toMatchObject({ kind: "global", installer: "pnpm" });
    expect(
      detectInstall("/home/u/.bun/install/global/node_modules/@quickchatai/quickreview", env),
    ).toMatchObject({ kind: "global", installer: "bun" });
    expect(detectInstall("/work/app/node_modules/@quickchatai/quickreview", env)).toMatchObject({
      kind: "local",
      installer: "npm",
    });
    expect(
      detectInstall("/work/app/node_modules/@quickchatai/quickreview", {
        npm_config_user_agent: "pnpm/9.0.0 npm/? node/v22.0.0 linux x64",
      }),
    ).toMatchObject({ kind: "local", installer: "pnpm" });
  });

  it("a checkout and the release image are their own kinds", () => {
    expect(detectInstall("/home/u/src/quickreview", env)).toEqual({
      kind: "checkout",
      root: "/home/u/src/quickreview",
    });
    expect(detectInstall("/opt/qcr", env)).toEqual({ kind: "image" });
    expect(
      detectInstall("/usr/lib/node_modules/@quickchatai/quickreview", {
        QCR_IMAGE_TOOL_UID: "65534",
      }),
    ).toEqual({ kind: "image" });
  });

  it("each manager's global update of the CLI", () => {
    expect(updateCommand("npm")).toEqual([
      "npm",
      "install",
      "-g",
      "@quickchatai/quickreview@latest",
    ]);
    expect(updateCommand("pnpm")).toEqual(["pnpm", "add", "-g", "@quickchatai/quickreview@latest"]);
    expect(updateCommand("bun")).toEqual(["bun", "add", "-g", "@quickchatai/quickreview@latest"]);
  });

  // MUTATION: run npm for a bun install — the bun-installed qcr never moves.
  it("runs the installing manager's update for a global install", () => {
    const f = fakeDeps({
      pkgRoot: "/home/u/.bun/install/global/node_modules/@quickchatai/quickreview",
    });
    expect(cmdUpdate([], f.deps)).toBe(0);
    expect(f.ran).toEqual([{ cmd: "bun", args: ["add", "-g", "@quickchatai/quickreview@latest"] }]);
  });

  it("runs nothing for a checkout or a project's own dependency, and says how", () => {
    const co = fakeDeps({ pkgRoot: "/home/u/src/quickreview" });
    expect(cmdUpdate([], co.deps)).toBe(1);
    expect(co.err.join("\n")).toMatch(/git pull/);
    const local = fakeDeps({ pkgRoot: "/work/app/node_modules/@quickchatai/quickreview" });
    expect(cmdUpdate([], local.deps)).toBe(1);
    expect(local.err.join("\n")).toMatch(/dependency of a project/);
    expect([...co.ran, ...local.ran]).toEqual([]);
  });

  // MUTATION: name `install.root` in cmdUpdate's local line again — the
  // person is sent into node_modules/@quickchatai/quickreview to run the
  // update, and this fails.
  it("names the project a local install belongs to, never the dependency's own dir", () => {
    const at = (pkgRoot: string, env: Record<string, string> = {}): string => {
      const f = fakeDeps({ pkgRoot, env });
      expect(cmdUpdate([], f.deps)).toBe(1);
      return f.err.join("\n");
    };
    const npm = at("/work/app/node_modules/@quickchatai/quickreview");
    expect(npm).toContain("update it there (in /work/app)");
    expect(npm).not.toContain("node_modules");
    // pnpm's store sits inside the project's node_modules too
    const pnpm = at(
      "/work/app/node_modules/.pnpm/@quickchatai+quickreview@1.7.1/node_modules/@quickchatai/quickreview",
    );
    expect(pnpm).toContain("update it there (in /work/app)");
    expect(pnpm).toContain("pnpm add @quickchatai/quickreview@latest");
    expect(
      detectInstall("/work/app/node_modules/dep/node_modules/@quickchatai/quickreview", {}),
    ).toMatchObject({ kind: "local", project: "/work/app" });
  });

  // npm's global root is `<prefix>/lib/node_modules` (`<prefix>/node_modules`
  // under an `npm` prefix on Windows), but a project may be named `lib` or
  // `npm` too. A directory that holds a package.json is a project, never a
  // global prefix: its dependency is updated by the project, not by `-g`.
  // MUTATION: drop the package.json probe from detectInstall — the project
  // named `lib` reads as global and `npm install -g` runs.
  it("a project named lib (or npm) is a project, not npm's global prefix", () => {
    const pkg = ["node_modules", "@quickchatai", "quickreview"];
    for (const name of ["lib", "npm"]) {
      const project = join(tmp, `work-${name}`, name);
      const root = join(project, ...pkg);
      mkdirSync(root, { recursive: true });
      writeFileSync(join(project, "package.json"), '{"name":"app"}\n');
      expect(detectInstall(root, {})).toMatchObject({ kind: "local", installer: "npm" });
      const local = fakeDeps({ pkgRoot: root });
      expect(cmdUpdate([], local.deps)).toBe(1);
      expect(local.err.join("\n")).toMatch(/dependency of a project/);
      expect(local.ran).toEqual([]);
    }
    // The real prefix: no package.json beside its node_modules.
    const prefix = join(tmp, "prefix", "lib");
    const globalRoot = join(prefix, ...pkg);
    mkdirSync(globalRoot, { recursive: true });
    expect(detectInstall(globalRoot, {})).toMatchObject({ kind: "global", installer: "npm" });
    const global = fakeDeps({ pkgRoot: globalRoot });
    expect(cmdUpdate([], global.deps)).toBe(0);
    expect(global.ran).toEqual([
      { cmd: "npm", args: ["install", "-g", "@quickchatai/quickreview@latest"] },
    ]);
  });

  // A copy nested under another package is that package's dependency, even
  // when the package it sits in was installed globally: `-g` would install a
  // second copy and leave the one that ran where it was.
  it("a dependency of a globally installed package is not the global install", () => {
    expect(
      detectInstall("/usr/lib/node_modules/some-tool/node_modules/@quickchatai/quickreview", {}),
    ).toMatchObject({ kind: "local" });
  });
});

describe("the SQLite hint", () => {
  it("recognises the driver failing to load, and nothing else", () => {
    expect(isSqliteUnavailable(new Error("Could not locate the bindings file. Tried: …"))).toBe(
      true,
    );
    expect(
      isSqliteUnavailable(
        Object.assign(new Error("Cannot find package 'better-sqlite3' imported from /x/state.js"), {
          code: "ERR_MODULE_NOT_FOUND",
        }),
      ),
    ).toBe(true);
    expect(isSqliteUnavailable(new Error("no config at /x/config.toml"))).toBe(false);
  });

  // The driver file's name is evidence only beside a failure to load it: a
  // message that merely names it must not send a working install to reinstall.
  // MUTATION: test `/better_sqlite3\.node/` on its own again in
  // driverFailure — the first expectation fails.
  it("a message that merely names the driver file is not the driver failing to load", () => {
    const driver = "/x/node_modules/better-sqlite3/build/Release/better_sqlite3.node";
    expect(isSqliteUnavailable(new Error(`EACCES: permission denied, copyfile '${driver}'`))).toBe(
      false,
    );
    expect(
      isSqliteUnavailable(new Error(`the review notes mention ${driver} in a diff hunk`)),
    ).toBe(false);
    // the loader's own failures over that file still are
    expect(
      isSqliteUnavailable(
        Object.assign(new Error(`${driver}: invalid ELF header`), { code: "ERR_DLOPEN_FAILED" }),
      ),
    ).toBe(true);
    expect(
      isSqliteUnavailable(
        new Error(`${driver}: cannot open shared object file: No such file or directory`),
      ),
    ).toBe(true);
    expect(
      isSqliteUnavailable(
        new Error(
          `The module '${driver}' was compiled against a different Node.js version using NODE_MODULE_VERSION 115. This version of Node.js requires NODE_MODULE_VERSION 141.`,
        ),
      ),
    ).toBe(true);
    expect(isSqliteUnavailable(new Error(`Cannot find module '${driver}'`))).toBe(true);
  });

  // Another package's native module built for another Node is not this driver.
  // MUTATION: test `/sqlite/i` again beside NODE_MODULE_VERSION — this fails.
  it("another SQLite package's NODE_MODULE_VERSION failure is not better-sqlite3's", () => {
    expect(
      isSqliteUnavailable(
        new Error(
          "The module '/x/node_modules/sqlite3/build/Release/node_sqlite3.node' was compiled against a different Node.js version using NODE_MODULE_VERSION 115.",
        ),
      ),
    ).toBe(false);
  });

  it("names the verbs that still work", () => {
    const h = sqliteHint("status", new Error("Could not locate the bindings file"));
    expect(h).toMatch(/^qcr status: this needs the state database/);
    expect(h).toMatch(/qcr review/);
    expect(h).toMatch(/qcr login/);
  });
});
