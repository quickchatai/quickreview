// Webhook ingress — the onboarding step where the operator chooses how
// GitHub's webhooks reach their daemon. Four shapes, offered with their real
// trade-offs; the step then writes the configuration each one needs and
// verifies the RUNNING shape rather than trusting what it recorded.
//
// The shapes, and why none of them is a trap:
//
//   quick   cloudflared quick tunnel (the default). No account, no signup, no
//           SLA — and the hostname ROTATES on every restart. Safe because two
//           mechanisms cover it: the sidecar publishes each new hostname to
//           the shared hostname file and the daemon re-points the App's own
//           webhook URL (`[ingress] shape = "tunnel-file"`, src/webhookheal.ts),
//           and the reconcile poll is the correctness backbone regardless — a
//           webhook that never arrives costs latency, never a missed PR.
//   ngrok   Stable hostname with a reserved domain, at the price of an account
//           and free-tier caps. Same hostname-file contract, same self-heal.
//   named   The operator's own Cloudflare tunnel token and domain — a
//           permanent hostname (the VM route's default). No rotation, so no
//           self-heal: `[ingress] shape = "none"` and `[server] hostname`
//           carries the name.
//   polling No tunnel at all — THE DEFAULT on every route, and the only
//           shape the own-account route (`[github] auth = "user"`) allows.
//           `[ingress] shape = "polling"`. The reconcile poll becomes the ONLY
//           trigger path, at `[daemon] poll_interval_s`. What degrades is
//           stated plainly in the step's own output (author-reply routing and
//           the [feedback] loop are webhook-only), and the tunnel is offered
//           as a later upgrade — re-running this step is the upgrade.
//
// Called with no choice and none recorded, the step applies the default
// (polling) and says so in one plain line, with the other shapes listed as
// the later upgrade: a stated default is not a guess, and nothing about it is
// irreversible.
//
// The step is deliberately self-contained: it owns the `[ingress]` section of
// config.toml, the project `.env`'s COMPOSE_PROFILES line, `[server] hostname`
// (written for the named/ngrok shapes) and the `QCR_NGROK_DOMAIN` env entry.
import type { StreamRunner } from "./compose.js";
import { splitTail, tomlValueAt } from "../toml.js";
import { parse as parseToml } from "smol-toml";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { INGRESS_DEFAULTS, pollIntervalS } from "../../config.js";
import { locateSecrets } from "../../install.js";
import { DEFAULT_WEBHOOK_PATH } from "../../webhookpath.js";
import {
  CHOICE_KEYS,
  INGRESS_CHOICES,
  ingressChoiceOf,
  userAuthRecorded,
  type IngressChoice,
  trimmedString,
} from "../choices.js";
import { topologyOf } from "./topology.js";
import {
  readTextOrNull,
  sandboxRoot,
  writeAtomic,
  type CheckResult,
  type OnboardAdapters,
  type OnboardingStep,
  type StepContext,
  type StepReport,
} from "../engine.js";

export const INGRESS_STEP_ID = "ingress";
/** Where the container roots its state: <root>/state under the release
 * image's app root (/opt/qcr), its one writable directory. */
export const CONTAINER_STATE_DIR = "/opt/qcr/state";
/** Where the daemon container reads the tunnel's hostname file. */
export const CONTAINER_HOSTNAME_FILE = `${CONTAINER_STATE_DIR}/ingress/hostname`;
/** Recorded choice keys later steps (and verify) read. */
/** The daemon's webhook route — the same default `src/webhook.ts` serves and
 * `src/webhookheal.ts` re-points the App to. */
export const WEBHOOK_PATH = DEFAULT_WEBHOOK_PATH;
export const INGRESS_CHOICE_KEY = CHOICE_KEYS.ingress;
export const INGRESS_HOSTNAME_KEY = CHOICE_KEYS.ingressHostname;

export type { IngressChoice };

export interface IngressOption {
  id: IngressChoice;
  headline: string;
  /** Honest trade-offs — the good and the bad, in the operator's words. */
  tradeoffs: string[];
  /** `[ingress] shape` this choice configures. */
  shape: "tunnel-file" | "none" | "polling";
  /** COMPOSE_PROFILES value ("" ⇒ no sidecar at all). */
  profile: string;
  /** Secrets-dir file this choice requires, if any. */
  secret: string | null;
  /** Compose service that must be running for this choice, if any. */
  service: string | null;
}

