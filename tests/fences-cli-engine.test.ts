// The fences of the command-line engines (docs/adr/0003-cli-engines.md): a
// review or a scan may run on a host's own command, on the person's login there.
//
//   doors        only `qcr review`, `qcr scan` and `qcr setup` load the engine; the
//                daemon, the home, the TUI, the companion, the installer and the
//                extensions never do
//   one starter  inside the engine one module starts a process
//   no host      no shared file names a host: what is particular to one is in its
//                adapter
//   one list     the adapters, the renderer's ENGINE_HOSTS and the installer agree
//   our tools    a session is served pi's own tools, in pi's own words
//   logins       a login folder is named to fence it off, and by nothing else; no
//                other file spells one out
//   the image    the release image, the Action and an older contract refuse an engine
//
// What a module does (the PATH, the environment, the corpus of proven bypasses,
// a message that is text, a tool that is not ours, the parts of a limit, what a
// killed run leaves) is held in that module's own suite: tests/cli-engine.test.ts,
// tests/cli-engine-parts.test.ts and tests/cli-engine-claude.test.ts. That an engine's
// provider name, `<id>-cli`, is none of pi's is there too, for each adapter, and
// tests/cli-engine-open.test.ts holds a route to that name. Who may start `claude` is
// in tests/bench-claude.test.ts.
//
// Each scan is a pure function over a tree (tests/helpers/engine-fences.ts). It runs
// on the real tree, which must be clean, and on a planted one, which must fail.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import {
  type ExtensionAPI,
  type ToolDefinition,
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFindingClusters } from "@quickchatai/pi-quickreview/extensions/finding-clusters.js";
import { lensTools } from "@quickchatai/pi-quickreview/extensions/lens.js";
import { createStateExplore } from "@quickchatai/pi-quickreview/extensions/state-explore.js";
import type { LensToolDeps } from "@quickchatai/pi-quickreview/src/engine/lens/tool.js";
import { LensWave } from "@quickchatai/pi-quickreview/src/engine/lens/wave.js";
import type { HostSessionSpec } from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import { createToolFence } from "@quickchatai/pi-quickreview/src/engine/toolfence.js";
import { ENGINE_HOSTS, HOSTS, HOST_NAMES } from "../plugins/qcr/render.mjs";
import { ADAPTERS } from "../src/engine/cli/adapters/index.js";
import { toolsFor } from "../src/engine/cli/tools.js";
import { engineRefused } from "../src/engineflag.js";
import {
  CLI_ENGINE_DIR,
  CLI_ENGINE_DOORS,
  adapterReach,
  cliEngineImporters,
  environmentCopiedAtLoad,
  extensionsReachSdkHost,
  hostNamesInSharedEngine,
  loginFolderReaders,
  loginsSpelledOut,
  neverOpenAnEngine,
  processStarters,
  reachesCliEngine,
  sharedCliEngineFiles,
} from "./helpers/engine-fences.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

const ROOT = join(import.meta.dirname, "..");

/** A throwaway tree holding `files` (path -> text), removed after `fn`. */
function planted<T>(files: Record<string, string>, fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "cli-engine-fence-"));
  try {
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), text);
    }
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const ENGINE = { [`${CLI_ENGINE_DIR}/engine.ts`]: "export const open = 1;\n" };

