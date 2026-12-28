// A person's machine, for the suites that run `qcr` on another agent's command: a
// home with nothing in it, the install's own homes, repositories to review, and a
// fake `claude` that is signed in there (tests/helpers/fake-cli/). The verbs run as
// a person runs them, through the built front door in a process of their own, so a
// build comes first. Nothing here can start a real CLI: PATH holds the fake and a
// folder of named tools, and no other folder.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join, relative, resolve } from "node:path";
import { stateHome } from "../../src/homes.js";
import { installFake, type FakeInstall, type FakeState } from "./fake-cli/install.js";

const ROOT = resolve(import.meta.dirname, "..", "..");
const BIN = join(ROOT, "dist", "src", "qcrbin.js");

/** What a review, a scan and the model's shell need of a machine. */
const TOOLS = ["bash", "cat", "env", "fd", "git", "grep", "head", "ls", "ps", "rg", "sed", "sh"];

/** The version the fake says it is: recent enough for every engine here. */
export const FAKE_VERSION = "2.1.299";

/** What a fake login answer holds that nobody may ever be shown. */
export const PRIVATE = { email: "dana.private@example.com", org: "org-private-0001" } as const;

/** Where `name` is on this process's own PATH, or null. */
function onPath(name: string): string | null {
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      // not in this one
    }
  }
  return null;
}

/** Is `rg` here? pi's grep downloads it when it is not, and no test may do that. */
export const hasRipgrep = spawnSync("rg", ["--version"]).status === 0;

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();

export interface Ran {
  code: number | null;
  out: string;
  err: string;
  /** The one JSON object on stdout. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: () => Record<string, any>;
}

export interface EngineWorld {
  readonly dir: string;
  readonly home: string;
  /** The install's state home. */
  readonly stateHome: string;
  readonly claude: FakeInstall;
  /** The whole environment a verb runs in. */
  readonly env: Record<string, string>;
  /** PATH without the fake: a machine that has no such command. */
  readonly toolsPath: string;
  /** Run one verb to its end. */
  qcr(args: readonly string[], o?: { cwd?: string; env?: Record<string, string> }): Promise<Ran>;
  /** End every process the fake started that is still there. */
  close(): void;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Every file below `dir`, relative to it, sorted. */
export function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => !e.isDirectory())
    .map((e) => relative(dir, join(e.parentPath, e.name)))
    .sort();
}

/** A new machine in the new folder `dir`, whose `claude` is in the state `says`. */
export function engineWorld(dir: string, says: FakeState = {}): EngineWorld {
  if (!existsSync(BIN)) throw new Error(`${BIN} is not there: run \`npm run build\` first`);
  const home = join(dir, "home");
  const tools = join(dir, "tools");
  for (const d of [home, tools]) mkdirSync(d, { recursive: true });
  symlinkSync(process.execPath, join(tools, "node"));
  for (const name of TOOLS) {
    const at = onPath(name);
    if (at !== null) symlinkSync(at, join(tools, name));
  }
  const claude = installFake(join(dir, "claude"), { module: "claude.mjs", command: "claude" });
  const env: Record<string, string> = {
    HOME: home,
    PATH: [join(dir, "claude", "bin"), tools].join(delimiter),
    XDG_STATE_HOME: join(dir, "xdg-state"),
    XDG_CONFIG_HOME: join(dir, "xdg-config"),
    TMPDIR: process.env["TMPDIR"] ?? "/tmp",
    LANG: "C.UTF-8",
    QCR_NO_UPDATE_NOTICE: "1",
  };
  const state = stateHome(env);
  claude.is({
    version: FAKE_VERSION,
    records: join(state, "engine", "claude", "open"),
    ...says,
  });
  return {
    dir,
    home,
    stateHome: state,
    claude,
    env,
    toolsPath: tools,
    qcr: (args, o = {}) =>
      new Promise((done, failed) => {
        const child = spawn(process.execPath, [BIN, ...args], {
          cwd: o.cwd ?? dir,
          env: { ...env, ...o.env },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (d: Buffer) => (out += d.toString()));
        child.stderr.on("data", (d: Buffer) => (err += d.toString()));
        child.on("error", failed);
        child.on("close", (code) =>
          done({
            code,
            out,
            err,
            json: () => {
              try {
                return JSON.parse(out.trim()) as Record<string, unknown>;
              } catch {
                throw new Error(`stdout is not one JSON object:\n${out}\nstderr:\n${err}`);
              }
            },
          }),
        );
      }),
    close() {
      for (const start of claude.starts())
        for (const pid of [start.pid, start.serverPid])
          if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
    },
  };
}

/** A repository with one file on `main` and a branch `feature` that adds two lines
 * to it, checked out. */
export function scratchRepo(dir: string): string {
  mkdirSync(join(dir, "src"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(
    join(dir, "src", "a.ts"),
    "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
  );
  git(dir, "commit", "-q", "-am", "add b and c");
  return dir;
}

/** The JSON a file holds. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const readJson = (file: string): any => JSON.parse(readFileSync(file, "utf8"));
