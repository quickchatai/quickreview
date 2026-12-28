// `qcr plugin install|update|uninstall` for Claude Code, at the bin's front
// door (src/qcrbin.ts runBin → src/plugincli.ts), against a fake `claude` on
// a temp PATH. The fake records every argv with its cwd and keeps the state
// the real CLI keeps (the marketplace's folder, the installs per scope, a
// project install's project), answering as Claude Code 2.1.303 answered in a
// throwaway HOME (the probe is in src/plugincli.ts's header): a marketplace
// add re-points the name, an install of an installed plugin changes nothing,
// a project scope's update and uninstall work only from inside that project.
//
// What it holds: the render lands in the data home at the running release,
// the only folder any argv names; user scope, and `--project` as Claude
// Code's local scope; the Docker-era plugin named for removal; a re-install; an
// update that re-points every scope and deletes the older render; an
// uninstall through Claude Code's own verbs; whose login the reviews run on,
// chosen with --engine and kept until chosen again; a failing claude; a claude
// not on PATH; and the usage errors, which run nothing.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadSource,
  render,
  renderedDiff,
  TEMPLATE_CONTRACT,
  writeRendered,
} from "../plugins/qcr/render.mjs";
import { binRoute, runBin } from "../src/qcrbin.js";
import type { PluginRow } from "../src/plugincli.js";

const ROOT = resolve(import.meta.dirname, "..");
const VERSION = (
  JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }
).version;
const ID = "qcr@quickreview-local";