const INGRESS_OPTION_METADATA = {
  quick: {
    headline: "Cloudflare quick tunnel — no account, nothing to sign up for",
    tradeoffs: [
      "no account, no credential, no DNS: it works within seconds of `docker compose up`",
      "the *.trycloudflare.com hostname ROTATES on every tunnel restart — the daemon re-points the App's webhook URL itself, so this costs you nothing to operate",
      "no SLA and no support: Cloudflare can drop a quick tunnel at any time. The reconcile poll still triggers every review, so an outage costs webhook latency, not correctness",
      "not for a permanent installation you advertise — for that, pick the named tunnel",
    ],
    shape: "tunnel-file",
    profile: "quick-tunnel",
    secret: null,
    service: "tunnel-quick",
  },
  ngrok: {
    headline: "ngrok — a stable hostname, at the price of an account",
    tradeoffs: [
      "needs an ngrok account and an authtoken; with a reserved domain the hostname never changes",
      "free tier caps: roughly 20,000 requests a month and 1 GB of transfer, 1 online agent, and rate limits (about 120 requests/minute). A busy repo can exhaust that — the paid tier lifts it",
      "without a reserved domain the hostname still rotates; the same self-heal covers it",
      "the authtoken lives in a FILE in your secrets dir (never a command line): <secrets>/ngrok_authtoken",
    ],
    shape: "tunnel-file",
    profile: "ngrok",
    secret: "ngrok_authtoken",
    service: "tunnel-ngrok",
  },
  named: {
    headline: "Named Cloudflare tunnel — your own domain (what the VM route uses)",
    tradeoffs: [
      "a permanent hostname on a domain you own, with Cloudflare's SLA behind it",
      "needs a Cloudflare account, a zone, and a tunnel connector token (the secrets wizard collects it as `tunnel_token`)",
      "no rotation, so no webhook self-heal is needed or enabled",
      "the same token works on either topology: this compose sidecar, or cloudflared on a VM via the Ansible route",
    ],
    shape: "none",
    profile: "named-tunnel",
    secret: "tunnel_token",
    service: "tunnel-named",
  },
  polling: {
    headline: "Polling only (default) — no tunnel, nothing exposed",
    tradeoffs: [
      "nothing to install, nothing reachable from the internet: the daemon only makes outbound calls",
      "the reconcile poll becomes the ONLY trigger path, so a review starts up to one poll interval late ([daemon] poll_interval_s, 300s by default)",
      "what degrades, plainly: author replies do not route to the PR's session (the ping-pong path is webhook-driven), the [feedback] tuning loop never sees a comment, and the CI-completed retry of a withheld approval waits for the next sweep",
      "it is not a dead end — re-run this step later and pick a tunnel; nothing else has to change",
    ],
    shape: "polling",
    profile: "",
    secret: null,
    service: null,
  },
} satisfies Record<IngressChoice, Omit<IngressOption, "id">>;

export const INGRESS_OPTIONS: readonly IngressOption[] = INGRESS_CHOICES.map((id) => ({
  id,
  ...INGRESS_OPTION_METADATA[id],
}));

export function optionFor(choice: string): IngressOption | null {
  return INGRESS_OPTIONS.find((o) => o.id === choice) ?? null;
}

/** The offer text — what the guide reads out when no choice was made yet. */
export function renderOptions(): string {
  return INGRESS_OPTIONS.map((o) =>
    [`${o.id}: ${o.headline}`, ...o.tradeoffs.map((t) => `    - ${t}`)].join("\n"),
  ).join("\n");
}

// ---- small deterministic file surgery ---------------------------------------
// The wizard never rewrites a file it does not own end to end: it patches the
// ONE section (or the ONE key) that is its business and leaves every comment
// and every other value byte-identical.

/** `<sandbox root>` — the engine's contract is stateDir = `<root>/state`. */
export function sandboxRootOf(adapters: OnboardAdapters): string {
  return sandboxRoot(adapters.paths);
}

/** Where the [ingress] block goes when the file has none yet: just before
 * [daemon], which is where config.example.toml documents it. */
const INGRESS_ANCHOR = /^\[daemon\]/m;

/** The section body (header line included) for a choice. */
export function ingressBlock(option: IngressOption): string {
  if (option.shape === "polling") {
    return [
      "[ingress]",
      "# Written by the onboarding wizard.",
      "# Chosen shape: polling — no webhook reaches this daemon; the reconcile poll",
      "# ([daemon] poll_interval_s) is the only trigger path.",
      'shape = "polling"',
      "",
    ].join("\n");
  }
  if (option.shape === "none") {
    return [
      "[ingress]",
      "# Written by the onboarding wizard.",
      `# Chosen shape: ${option.id} — a stable hostname needs no webhook self-heal.`,
      'shape = "none"',
      "",
    ].join("\n");
  }
  return [
    "[ingress]",
    "# Written by the onboarding wizard.",
    `# Chosen shape: ${option.id} — the tunnel sidecar publishes its assigned`,
    "# hostname to hostname_file and the daemon re-points the App's own webhook",
    "# URL when it changes (the one mutation class that executes in dry-run).",
    'shape = "tunnel-file"',
    'hostname_file = ""',
    `debounce_ms = ${INGRESS_DEFAULTS.debounce_ms}`,
    `sweep_interval_s = ${INGRESS_DEFAULTS.sweep_interval_s}`,
    "",
  ].join("\n");
}

/** Where `[section]` sits in a document: its header line's start, its body's
 * start (after the header line) and its end (the next table header, or EOF).
 * Indentation is valid TOML before a header, and the loader (smol-toml)
 * accepts it — so this does too: a missed `  [ingress]` would be appended a
 * second time (a duplicate table the loader rejects), and a missed `  [next]`
 * boundary would be overwritten. null when the table is not there. */
function sectionSpan(
  toml: string,
  section: string,
): { header: number; body: number; end: number } | null {
  const header = new RegExp(`^[ \\t]*\\[${section}\\][^\\n]*\\n`, "m").exec(toml);
  if (header?.index === undefined) return null;
  const body = header.index + header[0].length;
  const nextTable = /^[ \t]*\[[^\n]*\]/m.exec(toml.slice(body));
  return { header: header.index, body, end: body + (nextTable?.index ?? toml.length - body) };
}

/** The blank lines a section ends with, before the next table's header. */
function trailingBlankLines(text: string): string {
  return /\n((?:[ \t]*\n)*)$/.exec(text)?.[1] ?? "";
}

/** Replace `[section]`…(next top-level table) with `body`; insert before the
 * anchor (or append) when the section does not exist. Commented-out template
 * blocks (`#[ingress]`) are left exactly as they are — they are documentation.
 * The blank lines between the section and the next table stay as they were,
 * so rewriting a section with the body it already has changes nothing. */
