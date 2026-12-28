#!/usr/bin/env node
// The one skill source (plugins/qcr/templates/), rendered for every host and
// for the pi Plugin.
//
// A template holds one command: a shared description, a pi body (it hands
// the person the `/qcr-…` line to type) and a host body (it runs `qcr`). A
// command with no pi body is one the Plugin does not carry. A render fills in,
// per target, the command's name (namespaced `review` or bare `qcr-review`),
// the invoke spelling, the package version (the pinned `npx` line and every
// manifest's version), the contract number and the host's own note, and lays
// the files out the way that host reads them. A command's reference files
// (`templates/<command>/references/`) are read by the agent only when a step
// sends it there; they go beside the command's skill.
//
// A host's reviews run on pi's login, or, for a host in ENGINE_HOSTS and when
// the render is asked for with `engine`, on the host itself: every call that
// takes it then carries `--engine <host>`, and a passage about logins or
// prices comes from its twin, `partials/<name>.engine.md`.
//
// `render` is pure and dependency-free, so the Plugin's prepack runs it with
// no build of the App, and the App's installer imports it from the installed
// package (plugins/ ships in the App's `files`). `loadSource` is the one
// reader of the templates; `writeRendered` and `renderedDiff` are the one
// writer and checker of a rendered tree.
//
// `node plugins/qcr/render.mjs pi` renders the Plugin's skills/ into
// packages/pi-plugin and checks the copy against the render; `--check` only
// checks. `node plugins/qcr/render.mjs skill` does the same for the portable
// copy of selfimprove, skills/selfimprove, which is checked in: any CLI that
// reads SKILL.md can take that folder without an install. `node
// plugins/qcr/render.mjs <host> [--engine] --out DIR` renders a host's folder
// into an empty DIR.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The plugin's name: the namespace on every namespaced host. */
export const PLUGIN_NAME = "qcr";

/** The local marketplace's name, the `@…` in `qcr@quickreview-local`. */
export const MARKETPLACE_NAME = "quickreview-local";

/** The package a host body falls back to through `npx`. */
export const APP_PACKAGE = "@quickchatai/quickreview";

/** The project's page, in the manifests that have a place for it. */
const HOMEPAGE = "https://github.com/quickchatai/quickreview";
const AUTHOR = "Quickchat AI";
const LICENSE = "MIT";

/** The host-plugin contract the templates are written for: the N of
 * `qcr --schema N`. One number for every template: contract 3 can say that a
 * run has no dollar limit and which engine it runs on, and has the setup
 * verbs. A qcr that does not know it is older than `--engine`, so a skill
 * falls back to the pinned `npx` release instead of calling a qcr that would
 * refuse the flag. */
export const TEMPLATE_CONTRACT = 3;

/** Every command a host plugin or the Plugin may carry, in render order.
 * Only those with a template are rendered. */
export const COMMANDS = Object.freeze(["review", "scan", "setup", "selfimprove"]);

/** The coding-agent CLIs other than pi. */
export const HOSTS = Object.freeze([
  "claude",
  "codex",
  "copilot",
  "cursor",
  "opencode",
  "gemini",
  "antigravity",
]);

/** Each host as a person reads its name. */
export const HOST_NAMES = Object.freeze({
  claude: "Claude Code",
  codex: "Codex",
  copilot: "Copilot CLI",
  cursor: "Cursor",
  opencode: "opencode",
  gemini: "Gemini CLI",
  antigravity: "Antigravity",
});

/** The hosts that can run the reviews themselves (`qcr … --engine <host>`):
 * the ids of the adapters in src/engine/cli/adapters/. This file runs with no
 * build, so it cannot read them there; a test holds the two lists equal. */
export const ENGINE_HOSTS = Object.freeze(["claude"]);

/** Everything `qcr plugin` or the Plugin's pack renders: every host, and pi. */
export const TARGETS = Object.freeze([...HOSTS, "pi"]);

/** The target of the portable skill, and the one command it holds. */
const SKILL = "skill";
const PORTABLE_COMMAND = "selfimprove";

// Namespaced targets show a command under the plugin's name (`qcr:review`);
// bare ones show its own name, so the name carries the prefix (`qcr-review`).
const NAMESPACED = new Set(["claude", "codex", "gemini", "antigravity"]);
// Codex runs a skill by mention, never by slash.
const SIGIL = { codex: "$" };

