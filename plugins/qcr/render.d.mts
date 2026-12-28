// The types of render.mjs, the one renderer of the skill source, for the
// TypeScript that imports it (the App's installer, the tests).

export type Command = "review" | "scan" | "setup" | "selfimprove";
export type Host =
  "claude" | "codex" | "copilot" | "cursor" | "opencode" | "gemini" | "antigravity";
/** What a render is for: a host, pi, or the portable copy of selfimprove. */
export type Target = Host | "pi" | "skill";

/** One command's template: the shared description and its bodies. */
export interface Template {
  description: string;
  /** Absent: the Plugin does not carry the command. */
  pi?: string;
  host: string;
  /** Only the person starts it, by its name; never the agent. */
  explicit?: boolean;
  /** What may follow the command's name, as a host shows it while it is
   * typed. */
  argumentHint?: string;
}

/** The skill source: the plugin's description, each command's template and
 * reference files (by name, without `.md`), the partials a body includes and
 * each host's note. */
export interface Source {
  description: string;
  commands: Partial<Record<Command, Template>>;
  references: Partial<Record<Command, Record<string, string>>>;
  partials: Record<string, string>;
  notes: Partial<Record<Host, string>>;
}

export interface RenderAt {
  /** The package version: every manifest's, and the pinned `npx` line's. */
  version: string;
  /** The host-plugin contract, the N of `qcr --schema N`. */
  contract: number;
  /** The host runs the reviews itself (`--engine <host>`). Only for a host in
   * `ENGINE_HOSTS`; absent, they run on pi's login. */
  engine?: boolean;
}

/** A rendered tree: relative path to file contents, sorted by path. */
export type Rendered = Record<string, string>;

export const PLUGIN_NAME: "qcr";
export const MARKETPLACE_NAME: string;
export const APP_PACKAGE: string;
export const TEMPLATE_CONTRACT: number;
export const COMMANDS: readonly Command[];
export const HOSTS: readonly Host[];
/** Each host as a person reads its name. */
export const HOST_NAMES: Readonly<Record<Host, string>>;
/** The hosts that can run the reviews themselves. */
export const ENGINE_HOSTS: readonly Host[];
/** Every host, and pi: what an install or a pack renders. */
export const TARGETS: readonly (Host | "pi")[];
export const NAMES: Readonly<
  Record<string, Readonly<Record<string, Readonly<{ name: string; invoke: string }>>>>
>;

export function commandName(target: string, command: string): string;
export function invokeSpelling(target: string, command: string): string;
export function parseTemplate(text: string, label?: string): Template;
export function loadSource(dir?: string): Source;
export function render(source: Source, target: string, at: RenderAt): Rendered;
export function renderedDiff(
  files: Rendered,
  dir: string,
  within?: string | readonly string[],
): string[];
export function writeRendered(
  files: Rendered,
  dir: string,
  within?: string | readonly string[],
): void;
export function packageVersion(): string;
/** The command line of `node plugins/qcr/render.mjs`, read; throws the usage
 * line for one it does not know. */
export function parseRenderArgs(args: readonly string[]): {
  target: Target;
  engine: boolean;
  check: boolean;
  /** `--out DIR` as given. Absent only for the two renders kept in this
   * repository, which have a place of their own. */
  out?: string;
};
