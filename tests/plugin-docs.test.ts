// The host plugins' install docs against the renderer's names table
// (plugins/qcr/render.mjs `NAMES`): docs/plugin.md's install table and the
// README's install lines name every host the installer takes, each with what
// that host's person types, spelled as the render spells it. Both list the
// update and uninstall verbs, and the page carries the move from the
// Docker-based Claude Code plugin.
//
// And docs/add-a-cli.md, the guide to adding a host's command as an engine,
// against what it describes: every part of the adapter contract
// (src/engine/cli/contract.ts) and every path in the tree it sends a reader to.
//
// And all of them against the changelog: what no release has yet is called a thing of
// the next one.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  COMMANDS as RENDERED,
  ENGINE_HOSTS,
  HOSTS,
  HOST_NAMES,
  NAMES,
  TARGETS,
  loadSource,
} from "../plugins/qcr/render.mjs";
import { ENGINE_DEFAULTS } from "@quickchatai/pi-quickreview/src/reviewconfig.js";
import type { CliAdapter } from "../src/engine/cli/contract.js";

const ROOT = resolve(import.meta.dirname, "..");
const read = (p: string): string => readFileSync(join(ROOT, p), "utf8");
const PAGE = read("docs/plugin.md");
const README = read("README.md");

/** The commands a host plugin carries, in the order the installer names them:
 * those with a template. */
const COMMANDS = RENDERED.filter((c) => loadSource().commands[c] !== undefined);
const invokes = (host: string): string[] => COMMANDS.map((c) => NAMES[host]![c]!.invoke);
/** Every invoke-shaped spelling in `text`, in order. */
const spelled = (text: string): string[] => text.match(/[/$]qcr[:-][a-z]+/g) ?? [];
/** The Docker-era plugin's uninstall, by its whole id, on its own line. */
const OLD_UNINSTALL = "claude plugin uninstall qcr@quickreview\n";
const installOf = (host: string): RegExp => new RegExp(`plugin install --to ${host}(?![\\w-])`);

/** The line that installs `host`'s plugin with its reviews on the host itself. */
const engineInstall = (host: string): string => `plugin install --to ${host} --engine ${host}`;
/** What the releases have, by the changelog: all of it but the section with no number.
 * People read these pages on main and install from npm, so what is not in here yet is
 * called a thing of the next release there. */
const CHANGELOG = read("CHANGELOG.md");
const RELEASED = CHANGELOG.replace(/^## Unreleased\n[\s\S]*?(?=^## )/m, "");
const COMING_ENGINES = ENGINE_HOSTS.filter((h) => !RELEASED.includes(engineInstall(h)));
const COMING = ["selfimprove"].filter((c) => !RELEASED.includes(NAMES["claude"]![c]!.invoke));
const NEXT_RELEASE = /next\s+release/i;

describe("docs/plugin.md", () => {
  const rows = PAGE.split("\n").filter((l) => l.startsWith("|"));

  // MUTATION: write `/qcr-review` in the Gemini CLI row of docs/plugin.md's
  // install table, or drop the opencode row — this fails.
  it.each(HOSTS)("%s: one install row, with the invoke spellings of NAMES", (host) => {
    const mine = rows.filter((l) => installOf(host).test(l));
    expect(mine, host).toHaveLength(1);
    expect(spelled(mine[0]!), host).toEqual(invokes(host));
  });

  it("names no invoke spelling the renderer does not render", () => {
    const known = new Set(
      TARGETS.flatMap((t) => Object.values(NAMES[t]!).map((n: { invoke: string }) => n.invoke)),
    );
    expect(spelled(PAGE).filter((s) => !known.has(s))).toEqual([]);
  });

  it("gives the npx install, --to all, update and uninstall", () => {
    expect(PAGE).toContain("npx @quickchatai/quickreview plugin install --to claude");
    expect(PAGE).toContain("qcr plugin install --to all");
    expect(PAGE).toContain("qcr plugin update");
    expect(PAGE).toContain("qcr plugin uninstall --from <host>");
    expect(PAGE).toContain("qcr plugin uninstall --from all");
  });

  // Both plugins are named `qcr`, so a bare `claude plugin uninstall qcr`
  // may pick the new one: the step names the old plugin's whole id.
  // MUTATION: write `claude plugin uninstall qcr` in docs/plugin.md's
  // migration block — this fails.
  it("tells a user of the Docker-based plugin to uninstall it by its id, then run the installer", () => {
    const old = PAGE.indexOf(OLD_UNINSTALL);
    const fresh = PAGE.indexOf("npx @quickchatai/quickreview plugin install --to claude", old);
    expect(old).toBeGreaterThanOrEqual(0);
    expect(fresh).toBeGreaterThan(old);
  });
});

describe("the hosts that run reviews themselves", () => {
  // MUTATION: add "codex" to ENGINE_HOSTS in plugins/qcr/render.mjs, or drop
  // the `--engine claude` install line from docs/plugin.md — this fails.
  it.each(ENGINE_HOSTS)("%s: the page and the README say how to install it so", (host) => {
    const line = `npx @quickchatai/quickreview ${engineInstall(host)}`;
    expect(PAGE).toContain(line);
    expect(PAGE).toContain(`## Reviews on ${HOST_NAMES[host]} itself`);
    expect(README).toContain(line);
  });

  // A person on a flat plan who has one of them set gets the dollar stops, and the page
  // is where they find out why.
  // MUTATION: drop `ANTHROPIC_PROFILE` from the page, or add a name to ROUTED_BY in
  // src/engine/cli/adapters/claude.ts — this fails.
  it("claude: the page names every variable that makes a login count as a gateway's", () => {
    const list = /const ROUTED_BY = \[([^\]]*)\]/.exec(read("src/engine/cli/adapters/claude.ts"));
    const variables = [...(list?.[1] ?? "").matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]!);
    expect(variables).toContain("ANTHROPIC_BASE_URL");
    const cost = /### What it may cost\n[\s\S]*?(?=\n### )/.exec(PAGE)?.[0];
    for (const name of variables) expect(cost).toContain(`\`${name}\``);
  });

  // It is the person's own account that a review runs on.
  // MUTATION: take the link to the vendor's terms out of "Your login" — this fails.
  it("claude: the page links the terms the record was decided on", () => {
    const terms = /https:\/\/\S+legal\S*?(?=[>)])/;
    const decided = terms.exec(read("docs/adr/0003-cli-engines.md"))?.[0];
    expect(decided).toBeDefined();
    expect(/### Your login\n[\s\S]*?(?=\n### )/.exec(PAGE)?.[0]).toContain(decided);
  });
});