/** The name `target` shows `command` under. */
export function commandName(target, command) {
  checkTarget(target);
  if (!COMMANDS.includes(command)) throw new Error(`render: unknown command ${command}`);
  return NAMESPACED.has(target) ? command : `${PLUGIN_NAME}-${command}`;
}

/** What the person types in `target` to run `command`. */
export function invokeSpelling(target, command) {
  const name = commandName(target, command);
  const sigil = SIGIL[target] ?? "/";
  return NAMESPACED.has(target) ? `${sigil}${PLUGIN_NAME}:${name}` : `${sigil}${name}`;
}

/** The names table: per target, per command, its name and invoke spelling. */
export const NAMES = Object.freeze(
  Object.fromEntries(
    TARGETS.map((t) => [
      t,
      Object.freeze(
        Object.fromEntries(
          COMMANDS.map((c) => [
            c,
            Object.freeze({ name: commandName(t, c), invoke: invokeSpelling(t, c) }),
          ]),
        ),
      ),
    ]),
  ),
);

function checkTarget(target) {
  if (!TARGETS.includes(target)) throw new Error(`render: unknown target ${target}`);
}

// ---- the source -----------------------------------------------------------------

const TEMPLATE_RE =
  /^---\n([\s\S]+?)\n---\n\n(?:<!-- pi -->\n\n([\s\S]+?)\n)?<!-- host -->\n\n([\s\S]+)$/;

/** One template file's text as its front matter and its bodies. The front
 * matter is one `key: value` a line: `description`, and optionally
 * `argument-hint: "…"` (what may follow the command's name) and
 * `explicit: true` (only the person starts it, never the agent). */
export function parseTemplate(text, label = "template") {
  const m = TEMPLATE_RE.exec(text);
  if (!m)
    throw new Error(
      `render: ${label} is not "---\\ndescription: …\\n---", then a <!-- host --> body, with a <!-- pi --> body before it when pi has the command`,
    );
  const out = {};
  for (const line of m[1].split("\n")) {
    const at = line.indexOf(": ");
    const key = at < 0 ? line : line.slice(0, at);
    const value = at < 0 ? "" : line.slice(at + 2).trim();
    if (key in out) throw new Error(`render: ${label} has ${key} twice`);
    if (key === "description") {
      // a plain YAML scalar, as a skill's front matter carries it: ": " or " #"
      // would end it early, and a leading indicator would change its type
      if (value === "" || /: | #|^[-?:,[\]{}#&*!|>'"%@`]/.test(value))
        throw new Error(`render: ${label}'s description is not a plain YAML scalar`);
      out.description = value;
    } else if (key === "argument-hint") {
      // quoted, since a hint opens with "[", which YAML reads as a list
      if (!/^"[^"\\]+"$/.test(value))
        throw new Error(`render: ${label}'s argument-hint is not a "quoted" line of text`);
      out["argument-hint"] = value.slice(1, -1);
    } else if (key === "explicit") {
      if (value !== "true") throw new Error(`render: ${label}'s explicit is true or absent`);
      out.explicit = true;
    } else throw new Error(`render: ${label} has a front matter key ${JSON.stringify(key)}`);
  }
  if (out.description === undefined) throw new Error(`render: ${label} has no description`);
  return {
    description: out.description,
    ...(m[2] !== undefined ? { pi: m[2].trimEnd() + "\n" } : {}),
    host: m[3].trimEnd() + "\n",
    ...(out.explicit ? { explicit: true } : {}),
    ...(out["argument-hint"] !== undefined ? { argumentHint: out["argument-hint"] } : {}),
  };
}

const mdFiles = (dir) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".md"))
        .sort()
    : [];

/** Every `.md` file of `dir`, by its name without the ending. */
const texts = (dir) =>
  Object.fromEntries(
    mdFiles(dir).map((f) => [f.slice(0, -3), readFileSync(join(dir, f), "utf8").trimEnd() + "\n"]),
  );

/** The skill source under `dir` (default: beside this module): each
 * command's template and reference files, the partials and the host notes. */