export function patchTomlSection(toml: string, section: string, body: string): string {
  const span = sectionSpan(toml, section);
  if (span !== null) {
    const kept = trailingBlankLines(toml.slice(span.header, span.end));
    const content = body.replace(/\n(?:[ \t]*\n)*$/, "\n");
    return `${toml.slice(0, span.header)}${content}${kept}${toml.slice(span.end)}`;
  }
  const anchor = INGRESS_ANCHOR.exec(toml);
  if (anchor?.index !== undefined)
    return `${toml.slice(0, anchor.index)}${body}\n${toml.slice(anchor.index)}`;
  return `${toml.replace(/\n*$/, "\n")}\n${body}`;
}

/** A key as a line may spell it: bare, "basic-quoted" or 'literal-quoted' —
 * the loader reads all three as the same key. */
function keyPattern(key: string): string {
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `(?:${k}|"${k}"|'${k}')`;
}

/** Read a bare `key = "value"` (or unquoted scalar) out of one table.
 * Indentation is valid TOML before a header or a key, and the loader
 * (smol-toml) accepts it — so this does too, or a reader here disagrees with
 * the daemon about the same file. */
export function readTomlKey(toml: string, section: string, key: string): string | null {
  try {
    const value = tomlValueAt(parseToml(toml), section, key);
    if (typeof value === "string") return value;
  } catch {
    // Incomplete interview templates still use the tolerant scalar reader.
  }
  const span = sectionSpan(toml, section);
  if (span === null) return null;
  const body = toml.slice(span.body, span.end);
  const line = new RegExp(`^[ \\t]*${keyPattern(key)}\\s*=\\s*(.+)$`, "m").exec(body);
  if (!line?.[1]) return null;
  return tomlScalarText(line[1]);
}

const TOML_ESCAPES: Readonly<Record<string, string>> = {
  b: "\b",
  t: "\t",
  n: "\n",
  f: "\f",
  r: "\r",
  e: "\u001b",
  '"': '"',
  "\\": "\\",
};

/** One value's text as the loader reads it: a quoted string ends at its
 * closing quote (a `#` inside it is part of the value, not a comment), a
 * basic string's escapes are decoded, and only a bare scalar has a trailing
 * comment stripped. */
export function tomlScalarText(value: string): string {
  const v = value.trim();
  if (v.startsWith("'") && !v.startsWith("'''")) {
    const end = v.indexOf("'", 1);
    return end === -1 ? v.slice(1) : v.slice(1, end);
  }
  if (v.startsWith('"') && !v.startsWith('"""')) {
    let out = "";
    for (let i = 1; i < v.length; i++) {
      const c = v[i]!;
      if (c === '"') return out;
      if (c !== "\\") {
        out += c;
        continue;
      }
      const esc = v[i + 1] ?? "";
      const width = esc === "u" ? 4 : esc === "U" ? 8 : 0;
      if (width > 0) {
        const code = Number.parseInt(v.slice(i + 2, i + 2 + width), 16);
        out += Number.isNaN(code) ? "" : String.fromCodePoint(code);
        i += 1 + width;
      } else {
        out += TOML_ESCAPES[esc] ?? esc;
        i += 1;
      }
    }
    return out;
  }
  return v.replace(/\s*#.*$/, "").trim();
}

/** Set `key = "value"` inside an existing table, preserving everything else:
 * an existing assignment is replaced in place, a missing key is inserted at
 * the top of the table. Returns null when the TABLE is not there — the caller
 * turns that into a plain red check rather than inventing structure. */
export function setTomlKey(
  toml: string,
  section: string,
  key: string,
  value: string,
): string | null {
  // Indentation and a quoted key are accepted exactly as readTomlKey accepts
  // them: a key this misses would be written a second time, and the loader
  // rejects duplicates.
  const span = sectionSpan(toml, section);
  if (span === null) return null;
  const { body: bodyStart, end: bodyEnd } = span;
  const body = toml.slice(bodyStart, bodyEnd);
  const line = new RegExp(`^([ \\t]*)${keyPattern(key)}\\s*=\\s*([^\\n]*)$`, "m");
  const replacement = `${key} = ${JSON.stringify(value)}`;
  const patched = line.test(body)
    ? body.replace(line, (original, indent: string, tail: string) => {
        const parts = splitTail(tail);
        return parts === null ? original : `${indent}${replacement}${parts.gap}${parts.comment}`;
      })
    : `${replacement}\n${body}`;
  return `${toml.slice(0, bodyStart)}${patched}${toml.slice(bodyEnd)}`;
}

/** The .env key docker-compose.yml hands the ngrok sidecar as its reserved domain. */
const NGROK_DOMAIN_ENV = "QCR_NGROK_DOMAIN";

/** `KEY=value` in a dotenv file: replace the line or append it. */
export function setEnvKey(text: string, key: string, value: string): string {
  const line = new RegExp(`^${key}=.*$`, "m");
  if (line.test(text)) return text.replace(line, `${key}=${value}`);
  const base = text === "" || text.endsWith("\n") ? text : `${text}\n`;
  return `${base}${key}=${value}\n`;
}

/** A project `.env` value as Docker Compose reads it: a single-quoted value is
 * the text between its quotes, a double-quoted one the same with its `\"` and
 * `\\` escapes undone, and an unquoted one ends at a ` #` comment. */
export function readEnvKey(text: string, key: string): string | null {
  const m = new RegExp(`^${key}=(.*)$`, "m").exec(text);
  if (!m) return null;
  const v = (m[1] ?? "").trim();
  const single = /^'([^']*)'/.exec(v);
  if (single) return single[1]!;
  const double = /^"((?:[^"\\]|\\.)*)"/.exec(v);
  if (double) return double[1]!.replace(/\\(["\\])/g, "$1");
  const comment = v.indexOf(" #");
  return (comment < 0 ? v : v.slice(0, comment)).trim();
}

/**
 * The daemon-side secrets dir — the ONE resolution every onboarding step uses.
 * config.toml is the truth once the config step has run (it is what the daemon
 * itself reads); a recorded choice and `$QC_SECRETS_DIR` cover the earlier
 * states, and the install locator has the last word: `<config home>/secrets` —
 * the same answer the daemon's loader reaches. A relative answer is resolved
 * against the sandbox root, never the wizard's cwd.
 */
export function secretsDirFor(
  adapters: OnboardAdapters,
  choices: Readonly<Record<string, unknown>>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configText = readTextOrNull(adapters.paths.configPath);
  const fromConfig = (configText ? readTomlKey(configText, "github", "secrets_dir") : null)?.trim();
  const choice = trimmedString(choices[CHOICE_KEYS.secretsDir]);
  const located = locateSecrets({
    configured: fromConfig || choice,
    override: env.QC_SECRETS_DIR,
    env,
  });
  return isAbsolute(located.path) ? located.path : join(sandboxRoot(adapters.paths), located.path);
}

/** A hostname the operator typed: bare, lowercase, no scheme or path. */
/** A bare hostname: dotted labels of at most 63 letters, digits and inner dashes. */
export const BARE_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function normalizeHostname(raw: unknown): string | null {
  const text = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "");
  return BARE_HOSTNAME_RE.test(text) ? text : null;
}

// ---- the running shape ------------------------------------------------------

export interface RunningService {
  service: string;
  state: string;
}

/** `docker compose ps --format json` is an ARRAY on some versions and
 * newline-delimited objects on others. Total: garbage parses to []. */
export function parseComposePs(stdout: string): RunningService[] {
  const rows: RunningService[] = [];
  const push = (value: unknown): void => {
    if (typeof value !== "object" || value === null) return;
    const row = value as Record<string, unknown>;
    const service =
      typeof row.Service === "string" ? row.Service : typeof row.Name === "string" ? row.Name : "";
    if (service !== "")
      rows.push({ service, state: typeof row.State === "string" ? row.State : "" });
  };
  const text = stdout.trim();
  if (text === "") return rows;
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) {
      for (const row of parsed) push(row);
      return rows;
    }
    push(parsed);
    return rows;
  } catch {
    for (const line of text.split("\n")) {
      try {
        push(JSON.parse(line) as unknown);
      } catch {
        /* not a JSON line — ignore */
      }
    }
    return rows;
  }
}