describe("only the verbs a person types open an engine", () => {
  // MUTATION: add `import { openEngine } from "../engine/cli/engine.js"` to
  // src/home/launch.ts, or `await import("./engine/cli/engine.js")` to
  // src/reviewdetach.ts, which the home loads — this fails.
  it("holds on the tree", { timeout: HEAVY_TIMEOUT_MS }, () => {
    expect(cliEngineImporters(ROOT)).toEqual([...CLI_ENGINE_DOORS].sort());
  });

  // A door is no way in either: nothing a daemon, a home or an extension loads
  // loads a door. MUTATION: import "../reviewcli.js" in src/home/reviews.ts — this fails.
  it(
    "no daemon, home, TUI, companion, Slack, installer or extension reaches it",
    {
      timeout: HEAVY_TIMEOUT_MS,
    },
    () => {
      const starts = neverOpenAnEngine(ROOT);
      for (const s of [
        "src/daemon.ts",
        "src/botworker.ts",
        "src/home/launch.ts",
        "src/tui/index.ts",
      ])
        expect(starts, s).toContain(s);
      expect(starts.some((s) => s.startsWith("extensions/"))).toBe(true);
      expect(reachesCliEngine(ROOT, starts)).toEqual([]);
    },
  );

  it("fails on a planted import: direct, through a door, dynamic and re-exported", () => {
    planted(
      {
        ...ENGINE,
        "src/reviewcli.ts": `const e = () => import("./engine/cli/engine.js");\n`,
        "src/home/launch.ts": `import { open } from "../engine/cli/engine.js";\n`,
        "src/tui/index.ts": `export { x } from "../mid.js";\n`,
        "src/mid.ts": `export const x = () => import("./reviewcli.js");\n`,
      },
      (root) => {
        expect(cliEngineImporters(root)).toEqual(["src/home/launch.ts", "src/reviewcli.ts"]);
        expect(reachesCliEngine(root, ["src/tui/index.ts"])).toEqual([
          "src/tui/index.ts > src/mid.ts > src/reviewcli.ts > src/engine/cli/engine.ts",
        ]);
        expect(reachesCliEngine(root, neverOpenAnEngine(root))).toEqual([
          "src/home/launch.ts > src/engine/cli/engine.ts",
        ]);
      },
    );
  });

  it("does not count an import of a type, or a commented-out one", () => {
    planted(
      {
        ...ENGINE,
        "src/home/launch.ts":
          `import type { CliEngine } from "../engine/cli/engine.js";\n` +
          `import type {\n  OpenedEngine,\n} from "../engine/cli/engine.js";\n` +
          `// import { open } from "../engine/cli/engine.js";\n`,
      },
      (root) => {
        expect(cliEngineImporters(root)).toEqual([]);
        expect(reachesCliEngine(root, neverOpenAnEngine(root))).toEqual([]);
      },
    );
  });

  // The engine's host is a session host like pi's, so no extension loads it.
  // MUTATION: drop it from SDK_HOST_MODULES in tests/helpers/engine-fences.ts — this fails.
  it("its host counts as a session host", () => {
    planted(
      {
        [`${CLI_ENGINE_DIR}/host.ts`]: "export class CliHost {}\n",
        "extensions/x.ts": `import { CliHost } from "../${CLI_ENGINE_DIR}/host.js";\n`,
        "extensions/y.ts": `import type { CliHost } from "../${CLI_ENGINE_DIR}/host.js";\n`,
      },
      (root) =>
        expect(extensionsReachSdkHost(root)).toEqual([
          `extensions/x.ts > ${CLI_ENGINE_DIR}/host.ts`,
        ]),
    );
  });
});