export function loadSource(dir = join(HERE, "templates")) {
  const commands = {};
  const references = {};
  for (const f of readdirSync(dir).sort()) {
    if (f === "partials" || f === "notes" || f === "plugin.txt") continue;
    if (COMMANDS.includes(f)) {
      const other = readdirSync(join(dir, f)).filter((e) => e !== "references");
      if (other.length > 0) throw new Error(`render: ${f}/${other[0]} is no reference file`);
      references[f] = texts(join(dir, f, "references"));
      continue;
    }
    const command = f.replace(/\.md$/, "");
    if (!f.endsWith(".md") || !COMMANDS.includes(command))
      throw new Error(`render: ${f} in the templates names no command`);
    commands[command] = parseTemplate(readFileSync(join(dir, f), "utf8"), f);
  }
  for (const c of Object.keys(references))
    if (commands[c] === undefined) throw new Error(`render: ${c}/ has no template ${c}.md`);
  const partials = texts(join(dir, "partials"));
  // a twin stands in for the partial it is named after, so one with no such
  // partial would never be read
  for (const name of Object.keys(partials)) {
    const [base, kind, ...rest] = name.split(".");
    if (kind === undefined) continue;
    if ((kind !== "engine" && kind !== SKILL) || rest.length > 0 || partials[base] === undefined)
      throw new Error(`render: partials/${name}.md is the twin of no partial`);
  }
  // `for-` keeps a note from the name of a rulebook file: npm leaves every CLAUDE.md out
  // of the package, in capitals or not (package.json, `files`).
  const notes = {};
  for (const [name, text] of Object.entries(texts(join(dir, "notes")))) {
    const host = /^for-(.+)$/.exec(name)?.[1];
    if (!HOSTS.includes(host)) throw new Error(`render: notes/${name}.md names no host`);
    notes[host] = text;
  }
  const description = readFileSync(join(dir, "plugin.txt"), "utf8").trim();
  return { description, commands, references, partials, notes };
}

// ---- the render -----------------------------------------------------------------

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** The partial `name` for this render: its twin for a host that runs the
 * reviews itself, or for the portable skill, where there is one. */
function partialFor(source, name, target, ctx) {
  const kind = ctx.engine ? "engine" : target === SKILL ? SKILL : null;
  const twin = kind === null ? undefined : source.partials[`${name}.${kind}`];
  const partial = twin ?? source.partials[name];
  if (partial === undefined) throw new Error(`render: no partial ${name}`);
  if (partial.includes("{{include:")) throw new Error(`render: partial ${name} includes`);
  return partial.trimEnd();
}

/** `text` with every placeholder filled for `target`. A placeholder this
 * renderer does not know, or one left over, throws. */
function expand(source, text, target, ctx) {
  let out = text.replace(/\{\{include:([a-z0-9-]+)\}\}/g, (_, name) =>
    partialFor(source, name, target, ctx),
  );
  const note = source.notes[target];
  if (out.split("{{host-note}}").length - 1 !== (out.includes("{{host-note}}\n\n") ? 1 : 0))
    throw new Error("render: {{host-note}} stands on a line of its own, once, before a blank line");
  out = out.replace("{{host-note}}\n\n", () => (note === undefined ? "" : `${note.trimEnd()}\n\n`));
  const engine = ctx.engine ? ` --engine ${target}` : "";
  const isHost = HOSTS.includes(target);
  out = out.replace(/\{\{([a-z]+)(?::([a-z]+))?\}\}/g, (all, key, arg) => {
    if (key === "schema" && arg === undefined) return String(ctx.contract);
    if (key === "engine" && arg === undefined) return engine;
    // a host's scan runs on this machine; elsewhere the person's own setting says where
    if (key === "scanflags" && arg === undefined) return isHost ? ` --sandbox host${engine}` : "";
    // The portable skill is checked in and carries no release, or every
    // release would leave it stale; and it knows no other command of a host.
    if (target === SKILL) throw new Error(`render: the portable skill cannot fill ${all}`);
    if (key === "version" && arg === undefined) return ctx.version;
    if (key === "npx" && arg === undefined) return `npx -y ${APP_PACKAGE}@${ctx.version}`;
    if (key === "hostname" && arg === undefined && isHost) return HOST_NAMES[target];
    if (key === "invoke" && COMMANDS.includes(arg)) return invokeSpelling(target, arg);
    if (key === "name" && COMMANDS.includes(arg)) return commandName(target, arg);
    throw new Error(`render: unknown placeholder ${all}`);
  });
  if (out.includes("{{"))
    throw new Error(
      `render: a placeholder is left in ${JSON.stringify(out.slice(out.indexOf("{{"), out.indexOf("{{") + 40))}`,
    );
  return out;
}

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** The hosts that show, while a command is typed, what may follow it. */
const HINT_HOSTS = new Set(["claude", "copilot"]);