// The fake: node, so it can keep JSON state; its shebang names this node, so
// the temp PATH needs nothing else on it.
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const [stateFile, logFile, fail] = [process.env.FAKE_CLAUDE_STATE, process.env.FAKE_CLAUDE_LOG, process.env.FAKE_CLAUDE_FAIL];
const argv = process.argv.slice(2);
fs.appendFileSync(logFile, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n");
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { marketplace: null, installs: [] };
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
const say = (o, code) => { console.log(JSON.stringify(o)); process.exit(code); };
const failed = (message, failureCode) => { console.log(JSON.stringify({ outcome: "failed", message, failureCode })); console.error("✘ " + message); process.exit(1); };
const verb = argv.slice(0, argv[1] === "marketplace" ? 3 : 2).join(" ");
if (fail !== undefined && verb.endsWith(fail)) failed("the fake claude was told to fail " + fail, "boom");
const scopeOf = () => argv[argv.indexOf("-s") + 1] ?? "user";
const here = () => fs.realpathSync(process.cwd());
const at = (scope) => state.installs.findIndex((e) => e.scope === scope && (scope === "user" || e.projectPath === here()));
const folderVersion = () => JSON.parse(fs.readFileSync(path.join(state.marketplace.path, "qcr", ".claude-plugin", "plugin.json"), "utf8")).version;
switch (verb) {
  case "plugin list":
    console.log(JSON.stringify(state.installs.map((e) => ({ id: e.id, version: e.version, scope: e.scope, enabled: true, ...(e.projectPath ? { projectPath: e.projectPath } : {}) })), null, 2));
    process.exit(0);
  case "plugin marketplace list":
    console.log(JSON.stringify(state.marketplace ? [{ name: state.marketplace.name, source: "directory", path: state.marketplace.path }] : [], null, 2));
    process.exit(0);
  case "plugin marketplace add": {
    const dir = argv[3];
    if (!fs.existsSync(dir)) failed("Path does not exist: " + dir, "invalid_source");
    const name = JSON.parse(fs.readFileSync(path.join(dir, ".claude-plugin", "marketplace.json"), "utf8")).name;
    state.marketplace = { name, path: dir };
    save();
    say({ command: "marketplace-add", outcome: "ok", marketplace: name, message: "Successfully added marketplace: " + name }, 0);
  }
  case "plugin marketplace remove":
    if (!state.marketplace || state.marketplace.name !== argv[3]) failed("Marketplace '" + argv[3] + "' not found", "not_configured");
    state.marketplace = null;
    save();
    say({ command: "marketplace-remove", outcome: "ok", message: "Successfully removed marketplace: " + argv[3] }, 0);
  case "plugin install": {
    if (!state.marketplace) failed("Plugin not found in any marketplace", "not_found");
    const scope = scopeOf();
    const i = at(scope);
    if (i >= 0) say({ command: "install", outcome: "ok", message: "Plugin is already installed (scope: " + scope + ")", installedVersion: state.installs[i].version }, 0);
    state.installs.push({ id: argv[2], version: folderVersion(), scope, ...(scope === "user" ? {} : { projectPath: here() }) });
    save();
    say({ command: "install", outcome: "ok", message: "Successfully installed plugin: " + argv[2] + " (scope: " + scope + ")" }, 0);
  }
  case "plugin update": {
    const scope = scopeOf();
    const i = at(scope);
    if (i < 0) failed("Plugin is not installed at scope " + scope, "not_installed_at_scope");
    const from = state.installs[i].version;
    const to = folderVersion();
    state.installs[i].version = to;
    save();
    say({ command: "update", outcome: "ok", message: from === to ? "qcr is already at the latest version (" + to + ")." : "Plugin \\"qcr\\" updated from " + from + " to " + to + " for scope " + scope + ". Restart to apply changes." }, 0);
  }
  case "plugin uninstall": {
    const scope = scopeOf();
    const i = at(scope);
    if (i < 0) failed("Plugin is not installed at scope " + scope, "not_installed_at_scope");
    state.installs.splice(i, 1);
    save();
    say({ command: "uninstall", outcome: "ok", message: "Successfully uninstalled plugin: qcr (scope: " + scope + ")" }, 0);
  }
  default:
    console.error("fake claude: unknown command " + argv.join(" "));
    process.exit(2);
}
`;

interface Call {
  argv: string[];
  cwd: string;
}

interface FakeState {
  marketplace: { name: string; path: string } | null;
  installs: Array<{ id: string; version: string; scope: string; projectPath?: string }>;
}

let dir: string;
let bin: string;
let data: string;
let project: string;
let out: string[];
let err: string[];
const KEYS = [
  "PATH",
  "HOME",
  "XDG_DATA_HOME",
  "FAKE_CLAUDE_STATE",
  "FAKE_CLAUDE_LOG",
  "FAKE_CLAUDE_FAIL",
  "QCR_NO_UPDATE_NOTICE",
  "CLAUDE_CONFIG_DIR",
];
const saved: Record<string, string | undefined> = {};
let savedCwd: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "plugin-claude-")));
  bin = join(dir, "bin");
  data = join(dir, "data");
  project = join(dir, "project");
  mkdirSync(bin);
  mkdirSync(project);
  writeFileSync(join(bin, "claude"), FAKE_CLAUDE, { mode: 0o755 });
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.PATH = bin;
  // a temp HOME: Cursor is found by its ~/.cursor, and is given a copy there
  process.env.HOME = join(dir, "home");
  process.env.XDG_DATA_HOME = data;
  process.env.FAKE_CLAUDE_STATE = join(dir, "claude-state.json");
  process.env.FAKE_CLAUDE_LOG = join(dir, "claude-argv.log");
  delete process.env.FAKE_CLAUDE_FAIL;
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.QCR_NO_UPDATE_NOTICE = "1";
  savedCwd = process.cwd();
  process.chdir(dir);
  out = [];
  err = [];
  vi.spyOn(console, "log").mockImplementation((l: unknown) => void out.push(String(l)));
  vi.spyOn(console, "error").mockImplementation((l: unknown) => void err.push(String(l)));
  process.exitCode = undefined;
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const calls = (): Call[] =>
  existsSync(process.env.FAKE_CLAUDE_LOG!)
    ? readFileSync(process.env.FAKE_CLAUDE_LOG!, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Call)
    : [];
const argvs = (): string[] => calls().map((c) => c.argv.join(" "));
const fakeState = (): FakeState =>
  JSON.parse(readFileSync(process.env.FAKE_CLAUDE_STATE!, "utf8")) as FakeState;
const renderDir = (version = VERSION): string => join(data, "qcr", "plugins", "claude", version);
const claudeRender = (version = VERSION, engine = false) =>
  render(loadSource(), "claude", { version, contract: TEMPLATE_CONTRACT, engine });
/** The folder's text that a review call stands in, where the engine shows. */
const reviewSkill = (folder: string): string =>
  readFileSync(join(folder, "qcr", "skills", "review", "SKILL.md"), "utf8");
const choicePath = (): string => join(data, "qcr", "plugins", "claude.engine.json");

/** Run the bin; its exit code, with the logs cleared for the next run. */
async function qcr(...argv: string[]): Promise<number> {
  out.length = 0;
  err.length = 0;
  process.exitCode = undefined;
  await runBin(argv);
  return Number(process.exitCode ?? 0);
}

async function qcrJson(
  ...argv: string[]
): Promise<{ code: number; rows: PluginRow[]; ok: boolean }> {
  const code = await qcr(...argv, "--json");
  const payload = JSON.parse(out.join("\n")) as { ok: boolean; hosts: PluginRow[] };
  return { code, rows: payload.hosts, ok: payload.ok };
}

/** An older release installed as the installer would have left it: its
 * render, the marketplace on it, and installs at `scopes`. */
function olderInstall(version: string, scopes: Array<"user" | "local">): string {
  const old = renderDir(version);
  writeRendered(claudeRender(version), old);
  const state: FakeState = {
    marketplace: { name: "quickreview-local", path: old },
    installs: scopes.map((scope) => ({
      id: ID,
      version,
      scope,
      ...(scope === "local" ? { projectPath: project } : {}),
    })),
  };
  writeFileSync(process.env.FAKE_CLAUDE_STATE!, JSON.stringify(state));
  return old;
}

describe("qcr plugin's route", () => {
  it("is the bin's own, with --json taken off", () => {
    expect(binRoute(["plugin", "install", "--to", "claude", "--json"])).toEqual({
      route: "plugin",
      args: ["install", "--to", "claude"],
      json: true,
    });
  });
});

describe("qcr plugin install --to claude", () => {
  // MUTATION: render into the package's own plugins/ instead of the data
  // home — the folder claude is given is not under XDG_DATA_HOME and this fails.
  it("renders into the data home at this release and installs it at user scope", async () => {
    expect(await qcr("plugin", "install", "--to", "claude")).toBe(0);
    const dirGiven = renderDir();
    expect(argvs()).toEqual([
      "plugin list --json",
      `plugin marketplace add ${dirGiven} --json`,
      `plugin install ${ID} -s user --json`,
    ]);
    // the folder is exactly the render, and no argv names the package
    expect(renderedDiff(claudeRender(), dirGiven)).toEqual([]);
    for (const c of calls()) for (const a of c.argv) expect(a.startsWith(ROOT)).toBe(false);
    expect(fakeState().installs).toEqual([{ id: ID, version: VERSION, scope: "user" }]);
    const said = out.join("\n");
    expect(said).toMatch(/^Claude Code: installed at user scope, release /);
    expect(said).toContain("/qcr:review, /qcr:scan, /qcr:setup or /qcr:selfimprove");
    expect(said).toContain("/reload-plugins");
  });

  // The marketplace lives in the installer's own user settings and data
  // home, so a checked-in `.claude/settings.json` entry would load in no
  // other clone: --project is Claude Code's gitignored local scope.
  // MUTATION: pass `-s project` for --project — this fails.
  it("installs at the local scope with --project, from the project, and says it is this person's only", async () => {
    process.chdir(project);
    const { code, rows } = await qcrJson("plugin", "install", "--to", "claude", "--project");
    expect(code).toBe(0);
    expect(rows).toEqual([
      expect.objectContaining({
        host: "claude",
        outcome: "installed",
        scopes: ["local"],
        version: VERSION,
        dir: renderDir(),
        invoke: ["/qcr:review", "/qcr:scan", "/qcr:setup", "/qcr:selfimprove"],
      }),
    ]);
    expect(rows[0]!.notes.join(" ")).toContain(".claude/settings.local.json");
    const install = calls().find((c) => c.argv[1] === "install")!;
    expect(install.argv).toEqual(["plugin", "install", ID, "-s", "local", "--json"]);
    expect(install.cwd).toBe(project);
    expect(fakeState().installs).toEqual([
      { id: ID, version: VERSION, scope: "local", projectPath: project },
    ]);
    expect(await qcr("plugin", "install", "--to", "claude", "--project")).toBe(0);
    expect(out.join("\n")).toMatch(/^Claude Code: installed at local scope, release /);
    expect(out.join("\n")).toContain("a teammate runs the same install in their clone");
  });

  // MUTATION: return [] from legacyNotes — the old plugin goes unmentioned
  // and this fails.
  it("names the Docker-era qcr@quickreview for removal when it is still installed, and leaves it alone", async () => {
    const legacy = { id: "qcr@quickreview", version: "1.3.2", scope: "user" };
    writeFileSync(
      process.env.FAKE_CLAUDE_STATE!,
      JSON.stringify({ marketplace: null, installs: [legacy] }),
    );
    expect(await qcr("plugin", "install", "--to", "claude")).toBe(0);
    const said = out.join("\n");
    expect(said).toContain("`claude plugin uninstall qcr@quickreview`");
    expect(said).toContain("`claude plugin marketplace remove quickreview`");
    expect(argvs().filter((a) => a.includes("qcr@quickreview "))).toEqual([]);
    expect(fakeState().installs).toContainEqual(legacy);

    const { rows } = await qcrJson("plugin", "update");
    expect(rows.find((r) => r.host === "claude")!.notes.join(" ")).toContain(
      "claude plugin uninstall qcr@quickreview",
    );
  });

  it("says nothing of the Docker-era plugin when it is not installed", async () => {
    const { rows } = await qcrJson("plugin", "install", "--to", "claude");
    expect(rows[0]!.notes).toEqual([]);
  });

  it("a re-install at the same release keeps the folder and changes nothing", async () => {
    expect(await qcr("plugin", "install", "--to", "claude")).toBe(0);
    const before = readdirSync(renderDir(), { recursive: true }).sort();
    const { code, rows } = await qcrJson("plugin", "install", "--to", "claude");
    expect(code).toBe(0);
    expect(rows[0]!.outcome).toBe("installed");
    expect(argvs().filter((a) => a.startsWith("plugin update"))).toEqual([]);
    expect(readdirSync(renderDir(), { recursive: true }).sort()).toEqual(before);
    expect(fakeState().installs).toHaveLength(1);
  });

  // MUTATION: drop the `plugin update` after the install — the older release
  // stays installed and this fails.
  it("over an older release, re-points it, updates it and deletes the older render", async () => {
    const old = olderInstall("1.0.0", ["user"]);
    const { code, rows } = await qcrJson("plugin", "install", "--to", "claude");
    expect(code).toBe(0);
    expect(rows[0]).toEqual(
      expect.objectContaining({ outcome: "updated", version: VERSION, removed: [old] }),
    );
    expect(argvs()).toContain(`plugin update ${ID} -s user --json`);
    expect(fakeState().installs).toEqual([{ id: ID, version: VERSION, scope: "user" }]);
    expect(existsSync(old)).toBe(false);
  });

  // An install acts at one scope; another scope's install it left alone
  // still loads its own release's render, so that render stays until an
  // update moves every scope.
  // MUTATION: tidy the install down to `dir` alone — the local scope's 1.0.0
  // render is deleted and this fails.
  it("a single-scope install keeps the render another scope still loads", async () => {
    const old = olderInstall("1.0.0", ["user", "local"]);
    const { code, rows } = await qcrJson("plugin", "install", "--to", "claude");
    expect(code).toBe(0);
    expect(rows[0]).toEqual(
      expect.objectContaining({ outcome: "updated", scopes: ["user"], removed: [] }),
    );
    expect(fakeState().installs).toEqual([
      { id: ID, version: VERSION, scope: "user" },
      { id: ID, version: "1.0.0", scope: "local", projectPath: project },
    ]);
    expect(existsSync(old)).toBe(true);
    // An update moves the local scope too, and only then is the render gone.
    const updated = await qcrJson("plugin", "update");
    expect(updated.rows.find((r) => r.host === "claude")).toEqual(
      expect.objectContaining({ outcome: "updated", removed: [old] }),
    );
    expect(existsSync(old)).toBe(false);
  });

  it("a scope whose release it cannot tell keeps every older render", async () => {
    const old = olderInstall("1.0.0", ["user", "local"]);
    const state = fakeState();
    // the fake lists a version only when it has one
    delete (state.installs[1] as { version?: string }).version;
    writeFileSync(process.env.FAKE_CLAUDE_STATE!, JSON.stringify(state));
    const { code, rows } = await qcrJson("plugin", "install", "--to", "claude");
    expect(code).toBe(0);
    expect(rows[0]!.removed).toEqual([]);
    expect(existsSync(old)).toBe(true);
  });
});

describe("qcr plugin update", () => {
  // MUTATION: keep every render in tidy (return before deleting) — the
  // older release's folder stays and this fails.
  it("re-renders at this release, re-points every scope from its own place, and tidies", async () => {
    const old = olderInstall("1.0.0", ["user", "local"]);
    const { code, rows } = await qcrJson("plugin", "update");
    expect(code).toBe(0);
    expect(rows.filter((r) => r.host === "claude")).toEqual([
      expect.objectContaining({
        host: "claude",
        outcome: "updated",
        scopes: ["user", "local"],
        version: VERSION,
        dir: renderDir(),
        removed: [old],
      }),
    ]);
    expect(fakeState().marketplace?.path).toBe(renderDir());
    expect(fakeState().installs.map((e) => e.version)).toEqual([VERSION, VERSION]);
    const project_ = calls().find(
      (c) => c.argv.join(" ") === `plugin update ${ID} -s local --json`,
    );
    expect(project_?.cwd).toBe(project);
    expect(existsSync(old)).toBe(false);
    expect(readdirSync(join(data, "qcr", "plugins", "claude"))).toEqual([VERSION]);
  });

  // A relative PATH entry finds `bin/claude` from here; the local scope's
  // update runs from the project, where that spelling names nothing.
  // MUTATION: return `join(dir, cmd)` from which() — the project's update
  // spawns a relative claude from the project, fails, and this fails.
  it("runs the claude it found from every scope's place, with a relative PATH entry too", async () => {
    olderInstall("1.0.0", ["user", "local"]);
    process.env.PATH = "bin";
    const { code, rows } = await qcrJson("plugin", "update");
    expect(code).toBe(0);
    expect(rows.find((r) => r.host === "claude")).toEqual(
      expect.objectContaining({ outcome: "updated", scopes: ["user", "local"] }),
    );
    expect(fakeState().installs.map((e) => e.version)).toEqual([VERSION, VERSION]);
  });

  it("skips a claude with nothing installed, and touches nothing", async () => {
    const { code, rows } = await qcrJson("plugin", "update");
    expect(code).toBe(0);
    expect(rows.filter((r) => r.host === "claude")).toEqual([
      expect.objectContaining({ host: "claude", outcome: "skipped" }),
    ]);
    expect(
      argvs().filter((a) => !a.startsWith("plugin list") && !a.includes("list --json")),
    ).toEqual([]);
    expect(existsSync(join(data, "qcr", "plugins", "claude", VERSION))).toBe(false);
  });
});

describe("qcr plugin uninstall --from claude", () => {
  // MUTATION: skip the `marketplace remove` — the marketplace stays declared
  // and this fails.
  it("removes every scope's install, the marketplace and the renders through claude's own verbs", async () => {
    expect(await qcr("plugin", "install", "--to", "claude")).toBe(0);
    process.chdir(project);
    expect(await qcr("plugin", "install", "--to", "claude", "--project")).toBe(0);
    process.chdir(dir);
    writeFileSync(process.env.FAKE_CLAUDE_LOG!, "");
    const { code, rows } = await qcrJson("plugin", "uninstall", "--from", "claude");
    expect(code).toBe(0);
    expect(rows).toEqual([
      expect.objectContaining({ host: "claude", outcome: "removed", scopes: ["user", "local"] }),
    ]);
    const un = calls().filter((c) => c.argv[1] === "uninstall");
    expect(un.map((c) => [c.argv.join(" "), c.cwd])).toEqual([
      [`plugin uninstall ${ID} -s user --json`, dir],
      [`plugin uninstall ${ID} -s local --json`, project],
    ]);
    expect(argvs()).toContain("plugin marketplace remove quickreview-local --json");
    expect(fakeState()).toEqual({ marketplace: null, installs: [] });
    expect(existsSync(join(data, "qcr", "plugins", "claude"))).toBe(false);

    // a second uninstall has nothing to do
    const again = await qcrJson("plugin", "uninstall", "--from", "all");
    expect(again.code).toBe(0);
    expect(again.rows.map((r) => r.outcome)).toEqual(again.rows.map(() => "skipped"));
  });
});

describe("Claude Code profiles (CLAUDE_CONFIG_DIR)", () => {
  // Both profiles share one data home; each has its own settings (here, its
  // own fake state), and the default profile loads a render in place.
  // MUTATION: return `ctx` from forProfile whatever the profile — profile
  // B's update deletes the render profile A loads and this fails.
  it("a profile's verbs keep their own renders and never delete one the default profile loads", async () => {
    const a = olderInstall("1.0.0", ["user"]);
    const stateA = process.env.FAKE_CLAUDE_STATE!;
    process.env.CLAUDE_CONFIG_DIR = join(dir, "profile-b");
    process.env.FAKE_CLAUDE_STATE = join(dir, "claude-state-b.json");

    const skipped = await qcrJson("plugin", "update");
    expect(skipped.rows[0]).toEqual(expect.objectContaining({ outcome: "skipped", removed: [] }));
    expect(existsSync(a)).toBe(true);

    const installed = await qcrJson("plugin", "install", "--to", "claude");
    expect(installed.code).toBe(0);
    const b = installed.rows[0]!.dir!;
    expect(b.startsWith(join(data, "qcr", "plugins", "host-profiles") + "/")).toBe(true);
    expect(b.endsWith(join("claude", VERSION))).toBe(true);
    expect(installed.rows[0]!.removed).toEqual([]);
    expect(existsSync(a)).toBe(true);

    const removed = await qcrJson("plugin", "uninstall", "--from", "claude");
    expect(removed.rows[0]).toEqual(expect.objectContaining({ outcome: "removed", removed: [b] }));
    expect(existsSync(a)).toBe(true);

    // the default profile, named or not, is the default render folder
    process.env.CLAUDE_CONFIG_DIR = join(dir, "home", ".claude");
    process.env.FAKE_CLAUDE_STATE = stateA;
    const back = await qcrJson("plugin", "update");
    expect(back.rows[0]).toEqual(
      expect.objectContaining({ outcome: "updated", dir: renderDir(), removed: [a] }),
    );
  });
});

// Which login a person's reviews run on is their choice, and an update must
// not move it: one login is a plan, the other may be billed.
describe("--engine: whose login the reviews run on", () => {
  // MUTATION: leave `engine` out of filesFor's render call — the skills name no
  // engine and this fails.
  it("installs skills that run the reviews on Claude Code itself, and says to run setup first", async () => {
    const { code, rows } = await qcrJson(
      "plugin",
      "install",
      "--to",
      "claude",
      "--engine",
      "claude",
    );
    expect(code).toBe(0);
    expect(renderedDiff(claudeRender(VERSION, true), renderDir())).toEqual([]);
    expect(reviewSkill(renderDir())).toContain("--engine claude");
    expect(JSON.parse(readFileSync(choicePath(), "utf8"))).toEqual({ engine: "claude" });
    expect(rows[0]!.notes).toHaveLength(1);
    expect(rows[0]!.notes[0]).toMatch(
      /^Reviews and scans run on Claude Code itself, on the login you have there\. Run \/qcr:setup first: /,
    );
    // Claude Code itself is told of no engine: its plugin verbs know none
    expect(argvs().filter((a) => a.includes("engine"))).toEqual([]);
  });

  it("leaves the reviews on pi without the flag, and writes no choice down", async () => {
    expect(await qcr("plugin", "install", "--to", "claude")).toBe(0);
    expect(renderedDiff(claudeRender(), renderDir())).toEqual([]);
    expect(reviewSkill(renderDir())).not.toContain("--engine");
    expect(existsSync(choicePath())).toBe(false);
  });

  // MUTATION: drop the read of the remembered choice from onOwnEngine — the
  // update renders for pi, moves the reviews to another login, and this fails.
  it("an update and a plain re-install keep the choice, and say it again", async () => {
    olderInstall("1.0.0", ["user"]);
    writeFileSync(choicePath(), JSON.stringify({ engine: "claude" }));
    const updated = await qcrJson("plugin", "update");
    const row = updated.rows.find((r) => r.host === "claude")!;
    expect(row).toEqual(expect.objectContaining({ outcome: "updated", version: VERSION }));
    expect(row.notes.join(" ")).toContain("Reviews and scans run on Claude Code itself");
    expect(renderedDiff(claudeRender(VERSION, true), renderDir())).toEqual([]);

    const again = await qcrJson("plugin", "install", "--to", "claude");
    expect(again.rows[0]!.notes.join(" ")).toContain("Reviews and scans run on Claude Code itself");
    expect(renderedDiff(claudeRender(VERSION, true), renderDir())).toEqual([]);
    expect(JSON.parse(readFileSync(choicePath(), "utf8"))).toEqual({ engine: "claude" });
  });

  // The release is the same one, so nothing but the render's text says that
  // the folder must be written again.
  // MUTATION: keep the folder in renderFor whenever it exists — the skills
  // still name Claude Code's engine and this fails.
  it("--engine pi goes back to pi at the same release, and updates stay there", async () => {
    expect(await qcr("plugin", "install", "--to", "claude", "--engine=claude")).toBe(0);
    const { code, rows } = await qcrJson("plugin", "install", "--to", "claude", "--engine", "pi");
    expect(code).toBe(0);
    expect(rows[0]!.notes).toEqual([]);
    expect(renderedDiff(claudeRender(), renderDir())).toEqual([]);
    expect(existsSync(choicePath())).toBe(false);
    expect((await qcrJson("plugin", "update")).code).toBe(0);
    expect(renderedDiff(claudeRender(), renderDir())).toEqual([]);
  });

  // The render is one for all of a profile's installs, so a choice made for one
  // repository moves the reviews of every other to that login as well.
  // MUTATION: return [] from othersFollow — a `--project` install reads as if
  // this repository alone had changed, and this fails.
  // MUTATION: leave `--engine pi` out of othersFollow — reviews elsewhere go
  // from a plan to pi's login unsaid, and this fails.
  it("a choice made for one repository says that every other install follows it", async () => {
    expect(await qcr("plugin", "install", "--to", "claude")).toBe(0);
    process.chdir(project);
    const args = ["plugin", "install", "--to", "claude", "--project", "--engine"];
    const follow = /holds for every install of QuickReview in this Claude Code profile, not for/;
    for (const [engine, login] of [
      ["claude", "run on Claude Code itself too: from now on."],
      ["pi", "run on pi's login too: from now on."],
    ] as const) {
      const { code, rows } = await qcrJson(...args, engine);
      expect(code).toBe(0);
      expect(rows[0]!.dir).toBe(renderDir());
      const said = rows[0]!.notes.filter((n) => follow.test(n));
      expect(said, engine).toHaveLength(1);
      expect(said[0]).toContain(login);
      // the note is true: the folder the user scope loads has changed
      expect(renderedDiff(claudeRender(VERSION, engine === "claude"), renderDir())).toEqual([]);
    }
    // an install that chooses nothing moves nobody
    const plain = await qcrJson("plugin", "install", "--to", "claude", "--project");
    expect(plain.rows[0]!.notes.filter((n) => follow.test(n))).toEqual([]);
  });

  it("an install left on an older release follows the choice at its next update", async () => {
    const old = olderInstall("1.0.0", ["user"]);
    process.chdir(project);
    const { rows } = await qcrJson(
      "plugin",
      "install",
      "--to",
      "claude",
      "--project",
      "--engine",
      "claude",
    );
    expect(rows[0]!.notes.join(" ")).toContain(
      "run on Claude Code itself too: where another release is installed, after its next `qcr plugin update`.",
    );
    expect(renderedDiff(claudeRender("1.0.0"), old)).toEqual([]);
    expect((await qcrJson("plugin", "update")).code).toBe(0);
    expect(fakeState().installs.map((e) => e.version)).toEqual([VERSION, VERSION]);
    expect(reviewSkill(renderDir())).toContain("--engine claude");
  });

  // The folder is written before claude is asked, so the others have moved
  // whatever claude then answers.
  // MUTATION: leave othersFollow off a failed row — this fails.
  it.each(["marketplace add", "install"])(
    "a failing %s still says that the others follow",
    async (verb) => {
      expect(await qcr("plugin", "install", "--to", "claude")).toBe(0);
      process.chdir(project);
      process.env.FAKE_CLAUDE_FAIL = verb;
      expect(
        await qcr("plugin", "install", "--to", "claude", "--project", "--engine", "claude"),
      ).toBe(1);
      expect(out[0]).toMatch(/^Claude Code: failed: the fake claude was told to fail/);
      expect(out.join("\n")).toContain("run on Claude Code itself too: from now on.");
      expect(reviewSkill(renderDir())).toContain("--engine claude");
    },
  );

  // One install is the usual case, and it has loaded the folder just as well. A
  // session that is open still runs the skills it read at its start.
  // MUTATION: return [] from choiceStands — the row says "failed" alone while the
  // reviews have gone to the other login, and this fails.
  // MUTATION: leave `reload` off a failed row — "from now on" is not true of the
  // session the person has open, and this fails.
  it.each([
    ["marketplace add", "claude", "Claude Code itself"],
    ["install", "pi", "pi's login"],
  ])(
    "a failing %s with --engine %s says which login the reviews run on",
    async (verb, to, login) => {
      const from = to === "pi" ? "claude" : "pi";
      const args = ["plugin", "install", "--to", "claude"];
      expect(await qcr(...args, "--engine", from)).toBe(0);
      process.env.FAKE_CLAUDE_FAIL = verb;
      const { code, rows } = await qcrJson(...args, "--engine", to);
      expect(code).toBe(1);
      expect(rows[0]!.notes).toEqual([
        `The choice of login is saved all the same: reviews and scans here run on ${login} from now on.`,
      ]);
      expect(rows[0]!.reload).toMatch(/^restart Claude Code, or run \/reload-plugins/);
      expect(renderedDiff(claudeRender(VERSION, to === "claude"), renderDir())).toEqual([]);
      // an install that chooses nothing has nothing to say of it
      expect((await qcrJson(...args)).rows[0]).toMatchObject({ notes: [], reload: null });
    },
  );

  // What runs here is the repository's own install, or else the user's, whichever
  // of them the failed run named; every other install is named for itself.
  // MUTATION: look only at the install at the named scope (`prior`) — a `--project`
  // choice reads as put off although the user's install took it here, and this fails.
  // MUTATION: drop `|| e !== answers` — the user's install has moved to another
  // login unsaid while this repository's own waits for an update, and this fails.
  const HERE_NOW = "reviews and scans here run on pi's login from now on.";
  const LATER = "the next install or update takes it.";
  const NEXT = "where another release is installed, after its next `qcr plugin update`.";
  it.each<[string, string[], Array<["user" | "local", string]>, string, string]>([
    ["the user's alone", ["--project"], [["user", VERSION]], HERE_NOW, "from now on."],
    [
      "an older one of its own",
      ["--project"],
      [
        ["user", VERSION],
        ["local", "1.0.0"],
      ],
      LATER,
      "from now on.",
    ],
    [
      "an older one of its own, not named",
      [],
      [
        ["user", VERSION],
        ["local", "1.0.0"],
      ],
      LATER,
      `from now on; ${NEXT}`,
    ],
    [
      "one of its own beside the user's older one",
      [],
      [
        ["user", "1.0.0"],
        ["local", VERSION],
      ],
      HERE_NOW,
      `from now on; ${NEXT}`,
    ],
  ])(
    "a failed choice in a repository with %s says which login it runs on",
    async (_what, flags, installs, here, elsewhere) => {
      const args = ["plugin", "install", "--to", "claude"];
      expect(await qcr(...args, "--engine", "claude")).toBe(0);
      const state = fakeState();
      state.installs = installs.map(([scope, version]) => ({
        id: ID,
        version,
        scope,
        ...(scope === "local" ? { projectPath: project } : {}),
      }));
      writeFileSync(process.env.FAKE_CLAUDE_STATE!, JSON.stringify(state));
      process.chdir(project);
      process.env.FAKE_CLAUDE_FAIL = "marketplace add";
      const { code, rows } = await qcrJson(...args, ...flags, "--engine", "pi");
      expect(code).toBe(1);
      expect(rows[0]!.notes).toEqual([
        `The choice of login is saved all the same: ${here}`,
        `This choice of login holds for every install of QuickReview in this Claude Code profile, not for this one alone. Reviews and scans there run on pi's login too: ${elsewhere}`,
      ]);
      expect(rows[0]!.reload).not.toBeNull();
      // the notes are true: this release's folder is back on pi
      expect(renderedDiff(claudeRender(), renderDir())).toEqual([]);
    },
  );

  // The install that is there loads its own release's folder, which no choice
  // has touched.
  // MUTATION: say the first sentence whatever the release is — this fails.
  it.each<[string, "user"[]]>([
    ["marketplace add", []],
    ["update", ["user"]],
  ])(
    "a failing %s where this release is not installed says the choice is kept",
    async (verb, at) => {
      if (at.length > 0) olderInstall("1.0.0", at);
      process.env.FAKE_CLAUDE_FAIL = verb;
      const args = ["plugin", "install", "--to", "claude", "--engine", "claude"];
      const { code, rows } = await qcrJson(...args);
      expect(code).toBe(1);
      expect(rows[0]!.notes).toEqual([
        "The choice of login is saved all the same: the next install or update takes it.",
      ]);
      // nothing that is installed has changed, so there is nothing to pick up
      expect(rows[0]!.reload).toBeNull();
      expect(JSON.parse(readFileSync(choicePath(), "utf8"))).toEqual({ engine: "claude" });
    },
  );

  // MUTATION: drop the engine file from forget — the next plain install runs
  // on Claude Code's login unasked, and this fails.
  it("an uninstall forgets the choice", async () => {
    expect(await qcr("plugin", "install", "--to", "claude", "--engine", "claude")).toBe(0);
    expect(await qcr("plugin", "uninstall", "--from", "claude")).toBe(0);
    expect(existsSync(choicePath())).toBe(false);
    expect(readdirSync(join(data, "qcr", "plugins"))).toEqual([]);
    expect(await qcr("plugin", "install", "--to", "claude")).toBe(0);
    expect(reviewSkill(renderDir())).not.toContain("--engine");
  });

  // MUTATION: keep the choice under `ctx.deps`'s data home whatever the
  // profile — the default profile's reviews follow profile B's and this fails.
  it("a Claude Code profile keeps its own choice", async () => {
    expect(await qcr("plugin", "install", "--to", "claude")).toBe(0);
    const stateA = process.env.FAKE_CLAUDE_STATE!;
    process.env.CLAUDE_CONFIG_DIR = join(dir, "profile-b");
    process.env.FAKE_CLAUDE_STATE = join(dir, "claude-state-b.json");
    const b = await qcrJson("plugin", "install", "--to", "claude", "--engine", "claude");
    expect(reviewSkill(b.rows[0]!.dir!)).toContain("--engine claude");
    expect(existsSync(choicePath())).toBe(false);

    delete process.env.CLAUDE_CONFIG_DIR;
    process.env.FAKE_CLAUDE_STATE = stateA;
    const a = await qcrJson("plugin", "update");
    expect(a.rows.find((r) => r.host === "claude")!.notes).toEqual([]);
    expect(renderedDiff(claudeRender(), renderDir())).toEqual([]);
  });

  // Either guess could move the reviews to another login, so it asks.
  // MUTATION: return false from onOwnEngine when the file is no JSON — the
  // update goes to pi unasked and this fails.
  it.each(["{", "[]", '{"engine":"codex"}', '{"engine":7}'])(
    "a remembered choice of %s fails the row and changes nothing",
    async (text) => {
      const old = olderInstall("1.0.0", ["user"]);
      writeFileSync(choicePath(), text);
      const { code, rows } = await qcrJson("plugin", "update");
      expect(code).toBe(1);
      const row = rows.find((r) => r.host === "claude")!;
      expect(row.outcome).toBe("failed");
      expect(row.detail).toContain("`qcr plugin install --to claude --engine <pi|claude>`");
      expect(fakeState().marketplace?.path).toBe(old);
      expect(fakeState().installs.map((e) => e.version)).toEqual(["1.0.0"]);
      expect(existsSync(old)).toBe(true);
      // choosing again is the way out
      const chosen = await qcrJson("plugin", "install", "--to", "claude", "--engine", "claude");
      expect(chosen.code).toBe(0);
      expect(JSON.parse(readFileSync(choicePath(), "utf8"))).toEqual({ engine: "claude" });
    },
  );

  it.each([
    [["--to", "all", "--engine", "claude"], /name it with --to \(claude can run reviews/],
    [
      ["--to", "codex", "--engine", "codex"],
      /Codex cannot run reviews on its own login.*\(claude can\)/,
    ],
    [
      ["--to", "claude", "--engine", "codex"],
      /"codex": Claude Code runs reviews on pi or on claude/,
    ],
  ])("install %j says what it can do instead", async (args, why) => {
    expect(await qcr("plugin", "install", ...args)).toBe(2);
    expect(err[0]).toMatch(why);
  });
});