describe("inside the engine, one module starts a process", () => {
  // MUTATION: import `spawn` from node's child_process in src/engine/cli/session.ts — this fails.
  it("holds on the tree", () => {
    expect(processStarters(ROOT, CLI_ENGINE_DIR)).toEqual([`${CLI_ENGINE_DIR}/process.ts`]);
  });

  it("fails on a planted one, however it is loaded", () => {
    // Put together here, so that this file does not read as one that starts processes.
    const CP = "child_process";
    planted(
      {
        [`${CLI_ENGINE_DIR}/process.ts`]: `import { spawn } from "node:${CP}";\n`,
        [`${CLI_ENGINE_DIR}/a.ts`]: `import * as cp from "${CP}";\n`,
        [`${CLI_ENGINE_DIR}/b.ts`]: `const cp = await import("node:${CP}");\n`,
        [`${CLI_ENGINE_DIR}/c.ts`]: `const cp = process.getBuiltinModule("${CP}");\n`,
        [`${CLI_ENGINE_DIR}/ok.ts`]: `import type { ChildProcess } from "node:${CP}";\n`,
      },
      (root) =>
        expect(processStarters(root, CLI_ENGINE_DIR)).toEqual([
          `${CLI_ENGINE_DIR}/a.ts`,
          `${CLI_ENGINE_DIR}/b.ts`,
          `${CLI_ENGINE_DIR}/c.ts`,
          `${CLI_ENGINE_DIR}/process.ts`,
        ]),
    );
  });

  // An adapter says what to start, what to write and how to read the answer. It does none
  // of it, so none can open a login or go round the guards.
  // MUTATION: in src/engine/cli/adapters/claude.ts import `readFileSync`, import
  // `startCli` from "../process.js", or call `fetch` — each fails this.
  it("an adapter reaches no file, process or network", () => {
    expect(adapterReach(ROOT)).toEqual([]);
  });

  it("fails on a planted one: an import, a borrowed module of ours, a global", () => {
    const at = `${CLI_ENGINE_DIR}/adapters`;
    planted(
      {
        [`${at}/a.ts`]:
          `import { join } from "node:path";\nimport { readFileSync } from "node:fs";\n` +
          `import { readFile } from "node:fs/promises";\nconst h = await import("https");\n` +
          `import type { Socket } from "node:net";\nconst words = ["fs", "net", "fetch"];\n`,
        // The way round a list of Node's modules: ours that has them already.
        [`${at}/b.ts`]: `import { startCli } from "../process.js";\n`,
        [`${at}/c.ts`]: `import { words } from "../words.js";\n`,
        [`${at}/d.ts`]: `import { gate } from "@quickchatai/pi-quickreview/src/gate.js";\n`,
        [`${at}/e.ts`]:
          `const r = await fetch("x");\nconst fs = process.getBuiltinModule("node:fs");\n` +
          `const m = await import(name);\n`,
        // What an adapter may load: a type, a path, a sibling, a helper that is as harmless.
        [`${at}/index.ts`]: `import { x } from "./ok.js";\n`,
        [`${at}/ok.ts`]:
          `import { join } from "node:path";\nimport { json } from "../json.js";\n` +
          `import type { CliProcess } from "../process.js";\n// fetch, process.env\n`,
        [`${CLI_ENGINE_DIR}/json.ts`]: "export const json = JSON.parse;\n",
        [`${CLI_ENGINE_DIR}/process.ts`]: `import { writeFileSync } from "node:fs";\n`,
        [`${CLI_ENGINE_DIR}/words.ts`]: `export { startCli } from "./process.js";\n`,
        "packages/pi-plugin/src/gate.ts": `import { Octokit } from "octokit";\n`,
      },
      (root) =>
        expect(adapterReach(root)).toEqual([
          `${at}/a.ts: https`,
          `${at}/a.ts: node:fs`,
          `${at}/a.ts: node:fs/promises`,
          `${at}/b.ts > ${CLI_ENGINE_DIR}/process.ts: node:fs`,
          `${at}/c.ts > ${CLI_ENGINE_DIR}/words.ts > ${CLI_ENGINE_DIR}/process.ts: node:fs`,
          `${at}/d.ts > packages/pi-plugin/src/gate.ts: octokit`,
          `${at}/e.ts: fetch`,
          `${at}/e.ts: import(`,
          `${at}/e.ts: node:fs`,
          `${at}/e.ts: process`,
        ]),
    );
  });
});

describe("PATH is the cleaned one for all that a run starts", () => {
  const DIRS = ["src", "packages/pi-plugin/src", "packages/pi-plugin/extensions"];

  // MUTATION: make `gitEnv` in packages/pi-plugin/src/secfactsgit.ts a constant - this fails.
  it("no source copies the environment when it is loaded, but the bench's, which runs no engine", () => {
    const copied = environmentCopiedAtLoad(ROOT, DIRS);
    expect(copied.filter((f) => !f.startsWith("src/bench/"))).toEqual([]);
  });

  it("fails on a planted one", () => {
    planted(
      {
        "src/a.ts": 'const GIT_ENV = {\n  ...process.env,\n  A: "1",\n};\n',
        "src/b.ts": "export const E: NodeJS.ProcessEnv = { ...process.env };\n",
        "src/ok.ts":
          "const env = (): NodeJS.ProcessEnv => ({ ...process.env });\n// const E = { ...process.env };\n" +
          "export function f() {\n  const e = { ...process.env };\n  return e;\n}\n",
      },
      (root) => expect(environmentCopiedAtLoad(root, ["src"])).toEqual(["src/a.ts", "src/b.ts"]),
    );
  });
});