/** A command's SKILL.md. An `explicit` command carries
 * `disable-model-invocation`: Claude Code, Copilot CLI, Cursor, opencode,
 * Antigravity and pi read it, and then only the person starts the skill, by
 * its name. Codex has a file of its own for that (CODEX_EXPLICIT), and a
 * Gemini command is only ever typed. */
function skillFile(name, template, body, target) {
  const claude = target === "claude";
  // Claude Code fills these in before the agent reads the skill: `$1` is an
  // argument and !`…` runs a command. A body must not trip them.
  if ((claude || target === SKILL) && /(?:^|[^\\])\$\d|!`|```!/m.test(body))
    throw new Error(`render: ${name} holds a Claude Code skill marker`);
  const front = [
    `name: ${name}`,
    `description: ${template.description}`,
    ...(target === SKILL
      ? [
          `license: ${LICENSE}`,
          "compatibility: Any coding CLI that reads SKILL.md (Claude Code, Codex, opencode, pi). Needs git, a shell and qcr.",
        ]
      : []),
    ...(HINT_HOSTS.has(target) && template.argumentHint !== undefined
      ? [`argument-hint: "${template.argumentHint}"`]
      : []),
    ...(template.explicit && target !== "codex" ? ["disable-model-invocation: true"] : []),
  ];
  return `---\n${front.join("\n")}\n---\n\n${body}`;
}

/** Codex's own way to say that only the person starts a skill, in a file
 * beside its SKILL.md. */
const CODEX_EXPLICIT = "policy:\n  allow_implicit_invocation: false\n";

const REFERENCE_LINK = /\[[^\]\n]+\]\((references\/[^)\n]+)\)/g;

/** A command's body, filled for `target`. A template links its reference
 * files from where it lies (`<command>/references/x.md`); in a render they lie
 * beside the skill. */
const bodyFor = (source, command, text, target, ctx) =>
  expand(source, text, target, ctx).replaceAll(`](${command}/references/`, "](references/");

/** A command's reference files by their path beside its skill, filled for
 * `target`. Each one is linked from the body, and each link has its file: a
 * file nothing sends the agent to is never read. */
function referenceFiles(source, command, body, target, ctx) {
  const files = Object.fromEntries(
    Object.entries(source.references?.[command] ?? {}).map(([name, text]) => [
      `references/${name}.md`,
      expand(source, text, target, ctx),
    ]),
  );
  const linked = new Set([...body.matchAll(REFERENCE_LINK)].map((m) => m[1]));
  for (const p of linked)
    if (!(p in files)) throw new Error(`render: ${command} links ${p}, which has no file`);
  for (const p of Object.keys(files))
    if (!linked.has(p)) throw new Error(`render: ${command} never links ${p}`);
  return files;
}

/** A Gemini command: TOML with the body as a literal string, which Gemini
 * reads as the prompt (the typed arguments are appended to it). A command is
 * one file there, so its reference files follow the body, each under its own
 * name, and a link to one says where it is. */