/** Does a `docker compose ps` row say the service is up? */
export function isUp(row: RunningService | undefined): boolean {
  return row !== undefined && /running|up/i.test(row.state);
}

// ---- the step ---------------------------------------------------------------

const CHOICE_IDS = INGRESS_OPTIONS.map((o) => o.id);

/** The shapes whose hostname the operator supplies. */
const OPERATOR_HOSTNAME_SHAPES: ReadonlySet<IngressChoice> = new Set(["named", "ngrok"]);

function chosen(ctx: StepContext): IngressChoice | null {
  const raw = ctx.input.choice ?? ctx.choices[INGRESS_CHOICE_KEY];
  const id = String(raw ?? "")
    .trim()
    .toLowerCase();
  return (CHOICE_IDS as string[]).includes(id) ? (id as IngressChoice) : null;
}

/**
 * The recommended default is polling on every topology: nothing to install,
 * nothing exposed, and the only shape the own-account route allows. A tunnel
 * (quick on a laptop, named on a server) is the later upgrade for webhook
 * latency and the reply-driven paths. Every option stays selectable on both
 * topologies — on the server route the ones the playbook does not install mean
 * "you front the daemon's port yourself", which the inventory step spells out.
 */
export function recommendedIngressFor(_topology: string): IngressChoice {
  return "polling";
}

/** The reconcile poll's interval in whole minutes, as the daemon runs it
 * (`pollIntervalS`: the shipped default when the config does not set a
 * usable one). */
export function pollMinutes(configText: string | null): number {
  // The value as the daemon's loader types it: a quoted number is a string
  // there, which `pollIntervalS` reads as unusable.
  let value: unknown = Number.NaN;
  if (configText) {
    try {
      value = tomlValueAt(parseToml(configText), "daemon", "poll_interval_s");
    } catch {
      // Incomplete interview templates still use the tolerant scalar reader.
      const raw = readTomlKey(configText, "daemon", "poll_interval_s");
      value = raw !== null && raw.trim() !== "" ? Number(raw.trim()) : Number.NaN;
    }
  }
  const seconds = pollIntervalS({ poll_interval_s: value as number });
  return Math.max(1, Math.round(seconds / 60));
}

/** The one plain line the default is applied with. */
export function pollingDefaultLine(configText: string | null): string {
  return (
    `polling: the reviewer checks GitHub every ${pollMinutes(configText)} minutes for pull requests to review — ` +
    "nothing to set up, nothing exposed to the internet. Webhooks (faster starts, author replies) are optional and " +
    "can be added later by re-running this step with a tunnel choice."
  );
}

function offerCheck(topology: string): CheckResult {
  return {
    name: "choice",
    ok: false,
    detail:
      `pick one of ${CHOICE_IDS.join(" | ")} and call this step again with it (choice: "<id>").\n` +
      `The default is "${recommendedIngressFor(topology)}" — nothing to set up and nothing exposed; webhooks are a later upgrade.` +
      (topology === "vm"
        ? " On the server route the named tunnel is the upgrade worth having: the deploy installs cloudflared on that machine " +
          "from your tunnel token, and a hostname that never rotates. quick/ngrok mean you run that tunnel on the server yourself.\n"
        : " On this machine the quick tunnel is the no-account upgrade: the daemon re-points its own webhook URL when the " +
          "hostname rotates.\n") +
      renderOptions(),
  };
}