describe("no shared file names a host", () => {
  /** Every word one of them is known by. */
  const WORDS = [...HOSTS, ...Object.values(HOST_NAMES), ...ADAPTERS.map((a) => a.command)];

  // MUTATION: write `if (adapter.id === "claude")` in src/engine/cli/session.ts — this fails.
  // The fix is a member of the contract, which every adapter then answers.
  it("holds on the tree", () => {
    const shared = sharedCliEngineFiles(ROOT);
    for (const f of ["contract", "host", "session", "tools", "toolserver", "engine", "checks"])
      expect(shared).toContain(`${CLI_ENGINE_DIR}/${f}.ts`);
    expect(hostNamesInSharedEngine(ROOT, WORDS)).toEqual([]);
  });

  it("fails on a planted name, in a string and inside a longer word", () => {
    planted(
      {
        [`${CLI_ENGINE_DIR}/session.ts`]: `const isClaude = id === "claude"; // Codex too\n`,
        [`${CLI_ENGINE_DIR}/env.ts`]: "export const x = `GEMINI_HOME`;\n",
        [`${CLI_ENGINE_DIR}/ok.ts`]: "// Claude Code sends no cancel here\nexport const y = 1;\n",
        [`${CLI_ENGINE_DIR}/adapters/claude.ts`]: `export const claude = { id: "claude" };\n`,
      },
      (root) =>
        expect(hostNamesInSharedEngine(root, HOSTS)).toEqual([
          `${CLI_ENGINE_DIR}/env.ts: gemini`,
          `${CLI_ENGINE_DIR}/session.ts: claude`,
        ]),
    );
  });
});

describe("one list of engines", () => {
  // The renderer runs with no build, so it cannot read the adapters: the two lists
  // are held together here.
  // MUTATION: add "codex" to ENGINE_HOSTS in plugins/qcr/render.mjs, or an adapter to
  // ADAPTERS alone — this fails.
  it("the adapters are the renderer's engine hosts, each a host by its own name", () => {
    expect(ADAPTERS.length).toBeGreaterThan(0);
    expect(ADAPTERS.map((a) => a.id).sort()).toEqual([...ENGINE_HOSTS].sort());
    for (const a of ADAPTERS) {
      expect(HOSTS, a.id).toContain(a.id);
      expect(a.name, a.id).toBe(HOST_NAMES[a.id as (typeof HOSTS)[number]]);
    }
  });
});