function geminiCommand(description, body, references, label) {
  const prompt = [
    body.replace(REFERENCE_LINK, (_, p) => `the part "${p}" at the end of this prompt`),
    ...Object.entries(references).map(([p, text]) => `\n# ${p}\n\n${text}`),
  ].join("");
  if (prompt.includes("'''"))
    throw new Error(`render: ${label} holds ''' and cannot be a TOML literal`);
  // Gemini expands these in a command's prompt; a body must not trip them
  if (/\{\{|!\{|@\{/.test(prompt)) throw new Error(`render: ${label} holds a Gemini prompt marker`);
  return `description = ${JSON.stringify(description)}\nprompt = '''\n${prompt}'''\n`;
}

/**
 * The files `target` reads, as `{ relative path: content }`, rendered from
 * `source` (see `loadSource`) at `version` for contract `contract`. `engine`:
 * the host runs the reviews itself; only for a host in ENGINE_HOSTS.
 *
 * - claude, codex, copilot: a local marketplace at the root naming the plugin
 *   in `qcr/`, which holds the host's manifest and `skills/<name>/SKILL.md`;
 * - cursor: `.cursor-plugin/plugin.json` and the skills, the folder itself;
 * - opencode: the skills alone (it has no plugin manifest);
 * - gemini: `gemini-extension.json` and `commands/qcr/<command>.toml`;
 * - antigravity: `plugin.json` and the skills;
 * - pi: the Plugin's `skills/qcr-<command>/SKILL.md`, from the pi bodies;
 * - skill: the portable copy of selfimprove, `SKILL.md` and `references/`.
 *   It names no release, so `version` changes nothing in it.
 */
export function render(source, target, { version, contract, engine = false }) {
  if (target !== SKILL) checkTarget(target);
  if (typeof version !== "string" || !VERSION_RE.test(version))
    throw new Error(`render: ${JSON.stringify(version)} is not a package version`);
  if (!Number.isInteger(contract) || contract < 1)
    throw new Error(`render: ${JSON.stringify(contract)} is not a contract number`);
  if (engine && !ENGINE_HOSTS.includes(target))
    throw new Error(
      `render: ${target} cannot run the reviews itself (${ENGINE_HOSTS.join(", ")} can)`,
    );
  const ctx = { version, contract, engine };
  const bodyOf = (c) => (target === "pi" ? source.commands[c]?.pi : source.commands[c]?.host);
  const commands = COMMANDS.filter((c) => bodyOf(c) !== undefined);
  const files = {};
  const plugin = { name: PLUGIN_NAME, version, description: source.description };
  const marketplace = {
    name: MARKETPLACE_NAME,
    owner: { name: "QuickReview" },
    plugins: [
      { name: PLUGIN_NAME, source: `./${PLUGIN_NAME}`, description: source.description, version },
    ],
  };
  /** One command as a skill's folder: SKILL.md and what lies beside it. */
  const skill = (c, name, dir) => {
    const template = source.commands[c];
    const body = bodyFor(source, c, bodyOf(c), target, ctx);
    files[`${dir}SKILL.md`] = skillFile(name, template, body, target);
    for (const [p, text] of Object.entries(referenceFiles(source, c, body, target, ctx)))
      files[`${dir}${p}`] = text;
    if (template.explicit && target === "codex") files[`${dir}agents/openai.yaml`] = CODEX_EXPLICIT;
  };
  const skills = (prefix) => {
    for (const c of commands) {
      const name = commandName(target, c);
      skill(c, name, `${prefix}skills/${name}/`);
    }
  };
  switch (target) {
    case "claude":
      // `claude plugin validate` warns of a marketplace with no description
      // and a plugin with no author
      files[".claude-plugin/marketplace.json"] = json({
        name: marketplace.name,
        description: source.description,
        owner: marketplace.owner,
        plugins: marketplace.plugins,
      });
      files["qcr/.claude-plugin/plugin.json"] = json({
        ...plugin,
        author: { name: AUTHOR },
        homepage: HOMEPAGE,
        license: LICENSE,
      });
      skills("qcr/");
      break;
    case "codex":
      // Codex reads a Claude-format marketplace file beside its own manifest
      files[".claude-plugin/marketplace.json"] = json(marketplace);
      files["qcr/.codex-plugin/plugin.json"] = json(plugin);
      skills("qcr/");
      break;
    case "copilot":
      files[".github/plugin/marketplace.json"] = json(marketplace);
      files["qcr/.github/plugin/plugin.json"] = json(plugin);
      skills("qcr/");
      break;
    case "cursor":
      files[".cursor-plugin/plugin.json"] = json(plugin);
      skills("");
      break;
    case "opencode":
      skills("");
      break;
    case "gemini":
      files["gemini-extension.json"] = json(plugin);
      for (const c of commands) {
        const body = bodyFor(source, c, bodyOf(c), target, ctx);
        files[`commands/${PLUGIN_NAME}/${commandName(target, c)}.toml`] = geminiCommand(
          source.commands[c].description,
          body,
          referenceFiles(source, c, body, target, ctx),
          c,
        );
      }
      break;
    case "antigravity":
      // its manifest admits no key beyond name, description and $schema, so
      // the version rides in the description
      files["plugin.json"] = json({
        name: PLUGIN_NAME,
        description: `${source.description} Release ${version}.`,
      });
      skills("");
      break;
    case "pi":
      skills("");
      break;
    case SKILL:
      skill(PORTABLE_COMMAND, PORTABLE_COMMAND, "");
      break;
  }
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));
}

// ---- writing and checking a rendered tree ------------------------------------------

/** Every file under `dir`, relative to it, sorted; empty when it is missing. */
function filesUnder(dir, rel = "") {
  const at = rel ? join(dir, rel) : dir;
  if (!existsSync(at)) return [];
  return readdirSync(at, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((e) => {
      const r = rel ? `${rel}/${e.name}` : e.name;
      return e.isDirectory() ? filesUnder(dir, r) : [r];
    });
}

/** The parts of a folder that are the render's alone: a directory
 * (`skills/`) or a file (`SKILL.md`) each; "" is the whole folder. */
const parts = (within) => (typeof within === "string" ? [within] : within);

/** How the tree under `dir` (only the files under `within`, when given)
 * differs from `files`: the paths missing, changed or extra. Empty when the
 * tree is exactly the render. */
export function renderedDiff(files, dir, within = "") {
  const want = Object.keys(files).filter((p) => parts(within).some((w) => p.startsWith(w)));
  const have = parts(within).flatMap((w) =>
    w === "" || w.endsWith("/")
      ? filesUnder(dir, w.replace(/\/$/, ""))
      : existsSync(join(dir, w))
        ? [w]
        : [],
  );
  const problems = [];
  for (const p of want) {
    if (!existsSync(join(dir, p))) problems.push(`missing ${p}`);
    else if (readFileSync(join(dir, p), "utf8") !== files[p]) problems.push(`changed ${p}`);
  }
  for (const p of have) if (!(p in files)) problems.push(`extra ${p}`);
  return problems;
}

/** Write `files` under `dir`, replacing `within` (what of the folder is the
 * render's, such as `skills/`) whole when given, then check the tree against
 * the render. */
export function writeRendered(files, dir, within = "") {
  for (const w of parts(within)) if (w) rmSync(join(dir, w), { recursive: true, force: true });
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), content);
  }
  const problems = renderedDiff(files, dir, within);
  if (problems.length > 0)
    throw new Error(`render: the written tree differs: ${problems.join(", ")}`);
}

