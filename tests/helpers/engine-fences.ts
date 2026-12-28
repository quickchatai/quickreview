// The scans behind the engine fences. Pure functions over a
// repo root, so tests/fences-engine.test.ts can run them on the real tree AND
// on a planted copy: a fence that cannot be made to fail is not a fence.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import {
  CORE_PACKAGE,
  EXTENSION_DIRS,
  SRC_DIRS,
  escapeRe,
  sourceSpecifiers,
} from "./source-trees.js";

/** Every .ts under a tree, recursively; [] when the tree does not exist. */
export function tsFilesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? tsFilesUnder(join(dir, e.name))
      : e.name.endsWith(".ts")
        ? [join(dir, e.name)]
        : [],
  );
}

/**
 * Comments removed before any scan, so a commented-out import or a prose
 * mention of a path is not read as live code. String literals stay: the
 * packageability fence is about literals.
 */
export function stripComments(text: string): string {
  return withoutCommentLines(text.replace(/\/\*[\s\S]*?\*\//g, ""));
}

/** `text` without the lines that are comment and without the comment at the end of a
 * line. It reads each line for itself, so a `/*` inside a text (a glob for the shell)
 * takes no code after it away, as it does in `stripComments`. */
function withoutCommentLines(text: string): string {
  return text
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .map((l) => l.replace(/(^|[^:"'`])\/\/.*$/, "$1"))
    .join("\n");
}

/** The pi SDK package, under both scopes pi has shipped it under. */
const SDK = String.raw`@(?:earendil-works|mariozechner)\/pi-coding-agent`;

/**
 * True when the text imports the pi SDK at RUNTIME: a static import or
 * re-export that is not `import type`/`export type`, a side-effect import, a
 * dynamic `import()` or a `require()`. Type-only imports are erased at build
 * and load nothing, so extensions may keep them.
 */
export function importsSdkAtRuntime(text: string): boolean {
  const code = stripComments(text);
  const statics = new RegExp(
    String.raw`(?:^|[\n;])\s*(import|export)(\s+type)?\b[^;]*?\bfrom\s*["']${SDK}(?:\/[^"']*)?["']`,
    "g",
  );
  for (const m of code.matchAll(statics)) if (!m[2]) return true;
  return new RegExp(
    String.raw`(?:^|[\n;])\s*import\s*["']${SDK}(?:\/[^"']*)?["']|\b(?:import|require)\s*\(\s*["']${SDK}(?:\/[^"']*)?["']\s*\)`,
  ).test(code);
}

/** Every .ts under the app's and the core's src/ and extensions/. */
export function sourceFiles(root: string): string[] {
  return [...SRC_DIRS, ...EXTENSION_DIRS].flatMap((d) => tsFilesUnder(join(root, d)));
}

/**
 * S2's SDK allowlist: the .ts files under src/ and extensions/ (the app's and
 * the core's) that import the pi SDK at runtime, relative to `root`. Only the
 * core's packages/pi-plugin/src/engine/pisdk.ts and the extension factory modules (extensions/)
 * may. runLens and every other engine module reach the SDK through
 * PiHost.makeSession, never by importing it.
 */
export function runtimeSdkImporters(root: string): string[] {
  return sourceFiles(root)
    .filter((f) => importsSdkAtRuntime(readFileSync(f, "utf8")))
    .map((f) => relative(root, f))
    .sort();
}

/** `code` without the imports and re-exports that name types alone: the build
 * erases them, so they load nothing and are no way in. */
function withoutTypeImports(code: string): string {
  return code.replace(
    /(^|[\n;])\s*(?:import|export)\s+type\b[^;]*?\bfrom\s*["'][^"']+["']\s*;?/g,
    "$1",
  );
}

/** Import specifiers (static, re-export, dynamic) that load a .ts under
 * `files`: relative ones, and the core's package specifiers, which name its
 * sources (`@quickchatai/pi-quickreview/src/x.js` is packages/pi-plugin/src/x.ts). */
function importsOf(root: string, f: string, text: string, files: ReadonlySet<string>): string[] {
  return sourceSpecifiers(root, f, withoutTypeImports(stripComments(text))).filter((p) =>
    files.has(p),
  );
}

/**
 * The daemon modules whose import closure must not reach the engine (the
 * app's src/engine/ hosts and the core's src/engine/). The
 * engine installs a process-global HTTP dispatcher (pi's configureHttpDispatcher)
 * that must never leak into the daemon's own fetches.
 */
export const DAEMON_ROOTS = [
  "src/wire.ts",
  "src/daemon.ts",
  "src/sessions.ts",
  "src/verdicts.ts",
  "src/dispatch.ts",
  "src/posting.ts",
  // The worker supervisor is the daemon's end of the per-round worker. It
  // spawns the worker BY PATH and imports its env allowlist's one shared name from
  // packages/pi-plugin/src/envstrip.ts, so the engine's dispatcher and sessions never enter the daemon.
  "src/workersupervisor.ts",
  // The worker host is the SessionHooks the daemon speaks over that supervisor.
  "src/worker-session-host.ts",
  // The takeover lease starts the operator's pi in tmux by path. Its pane side
  // (src/takeoverpi.ts) borrows the login through the engine and is not a daemon module.
  "src/takeover.ts",
  // The bot's debug round delivers a round order to an interactive pi in tmux by path.
  // Its pane side (src/debugroundpi.ts) borrows the login through the engine and is not a daemon module.
  "src/debuground.ts",
];

/**
 * Edges "daemon root -> ... -> src/engine/**" (the app's or the core's), one
 * chain per offending engine file, as "a.ts > b.ts > src/engine/x.ts". Empty
 * when the fence holds.
 */
export function daemonReachesEngine(root: string): string[] {
  const files = new Set(sourceFiles(root));
  const engineDirs = SRC_DIRS.map((d) => join(root, d, "engine") + "/");
  const parent = new Map<string, string | null>();
  const queue: string[] = [];
  for (const r of DAEMON_ROOTS) {
    const p = join(root, r);
    if (files.has(p)) {
      parent.set(p, null);
      queue.push(p);
    }
  }
  const hits: string[] = [];
  while (queue.length > 0) {
    const f = queue.shift()!;
    if (engineDirs.some((d) => f.startsWith(d))) {
      const chain: string[] = [];
      for (let c: string | null = f; c; c = parent.get(c) ?? null) chain.unshift(relative(root, c));
      hits.push(chain.join(" > "));
      continue; // report the way in, not the engine's own imports
    }
    for (const n of importsOf(root, f, readFileSync(f, "utf8"), files)) {
      if (parent.has(n)) continue;
      parent.set(n, f);
      queue.push(n);
    }
  }
  return hits.sort();
}

// ---- a host's own command as an engine (docs/adr/0003-cli-engines.md) ------------

/** Where a host's command is driven as an engine. */
export const CLI_ENGINE_DIR = "src/engine/cli";

/** The verbs a person starts an engine with: outside CLI_ENGINE_DIR, only
 * these load anything of it. */
export const CLI_ENGINE_DOORS: readonly string[] = [
  "src/reviewcli.ts",
  "src/scancli.ts",
  "src/setupcli.ts",
];

/** Every source outside CLI_ENGINE_DIR that loads a module of it. */
export function cliEngineImporters(root: string): string[] {
  const files = new Set(sourceFiles(root));
  const dir = join(root, CLI_ENGINE_DIR) + "/";
  return [...files]
    .filter((f) => !f.startsWith(dir))
    .filter((f) =>
      importsOf(root, f, readFileSync(f, "utf8"), files).some((n) => n.startsWith(dir)),
    )
    .map((f) => relative(root, f))
    .sort();
}

/** What must never start a host's command: the daemon's roots and its round
 * worker, the home, the TUI with the companion it starts, Slack, the installer
 * (which runs a host's plugin verbs and no engine), and every extension. */
export function neverOpenAnEngine(root: string): string[] {
  return [
    ...DAEMON_ROOTS,
    "src/botworker.ts",
    "src/plugincli.ts",
    ...["src/home", "src/tui", "src/slack", ...EXTENSION_DIRS].flatMap((d) =>
      tsFilesUnder(join(root, d)).map((f) => relative(root, f)),
    ),
  ];
}

/** Chains "start > ... > src/engine/cli/x.ts" over imports, from any of
 * `starts`: one for each module of the folder that is reached first. Empty when
 * the fence holds. */
export function reachesCliEngine(root: string, starts: readonly string[]): string[] {
  const files = new Set(sourceFiles(root));
  const dir = join(root, CLI_ENGINE_DIR) + "/";
  const parent = new Map<string, string | null>();
  const queue: string[] = [];
  for (const s of starts) {
    const p = join(root, s);
    if (!files.has(p) || parent.has(p)) continue;
    parent.set(p, null);
    queue.push(p);
  }
  const hits: string[] = [];
  while (queue.length > 0) {
    const f = queue.shift()!;
    if (f.startsWith(dir)) {
      const chain: string[] = [];
      for (let c: string | null = f; c; c = parent.get(c) ?? null) chain.unshift(relative(root, c));
      hits.push(chain.join(" > "));
      continue;
    }
    for (const n of importsOf(root, f, readFileSync(f, "utf8"), files)) {
      if (parent.has(n)) continue;
      parent.set(n, f);
      queue.push(n);
    }
  }
  return hits.sort();
}

/** The shared files of CLI_ENGINE_DIR: every one but the adapters. */
export function sharedCliEngineFiles(root: string): string[] {
  return tsFilesUnder(join(root, CLI_ENGINE_DIR))
    .map((f) => relative(root, f))
    .filter((f) => !f.startsWith(`${CLI_ENGINE_DIR}/adapters/`))
    .sort();
}

/** "file: word" for each of `words` (a host's id, name or command) in the code
 * of a shared file, in any case and inside a longer name too. A comment decides
 * nothing and is not read. */
export function hostNamesInSharedEngine(root: string, words: readonly string[]): string[] {
  const out: string[] = [];
  for (const f of sharedCliEngineFiles(root)) {
    const code = stripComments(readFileSync(join(root, f), "utf8")).toLowerCase();
    for (const w of new Set(words.map((x) => x.toLowerCase())))
      if (code.includes(w)) out.push(`${f}: ${w}`);
  }
  return out.sort();
}

/** The sources of the engine and of its doors whose code names `credentialPaths`
 * (an adapter's login folders) or `loginPaths` (every adapter's, gathered). No
 * other source can hold an adapter (`cliEngineImporters`). */
export function loginFolderReaders(root: string): string[] {
  return tsFilesUnder(join(root, CLI_ENGINE_DIR))
    .concat(CLI_ENGINE_DOORS.map((d) => join(root, d)).filter((f) => existsSync(f)))
    .filter((f) =>
      /\b(?:credentialPaths|loginPaths)\b/.test(stripComments(readFileSync(f, "utf8"))),
    )
    .map((f) => relative(root, f))
    .sort();
}

/** The TypeScript a release runs, and its bin: the app's, the core's and the extensions.
 * Of the bench it is what package.json ships of it. */
function shippedSources(root: string): string[] {
  const { files } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    files: readonly string[];
  };
  const bench = join(root, "src", "bench") + "/";
  const bin = join(root, "bin");
  return [
    ...sourceFiles(root).filter((f) => !f.startsWith(bench) || files.includes(relative(root, f))),
    ...(existsSync(bin) ? readdirSync(bin).map((name) => join(bin, name)) : []),
  ];
}

/** "file: login" for each place where shipped code spells a login of `logins` itself: one
 * of its `paths` under the home folder as a whole quoted text, alone or after `~`, `$HOME`
 * or a `${…}`, its folders joined by a slash or given one by one; or any text with one of
 * its `files` in it. Whoever writes the path out needs no adapter for it, so
 * `loginFolderReaders` cannot see it. Not seen here: a path put together from parts of a
 * folder's name, and one that goes on below a login folder to a file `files` does not
 * name. */
export function loginsSpelledOut(
  root: string,
  logins: { paths: readonly string[]; files: readonly string[] },
): string[] {
  const between = String.raw`\1\s*,\s*\1`;
  const paths = logins.paths.map((p) => p.split("/").map(escapeRe).join(`(?:/|${between})`));
  const home = String.raw`(?:~|\$HOME|\$\{[^}\`]*\})`;
  const spelled = new RegExp(
    String.raw`(["'\`])(?:${home}?/)?(${paths.join("|")})\1|(${logins.files.map(escapeRe).join("|")})`,
    "g",
  );
  return shippedSources(root)
    .flatMap((f) =>
      [...withoutCommentLines(readFileSync(f, "utf8")).matchAll(spelled)].map(
        (m) => `${relative(root, f)}: ${m[2]?.replace(/["'`]\s*,\s*["'`]/g, "/") ?? m[3]}`,
      ),
    )
    .sort();
}

/** `f` as it runs: no comments, no imports of types alone. */
const runtimeCode = (f: string): string =>
  withoutTypeImports(stripComments(readFileSync(f, "utf8")));

/** What `code` loads, as it is written there: imports and re-exports, `import()`,
 * `require()` and `process.getBuiltinModule()`. */
function loadedBy(code: string): string[] {
  return [
    ...code.matchAll(/\b(?:from|import|require|getBuiltinModule)\s*\(?\s*["']([^"'\n]+)["']/g),
  ].map((m) => m[1]!);
}

/** The sources under `dir` that can start a process. */
export function processStarters(root: string, dir: string): string[] {
  return tsFilesUnder(join(root, dir))
    .filter((f) => loadedBy(runtimeCode(f)).some((s) => /^(?:node:)?child_process$/.test(s)))
    .map((f) => relative(root, f))
    .sort();
}

/** The sources under `dirs` that copy the environment when they are loaded. An engine's run
 * cleans PATH later than that, so what such a copy starts is found on the old one. */
export function environmentCopiedAtLoad(root: string, dirs: readonly string[]): string[] {
  return dirs
    .flatMap((d) => tsFilesUnder(join(root, d)))
    .filter((f) =>
      /^(?:export )?(?:const|let) \w+[^=\n]*= *(?:Object\.freeze\()?\{[^}]*\.\.\.process\.env\b/m.test(
        stripComments(readFileSync(f, "utf8")),
      ),
    )
    .map((f) => relative(root, f))
    .sort();
}

/** What reaches a file, a process or the network with no import, in code whose quoted
 * texts are empty: Node's globals for it, and a load of a module not named in place. */
const REACHING_GLOBALS =
  /\bfetch\b|\bWebSocket\b|\bEventSource\b|\bglobalThis\b|\bprocess(?=\s*[.[])|(?<=[=(,]\s*)process\b|\beval\s*\(|\bimport\s*\(\s*(?!["'])|\brequire\b(?!\s*\(\s*["'])/g;
const withoutTexts = (code: string): string => code.replace(/(["'])(?:[^"'\\\n]|\\.)*\1/g, "$1$1");

/**
 * "adapter > … > file: what" for whatever an adapter could open a file, start a
 * process or reach the network with. An adapter says what to do and does none of it:
 * shared code writes the files, starts the command and reads its answer.
 *
 * The list is of what is allowed, and it is read through everything an adapter loads:
 * `node:path`, and sources of ours that load nothing else either. So an adapter may
 * share a harmless helper, and cannot borrow the module that starts processes.
 */
export function adapterReach(root: string): string[] {
  const files = new Set(sourceFiles(root));
  const hits = new Set<string>();
  const adapters = tsFilesUnder(join(root, CLI_ENGINE_DIR, "adapters"));
  for (const entry of adapters) {
    const seen = new Set(adapters); // each is read once, as the start of its own chain
    const queue: string[][] = [[entry]];
    while (queue.length > 0) {
      const chain = queue.shift()!;
      const f = chain.at(-1)!;
      const code = runtimeCode(f);
      const report = (what: string): unknown =>
        hits.add(`${chain.map((c) => relative(root, c)).join(" > ")}: ${what}`);
      for (const m of withoutTexts(code).matchAll(REACHING_GLOBALS)) report(m[0].trim());
      for (const s of loadedBy(code)) {
        if (s === "node:path") continue;
        const ours = sourceSpecifiers(root, f, `"${s}"`).find((p) => files.has(p));
        if (ours === undefined) report(s);
        else if (!seen.has(ours)) {
          seen.add(ours);
          queue.push([...chain, ours]);
        }
      }
    }
  }
  return [...hits].sort();
}

/**
 * The modules that host an SDK session: the builder, the runtime over it, and
 * the scan's leaf runner on it. A pi process (the companion's, the tmux bot's)
 * loads extensions/ and must never carry one of these: the SDK's process-global
 * HTTP dispatcher and its sessions belong to a disposable host (scancli's
 * detached driver, a bench case), not to a long-lived pi.
 */
export const SDK_HOST_MODULES = [
  `${CORE_PACKAGE}/src/engine/pisdk.ts`,
  `${CORE_PACKAGE}/src/engine/sdkruntime.ts`,
  "src/engine/caserunner-sdk.ts",
  // A session host too, whose sessions are processes of a host's command.
  `${CLI_ENGINE_DIR}/host.ts`,
];

/**
 * The extensions that host SDK sessions in a pi process, and the one host
 * module they may reach (extensions/debug-round.ts is lens.ts's tools
 * with the command that starts a debug round). packages/pi-plugin/extensions/lens.ts runs the lens passes of an
 * interactive pi (a debug round, the companion) in-process, on a PiHost built
 * over that pi's own agent dir, with the CLI pi's HTTP dispatcher left alone
 * (PiHostOptions.ownsProcess false). It reaches the builder only: never the
 * runtime over it (sdkruntime.ts) nor the scan's runner (caserunner-sdk.ts),
 * which host a MAIN session. The tmux bot does not load it
 * (tests/lens-tool.test.ts).
 */
export const EXTENSION_SDK_HOST_ALLOWED: Readonly<Record<string, readonly string[]>> = {
  [`${CORE_PACKAGE}/extensions/lens.ts`]: [`${CORE_PACKAGE}/src/engine/pisdk.ts`],
  // The debug round is lens.ts's tools plus the command that starts the
  // round, so it reaches the builder through lens.ts and nothing else.
  "extensions/debug-round.ts": [`${CORE_PACKAGE}/src/engine/pisdk.ts`],
  // The env shims pi loads by path (extensions/cli/) reach the same modules.
  "extensions/cli/lens.ts": [`${CORE_PACKAGE}/src/engine/pisdk.ts`],
  "extensions/cli/debug-round.ts": [`${CORE_PACKAGE}/src/engine/pisdk.ts`],
  // The pi plugin's /review hosts a whole review, main session included, in
  // the user's own pi: that is the plugin. Its host is built with
  // PiHostOptions.hostPi, so pi's dispatcher is reused and never installed,
  // no turn owns the process (a wedged one aborts its own sessions), and the
  // SDK loads only when a review starts. The bot, the companion and the
  // debug round never load this extension.
  // Its /qcr-scan runs a scan the same way: each case an SDK session on a
  // hostPi PiHost (src/plugin/scancases.ts), the SDK loaded with the first
  // case.
  [`${CORE_PACKAGE}/extensions/quickreview.ts`]: [
    `${CORE_PACKAGE}/src/engine/pisdk.ts`,
    `${CORE_PACKAGE}/src/engine/sdkruntime.ts`,
  ],
  // The app's /selfimprove runs in the person's own pi (`qcr pi`) beside the
  // plugin, on the plugin's guided scan and the plugin's session helpers: it
  // reaches the same two modules the same way, and nothing else. The bot and
  // the companion never load it.
  "extensions/selfimprove.ts": [
    `${CORE_PACKAGE}/src/engine/pisdk.ts`,
    `${CORE_PACKAGE}/src/engine/sdkruntime.ts`,
  ],
  "extensions/cli/selfimprove.ts": [
    `${CORE_PACKAGE}/src/engine/pisdk.ts`,
    `${CORE_PACKAGE}/src/engine/sdkruntime.ts`,
  ],
};

/**
 * Chains "extensions/x.ts > ... > host module" from any extension's import
 * closure (static, re-export and dynamic imports alike) to an SDK host module,
 * one per host module reached per extension. Empty when the fence holds. A
 * chain EXTENSION_SDK_HOST_ALLOWED names is not reported.
 */
export function extensionsReachSdkHost(root: string): string[] {
  const files = new Set(sourceFiles(root));
  const hosts = new Set(SDK_HOST_MODULES.map((m) => join(root, m)));
  const hits: string[] = [];
  for (const entry of EXTENSION_DIRS.flatMap((d) => tsFilesUnder(join(root, d)))) {
    const parent = new Map<string, string | null>([[entry, null]]);
    const queue = [entry];
    while (queue.length > 0) {
      const f = queue.shift()!;
      if (hosts.has(f)) {
        const chain: string[] = [];
        for (let c: string | null = f; c; c = parent.get(c) ?? null)
          chain.unshift(relative(root, c));
        if (!EXTENSION_SDK_HOST_ALLOWED[chain[0]!]?.includes(chain[chain.length - 1]!))
          hits.push(chain.join(" > "));
        continue;
      }
      for (const n of importsOf(root, f, readFileSync(f, "utf8"), files)) {
        if (parent.has(n)) continue;
        parent.set(n, f);
        queue.push(n);
      }
    }
  }
  return hits.sort();
}

/**
 * Image-only paths and state-home reads, which src/engine/** must not carry:
 * the engine is what a post-v1 pi package would ship, so every
 * path reaches it through SessionSpec or config. Matched on code with
 * comments removed.
 */
export const IMAGE_ONLY_PATTERNS: ReadonlyArray<{ re: RegExp; what: string }> = [
  { re: /\/opt\/qcr\b/, what: "'/opt/qcr' (the companion image's app dir)" },
  { re: /\/opt\/quickreview\b/, what: "'/opt/quickreview' (the VM's install root)" },
  { re: /\/qcr-(?:state|config)\b/, what: "a companion mount point ('/qcr-state', '/qcr-config')" },
  { re: /\bQCR_STATE_HOME\b/, what: "QCR_STATE_HOME (read the state home through config)" },
  {
    re: /["'`][^"'`\n]*\b(?:pi-sessions|pending_wakes|pr-sessions)\b[^"'`\n]*["'`]/,
    what: "a state-home layout literal (pi-sessions, pr-sessions)",
  },
];

/** "file: what" for every image-only literal under src/engine/ (the app's
 * and the core's). */
export function engineImageOnlyPaths(root: string): string[] {
  const out: string[] = [];
  for (const f of SRC_DIRS.flatMap((d) => tsFilesUnder(join(root, d, "engine")))) {
    const code = stripComments(readFileSync(f, "utf8"));
    for (const { re, what } of IMAGE_ONLY_PATTERNS)
      if (re.test(code)) out.push(`${relative(root, f)}: ${what}`);
  }
  return out.sort();
}
