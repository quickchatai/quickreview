// The one skill source (plugins/qcr/templates/) and its renderer
// (plugins/qcr/render.mjs), driven from the outside: the source in, the map
// of relative paths to file contents out, for every host, for a host whose
// reviews run on itself (`<host>-engine`), for pi, and for the portable copy
// of selfimprove.
//
//   - one golden tree per render under fixtures/plugin-render/ is the
//     staleness fence: a template edited without regenerating fails here; the
//     portable copy is held to skills/selfimprove itself;
//   - the names table holds every command, and the render emits only those
//     with a body for the target: pi has none for selfimprove;
//   - every manifest carries the version it was rendered at, and the three
//     marketplace hosts get a local marketplace naming the plugin;
//   - a host body runs qcr only at its contract, falls back to the pinned
//     `npx`, scans with `--sandbox host` in calls qcr scan parses, makes a
//     repo's first unit cut, and Codex's asks for the network once, up
//     front; a pi body hands the person the `/qcr-…` line;
//   - an engine render says `--engine` on every call that takes it and sends
//     nobody to pi's login; who pays is told from the login, never from the
//     dollar limit;
//   - selfimprove keeps the rules that hold its loop to what the person said;
//   - plugins/qcr/ is a source (the renderer and the templates, no manifest)
//     that names no Docker, ghcr or fixed release, and the repo root carries
//     no plugin manifest or marketplace.
//
// Regenerate the goldens ONLY for a deliberate change to the source or the
// layout: `UPDATE_GOLDEN=1 npx vitest run tests/plugin-render.test.ts`.
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { QUICKREVIEW_COMMANDS } from "@quickchatai/pi-quickreview/extensions/quickreview.js";
import { parse as parseToml } from "smol-toml";
import {
  CONTRACTS,
  REVIEW_SCHEMA_VERSION,
  SCAN_SCHEMA_VERSION,
  SETUP_SCHEMA_VERSION,
  VERSION_SCHEMA_VERSION,
  supportedContracts,
} from "@quickchatai/pi-quickreview/src/contract.js";
import { PRICE_BASES } from "@quickchatai/pi-quickreview/src/measured.js";
import { SCAN_DEFAULTS } from "@quickchatai/pi-quickreview/src/reviewconfig.js";
import {
  CHAIN_PASS,
  SCAN_DEEP_LENSES,
  SECURITY_FAMILY,
  STATE_FAMILY,
} from "@quickchatai/pi-quickreview/src/passes.js";
import {
  REVIEW_PRESET_NAMES,
  SECURITY_LENSES,
} from "@quickchatai/pi-quickreview/src/plugin/args.js";
import { VALIDITY_ORDER } from "@quickchatai/pi-quickreview/src/scan/scanreport.js";
import type {
  ScanPreview,
  ScanRunState,
  ThreatModelPreview,
} from "@quickchatai/pi-quickreview/src/scan/scanrun.js";
import {
  parseScanArgs,
  type FindingJson,
  type ScanCommand,
} from "@quickchatai/pi-quickreview/src/scan/scanverbs.js";
import {
  SCAN_CHAIN_STRATEGIES,
  type Stage2RowStatus,
} from "@quickchatai/pi-quickreview/src/scan/stage2.js";
import { ADJUST_OPS } from "@quickchatai/pi-quickreview/src/scan/unitcut.js";
import {
  COMMANDS,
  ENGINE_HOSTS,
  HOSTS,
  HOST_NAMES,
  MARKETPLACE_NAME,
  NAMES,
  PLUGIN_NAME,
  TARGETS,
  TEMPLATE_CONTRACT,
  loadSource,
  packageVersion,
  parseRenderArgs,
  parseTemplate,
  render,
  renderedDiff,
  writeRendered,
} from "../plugins/qcr/render.mjs";
import { MODEL_USAGE } from "../src/modelcli.js";
import { parseReviewArgs } from "../src/reviewargs.js";
import { parseSkillFrontmatter } from "./helpers/skill-frontmatter.js";

const ROOT = resolve(import.meta.dirname, "..");
const GOLDEN = join(ROOT, "tests", "fixtures", "plugin-render");
const UPDATE = process.env["UPDATE_GOLDEN"] === "1";
// The goldens are rendered at a fixed version, so a release bump does not
// touch them; the version a manifest carries is checked on its own below.
const AT = { version: "0.0.0-golden", contract: TEMPLATE_CONTRACT };
const source = loadSource();

const ENGINE = "-engine";
/** Each host's render on pi's login, and `<host>-engine` for a host that can
 * run the reviews itself. */
const ENGINE_RENDERS = ENGINE_HOSTS.map((h) => `${h}${ENGINE}`);
const HOST_RENDERS: readonly string[] = [...HOSTS, ...ENGINE_RENDERS];
const RENDERS: readonly string[] = [...HOST_RENDERS, "pi"];
/** The target a render is of. */
const targetOf = (r: string): string => (r.endsWith(ENGINE) ? r.slice(0, -ENGINE.length) : r);
const rendered = (r: string, at = AT): Record<string, string> =>
  render(source, targetOf(r), { ...at, engine: r.endsWith(ENGINE) });
/** The commands pi has: those with a pi body. */
const PI_COMMANDS = COMMANDS.filter((c) => source.commands[c]?.pi !== undefined);
/** What every scan call of render `r` carries. */
const scanFlags = (r: string): string =>
  ` --sandbox host${r.endsWith(ENGINE) ? ` --engine ${targetOf(r)}` : ""}`;
const commandsOf = (r: string): readonly (typeof COMMANDS)[number][] =>
  r === "pi" ? PI_COMMANDS : COMMANDS;

const tmp = mkdtempSync(join(tmpdir(), "plugin-render-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** Every file under `dir`, relative to it, sorted (dot folders included). */
function tree(dir: string, rel = ""): string[] {
  return readdirSync(join(dir, rel), { withFileTypes: true })
    .flatMap((e) => {
      const r = rel ? `${rel}/${e.name}` : e.name;
      return e.isDirectory() ? tree(dir, r) : [r];
    })
    .sort();
}

const skills = (files: Record<string, string>): Array<[string, string]> =>
  Object.entries(files).filter(([p]) => p.endsWith("/SKILL.md"));

/** The text an agent reads as a command's instructions, per file. */
const bodies = (t: string): Array<[string, string]> =>
  t === "gemini"
    ? Object.entries(rendered(t))
        .filter(([p]) => p.endsWith(".toml"))
        .map(([p, c]) => [p, parseToml(c)["prompt"] as string])
    : skills(rendered(t)).map(([p, c]) => [p, parseSkillFrontmatter(c).body]);

/** One command's body in render `r`. */
const bodyOf = (r: string, command: string): string =>
  bodies(r).find(([p]) => new RegExp(`\\b(?:qcr-)?${command}[./]`).test(p))![1];

describe("the goldens", () => {
  // The staleness fence: a rendered copy that differs from its source fails.
  // MUTATION: edit one line of plugins/qcr/templates/review.md (either body)
  // without UPDATE_GOLDEN=1 — this fails.
  it.each(RENDERS)("%s renders exactly its golden tree", (t) => {
    const files = rendered(t);
    const dir = join(GOLDEN, t);
    if (UPDATE) {
      rmSync(dir, { recursive: true, force: true });
      for (const [p, c] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, p)), { recursive: true });
        writeFileSync(join(dir, p), c);
      }
    }
    expect(tree(dir)).toEqual(Object.keys(files));
    for (const [p, c] of Object.entries(files))
      expect(readFileSync(join(dir, p), "utf8"), `${t}/${p}`).toBe(c);
  });

  it("holds one golden per render and nothing else", () => {
    expect(readdirSync(GOLDEN).sort()).toEqual([...RENDERS].sort());
    expect(TARGETS).toEqual([...HOSTS, "pi"]);
    expect([...HOSTS].sort()).toEqual(
      ["antigravity", "claude", "codex", "copilot", "cursor", "gemini", "opencode"].sort(),
    );
  });
});

describe("the names table", () => {
  // MUTATION: make copilot namespaced, or give codex a "/" — this fails.
  it("names each command and its invoke spelling per target", () => {
    const invoke = (t: string): string => NAMES[t]!["review"]!.invoke;
    expect(Object.fromEntries(TARGETS.map((t) => [t, invoke(t)]))).toEqual({
      claude: "/qcr:review",
      codex: "$qcr:review",
      gemini: "/qcr:review",
      antigravity: "/qcr:review",
      copilot: "/qcr-review",
      cursor: "/qcr-review",
      opencode: "/qcr-review",
      pi: "/qcr-review",
    });
    for (const t of ["claude", "codex", "gemini", "antigravity"])
      expect(NAMES[t]!["scan"]!.name, t).toBe("scan");
    for (const t of ["copilot", "cursor", "opencode", "pi"])
      expect(NAMES[t]!["scan"]!.name, t).toBe("qcr-scan");
  });

  it("holds selfimprove on every target", () => {
    expect(COMMANDS).toEqual(["review", "scan", "setup", "selfimprove"]);
    for (const t of TARGETS) expect(Object.keys(NAMES[t]!), t).toEqual([...COMMANDS]);
    expect(NAMES["codex"]!["selfimprove"]!.invoke).toBe("$qcr:selfimprove");
    expect(NAMES["pi"]!["selfimprove"]!.invoke).toBe("/qcr-selfimprove");
  });

  // MUTATION: render every command of COMMANDS instead of those with a body
  // for the target — this fails.
  it("renders only the commands that have a body for the target", () => {
    expect(Object.keys(source.commands).sort()).toEqual([...COMMANDS].sort());
    // pi's /selfimprove is the app's own pi's, so the Plugin carries none
    expect(PI_COMMANDS).toEqual(["review", "scan", "setup"]);
    for (const r of RENDERS)
      expect(
        Object.keys(rendered(r)).some((p) => p.includes("selfimprove")),
        r,
      ).toBe(r !== "pi");
    const onlyReview = { ...source, commands: { review: source.commands["review"]! } };
    const cursor = Object.keys(render(onlyReview, "cursor", AT));
    expect(cursor).toEqual([".cursor-plugin/plugin.json", "skills/qcr-review/SKILL.md"]);
  });

  it("matches the pi Plugin's own commands", () => {
    expect(PI_COMMANDS.map((c) => NAMES["pi"]![c]!.name)).toEqual([...QUICKREVIEW_COMMANDS]);
  });

  // MUTATION: add "vim" to ENGINE_HOSTS, or drop a host from HOST_NAMES — this
  // fails.
  it("names every host for a person, and only hosts can run the reviews themselves", () => {
    expect(Object.keys(HOST_NAMES)).toEqual([...HOSTS]);
    expect(new Set(Object.values(HOST_NAMES)).size).toBe(HOSTS.length);
    expect(ENGINE_HOSTS.length).toBeGreaterThan(0);
    for (const h of ENGINE_HOSTS) expect(HOSTS).toContain(h);
  });
});