describe("a session is served pi's own tools", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cli-engine-tools-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** What an extension registers, in its order. */
  function registered(factory: (pi: ExtensionAPI) => unknown): ToolDefinition[] {
    const out: ToolDefinition[] = [];
    void factory({ registerTool: (t: ToolDefinition) => out.push(t) } as unknown as ExtensionAPI);
    return out;
  }
  const said = (t: { name: string; description: string }, schema: unknown): unknown => ({
    name: t.name,
    description: t.description,
    schema: JSON.parse(JSON.stringify(schema)) as unknown,
  });
  const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name);

  // The prompts were written for these tools, by these names. A tool that is described
  // in other words is another tool to the model.
  // MUTATION: reword a description, or build the schema by hand, in
  // src/engine/cli/tools.ts — this fails.
  it("every tool of a round and of a lens, with pi's schema and pi's description", async () => {
    const lens = lensTools({
      runner: (() => {
        throw new Error("no lens starts here");
      }) as unknown as LensToolDeps["runner"],
      wave: new LensWave(),
      env: {},
    });
    const extensions = [
      createFindingClusters(),
      createStateExplore({ cwd: dir, path: "/nowhere" }),
    ];
    const own: ToolDefinition[] = [
      createReadToolDefinition(dir),
      createBashToolDefinition(dir),
      createEditToolDefinition(dir),
      createWriteToolDefinition(dir),
      createGrepToolDefinition(dir),
      createFindToolDefinition(dir),
      createLsToolDefinition(dir),
    ] as unknown as ToolDefinition[];
    const all = [...own, ...lens, ...extensions.flatMap((f) => registered(f))];
    expect(all.map((t) => t.name).sort()).toEqual(
      [
        "bash",
        "cluster_findings",
        "coverage_gaps",
        "edit",
        "find",
        "grep",
        "lens",
        "lens_wave",
        "ls",
        "read",
        "state_explore",
        "write",
      ].sort(),
    );
    const spec: HostSessionSpec = {
      cwd: dir,
      env: { PATH: "/nowhere" },
      tools: all.map((t) => t.name),
      extensions,
      customTools: lens,
    };
    const at = { fence: createToolFence({ dirs: [] }), home: dir, secretDirs: [] };
    const served = await toolsFor(spec, at);
    expect([...served].sort(byName).map((t) => said(t, t.inputSchema))).toEqual(
      [...all].sort(byName).map((t) => said(t, t.parameters)),
    );
    // A lens is served what its agent file names and no more: it has no `lens`.
    const leaf = await toolsFor({ ...spec, tools: ["read", "bash", "grep"] }, at);
    expect(leaf.map((t) => t.name).sort()).toEqual(["bash", "grep", "read"]);
  });
});

describe("a login folder is named to fence it off, and by nothing else", () => {
  // The adapters name the folders, engine.ts gathers every adapter's, host.ts hands them to
  // the file fence and the shell guard. No other file has them, so no other can open one.
  // MUTATION: read `adapter.credentialPaths(env, home)` in src/engine/cli/checks.ts, say to
  // look whether a login file is there — this fails. `login()` asks the command itself.
  it("only the contract, the adapters, engine.ts and host.ts hold the paths", () => {
    expect(loginFolderReaders(ROOT)).toEqual(
      [
        ...ADAPTERS.map((a) => `${CLI_ENGINE_DIR}/adapters/${a.id}.ts`),
        `${CLI_ENGINE_DIR}/contract.ts`,
        `${CLI_ENGINE_DIR}/engine.ts`,
        `${CLI_ENGINE_DIR}/host.ts`,
      ].sort(),
    );
  });

  it("fails on a planted reader, in the engine and in a verb", () => {
    planted(
      {
        [`${CLI_ENGINE_DIR}/checks.ts`]:
          "for (const p of adapter.credentialPaths(env, home)) open(p);\n",
        [`${CLI_ENGINE_DIR}/ok.ts`]: "// credentialPaths are fenced\nexport const x = 1;\n",
        "src/setupcli.ts": "const at = o.loginPaths[0];\n",
      },
      (root) =>
        expect(loginFolderReaders(root)).toEqual([
          `${CLI_ENGINE_DIR}/checks.ts`,
          "src/setupcli.ts",
        ]),
    );
  });
});