describe("what is on main and not on npm yet", () => {
  // The release that ships an engine fails these until its commit takes the words off
  // the pages and gives docs/agent-setup.md the steps for it. Then they pass again, and
  // the next engine is held to the same.

  // MUTATION: take the install line out of the changelog's entry on `--engine claude`
  // — this fails, and so nothing below can pass for want of it.
  it.each(ENGINE_HOSTS)("%s: the changelog's entry on its engine has the install line", (host) => {
    expect(CHANGELOG).toContain(engineInstall(host));
  });

  // The words stand elsewhere on the README too, and it is this line that people copy.
  // MUTATION: take "From the next release" off the README's Quickstart alone — this fails.
  it.each(ENGINE_HOSTS)(
    "%s: right above its install line the README says that it comes with the next release, for as long as that is so",
    (host) => {
      const parts = README.split(/\n{2,}/);
      const at = parts.findIndex((p) => p.startsWith("```sh\n") && p.includes(engineInstall(host)));
      expect(at).toBeGreaterThan(0);
      expect(NEXT_RELEASE.test(parts[at - 1]!)).toBe(COMING_ENGINES.includes(host));
    },
  );

  // MUTATION: take the note at the top of docs/plugin.md off, or put the changelog's
  // entry on `--engine` under a number — this fails.
  it.each(["README.md", "docs/plugin.md", "docs/llm-setup.md"])(
    "%s speaks of the next release exactly while an engine waits for it",
    (page) => {
      expect(NEXT_RELEASE.test(read(page))).toBe(COMING_ENGINES.length > 0);
    },
  );

  // The folder is copied from main, and its first check asks for a contract that the
  // `qcr` on npm does not know.
  // MUTATION: take "From the next release" off skills/selfimprove/README.md — this fails.
  it("the page of the selfimprove folder speaks of the next release exactly while the command waits for it", () => {
    const waits = COMING.includes("selfimprove");
    expect(NEXT_RELEASE.test(read("skills/selfimprove/README.md"))).toBe(waits);
  });
});

describe("README.md", () => {
  // The line for the release on npm. The one with `--engine` is held above.
  const lines = README.split("\n").filter((l) => !l.includes(" --engine "));

  // MUTATION: drop the Antigravity line from the README's install block, or
  // write `/qcr:review` on its Codex line — this fails.
  it.each(HOSTS)("%s: one install line, with the invoke spellings of NAMES", (host) => {
    const mine = lines.filter((l) => installOf(host).test(l));
    expect(mine, host).toHaveLength(1);
    const coming = COMING.map((c) => NAMES[host]![c]!.invoke);
    expect([...spelled(mine[0]!), ...coming], host).toEqual(invokes(host));
    for (const c of COMING) expect(README).toContain(`\`${c}\``);
  });

  it("gives --to all, update and uninstall, and links the install page", () => {
    expect(README).toMatch(/plugin install --to all\b/);
    expect(README).toMatch(/plugin update\b/);
    expect(README).toMatch(/plugin uninstall --from\b/);
    expect(README).toContain("[docs/plugin.md](docs/plugin.md)");
  });
});