/** The own-account route has no webhook: no App exists to deliver one. */
function userRouteRefusal(choice: IngressChoice): CheckResult {
  return {
    name: "choice",
    ok: false,
    detail:
      `"${choice}" needs webhooks, and the own-account GitHub route ([github] auth = "user") has none — webhooks are ` +
      'delivered to a GitHub App, and this install runs on your own account instead. It is polling only: run this step with choice: "polling" ' +
      '(or with no choice). To use webhooks, switch to the App route first: the github_account step with github_auth: "app".',
  };
}

function credentialPresent(file: string): boolean {
  return existsSync(file) && readFileSync(file, "utf8").trim() !== "";
}

/** The own-account route, as either record states it: the checklist's answer,
 * or `[github] auth = "user"` in config.toml — the file the daemon loads, and
 * it refuses every ingress shape but polling under that line. */
export function ownAccountRoute(
  choices: Readonly<Record<string, unknown>>,
  configText: string | null,
): boolean {
  if (userAuthRecorded(choices)) return true;
  return configText !== null && readTomlKey(configText, "github", "auth")?.trim() === "user";
}

function parsesAsToml(text: string): boolean {
  try {
    parseToml(text);
    return true;
  } catch {
    return false;
  }
}

export function ingressStep(opts: { stream?: StreamRunner } = {}): OnboardingStep {
  return {
    id: INGRESS_STEP_ID,
    title: "Webhook ingress: how GitHub reaches your daemon",
    explain:
      "GitHub delivers webhooks to an HTTPS URL, so your daemon needs one. Offer the four shapes with their real " +
      "trade-offs — quick tunnel (no account, rotating hostname the daemon re-points itself), ngrok " +
      "(stable hostname, free-tier caps), a named Cloudflare tunnel (your own domain), or polling-only (no tunnel; " +
      "the reconcile poll triggers reviews, and author-reply routing plus the feedback loop go quiet). Polling is the " +
      "default: called with no choice, the step applies the shape recorded earlier, or polling when none is, and says so. " +
      "The upgrade worth having depends on where the reviewer lives: the quick tunnel on this computer, the named tunnel " +
      "on a server (the deploy installs cloudflared there). Read the shapes out before calling with the operator's pick; " +
      "an answer that names no shape makes the step list them with their trade-offs and change nothing.",
    // 39: after the interview (35) that seeds config.toml, and BEFORE the App
    // step (40) — the App step reads the webhook URL this step records into the
    // manifest exactly once, at creation, and a named hostname has no self-heal
    // to fix a placeholder afterwards.
    order: 39,
    parameters: {
      type: "object",
      properties: {
        choice: {
          type: "string",
          enum: CHOICE_IDS,
          description:
            "The ingress shape the operator picked. Omitted, the step applies the shape recorded earlier, or the polling " +
            "default when none is: it writes the config, not a preview. An answer that names no shape lists the options " +
            "and their trade-offs.",
        },
        hostname: {
          type: "string",
          description:
            "The public hostname. Required for the named Cloudflare tunnel (your domain); optional for ngrok (a reserved " +
            "domain; omitted, the one chosen before is kept, and an empty string means none). Ignored otherwise.",
        },
      },
    },

    async run(ctx): Promise<StepReport> {
      const configPath = ctx.adapters.paths.configPath;
      const configToml = readTextOrNull(configPath);
      const userRoute = ownAccountRoute(ctx.choices, configToml);
      const typed = ctx.input.choice;
      const typedAnswer = typeof typed === "string" && typed.trim() !== "";
      let choice = chosen(ctx);
      // An answer that names no shape is re-offered, never defaulted over.
      if (choice === null && typedAnswer)
        return { ok: false, checks: [offerCheck(String(ctx.choices[CHOICE_KEYS.topology] ?? ""))] };
      const defaulted = choice === null;
      if (choice === null)
        choice = recommendedIngressFor(String(ctx.choices[CHOICE_KEYS.topology] ?? ""));
      if (userRoute && choice !== "polling") {
        // A shape recorded before the route was switched is not an answer now.
        if (!typedAnswer) choice = "polling";
        else return { ok: false, checks: [userRouteRefusal(choice)] };
      }
      const option = optionFor(choice)!;
      const root = sandboxRootOf(ctx.adapters);
      const checks: CheckResult[] = [
        {
          name: "choice",
          ok: true,
          detail:
            defaulted && option.id === "polling"
              ? `${pollingDefaultLine(configToml)}\nThe other shapes, for later: ${CHOICE_IDS.filter((id) => id !== "polling").join(", ")}.`
              : `${option.id} — ${option.headline}`,
        },
        { name: "trade-offs", ok: true, detail: option.tradeoffs.map((t) => `• ${t}`).join("\n") },
      ];

      // 1. the hostname, where the shape has one the operator supplies (named,
      // and ngrok's optional reserved domain — the others assign or need none,
      // so an argument there is ignored, as the schema says). A hostname
      // recorded earlier is carried only for the SAME shape: a named tunnel's
      // domain is not an ngrok account's reserved domain. An empty hostname
      // is an answer, "none": nothing recorded is carried over it.
      const hostnameCleared =
        typeof ctx.input.hostname === "string" && ctx.input.hostname.trim() === "";
      const hostname = OPERATOR_HOSTNAME_SHAPES.has(choice)
        ? normalizeHostname(
            ctx.input.hostname ??
              (ctx.choices[INGRESS_CHOICE_KEY] === choice
                ? ctx.choices[INGRESS_HOSTNAME_KEY]
                : undefined),
          )
        : null;
      if (choice === "named" && hostname === null) {
        checks.push({
          name: "hostname",
          ok: false,
          detail:
            'a named Cloudflare tunnel needs the public hostname it serves — re-run with hostname: "review.example.com"',
        });
        return { ok: false, checks };
      }

      // 2. the credential, where the shape needs one. Read from the secrets
      // dir, never from an argument: the wizard must not carry a token. A
      // missing one stops the step before anything is written, so the shape
      // that works now stays configured and running.
      const secretsDir = secretsDirFor(ctx.adapters, ctx.choices);
      if (option.secret) {
        const file = join(secretsDir, option.secret);
        const present = credentialPresent(file);
        checks.push({
          name: "credential",
          ok: present,
          detail: present
            ? `${file} present — the sidecar reads it from the read-only secrets mount and passes it in the environment, never on a command line`
            : `${file} is missing or empty. Create it with:\n    (umask 077; printf %s '<token>' > ${file})\n` +
              (option.secret === "tunnel_token"
                ? "  (`bash deploy/collect-secrets.sh` collects this one interactively.)"
                : ""),
        });
        if (!present) return { ok: false, checks };
      }

      // 3. config.toml's [ingress] section — the daemon's half of the contract.
      if (configToml === null) {
        checks.push({
          name: "config",
          ok: false,
          detail: `${configPath} does not exist yet — run the config_fill step to create the located installation config, then run this step again`,
        });
        return { ok: false, checks };
      }
      let patched = patchTomlSection(configToml, "ingress", ingressBlock(option));
      if (hostname !== null) {
        // [server] is optional in the file (the loader fills it from the
        // shipped defaults), so a file without one gets the table here.
        patched =
          setTomlKey(patched, "server", "hostname", hostname) ??
          patchTomlSection(patched, "server", `[server]\nhostname = ${JSON.stringify(hostname)}\n`);
        checks.push({
          name: "server-hostname",
          ok: true,
          detail: `[server] hostname = "${hostname}"`,
        });
      } else {
        // No fixed hostname now (quick, polling, ngrok without a reserved
        // domain): the one this step recorded before is no longer served.
        // Cleared only while [server] still holds exactly that value — a
        // hostname the step did not write is the operator's.
        const previous = normalizeHostname(ctx.choices[INGRESS_HOSTNAME_KEY]);
        if (
          previous !== null &&
          normalizeHostname(readTomlKey(patched, "server", "hostname")) === previous
        ) {
          patched = setTomlKey(patched, "server", "hostname", "") ?? patched;
          checks.push({
            name: "server-hostname",
            ok: true,
            detail: `[server] hostname = "" — ${previous} was the ${ingressChoiceOf(ctx.choices) ?? "previous"} shape's, and the ${option.id} shape serves no fixed hostname`,
          });
        }
      }
      // Never replace a config the daemon can read with one it cannot.
      if (parsesAsToml(configToml) && !parsesAsToml(patched)) {
        checks.push({
          name: "config",
          ok: false,
          detail:
            `writing the ${option.id} shape would leave ${configPath} unreadable as TOML (a table or key it spells in a way ` +
            "this step does not edit), so nothing was written. Set [ingress] and [server] hostname by hand as " +
            "config.example.toml shows, then run this step again",
        });
        return { ok: false, checks };
      }
      writeAtomic(configPath, patched);
      checks.push({
        name: "config",
        ok: true,
        detail:
          option.shape === "tunnel-file"
            ? '[ingress] shape = "tunnel-file" — the daemon watches the hostname file and re-points the App webhook URL when the tunnel rotates'
            : option.shape === "polling"
              ? '[ingress] shape = "polling" — no webhook, the reconcile poll is the only trigger path'
              : '[ingress] shape = "none" — no webhook self-heal (this hostname does not rotate)',
      });

      // 4. the compose profile — which sidecar (if any) comes up with the stack.
      const envPath = join(root, ".env");
      const envText = readTextOrNull(envPath) ?? "";
      let nextEnv = setEnvKey(envText, "COMPOSE_PROFILES", option.profile);
      // ngrok's reserved domain: the sidecar passes --domain only from
      // QCR_NGROK_DOMAIN (docker-compose.yml → QCR_TUNNEL_DOMAIN), and the
      // App's webhook URL below points at this hostname — so it must reach the
      // tunnel. An empty hostname clears it (no reserved domain); an omitted
      // one leaves an operator's own value alone.
      if (option.id === "ngrok" && (hostname !== null || hostnameCleared)) {
        nextEnv = setEnvKey(nextEnv, NGROK_DOMAIN_ENV, hostname ?? "");
      }
      writeAtomic(envPath, nextEnv);
      checks.push({
        name: "compose-profile",
        ok: true,
        detail:
          option.profile === ""
            ? `${envPath}: COMPOSE_PROFILES= (empty) — \`docker compose up\` brings up the daemon alone, no sidecar`
            : `${envPath}: COMPOSE_PROFILES=${option.profile} — \`docker compose up\` also starts the ${option.service} sidecar`,
      });
      if (option.id === "ngrok" && (hostname !== null || hostnameCleared)) {
        checks.push({
          name: "ngrok-domain",
          ok: true,
          detail:
            hostname !== null
              ? `${envPath}: ${NGROK_DOMAIN_ENV}=${hostname} — the ngrok sidecar serves your reserved domain`
              : `${envPath}: ${NGROK_DOMAIN_ENV}= (empty) — no reserved domain: the hostname rotates and the daemon re-points the App's webhook URL`,
        });
      }

      ctx.recordChoice(CHOICE_KEYS.ingress, choice);
      // The URL an existing App was told to change to, while no run that said
      // so has succeeded: a failed run's surface shows only its failures.
      let reminded: string | null = null;
      if (hostname !== null) {
        ctx.recordChoice(CHOICE_KEYS.ingressHostname, hostname);
        // The public endpoint, for the ONE reader of it: the App step puts it
        // in the manifest instead of the artifact's placeholder. Only a
        // hostname the operator owns is stable enough to record — a rotating
        // tunnel's URL is the daemon's own self-heal to keep current.
        const url = `https://${hostname}${WEBHOOK_PATH}`;
        // The App step reads it ONCE, at creation. An App that already exists
        // was created with whatever was recorded then, and a fixed hostname
        // has no self-heal — so a new URL here never reaches it on its own.
        const appId = join(secretsDir, "app_id");
        const appExists = existsSync(appId) && readFileSync(appId, "utf8").trim() !== "";
        const owed = ctx.data.app_webhook_url_owed === url;
        if (appExists && (ctx.choices[CHOICE_KEYS.webhookUrl] !== url || owed)) {
          reminded = url;
          const page =
            typeof ctx.choices[CHOICE_KEYS.appHtmlUrl] === "string"
              ? ` (${ctx.choices[CHOICE_KEYS.appHtmlUrl] as string})`
              : "";
          checks.push({
            name: "app-webhook-url",
            ok: true,
            detail:
              `your GitHub App already exists, and it keeps the webhook URL it was created with — nothing re-points a ` +
              `fixed hostname. Set its Webhook URL to ${url} on the App's settings page${page} (General → Webhook), ` +
              "then the verify step's ping-delivery layer proves it.",
          });
        }
        ctx.recordChoice(CHOICE_KEYS.webhookUrl, url);
      } else {
        ctx.recordChoice(CHOICE_KEYS.ingressHostname, null);
        ctx.recordChoice(CHOICE_KEYS.webhookUrl, null);
      }
      // Resolve lazily: the topology transport imports this module's pure
      // ingress readers through compose, so startup must not form a cycle.
      const { applyIngressShape, deliverConfigChange } = await import("./configdelivery.js");
      const delivery = await deliverConfigChange(
        ctx,
        opts,
        patched !== configToml || ctx.data.restart_owed === true,
        INGRESS_STEP_ID,
      );
      checks.push(...delivery.checks);
      let restartOwed = delivery.restartOwed;
      // With the config delivered, what runs beside the daemon follows the
      // shape: the chosen tunnel up and the previous one stopped (compose), or
      // the server's tunnel service there (the VM route).
      if (!restartOwed) {
        const applied = await applyIngressShape(ctx, opts, option);
        checks.push(...applied.checks);
        restartOwed = applied.owed;
      }
      const ok = checks.every((c) => c.ok);
      return {
        ok,
        checks,
        data: {
          choice,
          profile: option.profile,
          shape: option.shape,
          hostname,
          restart_owed: restartOwed,
          app_webhook_url_owed: ok ? null : reminded,
        },
      };
    },

    async verify(ctx): Promise<StepReport> {
      const recorded = String(ctx.data.choice ?? ctx.choices[INGRESS_CHOICE_KEY] ?? "");
      const option = optionFor(recorded);
      if (option === null) {
        return {
          ok: false,
          checks: [
            {
              name: "choice",
              ok: false,
              detail: "no ingress shape recorded — run the ingress step",
            },
          ],
        };
      }
      const root = sandboxRootOf(ctx.adapters);
      const checks: CheckResult[] = [
        { name: "choice", ok: true, detail: `${option.id} — ${option.headline}` },
      ];

      // Reality, not the record: what does config.toml actually say?
      const configToml = readTextOrNull(ctx.adapters.paths.configPath);
      const shape =
        configToml === null ? null : (readTomlKey(configToml, "ingress", "shape") ?? "none");
      checks.push(
        configToml === null
          ? {
              name: "config",
              ok: false,
              detail: `${ctx.adapters.paths.configPath} is gone — re-run the ingress step after restoring it`,
            }
          : shape === option.shape ||
              // a polling install from before the shape had its own name
              (option.id === "polling" &&
                shape === "none" &&
                !ownAccountRoute(ctx.choices, configToml))
            ? { name: "config", ok: true, detail: `[ingress] shape = "${shape}"` }
            : {
                name: "config",
                ok: false,
                detail: `[ingress] shape is "${shape}" but the ${option.id} shape needs "${option.shape}" — re-run the ingress step`,
              },
      );

      if (option.secret) {
        const file = join(secretsDirFor(ctx.adapters, ctx.choices), option.secret);
        const present = credentialPresent(file);
        checks.push({
          name: "credential",
          ok: present,
          detail: present
            ? `${file} present`
            : `${file} is missing or empty — the ${option.id} tunnel cannot start without it`,
        });
      }

      // The last run's own hostname (null when it had none) — a hostname
      // recorded for an earlier shape is not this one's.
      const hostname = normalizeHostname(
        "hostname" in ctx.data ? ctx.data.hostname : ctx.choices[INGRESS_HOSTNAME_KEY],
      );
      if (option.id === "named") {
        const configured =
          configToml === null
            ? null
            : normalizeHostname(readTomlKey(configToml, "server", "hostname"));
        checks.push(
          configured !== null && (hostname === null || configured === hostname)
            ? { name: "server-hostname", ok: true, detail: `[server] hostname = "${configured}"` }
            : {
                name: "server-hostname",
                ok: false,
                detail: `[server] hostname is ${JSON.stringify(configured ?? "")} — the named tunnel serves ${JSON.stringify(hostname ?? "your domain")}`,
              },
        );
      }

      // The compose profile only means anything on the compose topology.
      if (topologyOf(ctx.choices) === "vm") {
        checks.push({
          name: "compose-profile",
          ok: true,
          detail: "VM topology — ingress runs on the server, not as a compose sidecar",
        });
      } else {
        const envText = readTextOrNull(join(root, ".env")) ?? "";
        const profile = readEnvKey(envText, "COMPOSE_PROFILES") ?? "";
        checks.push(
          profile === option.profile
            ? {
                name: "compose-profile",
                ok: true,
                detail: `COMPOSE_PROFILES=${profile === "" ? "(empty — no sidecar)" : profile}`,
              }
            : {
                name: "compose-profile",
                ok: false,
                detail: `.env has COMPOSE_PROFILES=${JSON.stringify(profile)} but the ${option.id} shape needs ${JSON.stringify(option.profile)} — re-run the ingress step`,
              },
        );
        if (option.id === "ngrok" && hostname !== null) {
          const domain = readEnvKey(envText, NGROK_DOMAIN_ENV) ?? "";
          checks.push(
            domain === hostname
              ? { name: "ngrok-domain", ok: true, detail: `${NGROK_DOMAIN_ENV}=${domain}` }
              : {
                  name: "ngrok-domain",
                  ok: false,
                  detail: `.env has ${NGROK_DOMAIN_ENV}=${JSON.stringify(domain)} but the recorded ngrok hostname is ${JSON.stringify(hostname)} — the tunnel would not serve the App's webhook URL; re-run the ingress step`,
                },
          );
        }
        checks.push(...(await runningShapeChecks(ctx, root, option, hostname)));
      }

      if (ctx.data.restart_owed === true)
        checks.push({
          name: "daemon-restart",
          ok: false,
          detail: `ingress config is on disk but delivery remains owed — make Docker or the server reachable, then run the ${INGRESS_STEP_ID} step again`,
        });
      return { ok: checks.every((c) => c.ok), checks };
    },
  };
}