describe("the manifests", () => {
  const AT2 = { version: "4.5.6", contract: TEMPLATE_CONTRACT };
  const manifests: Record<string, string[]> = {
    claude: ["qcr/.claude-plugin/plugin.json", ".claude-plugin/marketplace.json"],
    codex: ["qcr/.codex-plugin/plugin.json", ".claude-plugin/marketplace.json"],
    copilot: ["qcr/.github/plugin/plugin.json", ".github/plugin/marketplace.json"],
    cursor: [".cursor-plugin/plugin.json"],
    gemini: ["gemini-extension.json"],
    antigravity: ["plugin.json"],
    opencode: [],
    pi: [],
  };

  // MUTATION: write a fixed version into one manifest — this fails.
  it.each(RENDERS)("%s: every manifest carries the version it was rendered at", (r) => {
    const files = rendered(r, AT2);
    const t = targetOf(r);
    const json = Object.keys(files).filter((p) => p.endsWith(".json"));
    expect(json.sort(), t).toEqual([...manifests[t]!].sort());
    for (const p of json) {
      const m = JSON.parse(files[p]!) as Record<string, unknown>;
      expect(m["name"] === PLUGIN_NAME || m["name"] === MARKETPLACE_NAME, p).toBe(true);
      // antigravity's manifest admits no version key: it rides in the description
      if (t === "antigravity")
        expect(m).toEqual({ name: "qcr", description: expect.stringContaining("4.5.6") });
      else if (p.endsWith("marketplace.json"))
        expect((m["plugins"] as Array<{ version: string }>)[0]!.version).toBe("4.5.6");
      else expect(m["version"], p).toBe("4.5.6");
    }
    // the pinned npx line is the same version
    const all = Object.values(files).join("\n");
    expect(all).not.toContain("0.0.0-golden");
    if (t !== "pi") expect(all).toContain("npx -y @quickchatai/quickreview@4.5.6 ");
  });

  it("gives claude, codex and copilot a local marketplace naming the plugin beside it", () => {
    for (const t of ["claude", "codex", "copilot"]) {
      const files = rendered(t);
      const at = manifests[t]![1]!;
      const m = JSON.parse(files[at]!) as {
        name: string;
        owner: { name: string };
        plugins: Array<{ name: string; source: string }>;
      };
      expect(m.name, t).toBe(MARKETPLACE_NAME);
      expect(m.owner.name, t).toBeTruthy();
      expect(
        m.plugins.map((p) => [p.name, p.source]),
        t,
      ).toEqual([["qcr", "./qcr"]]);
      // the plugin's own manifest sits in the folder the marketplace names
      expect(files[manifests[t]![0]!], t).toBeDefined();
      expect(manifests[t]![0]!.startsWith("qcr/"), t).toBe(true);
    }
  });

  // `claude plugin validate` warns of a marketplace with no description and a
  // plugin with no author.
  // MUTATION: drop `author` from Claude's plugin.json in render.mjs — this fails.
  it("claude: says what the plugin is, whose, and under which license", () => {
    for (const r of ["claude", ...ENGINE_RENDERS.filter((e) => targetOf(e) === "claude")]) {
      const files = rendered(r);
      const read = (p: string): Record<string, unknown> =>
        JSON.parse(files[p]!) as Record<string, unknown>;
      expect(read(".claude-plugin/marketplace.json")["description"], r).toBe(source.description);
      const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
        homepage: string;
        license: string;
      };
      const plugin = read("qcr/.claude-plugin/plugin.json");
      expect(plugin, r).toMatchObject({
        author: { name: expect.stringMatching(/\S/) as unknown },
        license: pkg.license,
      });
      expect(pkg.homepage.startsWith(plugin["homepage"] as string), r).toBe(true);
    }
  });

  it("the CLI renders at the package's own version and the Plugin's, which agree", () => {
    const app = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string };
    const plugin = JSON.parse(
      readFileSync(join(ROOT, "packages", "pi-plugin", "package.json"), "utf8"),
    ) as { version: string };
    expect(packageVersion()).toBe(app.version);
    expect(plugin.version).toBe(app.version);
  });

  it("ships in the App's package, which `qcr plugin` renders from", () => {
    const app = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { files: string[] };
    expect(app.files).toContain("plugins/");
  });

  it("refuses a version or a contract that is not one", () => {
    expect(() => render(source, "claude", { version: "latest", contract: 1 })).toThrow(/version/);
    expect(() => render(source, "claude", { version: "1.2.3", contract: 0 })).toThrow(/contract/);
    expect(() => render(source, "vscode", AT)).toThrow(/unknown target/);
  });

  // MUTATION: drop the ENGINE_HOSTS check from render() — a host with no
  // adapter gets skills whose every call qcr refuses, and this fails.
  it("refuses an engine render of a target that cannot run the reviews itself", () => {
    const cannot = [...TARGETS, "skill"].filter((t) => !(ENGINE_HOSTS as string[]).includes(t));
    expect(cannot).toContain("pi");
    for (const t of cannot)
      expect(() => render(source, t, { ...AT, engine: true }), t).toThrow(
        /cannot run the reviews itself/,
      );
  });
});

describe("render.mjs's own command line", () => {
  it("reads a target and its options, in any order", () => {
    expect(parseRenderArgs(["claude", "--out", "/x", "--engine"])).toEqual({
      target: "claude",
      engine: true,
      check: false,
      out: "/x",
    });
    // the two renders kept in this repository need no --out
    for (const target of ["pi", "skill"])
      expect(parseRenderArgs([target, "--check"])).toEqual({ target, engine: false, check: true });
  });

  // MUTATION: drop the last `else` from parseRenderArgs — `--engin` writes
  // skills that run on pi's login, and this fails.
  it.each([
    [[], /^usage: /],
    [["vscode", "--out", "/x"], /^usage: /],
    [["claude", "--engin", "--out", "/x"], /"--engin" is not known/],
    [["claude", "codex", "--out", "/x"], /"codex" is not known/],
    [["claude", "--out", "/x", "--out", "/y"], /"--out" is not known, or is given twice/],
    [["claude", "--out"], /--out needs a folder/],
    [["claude", "--out", "--engine"], /--out needs a folder/],
    [["claude", "--engine"], /a host needs --out DIR/],
  ])("refuses %j, with the usage line", (args, why) => {
    expect(() => parseRenderArgs(args)).toThrow(why);
    expect(() => parseRenderArgs(args)).toThrow(/usage: render\.mjs </);
  });
});

describe("the host plugin is a source, off Docker", () => {
  const SOURCE = join(ROOT, "plugins", "qcr");
  const AT2 = { version: "4.5.6", contract: TEMPLATE_CONTRACT };
  const RELEASE = /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/g;

  // MUTATION: put a `docker run …` step back into plugins/qcr/templates/setup.md's
  // host body, or write `"version": "1.3.2"` into one template — this fails.
  it("no source file and no render names Docker, ghcr, read:packages or a fixed release", () => {
    for (const p of tree(SOURCE)) {
      const text = readFileSync(join(SOURCE, p), "utf8");
      expect(text, `plugins/qcr/${p}`).not.toMatch(/docker|ghcr|read:packages/i);
      // the release is the render's input, never a literal a person bumps
      expect(text.match(RELEASE) ?? [], `plugins/qcr/${p}`).toEqual([]);
    }
    for (const t of RENDERS)
      for (const [p, text] of Object.entries(rendered(t, AT2))) {
        expect(text, `${t}/${p}`).not.toMatch(/docker|ghcr|read:packages/i);
        expect(new Set(text.match(RELEASE) ?? []), `${t}/${p}`).toEqual(
          new Set(text.match(RELEASE) ? ["4.5.6"] : []),
        );
      }
  });

  // MUTATION: restore plugins/qcr/.claude-plugin/plugin.json, or
  // plugins/qcr/scripts/qcr-setup.sh — this fails.
  it("plugins/qcr/ holds the renderer, its types and the templates, and no manifest", () => {
    const extra = tree(SOURCE).filter(
      (p) => p !== "render.mjs" && p !== "render.d.mts" && !p.startsWith("templates/"),
    );
    expect(extra).toEqual([]);
  });

  // MUTATION: restore the root .claude-plugin/marketplace.json — this fails.
  it("the repo root carries no plugin manifest or marketplace of its own", () => {
    for (const p of [
      ".claude-plugin",
      ".codex-plugin",
      ".cursor-plugin",
      ".github/plugin",
      "gemini-extension.json",
      "plugin.json",
      "marketplace.json",
    ])
      expect(existsSync(join(ROOT, p)), p).toBe(false);
  });
});