describe("docs/add-a-cli.md, the guide to adding an engine", () => {
  const GUIDE = read("docs/add-a-cli.md");
  const CONTRACT = "src/engine/cli/contract.ts";
  /** The names in backticks, as a reader of the page sees them. */
  const named = new Set([...GUIDE.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!));
  /** What the page names on its own or as the head of a longer spelling:
   * `start(turn)`, `lacks.model`, `server.callTimeoutMs`. */
  const names = (word: string): boolean =>
    [...named].some((n) => n === word || n.split(/[^\w-]+/).includes(word));

  /** The members of every interface of the contract, by interface, and the text
   * literals of its unions: the capabilities and the events' types. */
  function contractParts(text: string): { members: string[]; literals: string[] } {
    const file = ts.createSourceFile("contract.ts", text, ts.ScriptTarget.Latest, true);
    const members = new Set<string>();
    const literals = new Set<string>();
    const visit = (n: ts.Node): void => {
      if ((ts.isPropertySignature(n) || ts.isMethodSignature(n)) && ts.isIdentifier(n.name))
        members.add(n.name.text);
      if (ts.isLiteralTypeNode(n) && ts.isStringLiteral(n.literal)) literals.add(n.literal.text);
      ts.forEachChild(n, visit);
    };
    visit(file);
    return { members: [...members], literals: [...literals] };
  }

  // A member that is not on the page is one an engineer finds out about from a failing
  // test, or never.
  // MUTATION: add `readonly steering: boolean;` to CliAdapter in
  // src/engine/cli/contract.ts, or drop the `callIdKey` row from the page — this fails.
  it("explains every member of the contract, every gap and every event", () => {
    const { members, literals } = contractParts(read(CONTRACT));
    for (const known of ["passEnv", "credentialPaths", "leftTools", "capUsd", "totals"])
      expect(members).toContain(known);
    for (const known of ["system-prompt", "forget", "session", "end", "billed"])
      expect(literals).toContain(known);
    // `type` is what an event is told by, which the page writes as the event's name.
    const missing = [...members.filter((m) => m !== "type"), ...literals].filter((w) => !names(w));
    expect(missing).toEqual([]);
  });

  // MUTATION: write `tests/helpers/fake-cli/plain.js` on the page — this fails.
  it("sends a reader only to files that are there", () => {
    const paths = [...named]
      .filter((n) => /^(?:src|tests|plugins|packages|docs)\/[\w./<>-]+$/.test(n))
      // A file the reader is to write: the folder it goes in is there.
      .map((n) => (n.includes("<id>") ? n.slice(0, n.indexOf("<id>")).replace(/[^/]*$/, "") : n));
    expect(paths.length).toBeGreaterThan(10);
    expect(paths.filter((p) => !existsSync(join(ROOT, p)))).toEqual([]);
  });
});

describe("docs/add-a-cli.md, its worked example", () => {
  // The page says that null means "you do not know", and an example is what gets copied.
  // Answered as `other`, the person reads the stderr with no word on which program failed.
  // MUTATION: let the example's `failure` return what `failureOf` makes of any stderr
  // — this fails.
  it("answers null for a failure it does not know", async () => {
    const example = /^```ts\n(import \{ isAbsolute[\s\S]*?)^```/m.exec(
      read("docs/add-a-cli.md"),
    )?.[1];
    const { outputText } = ts.transpileModule(example ?? "", {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    const url = `data:text/javascript,${encodeURIComponent(outputText)}`;
    const { codex } = (await import(/* @vite-ignore */ url)) as { codex: CliAdapter };
    const failure = (stderr: string) => codex.failure({ code: 1, signal: null, stderr });
    expect(failure("Error: Not logged in")?.kind).toBe("auth");
    expect(failure("it broke")).toBeNull();
    expect(failure("")).toBeNull();
  });
});

describe("docs/architecture/data-model.md", () => {
  // MUTATION: drop `spend_limit` from the page's paragraph, or add a key to
  // ENGINE_DEFAULTS in packages/pi-plugin/src/reviewconfig.ts — this fails.
  it("names every key of [engine]", () => {
    const page = read("docs/architecture/data-model.md");
    const keys = Object.keys(ENGINE_DEFAULTS);
    expect(keys).toContain("spend_limit");
    expect(
      keys.filter((k) => !page.includes(`\`${k}\``) && !page.includes(`[engine] ${k}\``)),
    ).toEqual([]);
  });
});

describe("the changelog", () => {
  // MUTATION: move the migration lines under `## 1.3.2` in CHANGELOG.md — this fails.
  // 1.3.2 is the last release that shipped the Docker-based plugin, so the
  // migration sits in a section above it: Unreleased, or the release that
  // dropped it.
  it("carries the migration from the Docker-based plugin above the last release that shipped it", () => {
    const newer = /^# [^\n]*\n([\s\S]*?)(?=^## 1\.3\.2\n)/m.exec(CHANGELOG)?.[1] ?? "";
    const old = newer.indexOf(OLD_UNINSTALL);
    expect(old).toBeGreaterThanOrEqual(0);
    expect(
      newer.indexOf("npx @quickchatai/quickreview plugin install --to claude", old),
    ).toBeGreaterThan(old);
  });
});