/** The package version beside this module: the App's in an install and in
 * the checkout (the Plugin's equals it). */
export function packageVersion() {
  return JSON.parse(readFileSync(join(HERE, "..", "..", "package.json"), "utf8")).version;
}

// The two trees of this repository that are renders, and what in each is the
// render's alone: the Plugin's skills/, and in the portable skill's folder
// everything but its README, agents/ and commands/, which are written by hand.
const IN_TREE = {
  pi: { dir: ["packages", "pi-plugin"], within: ["skills/"] },
  [SKILL]: { dir: ["skills", PORTABLE_COMMAND], within: ["SKILL.md", "references/"] },
};

const USAGE = `usage: render.mjs <${[...TARGETS, SKILL].join("|")}> [--engine] [--out DIR] [--check]`;

/** This file's own command line. A word it does not know is refused: a
 * mistyped `--engine` would write skills that run on another login. */
export function parseRenderArgs(args) {
  const [target, ...rest] = args;
  if (!TARGETS.includes(target ?? "") && target !== SKILL) throw new Error(USAGE);
  const parsed = { target, engine: false, check: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--engine") parsed.engine = true;
    else if (a === "--check") parsed.check = true;
    else if (a === "--out" && parsed.out === undefined) {
      const dir = rest[++i];
      if (dir === undefined || dir === "" || dir.startsWith("--"))
        throw new Error(`render: --out needs a folder\n${USAGE}`);
      parsed.out = dir;
    } else
      throw new Error(`render: ${JSON.stringify(a)} is not known, or is given twice\n${USAGE}`);
  }
  if (parsed.out === undefined && IN_TREE[target] === undefined)
    throw new Error(`render: a host needs --out DIR\n${USAGE}`);
  return parsed;
}

// `node plugins/qcr/render.mjs <target> [--engine] [--out DIR] [--check]`;
// importing this module does nothing.
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    const { target, engine, check, out: given } = parseRenderArgs(process.argv.slice(2));
    const inTree = IN_TREE[target];
    const out = given !== undefined ? resolve(given) : join(HERE, "..", "..", ...inTree.dir);
    const files = render(loadSource(), target, {
      version: packageVersion(),
      contract: TEMPLATE_CONTRACT,
      engine,
    });
    // a host's folder must start empty
    const within = inTree?.within ?? "";
    if (check) {
      const problems = renderedDiff(files, out, within);
      if (problems.length > 0)
        throw new Error(
          `render: ${out} is stale (${problems.join(", ")}); run render.mjs ${target}`,
        );
    } else {
      if (within === "" && filesUnder(out).length > 0)
        throw new Error(`render: ${out} is not empty`);
      writeRendered(files, out, within);
    }
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