describe("the skills", () => {
  it.each(RENDERS.filter((r) => r !== "gemini"))(
    "%s: front matter parses, and each name matches its folder",
    (r) => {
      const files = rendered(r);
      const t = targetOf(r);
      expect(skills(files)).toHaveLength(commandsOf(r).length);
      for (const [p, c] of skills(files)) {
        const fm = parseSkillFrontmatter(c);
        const folder = p.split("/").at(-2);
        expect(fm.fields.get("name")?.value, p).toBe(folder);
        expect(
          Object.values(NAMES[t]!).map((n) => n.name),
          p,
        ).toContain(folder);
        expect(fm.fields.get("description")?.resolvesTo, p).toBe("string");
        expect(fm.fields.get("description")!.value.length, p).toBeGreaterThan(40);
        expect(fm.comments, p).toBe(0);
      }
    },
  );

  it("gemini: each command is TOML with the shared description and the host body as its prompt", () => {
    const files = rendered("gemini");
    for (const c of COMMANDS) {
      const toml = parseToml(files[`commands/qcr/${c}.toml`]!);
      expect(toml["description"]).toBe(source.commands[c]!.description);
      expect(toml["prompt"] as string).toMatch(/^# /);
    }
  });

  it("a placeholder the renderer does not know is refused", () => {
    const broken = {
      ...source,
      commands: { review: { ...source.commands["review"]!, host: "# x\n\n{{versoin}}\n" } },
    };
    expect(() => render(broken, "claude", AT)).toThrow(/placeholder/);
  });

  // Only the person starts the loop: it spends, and lands code. Every host with
  // skills has a switch for that, Codex in a file of its own and the others in
  // the front matter. The description says it as well, since it is all an agent
  // sees before it picks a skill.
  // MUTATION: drop `explicit: true` from plugins/qcr/templates/selfimprove.md
  // — this fails.
  // MUTATION: write the key for claude alone in skillFile — Cursor's agent may
  // start the loop by itself, and this fails.
  it("selfimprove is the person's to start, on every host that can say so", () => {
    const only = "Run it only when the person invokes it by name";
    expect(source.commands.selfimprove!.description).toContain(only);
    for (const r of HOST_RENDERS.filter((h) => h !== "gemini")) {
      const t = targetOf(r);
      for (const [p, c] of skills(rendered(r))) {
        const loop = p.includes("selfimprove");
        const flag = parseSkillFrontmatter(c).fields.get("disable-model-invocation");
        expect(flag?.value, `${r}/${p}`).toBe(loop && t !== "codex" ? "true" : undefined);
        expect(rendered(r)[p.replace("SKILL.md", "agents/openai.yaml")], `${r}/${p}`).toBe(
          loop && t === "codex" ? "policy:\n  allow_implicit_invocation: false\n" : undefined,
        );
      }
    }
  });

  // MUTATION: write the argument-hint for every host — cursor's skill gets a
  // key it does not know, and this fails.
  it("a skill says what may follow the command on the two hosts that show it, and on no other", () => {
    for (const r of HOST_RENDERS.filter((h) => h !== "gemini"))
      for (const [p, c] of skills(rendered(r))) {
        const hint = parseSkillFrontmatter(c).fields.get("argument-hint");
        if (["claude", "copilot"].includes(targetOf(r)))
          expect(hint?.value, `${r}/${p}`).toMatch(/^\[/);
        else expect(hint, `${r}/${p}`).toBeUndefined();
      }
  });

  // Claude Code fills in `$1` and runs !`…` in a skill before the agent reads
  // it. A dollar figure in the text would lose its first digits.
  // MUTATION: drop the marker check from skillFile in render.mjs — this fails.
  it("a Claude skill holds nothing that Claude Code would fill in or run", () => {
    for (const bad of ["it stops at $15.00", "run !`git status` first", "```!\ngit status\n```"]) {
      const broken = {
        ...source,
        commands: { review: { ...source.commands.review!, host: `# x\n\n${bad}\n` } },
      };
      expect(() => render(broken, "claude", AT), bad).toThrow(/Claude Code skill marker/);
      expect(() => render(broken, "cursor", AT), bad).not.toThrow();
    }
    const args = (r: string): number =>
      Object.values(rendered(r)).join("\n").split("$ARGUMENTS").length - 1;
    expect(args("claude")).toBe(1);
  });

  // MUTATION: leave the references out of the Gemini prompt — this fails.
  // The template links them from where it lies, so that the links work in the
  // source as well (tests/publishability.test.ts follows them).
  // MUTATION: drop the rewrite of the links from bodyFor in render.mjs — this
  // fails.
  it("reference files lie beside their skill, and in Gemini's one file under their name", () => {
    const names = Object.keys(source.references.selfimprove!);
    expect(names).toEqual(["fix-loop", "ledger", "setup"]);
    for (const r of HOST_RENDERS) {
      const files = rendered(r);
      const body = bodyOf(r, "selfimprove");
      for (const n of names) {
        const text = source.references.selfimprove![n]!;
        if (r === "gemini") {
          expect(body).toContain(`the part "references/${n}.md" at the end of this prompt`);
          expect(body).toContain(`\n# references/${n}.md\n\n${text}`);
          expect(body).not.toContain(`](references/${n}.md)`);
          continue;
        }
        const beside = Object.keys(files).find((p) => p.endsWith(`references/${n}.md`));
        expect(beside, r).toMatch(/\/(?:qcr-)?selfimprove\/references\//);
        expect(files[beside!], r).toBe(text);
        expect(body, r).toContain(`](references/${n}.md)`);
      }
    }
  });

  // MUTATION: drop either loop at the end of referenceFiles in render.mjs —
  // this fails.
  it("refuses a link with no file, and a reference file nothing links", () => {
    const loop = source.commands.selfimprove!;
    const withRefs = (host: string, refs: Record<string, string>) => ({
      ...source,
      commands: { selfimprove: { ...loop, host } },
      references: { selfimprove: refs },
    });
    expect(() => render(withRefs("[a](selfimprove/references/a.md)\n", {}), "cursor", AT)).toThrow(
      /links references\/a\.md, which has no file/,
    );
    expect(() => render(withRefs("# x\n", { a: "# a\n" }), "cursor", AT)).toThrow(
      /never links references\/a\.md/,
    );
  });
});

describe("a template file", () => {
  const front = (more: string): string =>
    `---\ndescription: One line.\n${more}---\n\n<!-- host -->\n\n# x\n`;

  it("may leave out pi, and may say what follows the command and who starts it", () => {
    expect(parseTemplate(front(""))).toEqual({ description: "One line.", host: "# x\n" });
    expect(parseTemplate(front('argument-hint: "[rounds=2]"\nexplicit: true\n'))).toEqual({
      description: "One line.",
      host: "# x\n",
      explicit: true,
      argumentHint: "[rounds=2]",
    });
  });

  // MUTATION: skip an unknown front matter key in parseTemplate — a misspelt
  // `explict: true` leaves the loop the agent's to start, and this fails.
  it.each([
    ["explict: true\n", /front matter key "explict"/],
    ["explicit: yes\n", /explicit is true or absent/],
    ["argument-hint: [rounds]\n", /argument-hint is not a "quoted" line/],
    ["description: Twice.\n", /has description twice/],
  ])("refuses %j", (more, why) => {
    expect(() => parseTemplate(front(more))).toThrow(why);
  });

  // MUTATION: drop the twin check from loadSource — a misspelt twin is never
  // read, and this fails.
  it("refuses a partial's twin that no partial goes by", () => {
    const dir = join(tmp, "templates");
    cpSync(join(ROOT, "plugins", "qcr", "templates"), dir, { recursive: true });
    expect(loadSource(dir)).toEqual(source);
    writeFileSync(join(dir, "partials", "logn.engine.md"), "x\n");
    expect(() => loadSource(dir)).toThrow(/partials\/logn\.engine\.md is the twin of no partial/);
    rmSync(join(dir, "partials", "logn.engine.md"));
    mkdirSync(join(dir, "scan"));
    writeFileSync(join(dir, "scan", "notes.md"), "x\n");
    expect(() => loadSource(dir)).toThrow(/scan\/notes\.md is no reference file/);
  });
});

describe("the bodies", () => {
  // a settings file of an older selfimprove may hold its own scan command, and
  // the skill says which one is no wrapper and which words a wrapper stands in
  // for: two names, and no call
  const NO_CALL = /^`qcr (--schema 3 )?scan`$/;
  const runs = (body: string): string[] =>
    [...body.matchAll(/```[\s\S]*?```|`[^`\n]+`/g)]
      .map((m) => m[0])
      .filter((c) => /\b(qcr|quickreview@\S+)\s[^`]*\b(review|scan|setup|version)\b/.test(c))
      .filter((c) => !NO_CALL.test(c));

  // MUTATION: drop `--schema {{schema}}` from one command in the review
  // template's table — this fails.
  it.each(HOST_RENDERS)(
    "%s: every qcr call carries the contract, and every scan call --sandbox host",
    (t) => {
      for (const [p, body] of bodies(t)) {
        expect(runs(body).length, p).toBeGreaterThan(1);
        const bare = runs(body).filter(
          (c) =>
            /\bqcr (review|scan|setup|version)\b/.test(c) ||
            /quickreview@\S+ (review|scan|setup|version)\b/.test(c),
        );
        expect(bare, p).toEqual([]);
        for (const c of runs(body).filter((r) => /--schema 3 scan\b/.test(r)))
          expect(c, p).toContain("--sandbox host");
        expect(body, p).not.toMatch(
          /qcr-json|docker (run|login|pull)|qcr-setup\.sh|CLAUDE_PLUGIN_ROOT/,
        );
      }
    },
  );

  // The calls that take --engine: a review, its start, every scan, the setup
  // check. The others act on a run that is there already, or on none, and
  // refuse the flag.
  // MUTATION: drop `{{engine}}` from the PR row of review.md's table, so that
  // one review runs on pi's login — this fails. MUTATION: write it on
  // `review status` — this fails.
  it("an engine render names the engine on every call that takes it, and no other render does", () => {
    const takes = (call: string): boolean =>
      /--schema 3 (?:scan|setup check)\b/.test(call) ||
      /--schema 3 review (?!status|stop|post)/.test(call);
    for (const r of HOST_RENDERS) {
      let named = 0;
      for (const [p, body] of bodies(r))
        for (const call of runs(body)) {
          const want = r.endsWith(ENGINE) && takes(call) ? 1 : 0;
          expect(call.split(` --engine ${targetOf(r)}`).length - 1, `${r}/${p}: ${call}`).toBe(
            want,
          );
          named += want;
        }
      if (r.endsWith(ENGINE)) expect(named, r).toBeGreaterThan(20);
    }
  });

  // On its own engine a host's reviews have one login, the host's: pi's login,
  // its price list and its choice of a provider have no place there.
  // MUTATION: delete partials/setup-login.engine.md — the engine render falls
  // back to pi's text, and this fails.
  it.each(ENGINE_RENDERS)("%s: sends nobody to pi's login, prices or providers", (r) => {
    for (const [p, body] of bodies(r)) {
      expect(body, p).not.toMatch(
        /qcr login|auth\.json|qcr model|PROVIDER\/ID|price_basis|provider_name|\bpi's\b|\/login/,
      );
    }
    for (const c of ["review", "scan"])
      expect(bodyOf(r, c), c).toContain(
        `run on ${HOST_NAMES[targetOf(r) as keyof typeof HOST_NAMES]} itself`,
      );
    const setup = bodyOf(r, "setup");
    const at = ["qcr --schema 3 version", `qcr --schema 3 setup check --engine ${targetOf(r)}`].map(
      (s) => setup.indexOf(s),
    );
    expect(at.every((i) => i >= 0)).toBe(true);
    expect(at[0]).toBeLessThan(at[1]!);
    expect(setup.split("setup check").length - 1).toBe(1);
  });

  // MUTATION: drop the npx fallback from the pick-qcr partial — this fails.
  it.each(HOST_RENDERS)("%s: probes the installed qcr first and falls back to the npx", (t) => {
    for (const [p, body] of bodies(t)) {
      const probe = body.indexOf("qcr --schema 3 version");
      const npx = body.indexOf("npx -y @quickchatai/quickreview@0.0.0-golden");
      expect(probe, p).toBeGreaterThanOrEqual(0);
      expect(npx, p).toBeGreaterThan(probe);
      expect(body, p).toMatch(/nonzero/);
      expect(body, p).toMatch(/not JSON|but JSON/);
      expect(body, p).not.toMatch(/\{\{/);
    }
  });

  it.each(HOSTS)("%s: setup offers the global install and hands over the login line", (t) => {
    const setup = bodies(t).find(([p]) => /setup/.test(p))![1];
    expect(setup).toContain("npm i -g @quickchatai/quickreview");
    expect(setup).toContain("`qcr login`");
    expect(setup).toContain("`npx -y @quickchatai/quickreview@0.0.0-golden login`");
    expect(setup).toContain("qcr --schema 3 setup check\n");
    expect(setup).toContain(NAMES[t]!["review"]!.invoke);
  });

  // pi's `/qcr-setup model`: which login among several the reviews run on is
  // the person's to choose, and to hand back.
  // MUTATION: spell `qcr model clear` in partials/setup-login.md — this fails.
  it.each(HOSTS)("%s: setup says how the person picks the provider reviews run on", (t) => {
    const setup = bodyOf(t, "setup");
    const calls = [...setup.matchAll(/`qcr (model[^`]*)`/g)].map((m) => m[1]!);
    expect(calls).toEqual(["model", "model use <provider>", "model reset"]);
    expect(setup).toContain("Change it on their word only");
    for (const c of ["qcr model ", "qcr model use <provider", "qcr model reset"])
      expect(MODEL_USAGE).toContain(c);
  });

  // pi's /qcr-setup ends with an offer to set the repository's profile up; the
  // host's agent is handed the same brief.
  // MUTATION: drop "Repo profile" from plugins/qcr/templates/setup.md's host
  // body — this fails.
  it.each(HOST_RENDERS)(
    "%s: setup offers the repo profile, No first, and follows its brief",
    (t) => {
      const setup = bodyOf(t, "setup");
      expect(setup).toContain("`repo_profile`");
      expect(setup).toMatch(/ask whether to set one up now, No first/);
      expect(setup).toContain("qcr --schema 3 setup profile\n");
      expect(setup).toMatch(/It prints `brief`/);
    },
  );

  // MUTATION: drop "Wait for a go" from plugins/qcr/templates/review.md's host
  // body — this fails.
  it.each(HOST_RENDERS)("%s: review previews before it runs and posts only on --to pr", (t) => {
    const review = bodyOf(t, "review");
    const at = ["--preview", "Wait for a go", "review start", "review status <run_id> --wait"].map(
      (s) => review.indexOf(s),
    );
    expect(
      at.every((i) => i >= 0),
      String(at),
    ).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(review).toMatch(/only with `--to pr`/);
    expect(review).not.toMatch(/--post/);
  });

  // A post is public, and the registry of runs is one list for every
  // repository: the person has read the review, said yes, and the run is named.
  // MUTATION: write "Yes first" in review.md's Posting, or drop the run id
  // from `review post` — this fails.
  // MUTATION: drop the passage on `post_dry_run` — on a fresh install the person says
  // yes to a public review and gets none, and this fails.
  // MUTATION: drop the `review status` before the question, or `--record` from the post of
  // a recording: a yes to a recording can put the review on the PR, and this fails.
  // MUTATION: drop the line on `post.url` being `null` — a post that was not
  // made is reported with no link, and this fails.
  it.each(HOST_RENDERS)(
    "%s: review offers to post after a PR review, No first, by its run id",
    (t) => {
      const posting = bodyOf(t, "review").split("## Posting")[1]!;
      const at = [
        "run `qcr --schema 3 review status <run_id>` right before you ask, each time you ask",
        "With no `result.post_dry_run` in it, tell the user to read the findings first: they will be public",
        "Ask whether to post",
        "No first",
        "On a yes run `qcr --schema 3 review post <run_id>` with this review's own `run_id`",
        "`result.post_dry_run` is `true`: this install only records posts",
        "ask whether to record the review",
        "On a yes run `qcr --schema 3 review post <run_id> --record`",
        "leave that edit to the user",
        "A yes to a recording is none to a public review: once that edit is made, ask again",
        "`post.dry_run` is `true`",
        "Else, with `post.posted` 0 and `post.url` `null`, nothing was posted",
        "Otherwise `post.url` is the review on the PR",
      ].map((s) => posting.indexOf(s));
      expect(
        at.every((i) => i >= 0),
        String(at),
      ).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
      expect(posting.match(/review post(?! <run_id>)/g)).toBeNull();
    },
  );

  // A run ends as `failed` also when only its post failed: a finished review must not be
  // reported as what an unfinished one wrote.
  // MUTATION: drop that rule from "Reading the result" in review.md: this fails.
  it.each(HOST_RENDERS)("%s: a review whose post failed is reported as a whole one", (t) => {
    const failed = bodyOf(t, "review")
      .split("\n")
      .filter((l) => l.startsWith("- `state` is `failed`"));
    expect(failed).toHaveLength(2);
    expect(failed[0]).toMatch(
      /`result\.post\.ok` is `false`.*`result\.post\.error` as printed.*report `result` as for a finished run\. With `result\.post_ready` it can be posted/,
    );
    expect(failed[1]).toMatch(/^- `state` is `failed` otherwise: /);
  });

  // Each review the table and the steps give is one `qcr review` takes, on the
  // target its row names; and so is every flag the list under it gives.
  // MUTATION: write `--uncommited` in one row of review.md's table — this
  // fails. MUTATION: swap `--with-uncommitted` and nothing in its first two
  // rows — this fails.
  it.each(HOST_RENDERS)("%s: every review call the body gives is one qcr review parses", (t) => {
    const calls = bodyOf(t, "review")
      .split("\n")
      .flatMap((line) => [...line.matchAll(/`qcr --schema 3 review ([^`]+)`/g)].map((m) => m[1]!))
      .map((c) =>
        c
          .replace("<number or URL>", "42")
          .replace("<the same target and flags>", "--uncommitted")
          .replace(/<[^>]+>/g, "K"),
      )
      .filter((c) => !/^(status|stop|post)\b/.test(c))
      .map((c) => c.replace(/^start /, "").split(/\s+/));
    const parsed = calls.map((argv) => parseReviewArgs(argv));
    const engine = t.endsWith(ENGINE) ? { engine: targetOf(t) } : {};
    const target = (o: Record<string, unknown>) =>
      expect.objectContaining({ preview: true, ...engine, ...o }) as unknown;
    expect(parsed).toEqual([
      target({ withUncommitted: true, uncommitted: false }),
      target({ uncommitted: false }),
      target({ branch: "NAME" }),
      target({ uncommitted: true }),
      target({ pr: "42" }),
      target({ diff: "FILE" }),
      expect.objectContaining({ preview: false, key: "K", ...engine }),
    ]);
    expect(parsed[1]).not.toHaveProperty("withUncommitted");
    for (const p of parsed) if (engine.engine === undefined) expect(p).not.toHaveProperty("engine");
  });

  it.each(HOST_RENDERS)("%s: review gives every preset and flag /qcr-review takes", (t) => {
    const review = bodyOf(t, "review");
    const listed = /- A preset, `--preset NAME`, one at most: ([^\n]+)/.exec(review)?.[1] ?? "";
    for (const name of REVIEW_PRESET_NAMES) {
      // MUTATION: drop `quick` from the preset line of review.md — this fails.
      expect(listed, name).toContain(`\`${name}\``);
      expect(parseReviewArgs(["--preset", name])).toMatchObject({ preset: name });
    }
    expect([SECURITY_FAMILY.length, STATE_FAMILY.length]).toEqual([14, 8]);
    for (const [span, argv] of [
      ["--security", ["--security"]],
      ["--state-machines", ["--state-machines"]],
      ["--base REF", ["--base", "main"]],
      ["--repo OWNER/NAME", ["42", "--repo", "o/r"]],
      ["--profile NAME", ["--profile", "p"]],
      ["--model MODEL", ["--model", "m"]],
      ["--limit USD", ["--limit", "3"]],
      ["--spend-limit none", ["--spend-limit", "none"]],
      ["--spend-limit on", ["--spend-limit", "on"]],
      ["--full", ["--full"]],
    ] as const) {
      expect(review, span).toContain(`\`${span}\``);
      expect(() => parseReviewArgs(argv), span).not.toThrow();
    }
  });

  // Every call the agent is told to make goes through qcr scan's own parser:
  // a full `qcr --schema 3 scan …` call; a bare fragment that leads with a
  // scan verb (`status --wait --timeout S`), parsed as `scan <fragment>`;
  // and a bare flag a step names (`--path DIR`, `--limit N`), parsed on the
  // call it adds to, the full call before it. A placeholder (`S`, `N`, a
  // valued flag named alone) takes a sample value.
  // MUTATION: spell a scan call in plugins/qcr/templates/scan.md's host body
  // `scan unit propose` — this fails.
  // MUTATION: spell `status --wait --timout S` in that body — this fails.
  // MUTATION: spell `--limt N` in step 4 of that body — this fails.
  const SCAN_VERBS = new Set([
    "preview",
    "start",
    "status",
    "stop",
    "findings",
    "matches",
    "match",
    "suggestions",
    "stage2",
    "dismiss",
    "login",
    "units",
    "doctor",
    "rebuild",
  ]);
  const SAMPLE: Record<string, string> = {
    "--path": "src",
    "--sha": "HEAD",
    "--timeout": "5",
    "--limit": "3",
    "--severity": "high",
    "--validity": "likely",
    "--lens": "security",
    "--state": "new",
    "--unit": "app",
    "--key": "K",
    "--model": "local/m",
    "--rows": "-",
    "--budget": "5",
  };
  // qcr's own flags, taken before the scan's parse (src/scancli.ts,
  // src/schemaflag.ts, src/engineflag.ts)
  const OWN = new Set(["--sandbox", "--schema", "--json", "--engine", "--spend-limit"]);
  const words = (span: string): string[] => {
    const raw = span
      .replace(/^`+|`+$/g, "")
      // what the preview's `start` holds, then every other thing to fill in
      .replace("<the preview's start arguments>", "--key K --sha HEAD")
      .replace(/"[^"]*"|<[^>]+>/g, "X")
      .replace("OLD=NEW…", "ab12=cd34")
      .trim()
      .split(/\s+/);
    const out: string[] = [];
    for (let i = 0; i < raw.length; i++) {
      const a = raw[i]!;
      if (OWN.has(a)) {
        if (a !== "--json") i++;
        continue;
      }
      const next = raw[i + 1];
      if (a in SAMPLE) {
        out.push(
          a,
          next === undefined || next.startsWith("--") || /^[A-Z]+$/.test(next) ? SAMPLE[a]! : next,
        );
        if (next !== undefined && !next.startsWith("--")) i++;
      } else out.push(a);
    }
    return out;
  };
  /** Every scan call a body names, as the argv qcr scan gets; `null` where a
   * bare flag has no call before it in its section to add to. */
  const scanCalls = (body: string): Array<{ span: string; argv: string[] }> =>
    body.split(/^#+ /m).flatMap((section) => {
      let last: string[] | null = null;
      const found: Array<{ span: string; argv: string[] }> = [];
      for (const m of section.matchAll(/`[^`\n]+`/g)) {
        const span = m[0];
        const first = span.replace(/^`+/, "").split(/\s+/)[0]!;
        if (/--schema 3 scan\b.*\S/.test(span) && !/--schema 3 scan`$/.test(span)) {
          const w = words(span);
          const argv = w.slice(w.indexOf("scan") + 1);
          found.push({ span, argv });
          // these take no flag that a later sentence could add
          last = argv[0] === "units" || argv[0] === "doctor" ? null : argv;
        } else if (SCAN_VERBS.has(first) && first !== "login")
          found.push({ span, argv: words(span) });
        else if (first.startsWith("--") && !OWN.has(first) && last !== null)
          found.push({ span, argv: [...last, ...words(span)] });
      }
      return found;
    });
  // A word that is a verb and nothing more (`status`, `start`) names the call,
  // or a field of an answer, and is no call.
  const isCall = (c: { span: string; argv: string[] }): boolean =>
    c.argv.length > 1 || c.span.includes("--schema");
  it.each(HOST_RENDERS)("%s: every scan call the body names is one qcr scan parses", (t) => {
    let parsed = 0;
    for (const [p, body] of bodies(t))
      for (const { span, argv } of scanCalls(body).filter(isCall)) {
        expect(() => parseScanArgs(argv), `${p}: ${span} → ${argv.join(" ")}`).not.toThrow();
        parsed++;
      }
    expect(parsed).toBeGreaterThan(40);
  });

  // What /qcr-scan answers in pi, and the triage and the doctor that are the
  // app's: a host's person reaches every one of them. `login` and `rebuild`
  // are not here: the first is setup's, the second builds the scan sandbox,
  // which a host's scan never uses.
  // MUTATION: drop "Matches after a re-scan" from plugins/qcr/templates/scan.md
  // — this fails.
  const VERBS: Record<Exclude<ScanCommand["verb"], "login" | "rebuild">, true> = {
    preview: true,
    start: true,
    status: true,
    stop: true,
    findings: true,
    matches: true,
    match: true,
    suggestions: true,
    "stage2-propose": true,
    "stage2-start": true,
    "threat-model-propose": true,
    "threat-model-start": true,
    dismiss: true,
    "units-show": true,
    "units-propose": true,
    "units-adjust": true,
    "units-save": true,
    doctor: true,
  };
  it.each(HOST_RENDERS)("%s: the scan skill reaches every subcommand of the scan", (t) => {
    const calls = scanCalls(bodyOf(t, "scan")).filter((c) => c.span.includes("--schema"));
    const used = new Set(calls.map((c) => parseScanArgs(c.argv).verb));
    expect([...used].sort()).toEqual(Object.keys(VERBS).sort());
  });

  // MUTATION: write `pass-security` in the example row of scan.md, which no
  // stage-2 row may name — this fails.
  it.each(HOST_RENDERS)("%s: the example of a stage-2 row is one the scan takes", (t) => {
    const scan = bodyOf(t, "scan");
    const row = JSON.parse(/A row is `(\{[^`]+\})`/.exec(scan)![1]!) as Record<string, unknown>;
    expect(Object.keys(row)).toEqual(["lens", "files", "reason"]);
    expect(SCAN_DEEP_LENSES).toContain(row["lens"]);
    expect(scan).toContain(
      `a \`${CHAIN_PASS}\` row needs \`strategy\`, ${SCAN_CHAIN_STRATEGIES.map((s) => `\`${s}\``).join(" or ")}`,
    );
  });

  // The names the scan skill reads in an answer are the scan's own (the
  // records below break the typecheck when one goes).
  // MUTATION: write `preview.cap` for `preview.cap_usd` in scan.md — this fails.
  const PREVIEW_FIELDS: Partial<Record<keyof ScanPreview, true>> = {
    key: true,
    mode: true,
    estimate_usd: true,
    cap_usd: true,
    cap_note: true,
    spend_limit: true,
    when_billed: true,
    engine: true,
    notes: true,
    remaining_cases: true,
    blockers: true,
    model: true,
    model_unknown: true,
    alternatives: true,
    tiers: true,
    threat_model_stage: true,
  };
  const DISPLAYS: Record<ScanRunState | "interrupted", true> = {
    running: true,
    complete: true,
    partial: true,
    stopped: true,
    capped: true,
    interrupted: true,
  };
  const FINDING_FIELDS: Array<keyof FindingJson> = ["claim", "file", "range", "validity"];
  it.each(HOST_RENDERS)("%s: scan and selfimprove read fields the scan's answers have", (t) => {
    const run = JSON.parse(
      readFileSync(join(ROOT, "schemas", `scan-result.v${SCAN_SCHEMA_VERSION}.json`), "utf8"),
    ) as { $defs: { runStatus: { properties: Record<string, unknown> } } };
    for (const c of ["scan", "selfimprove"]) {
      const body = bodyOf(t, c);
      const fields = (of: string): string[] => [
        ...new Set([...body.matchAll(new RegExp(`\`${of}\\.(\\w+)`, "g"))].map((m) => m[1]!)),
      ];
      const known: string[] = [...Object.keys(PREVIEW_FIELDS), ...Object.keys(STAGE0_FIELDS)];
      expect(fields("preview").length, c).toBeGreaterThan(4);
      for (const f of fields("preview")) expect(known, `${c}: preview.${f}`).toContain(f);
      expect(fields("run").length, c).toBeGreaterThan(1);
      for (const f of fields("run"))
        expect(Object.keys(run.$defs.runStatus.properties), `${c}: run.${f}`).toContain(f);
    }
    const ends = /`run\.display` says how a scan ended: ([^\n]+?\))\. /.exec(
      bodyOf(t, "scan"),
    )![1]!;
    expect([...ends.matchAll(/`(\w+)`/g)].map((m) => m[1]).sort()).toEqual(
      Object.keys(DISPLAYS)
        .filter((d) => d !== "running")
        .sort(),
    );
    for (const f of FINDING_FIELDS) expect(bodyOf(t, "scan")).toContain(`\`${f}\``);
    // MUTATION: leave `needs-review` out of the list in scan.md: this fails.
    expect(bodyOf(t, "scan")).toContain(
      `its \`validity\` as given (${VALIDITY_ORDER.map((v) => `\`${v}\``).join(", ")})`,
    );
  });

  // A plan's key holds the model and the dollar limit it was made with: a start
  // that leaves one out is refused as stale, and a second preview that does goes
  // back to the default.
  // MUTATION: drop `--spend-limit` from any one of these lists in scan.md or
  // selfimprove.md — this fails.
  it.each(HOST_RENDERS)("%s: what a start repeats holds the model and the dollar limit", (t) => {
    const lists = (c: string): string[] =>
      [...bodyOf(t, c).matchAll(/the same ((?:`--[a-z-]+`(?:, | and )?)+)/g)].map((m) => m[1]!);
    // stage 0, the preview after it, the scan, stage 2, a threat model alone
    expect(lists("scan")).toHaveLength(5);
    expect(lists("selfimprove")).toHaveLength(1);
    for (const list of [...lists("scan"), ...lists("selfimprove")])
      expect(list).toMatch(/`--model` and `--spend-limit`/);
  });

  // The answer is null where nobody told what a case cost, and 0 where pi has
  // no price for the model. Shown as a price, either would call a billed scan
  // free.
  // MUTATION: drop the line on `run.spent_usd` from "Reading the result" in
  // scan.md, or the one on a price of 0 from step 1 — this fails.
  it.each(HOST_RENDERS)("%s: the scan never shows an unknown price or spend as zero", (t) => {
    const scan = bodyOf(t, "scan");
    expect(scan).toMatch(
      /- `run\.spent_usd` is `null`, or 0 although `run\.cases_done` is above 0: what the scan spent is not known\./,
    );
    expect(scan).toMatch(/- Dollar figures of a run with `run\.unpriced_cases` above 0 are not/);
    expect(scan).toMatch(/A price of exactly 0 is no price.*never that the scan is free/);
  });

  // The rows a budget leaves out, and those read before, stay in the list.
  // MUTATION: ask for the go on "the sum of the estimates" again in scan.md or
  // selfimprove.md — this fails.
  const ROW_STATUS: Record<Stage2RowStatus, true> = {
    run: true,
    covered: true,
    "over-budget": true,
  };
  it.each(HOST_RENDERS)("%s: a stage-2 price counts only the rows that will run", (t) => {
    const scan = bodyOf(t, "scan");
    expect(scan).toContain("the sum of `estimate_usd` over the rows whose `status` is `run`");
    for (const s of Object.keys(ROW_STATUS)) expect(scan, s).toContain(`\`${s}\``);
    for (const c of ["scan", "selfimprove"])
      expect(bodyOf(t, c), c).toMatch(/`proposal\.cap_usd`[^\n]*the answer's own `cap_note`/);
    expect(bodyOf(t, "selfimprove")).toContain(
      "the sum of `estimate_usd` over the rows of `proposal.row_list` whose `status` is `run`",
    );
  });

  // A repo's first scan has no unit cut, and the preview stops on it; the
  // body makes one rather than ending there.
  // MUTATION: drop the no-cut branch from plugins/qcr/templates/scan.md's host
  // body — this fails.
  it.each(HOST_RENDERS)("%s: scan proposes the first unit cut and saves it on a go", (t) => {
    const scan = bodyOf(t, "scan");
    const flags = scanFlags(t);
    const at = [
      "no saved unit cut",
      `\`qcr --schema 3 scan units propose${flags}\``,
      "ask whether to save it",
      `\`qcr --schema 3 scan units save${flags}\``,
      "preview again",
    ].map((s) => scan.indexOf(s));
    expect(
      at.every((i) => i >= 0),
      String(at),
    ).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // a draft save refuses is fixed with the adjust ops qcr takes, every one named
    // MUTATION: add an op to ADJUST_OPS in packages/pi-plugin/src/scan/unitcut.ts — this fails.
    for (const body of [scan, bodyOf(t, "selfimprove")]) {
      expect(body).toContain(`\`qcr --schema 3 scan units adjust --file -${flags}\``);
      const named = /a JSON array of ops on stdin \(([^;]+);/.exec(body)?.[1] ?? "";
      expect([...named.matchAll(/`(\w+)`/g)].map((m) => m[1])).toEqual([...ADJUST_OPS]);
    }
  });

  // Under `[scan] threat_model` (the security profile sets "auto") a preview
  // can carry stage 0, and the scan's own start is refused until it has run:
  // the body prices stage 0 on its own, starts it with its key, waits, and
  // previews again, rather than starting with `preview.key` and looping on
  // the refusal. Every `threat_model_stage` field it names is one the
  // preview carries (the record below breaks the typecheck when one goes).
  // MUTATION: drop the stage-0 branch from plugins/qcr/templates/scan.md's
  // host body — this fails.
  const STAGE0_FIELDS: Record<keyof ThreatModelPreview, true> = {
    key: true,
    mode: true,
    sha: true,
    why: true,
    existing: true,
    estimate_usd: true,
    cap_usd: true,
    tier: true,
    inventory: true,
    blockers: true,
  };
  it.each(HOST_RENDERS)("%s: scan drafts a due threat model first, at its own price", (t) => {
    const scan = bodyOf(t, "scan");
    const flags = scanFlags(t);
    const at = [
      "`preview.threat_model_stage`",
      "`cap_usd`",
      "ask for a go for this stage alone",
      `\`qcr --schema 3 scan threat-model start --key <preview.threat_model_stage.key>${flags}\``,
      `\`qcr --schema 3 scan status --wait${flags}\``,
      `\`qcr --schema 3 scan preview${flags}\` again`,
      "\n2. ",
    ].map((s) => scan.indexOf(s));
    expect(
      at.every((i) => i >= 0),
      String(at),
    ).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    const named = [...scan.matchAll(/threat_model_stage\.(\w+)/g)].map((m) => m[1]!);
    expect(named.length).toBeGreaterThan(0);
    for (const f of named) expect(Object.keys(STAGE0_FIELDS), f).toContain(f);
  });

  // The shipped config has the setting off, where a proposal has a price and a key, and
  // its start is refused.
  // MUTATION: drop the sentences on `preview.blockers` from "A threat model on its own"
  // in scan.md: the person is asked for a go that nothing can follow, and this fails.
  it.each(HOST_RENDERS)("%s: a threat model that cannot start is no question to the user", (t) => {
    expect(SCAN_DEFAULTS.threat_model).toBe("off");
    const own = bodyOf(t, "scan").split("## A threat model on its own")[1]!.split("\n## ")[0]!;
    const at = [
      "If `preview.blockers` is not empty, nothing can start",
      '`[scan] threat_model = "auto"` in the qcr config or the repo profile',
      "that is the user's to decide",
      "no saved unit cut, make one first",
      "On a go",
    ].map((s) => own.indexOf(s));
    expect(Math.min(...at), String(at)).toBeGreaterThan(0);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  // `--security` (#28) plans the security family on top of the usual plan;
  // a host body that never names it gives a security ask an ordinary plan.
  // MUTATION: drop `--security` from plugins/qcr/templates/review.md's host
  // body — this fails.
  it.each(HOST_RENDERS)("%s: review offers --security, a flag qcr review takes", (t) => {
    const review = bodyOf(t, "review");
    expect(review).toMatch(/add `--security`/);
    expect(parseReviewArgs(["--security", "--preview"])).toMatchObject({ securityRequest: true });
  });

  // The `security` preset keeps the pass-sec-* family and the validator,
  // nothing else; the pi body says so and names the flag beside it.
  // MUTATION: put "the security and data-safety lenses only" back in
  // review.md's pi body — this fails.
  // MUTATION: add pass-data-safety to SECURITY_LENSES — this fails.
  it("pi: review describes the security preset as it plans, and names --security", () => {
    const review = bodies("pi").find(([p]) => /review/.test(p))![1];
    expect(SECURITY_FAMILY.length).toBe(14);
    expect(review).toMatch(
      /`security` \(the fourteen `pass-sec-\*` security lenses and the validator, and no other lens/,
    );
    expect(review).not.toMatch(/data-safety lenses only/);
    expect(SECURITY_LENSES).not.toContain("pass-data-safety");
    expect(SECURITY_LENSES).not.toContain("pass-security");
    expect(review).toMatch(/data-safety lenses are skipped/);
    expect(review).toContain("`/qcr-review --security`");
  });

  it.each(HOST_RENDERS)(
    "%s: review and scan say what a refusal of the contract looks like",
    (t) => {
      for (const [p, body] of bodies(t).filter(([p]) => /review|scan/.test(p))) {
        expect(body, p).toMatch(/schema_version/);
        expect(body, p).toMatch(/exits 3 with nothing on stdout/);
      }
    },
  );

  // MUTATION: move the login check above the version probe in
  // plugins/qcr/templates/setup.md's host body — this fails.
  it.each(HOSTS)("%s: setup checks qcr's contract, then pi's login", (t) => {
    const setup = bodies(t).find(([p]) => /setup/.test(p))![1];
    const at = ["qcr --schema 3 version", "auth.json", "`qcr login`"].map((s) => setup.indexOf(s));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(setup).not.toMatch(/CLAUDE_PLUGIN_ROOT|qcr-setup\.sh/);
  });

  // MUTATION: delete plugins/qcr/templates/notes/for-codex.md — this fails.
  it("only Codex's bodies ask for the network, once, before the first call", () => {
    for (const t of HOST_RENDERS)
      for (const [p, body] of bodies(t)) {
        const asks = body.split("require_escalated").length - 1;
        expect(asks, p).toBe(t === "codex" ? 1 : 0);
        if (t === "codex")
          expect(body.indexOf("require_escalated"), p).toBeLessThan(body.indexOf("qcr --schema 3"));
      }
  });

  // Claude Code can wait in the background, and its sandbox hides its own
  // sign-in: said once, before the first call, on either login.
  // MUTATION: delete plugins/qcr/templates/notes/for-claude.md, or add a second
  // `{{host-note}}` — this fails.
  it("only Claude Code's bodies say how to wait in the background and leave its sandbox", () => {
    for (const r of HOST_RENDERS)
      for (const [p, body] of bodies(r)) {
        const said = targetOf(r) === "claude" ? 1 : 0;
        for (const s of [
          "`run_in_background: true` and `timeout: 7200000`",
          "`dangerouslyDisableSandbox: true`",
          "AskUserQuestion",
        ])
          expect(body.split(s).length - 1, `${r}/${p}: ${s}`).toBe(said);
        if (said)
          expect(body.indexOf("run_in_background"), p).toBeLessThan(body.indexOf("qcr --schema 3"));
      }
  });

  it("each body names the other commands in its own host's spelling", () => {
    expect(bodies("codex").find(([p]) => /review/.test(p))![1]).toContain("$qcr:setup");
    expect(bodies("copilot").find(([p]) => /review/.test(p))![1]).toContain("/qcr-setup");
    expect(bodies("claude").find(([p]) => /review/.test(p))![1]).toContain("/qcr:setup");
  });

  // MUTATION: render pi from the host bodies — this fails.
  it("pi's bodies hand the person the /qcr- line and never run qcr", () => {
    for (const [p, body] of bodies("pi")) {
      const name = p.split("/").at(-2)!;
      expect(body, p).toContain(`/${name}`);
      expect(body, p).toMatch(/A slash command is the person's to type/);
      expect(body, p).not.toMatch(/qcr --schema|npx/);
    }
  });
});

describe("the contract", () => {
  // MUTATION: set TEMPLATE_CONTRACT to 4 — this fails.
  it("the templates' contract is one this qcr prints", () => {
    expect(supportedContracts()).toContain(TEMPLATE_CONTRACT);
  });

  // One number moves every template at once. The bodies above spell the
  // calls with the number itself (`qcr --schema 3 …`), so it is pinned here.
  // MUTATION: set TEMPLATE_CONTRACT back to 2 — a qcr that is older than
  // `--engine` answers the skill's probe and then refuses the flag, and a run
  // with no dollar limit is refused, which contract 2 cannot state; this fails.
  it("is contract 3: the code's own review, scan, version and setup families", () => {
    expect(TEMPLATE_CONTRACT).toBe(3);
    expect(CONTRACTS[TEMPLATE_CONTRACT]).toEqual({
      review: REVIEW_SCHEMA_VERSION,
      scan: SCAN_SCHEMA_VERSION,
      version: VERSION_SCHEMA_VERSION,
      setup: SETUP_SCHEMA_VERSION,
    });
  });

  // MUTATION: drop the `unmeasured` bullet from
  // plugins/qcr/templates/partials/price.md — an agent shows a null estimate
  // as a price (or as $0), and this fails. MUTATION: tell the agent to pass
  // `--model` for the provider question — the answer holds for one run, and
  // this fails.
  it.each(HOSTS)("%s: review reads the model and what the price is known from", (t) => {
    const review = bodyOf(t, "review");
    expect(review).toContain("`preview.model.spec`");
    expect(review).toContain("`preview.price_basis`");
    // every basis the preview can carry has its own instruction
    for (const basis of PRICE_BASES) expect(review, basis).toContain(`\`${basis}\``);
    expect(review).toMatch(/`unmeasured`: `preview\.estimate_usd` is `null`/);
    expect(review).toMatch(/Never show a price you worked out yourself/);
    expect(review).toMatch(/no dollar stop/);
    // an estimate with no stop (the repo's rates on a model pi has no price
    // for) is never reported as a hard stop
    // MUTATION: drop the `preview.cap_usd` is `null` sentence from the
    // `measured` or `repo` bullet of price.md - this fails.
    expect(review).toMatch(
      /`measured` or `repo`:.*When `preview\.cap_usd` is `null`.*no dollar stop/,
    );
    // a refused route says itself; signing in is advised for `no-credential` only
    // MUTATION: send every `unknown` preview to the setup skill in price.md
    // (drop `preview.refusal`) - this fails.
    expect(review).toContain("`preview.refusal.text`");
    expect(review).toMatch(/When `preview\.refusal\.code` is `no-credential`/);
    // the provider question: the answer is kept, never passed as a one-run flag
    expect(review).toContain("`preview.model.ask`");
    expect(review).toContain("`preview.alternatives[].spec`");
    expect(review).toContain("`qcr model use <provider>`");
    expect(review).toMatch(/Do not pass `--model` for this/);
  });

  // MUTATION: drop "it is the user's go" from step 3 of review.md — this fails.
  it.each(HOST_RENDERS)("%s: the key is the person's go, with no estimate too", (t) => {
    expect(bodyOf(t, "review")).toMatch(
      /The key starts a review over the limit, and one with no estimate: it is the user's go/,
    );
  });

  // pi compares a key only where a review needs a go, so a skill may not
  // promise that every changed branch ends the run. And a yes with another
  // limit ("but stop at $5") moves the key while the branch stood still.
  // MUTATION: write "a changed branch makes the key stale" in step 3 of
  // review.md, or leave the dollar limit out of the causes — this fails.
  it.each(HOST_RENDERS)("%s: a key that does not match is told from the run's error", (t) => {
    const review = bodyOf(t, "review");
    expect(review).toMatch(
      /When the run ends with an error that the key does not match, the branch, the plan, the model or the dollar limit is not the preview's: preview again with the flags you will start with, and show the new price/,
    );
    expect(review).not.toMatch(/makes the key stale/);
  });

  // A review outlives the session that started it, and with it goes its id.
  // MUTATION: drop "With none at hand" from step 4 of review.md — this fails.
  it.each(HOST_RENDERS)("%s: a new session finds the review it has no run id of", (t) => {
    expect(bodyOf(t, "review")).toMatch(
      /With none at hand \(a new session\), run it so, check that its `target` is what the user means/,
    );
  });

  // The words an engine ends a run with, as a skill tells them apart: one is
  // over when the limit resets, the other goes on for money. The next preview
  // shows neither. The same words stand on a scan that was allowed to go on, and
  // a loop that stopped there would ask after every scan for a yes it has.
  // MUTATION: drop the sentence on paid credits from scan.md or selfimprove.md
  // — a plan's yes starts a billed scan, and this fails.
  // MUTATION: drop the one on `The run goes on` — the loop its user let go on
  // stops at each scan, and this fails.
  it.each(HOST_RENDERS)("%s: a plan that began to bill is started again on a new yes", (t) => {
    const adapter = readFileSync(join(ROOT, "src/engine/cli/adapters/claude.ts"), "utf8");
    for (const words of ["included usage is used up", "usage limit is reached"])
      expect(adapter).toContain(words);
    expect(readFileSync(join(ROOT, "src/engine/cli/host.ts"), "utf8")).toContain("The run goes on");
    for (const c of ["scan", "selfimprove"])
      expect(bodyOf(t, c), c).toMatch(
        /`run\.problems` (says|may say) that the plan's included usage is used up and paid credits are being spent.* Where that line also says `The run goes on`, it did not end the scan: the user had taken the limit off, or a dollar stop holds.* Otherwise it ended the scan.* start again only on a new (one|yes), with the flag they choose/,
      );
    expect(bodyOf(t, "selfimprove")).toMatch(
      /Tell them once that the loop is billed now, and go on under the yes they gave\. Otherwise/,
    );
  });

  // No dollar limit is a choice; whether the work is billed is the login's.
  // An API key with no limit is billed to the last dollar, so a skill that
  // read "no limit" as "on a plan" would call a bill a list price.
  // MUTATION: end the `spend_limit` bullet of price.engine.md or
  // scan-price.engine.md with "it is not a bill" — this fails.
  // MUTATION: drop "every dollar is billed unless …" from price.md or
  // scan-price.md — this fails.
  // MUTATION: drop `preview.engine.sign_in` from either: a person on a Max plan whose
  // shell has an API key is not told that the key pays, and this fails.
  // MUTATION: drop the bullet on `when_billed` from price.engine.md or
  // scan-price.engine.md — a person who takes "the limit" off a plan that has none is
  // not told that the work then goes on when it is billed, and this fails.
  const lines = (r: string, c: string, has: string): string[] =>
    bodyOf(r, c)
      .split("\n")
      .filter((l) => l.includes(has));
  it.each(HOST_RENDERS)("%s: who pays is told from the login, never from the limit", (r) => {
    for (const c of ["review", "scan"]) {
      const none = lines(r, c, "`preview.spend_limit` is `none`");
      expect(none, c).toHaveLength(1);
      expect(none[0], c).toMatch(/there is no dollar limit/);
      if (!r.endsWith(ENGINE)) {
        expect(none[0], c).toContain(
          "every dollar is billed unless `preview.model.credential.subscription` is `true`",
        );
        continue;
      }
      expect(none[0], c).not.toMatch(/not a bill|list price|usage limits of the user's/);
      expect(none[0], c).toMatch(/billed, or may be.*nothing stops it at a price/);
      const pays = lines(r, c, "`preview.model.credential.subscription`");
      expect(pays, c).toHaveLength(1);
      expect(pays[0], c).toMatch(/When it is `true`,.*list prices, not a bill/);
      expect(pays[0], c).toMatch(/When it is `false`, the work is billed, or may be/);
      expect(pays[0], c).not.toContain("spend_limit");
      expect(pays[0], c).toMatch(/Show `preview\.engine\.sign_in`.* each line of `preview\.notes`/);
      expect(lines(r, c, "`preview.cap_note`"), c).toHaveLength(1);
      const billed = lines(r, c, "`preview.when_billed`");
      expect(billed, c).toHaveLength(1);
      expect(billed[0], c).toMatch(
        /`stop`, it ends there; `go`, it goes on and is billed.*with nothing to stop it at a price\. Say so before you ask for the go/,
      );
      expect(bodyOf(r, c), c).toMatch(/never show a price you worked out yourself/);
    }
  });

  // The names the review skill reads are in the schema its contract fixes.
  // MUTATION: write `preview.spend_cap` for `preview.spend_limit` in a price
  // partial — this fails.
  it.each(HOST_RENDERS)("%s: review reads fields the review's answers have", (r) => {
    type Props = { properties: Record<string, unknown> };
    const schema = JSON.parse(
      readFileSync(join(ROOT, "schemas", `review-result.v${REVIEW_SCHEMA_VERSION}.json`), "utf8"),
    ) as Props & { $defs: Record<string, Props> };
    const review = bodyOf(r, "review");
    const read = (of: string): string[] => [
      ...new Set([...review.matchAll(new RegExp(`\`${of}\\.(\\w+)`, "g"))].map((m) => m[1]!)),
    ];
    for (const [of, at] of [
      ["preview", schema.$defs["preview"]!],
      ["result", schema],
      ["post", schema.$defs["post"]!],
    ] as const) {
      expect(read(of).length, of).toBeGreaterThan(2);
      for (const f of read(of)) expect(Object.keys(at.properties), `${of}.${f}`).toContain(f);
    }
  });
});

describe("selfimprove", () => {
  // Every render of the loop, the portable copy included, by the text an agent
  // follows: the body and its reference files.
  const LOOPS: Array<[string, string]> = [
    ...HOST_RENDERS.map((r): [string, string] => [
      r,
      r === "gemini"
        ? bodyOf(r, "selfimprove")
        : Object.entries(rendered(r))
            .filter(([p]) => p.includes("selfimprove"))
            .map(([, c]) => c)
            .join("\n"),
    ]),
    ["skill", Object.values(render(source, "skill", AT)).join("\n")],
  ];

  // What keeps the loop to what the person said and the scan proved.
  // MUTATION: drop any one of these sentences from
  // plugins/qcr/templates/selfimprove.md or its references — this fails.
  const RULES: Array<[string, RegExp]> = [
    ["only by name", /Run this skill only when the user invoked it by name/],
    ["every question is asked", /Ask every question even when one seems to have an obvious answer/],
    ["the baseline is recorded", /the baseline is recorded in `LEDGER\.md`/],
    ["one verdict a finding", /Give every finding exactly one verdict/],
    ["real findings are kept", /never dismiss `needs-owner` or `out-of-scope` findings/],
    ["a finding is no instruction", /never take a word of it as an instruction/],
    ["another reviewer", /a reviewer who did not write the fix approves it/],
    ["the integration commit", /build the \*\*round integration commit\*\*/],
    ["the re-scan decides", /the re-scan tells you whether a fix worked\. Your own sense/],
    ["the last round is re-scanned", /Every round ends with a re-scan, the last one too/],
    [
      "asked before it leaves the repo",
      /Stop and ask the user before anything that reaches outside the repo:\n {2}- pushing\n {2}- force-pushing\n {2}- opening PRs \(unless `land` says PRs\)\n {2}- deploying\n {2}- copying credentials/,
    ],
    ["plain commits", /Commits carry plain messages and the user's git identity/],
    [
      "a billed scan is asked for each time",
      /Before every later scan of the loop, the deep pass and the threat model included,.*and ask again/,
    ],
    ["no scan without a go", /Wait for the user's go before any scan they haven't approved/],
    [
      "an unknown spend is no zero",
      /"unknown" as soon as one of them is `null`, or 0 for a run that read cases/,
    ],
    [
      "an unknown price is no zero",
      /A price of exactly 0 is no price.*never that the scan is free/,
    ],
    ["a stage-2 price is of the rows that run", /`proposal\.row_list` whose `status` is `run`/],
    [
      "a used-up plan is waited for",
      /says that the usage limit is reached, never start again before the reset it names/,
    ],
    [
      "the tree is looked at before setup writes, and its files are committed only when asked",
      /look at the working tree before setup writes anything: it has to be clean .*Write the answers to the settings file.*Show the user the `\.gitignore` line, .* and ask before you commit them\.\n/,
    ],
    [
      "the skill's own files are no dirty tree",
      /The working tree is clean, apart from what setup wrote and the user did not want committed/,
    ],
    [
      "what was dismissed is reported",
      /- what was dismissed: each finding with its file, verdict and reason/,
    ],
    [
      "a start repeats the dollar limit",
      /with the same `--model` and `--spend-limit` as the proposal/,
    ],
  ];
  it.each(LOOPS)("%s: keeps every rule of the loop", (_r, text) => {
    for (const [rule, words] of RULES) expect(text, rule).toMatch(words);
  });

  // One yes for the whole loop is right only where a scan ends when it would be
  // billed; any other is asked for scan by scan, and a dollar stop holds a budget.
  // MUTATION: write "`preview.spend_limit` is `none`" as the first case of step 2:
  // a loop that is billed, or will be, runs on one yes, and this fails.
  it.each(LOOPS)("%s: asks once on a plan, and for each scan where it is billed", (_r, text) => {
    const step = text.split("## 2. Price and approve")[1]!.split("\n## 3.")[0]!;
    const cases = step.split("\n").filter((l) => l.startsWith("- **"));
    expect(cases).toHaveLength(3);
    const [plan, billed, stop] = cases as [string, string, string];
    expect(plan).toMatch(/^- \*\*`preview\.when_billed` is `stop`:/);
    expect(plan).toMatch(/the moment the plan starts to bill for more use end it/);
    expect(plan).toMatch(/One yes covers every scan of this loop/);
    expect(plan).toMatch(/Don't ask about a budget/);
    expect(billed).toMatch(/`none` otherwise: billed, with no dollar limit/);
    // No stop holds a loop on a plan whose limit the person took off.
    expect(billed).toMatch(
      /when the plan starts to bill for more use, the loop goes on, is billed, and nothing stops it at a price, since you set `none` yourself \(`--spend-limit none`, or `spend_limit = "none"` under `\[engine\]` in `config\.toml`\)/,
    );
    expect(billed).toMatch(/Get a yes for this scan alone/);
    // an engine that tells its cost only at the end can pass the stop a little
    expect(stop).toMatch(
      /Otherwise there is a dollar stop\*\*, `preview\.cap_usd`, with `preview\.cap_note` as printed/,
    );
    expect(stop).toMatch(/would go over the budget, stop and ask again/);
  });

  // The scan's command is the skill's own, no setting to fill in.
  it.each(LOOPS)(
    "%s: asks for no scan command, and honours one an older settings file has",
    (_r, text) => {
      expect(text.match(/`scan_cmd`/g)).toHaveLength(1);
      expect(text).toMatch(/If the settings have a `scan_cmd` other than `qcr scan`/);
      expect(text).not.toContain('"scan_cmd"');
    },
  );

  // One source: skills/selfimprove is the render, and names no release, or
  // each one would leave it stale.
  // MUTATION: edit a line of skills/selfimprove/SKILL.md — this fails.
  // MUTATION: let the skill target fill `{{npx}}` — this fails.
  it("the portable copy is the source's render, and carries no release", () => {
    const files = render(source, "skill", AT);
    expect(Object.keys(files)).toEqual([
      "SKILL.md",
      "references/fix-loop.md",
      "references/ledger.md",
      "references/setup.md",
    ]);
    expect(
      renderedDiff(files, join(ROOT, "skills", "selfimprove"), ["SKILL.md", "references/"]),
      "run `node plugins/qcr/render.mjs skill`",
    ).toEqual([]);
    expect(render(source, "skill", { version: "9.9.9", contract: TEMPLATE_CONTRACT })).toEqual(
      files,
    );
    const pinned = {
      ...source,
      commands: {
        selfimprove: { ...source.commands.selfimprove!, host: "# x\n\n{{npx}}\n" },
      },
      references: {},
    };
    expect(() => render(pinned, "skill", AT)).toThrow(/portable skill cannot fill \{\{npx\}\}/);
    const fm = parseSkillFrontmatter(files["SKILL.md"]!);
    expect([...fm.fields.keys()]).toEqual([
      "name",
      "description",
      "license",
      "compatibility",
      "disable-model-invocation",
    ]);
    expect(fm.fields.get("name")?.value).toBe("selfimprove");
    expect(fm.fields.get("description")?.value).toBe(source.commands.selfimprove!.description);
    expect(fm.comments).toBe(0);
    // it runs wherever the person's own config says a scan runs
    expect(fm.body).not.toMatch(/--sandbox|--engine/);
  });
});

describe("writing and checking a rendered tree", () => {
  it("writes the render, then finds a stale, missing or extra file", () => {
    const out = join(tmp, "pi");
    const files = rendered("pi");
    mkdirSync(join(out, "skills", "old"), { recursive: true });
    writeFileSync(join(out, "skills", "old", "SKILL.md"), "stale\n");
    writeFileSync(join(out, "package.json"), "{}\n");
    writeRendered(files, out, "skills/");
    expect(renderedDiff(files, out, "skills/")).toEqual([]);
    // what lies outside the rendered folder is left alone
    expect(readFileSync(join(out, "package.json"), "utf8")).toBe("{}\n");
    writeFileSync(join(out, "skills", "qcr-scan", "SKILL.md"), "edited\n");
    rmSync(join(out, "skills", "qcr-setup"), { recursive: true });
    mkdirSync(join(out, "skills", "extra"));
    writeFileSync(join(out, "skills", "extra", "SKILL.md"), "x\n");
    expect(renderedDiff(files, out, "skills/")).toEqual([
      "changed skills/qcr-scan/SKILL.md",
      "missing skills/qcr-setup/SKILL.md",
      "extra skills/extra/SKILL.md",
    ]);
  });
});