describe("no login is spelled out where it could be read", () => {
  // Beside the fence above, which follows the adapters' own names for the paths: a file that
  // writes a path out itself needs none of them.
  const logins = {
    paths: [...new Set(ADAPTERS.flatMap((a) => a.credentialPaths({}, "/h")))].map((p) =>
      relative("/h", p),
    ),
    files: [...new Set(ADAPTERS.flatMap((a) => a.loginFiles ?? []))],
  };

  // MUTATION: read `join(homedir(), ".claude", ".credentials.json")` in src/setupcli.ts, say
  // to tell a person whose login it is: this fails.
  it(
    "only an adapter spells one, and two files that open nothing there",
    { timeout: HEAVY_TIMEOUT_MS },
    () => {
      expect(logins.paths).toContain(".claude");
      const hits = loginsSpelledOut(ROOT, logins);
      const byAdapters = hits.filter((hit) => hit.startsWith(`${CLI_ENGINE_DIR}/adapters/`));
      // The scan knows each login in the spelling its adapter gives it, so it would know a
      // copy of that line.
      for (const login of [...logins.paths, ...logins.files])
        expect(
          byAdapters.map((hit) => hit.split(": ")[1]),
          login,
        ).toContain(login);
      expect(hits.filter((hit) => !byAdapters.includes(hit))).toEqual([
        // A folder of that name in a reviewed repository.
        "packages/pi-plugin/src/severity.ts: .claude",
        // Where the plugin is installed: compared with the folder the person moved it to.
        "src/plugincli.ts: .claude",
      ]);
    },
  );

  it("fails on a planted reader, however it writes the path", () => {
    planted(
      {
        "package.json": '{ "files": ["src/", "!src/bench/**", "src/bench/shipped.ts"] }\n',
        "src/setupcli.ts":
          'const login = () => readFileSync(join(homedir(), ".claude", ".credentials.json"), "utf8");\n',
        "src/engineflag.ts": "const at = `${home}/.claude/.credentials.json`;\n",
        "extensions/x.ts": 'const at = expand("~/.claude.json");\n',
        "packages/pi-plugin/src/y.ts": "const at = [home, '.claude'];\n",
        "bin/qcr.js": 'const at = home + "/.claude.json";\n',
        "src/folder.ts": 'const at = [`${homedir()}/.claude`, home + "/.claude"];\n',
        // A login two folders deep, in one text and folder by folder.
        "src/deep.ts": 'const at = "~/.config/anthropic";\n',
        "src/deeper.ts": 'const at = join(\n  homedir(),\n  ".config",\n  "anthropic",\n);\n',
        // What the release has of the bench.
        "src/bench/shipped.ts": 'const at = ".claude";\n',
        // Between two texts that hold the marks of a comment.
        "src/glob.ts": 'const all = "/*/x";\nconst at = ".claude";\nconst any = "**/*/";\n',
        // What is not one: a comment, a folder of a repository, a longer name, the rest of
        // the bench.
        "src/ok.ts":
          '/** ".claude" */\n// ".claude"\nconst at = [".claude/settings.json", ".claude-plugin"]; // ".claude"\n',
        "src/bench/arm.ts": 'const at = ".claude";\n',
      },
      (root) =>
        expect(loginsSpelledOut(root, logins)).toEqual([
          "bin/qcr.js: .claude.json",
          "extensions/x.ts: .claude.json",
          "packages/pi-plugin/src/y.ts: .claude",
          "src/bench/shipped.ts: .claude",
          "src/deep.ts: .config/anthropic",
          "src/deeper.ts: .config/anthropic",
          "src/engineflag.ts: .credentials.json",
          "src/folder.ts: .claude",
          "src/folder.ts: .claude",
          "src/glob.ts: .claude",
          "src/setupcli.ts: .claude",
          "src/setupcli.ts: .credentials.json",
        ]),
    );
  });
});

describe("where an engine is refused", () => {
  const engine = ADAPTERS[0]!.id;
  const here = {
    engine,
    known: ADAPTERS.map((a) => a.id),
    installKind: "npm",
    route: "laptop",
    platform: "linux",
  } as const;

  // The release image has no host's command in it (tests/release-image.test.ts), and the
  // bot, the Action and an older skill never asked for one.
  // MUTATION: drop the `image` case from engineRefused in src/engineflag.ts — this fails.
  it("runs on a person's machine, and not in the image, the Action, Windows or an older contract", () => {
    expect(engineRefused(here)).toBeNull();
    expect(engineRefused({ ...here, installKind: "image" })).toMatch(/image/);
    expect(engineRefused({ ...here, route: "action" })).toMatch(/Action/);
    expect(engineRefused({ ...here, platform: "win32" })).toMatch(/Windows/);
    expect(engineRefused({ ...here, contract: 2 })).toMatch(/contract 3/);
    expect(engineRefused({ ...here, contract: 3 })).toBeNull();
    expect(engineRefused({ ...here, sandbox: "docker" })).toMatch(/docker/);
    expect(engineRefused({ ...here, debugPi: true })).toMatch(/--debug-pi/);
    expect(engineRefused({ ...here, engine: "no-such" })).toMatch(/no-such/);
  });
});