describe("when claude fails or is missing", () => {
  // MUTATION: ignore the install's exit code — the row says installed and
  // this fails.
  it("a failing claude is a failed row, with claude's own message, and exit 1", async () => {
    process.env.FAKE_CLAUDE_FAIL = "install";
    expect(await qcr("plugin", "install", "--to", "claude")).toBe(1);
    expect(out.join("\n")).toMatch(
      /^Claude Code: failed: the fake claude was told to fail install$/m,
    );
    const { code, ok, rows } = await qcrJson("plugin", "install", "--to", "all");
    expect(code).toBe(1);
    expect(ok).toBe(false);
    expect(rows[0]!.outcome).toBe("failed");
  });

  it("a failing list stops before anything is pointed", async () => {
    process.env.FAKE_CLAUDE_FAIL = "list";
    expect(await qcr("plugin", "update")).toBe(1);
    expect(argvs()).toEqual(["plugin list --json"]);
  });

  it("a claude not on PATH is skipped, and --to all with no host found says so, exit 0", async () => {
    process.env.PATH = join(dir, "empty");
    const named = await qcrJson("plugin", "install", "--to", "claude");
    expect(named.code).toBe(0);
    expect(named.rows).toEqual([
      expect.objectContaining({
        host: "claude",
        outcome: "skipped",
        detail: "claude is not on PATH",
      }),
    ]);
    expect(await qcr("plugin", "install", "--to", "all")).toBe(0);
    expect(out.join("\n")).toMatch(/no coding-agent CLI found \(looked for claude, /);
    expect(existsSync(join(data, "qcr"))).toBe(false);
  });
});

describe("usage", () => {
  // MUTATION: let parse take an unknown flag — `install --to claude --bogus`
  // runs claude and this fails.
  it.each([
    [[]],
    [["frobnicate"]],
    [["install"]],
    [["install", "--to"]],
    [["install", "--to", "vim"]],
    [["install", "--to", "claude", "--bogus"]],
    [["install", "--from", "claude"]],
    [["install", "--to", "claude", "--to", "claude"]],
    [["update", "--to", "claude"]],
    [["update", "--project"]],
    [["uninstall"]],
    [["uninstall", "--from", "claude", "--project"]],
    [["install", "--to", "claude", "--engine"]],
    [["install", "--to", "claude", "--engine="]],
    [["install", "--to", "claude", "--engine", "pi", "--engine", "claude"]],
    [["install", "--to", "claude", "--engine", "codex"]],
    [["install", "--to", "claude", "--engine", "haiku"]],
    [["install", "--to", "all", "--engine", "claude"]],
    [["install", "--to", "codex", "--engine", "codex"]],
    [["install", "--to", "codex", "--engine", "pi"]],
    [["update", "--engine", "claude"]],
    [["uninstall", "--from", "claude", "--engine", "pi"]],
  ])("qcr plugin %j is a usage error that runs nothing", async (args) => {
    expect(await qcr("plugin", ...args)).toBe(2);
    expect(err.join("\n")).toMatch(/^qcr plugin: [\s\S]*usage: qcr plugin install/);
    expect(calls()).toEqual([]);
    expect(await qcr("plugin", ...args, "--json")).toBe(2);
    expect(JSON.parse(out.join("\n"))).toHaveProperty("error");
  });

  it("qcr plugin --help prints the usage and the hosts, exit 0", async () => {
    expect(await qcr("plugin", "--help")).toBe(0);
    expect(out.join("\n")).toMatch(/usage: qcr plugin install --to <host\|all>/);
    expect(out.join("\n")).toMatch(/hosts: claude/);
  });
});