/**
 * The "is it actually like that" half of verify: ask Docker what is running
 * and, for a capturing tunnel, read the published hostname back through the
 * DAEMON's own path — proving the shared volume is wired where the watcher
 * looks. A stack that is not up yet is a note, not a failure: bring-up is a
 * later step, and this step must not hold the checklist hostage to it.
 */
async function runningShapeChecks(
  ctx: StepContext,
  root: string,
  option: IngressOption,
  selectedHostname: string | null,
): Promise<CheckResult[]> {
  const ps = await ctx.adapters.runner.run("docker", [
    "compose",
    "--project-directory",
    root,
    "ps",
    "--format",
    "json",
  ]);
  if (ps.code !== 0) {
    return [
      {
        name: "running",
        ok: true,
        detail: `could not inspect the running stack (docker compose ps exited ${ps.code}: ${(ps.stderr || ps.stdout).trim().slice(0, 500)}) — configuration checked only`,
      },
    ];
  }
  const rows = parseComposePs(ps.stdout);
  const daemonUp = isUp(rows.find((r) => r.service === "daemon"));
  const sidecar =
    option.service === null ? undefined : rows.find((r) => r.service === option.service);
  const strays = rows.filter(
    (r) => r.service.startsWith("tunnel-") && r.service !== option.service && isUp(r),
  );

  const checks: CheckResult[] = [];
  if (strays.length > 0) {
    checks.push({
      name: "running",
      ok: false,
      detail: `${strays.map((s) => s.service).join(", ")} still running though the ${option.id} shape does not use it — \`docker compose down\` then \`docker compose up -d\``,
    });
  }
  if (!daemonUp) {
    checks.push({
      name: "running",
      ok: true,
      detail: "the stack is not up yet — configuration checked only (bring-up is a later step)",
    });
    return checks;
  }
  if (option.service === null) {
    if (strays.length === 0)
      checks.push({
        name: "running",
        ok: true,
        detail: "daemon up, no tunnel sidecar — the polling shape, as chosen",
      });
    return checks;
  }
  if (!isUp(sidecar)) {
    checks.push({
      name: "running",
      ok: false,
      detail: `the daemon is up but ${option.service} is ${sidecar ? sidecar.state : "not running"} — start it with \`docker compose up -d\` (COMPOSE_PROFILES=${option.profile})`,
    });
    return checks;
  }
  checks.push({ name: "running", ok: true, detail: `daemon and ${option.service} both running` });

  if (option.shape !== "tunnel-file") return checks;
  // The contract itself, end to end: what the sidecar wrote is what the
  // daemon's watcher reads (src/webhookheal.ts, <root>/state/ingress/hostname).
  const cat = await ctx.adapters.runner.run("docker", [
    "compose",
    "--project-directory",
    root,
    "exec",
    "-T",
    "daemon",
    "cat",
    CONTAINER_HOSTNAME_FILE,
  ]);
  const published = cat.code === 0 ? normalizeHostname(cat.stdout) : null;
  const reserved =
    option.id === "ngrok"
      ? (selectedHostname ??
        normalizeHostname(readEnvKey(readTextOrNull(join(root, ".env")) ?? "", NGROK_DOMAIN_ENV)))
      : null;
  if (published !== null && reserved !== null && published !== reserved) {
    checks.push({
      name: "hostname-file",
      ok: false,
      detail: `the running ngrok tunnel publishes ${published}, but ${reserved} is selected — recreate the tunnel with the selected reserved hostname`,
    });
    return checks;
  }
  checks.push(
    published !== null
      ? {
          name: "hostname-file",
          ok: true,
          detail: `the daemon reads ${published} from ${CONTAINER_HOSTNAME_FILE} — the App's webhook URL is re-pointed there`,
        }
      : {
          name: "hostname-file",
          ok: false,
          detail:
            `no hostname published yet at ${CONTAINER_HOSTNAME_FILE} — a tunnel that just started needs a few seconds; ` +
            `otherwise check \`docker compose logs ${option.service}\``,
        },
  );
  return checks;
}
