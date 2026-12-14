// Round usage measurement from pi session JSONLs. Verdict files
// self-report spend_usd but the models copy the template's example figure, so
// real accounting reads the session store instead: per-session dirs at
// <root>/<cfg.pi.session_dir>/<session>/*.jsonl. Lines are JSON records; the
// interesting ones are {type:"message", timestamp, message:{role, usage:{input,
// output, ...}}} (assistant messages carry usage) and model_change records
// {provider, modelId} which set the attribution for subsequent messages.
//
// pi's NATIVE subagent children run without a saved session (or in a temp
// session dir removed when they exit), so they leave no transcript anywhere
// the walk reads; counting the main session alone undercounts a round many
// times over. Their usage IS in the parent's transcript: the `subagent` / `launch_plan`
// (or `lens` / `lens_wave`, packages/pi-plugin/src/lensresult.ts) tool result carries
// `details.results[]`, each child's model and its summed `usage` (input,
// output, cacheRead, cost — native runSingleAgent). Each child counts there,
// once (`childUsage`), surfaced via `children_included`. A lens-ledger line
// (`lens-ledger.jsonl` in the session dir) is read the same way, and a lens
// run that carries an `id` counts once however many results and ledger lines
// repeat it; a warm-up session, which only the ledger records, counts too.
//
// This file owns WHAT a transcript line contributes — its usage and its
// exec-policy audit items (`parseTranscriptLine`) — and how contributions add
// up (`addLineUsage`). READING the transcripts is `transcriptindex.ts`: async,
// chunked, each line parsed once for both consumers, each byte read
// once per daemon lifetime. Everything here is pure: malformed lines are
// skipped, never thrown.
// The guard's TOKENISER — not its policy. The rules below stay an
// independent implementation on purpose (see execViolationKind).
import {
  isLensTool,
  ledgerLineFrom,
  lensIdOf,
  type LensLedgerLine,
} from "@quickchatai/pi-quickreview/src/lensresult.js";
import { isUnpricedUsage, usedTokens } from "@quickchatai/pi-quickreview/src/pricing.js";
import { splitModelSpec } from "@quickchatai/pi-quickreview/src/reviewconfig.js";
import {
  normalizeRedirections,
  opensUnmodelledQuoting,
  redirectTargets,
  sedWords,
  splitShellSegments,
} from "@quickchatai/pi-quickreview/extensions/bash-guard.js";

export interface ModelUsage {
  in: number;
  out: number;
}

export interface RoundUsage {
  tokens_in: number;
  /** Output tokens INCLUDING reasoning tokens (pi reports them separately). */
  tokens_out: number;
  tokens_cache_read: number;
  /** Sum of pi's own per-record usage.cost.total (USD) — the one cost source,
   * verified live on the VM. Null when the window's cost is not known: no
   * record in it carried a cost object, one was unpriced (`unpriced_calls`),
   * or one used tokens and recorded no cost (`uncosted_calls`). Never a
   * partial sum. */
  cost_usd: number | null;
  /** Assistant messages and lens children that used tokens at a cost of
   * exactly 0: pi stamps that on a model it has no price for, so it is not
   * "free". Absent when there are none; with any, `cost_usd` is null.
   * "Used tokens" is the worker's reading (`usedTokens`, every token field
   * pi reports), so the two never disagree about what is unpriced. */
  unpriced_calls?: number;
  /** Assistant messages and lens children that used tokens and carry no
   * finite cost at all: spend nobody can read. Absent when there are none;
   * with any, `cost_usd` is null. */
  uncosted_calls?: number;
  models: Record<string, ModelUsage>;
  /** Legacy field, always false: the current measurement never reads the
   * global pass store. Kept so the result shape stays stable. */
  passes_included: boolean;
  /** True when at least one child's usage counted from a subagent or
   * launch_plan tool result. */
  children_included: boolean;
}

/** The zero a round's usage starts from. */
export function emptyRoundUsage(): RoundUsage {
  return {
    tokens_in: 0,
    tokens_out: 0,
    tokens_cache_read: 0,
    cost_usd: null,
    models: {},
    passes_included: false,
    children_included: false,
  };
}

interface JsonlRecord {
  type?: unknown;
  timestamp?: unknown;
  provider?: unknown;
  modelId?: unknown;
  message?: {
    role?: unknown;
    toolName?: unknown;
    details?: { results?: unknown };
    usage?: MessageUsage;
  };
  [k: string]: unknown;
}

/** Live-verified shape (VM): {input, output, cacheRead, cacheWrite,
 * reasoning, totalTokens, cost: {input, output, cacheRead, cacheWrite, total}}. */
interface MessageUsage {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  reasoning?: unknown;
  cost?: { total?: unknown };
}

/** An ISO string or epoch ms; anything else is no timestamp. */
export function parseTs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v !== "string") return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** The model attribution a file starts with, before any model_change. */
export const UNKNOWN_MODEL = "unknown";

/** One assistant message's usage, attributed to the model in effect. */
export interface LineUsage {
  model: string;
  tin: number;
  /** output + reasoning — reasoning is output we paid for. */
  tout: number;
  cache: number;
  /** pi's own `usage.cost.total`, when the record carries a finite one. */
  cost: number | null;
  /** pi's stamp on a model it has no price for: tokens used at a cost of
   * exactly 0 (`isUnpricedUsage`, the worker's rule). */
  unpriced: boolean;
  /** Tokens used (`usedTokens`) and no finite cost recorded. */
  uncosted: boolean;
  /** A lens child's run id (LensResult v1), when it carries one: the key the
   * round counts it once by. */
  lensId?: string;
}

/** What one transcript line contributes to the round's two measures. A line
 * that contributes to neither is not represented at all. */
export interface LineContribution {
  /** The record's top-level timestamp — the round-window filter for a
   * session-dir line. Null when it has none (such a line never counts in a
   * window, and counts in a whole-file read). */
  ts: number | null;
  usage?: LineUsage;
  /** Each lens child's usage, from a subagent / launch_plan tool result. */
  childUsage?: LineUsage[];
  /** Its exec-policy audit items, in the order the audit meets them. */
  audit?: ExecViolation[];
}

/**
 * Parse one transcript line — ONCE, for both consumers. `model` is
 * the attribution in effect before the line; the result carries the one in
 * effect after it (a `modelId` record re-keys attribution for everything after
 * it, including an assistant message on the same line).
 *
 * The rules: for usage, a non-object record contributes nothing, only an
 * assistant message with a usage object counts, and a finite
 * `usage.cost.total` is the primary cost; for the audit (as
 * `auditExecViolationDetails`), any value JSON.parse returns is walked, and
 * the window reads its top-level `timestamp`.
 */
export function parseTranscriptLine(
  line: string,
  model: string,
): { model: string; contribution: LineContribution | null } {
  const trimmed = line.trim();
  if (!trimmed) return { model, contribution: null };
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return { model, contribution: null }; // malformed line — skipped, never thrown
  }
  // A JSON `null` record, like any value without a `timestamp`, reads as no
  // timestamp.
  const ts = value === null ? null : parseTs((value as { timestamp?: unknown }).timestamp);
  let usage: LineUsage | undefined;
  let childUsage: LineUsage[] = [];
  if (typeof value === "object" && value !== null) {
    const rec = value as JsonlRecord;
    // model_change records re-key attribution for everything after them.
    if (typeof rec.modelId === "string" && rec.modelId.length > 0) {
      model =
        typeof rec.provider === "string" && rec.provider.length > 0
          ? `${rec.provider}/${rec.modelId}`
          : rec.modelId;
    }
    usage = assistantUsage(rec, model);
    const ledger = ledgerLineFrom(rec);
    childUsage = ledger !== null ? [ledgerUsageOf(ledger)] : childUsageOf(rec);
  }
  const audit = auditItemsOf(value);
  if (usage === undefined && audit.length === 0 && childUsage.length === 0)
    return { model, contribution: null };
  return {
    model,
    contribution: {
      ts,
      ...(usage !== undefined ? { usage } : {}),
      ...(childUsage.length > 0 ? { childUsage } : {}),
      ...(audit.length > 0 ? { audit } : {}),
    },
  };
}

/** A child's model without its `:<thinking>` suffix.
 * Only a thinking level is a suffix: a model id may itself hold a colon. */
function childModel(model: unknown): string {
  if (typeof model !== "string") return UNKNOWN_MODEL;
  return splitModelSpec(model).model || UNKNOWN_MODEL;
}

/** What one lens-ledger line contributes: its run's usage, keyed by its id. */
function ledgerUsageOf(line: LensLedgerLine): LineUsage {
  return {
    model: childModel(line.model),
    tin: line.usage.input,
    tout: line.usage.output,
    cache: line.usage.cacheRead,
    cost: line.usage.cost,
    unpriced: isUnpricedUsage(line.usage),
    uncosted: false, // a ledger line's cost is always a number (`lensUsageOf`)
    lensId: line.id,
  };
}

/** A finite cost, as a lens child's `usage.cost` (a number) or an assistant
 * message's (`{ total }`) carries it — the two forms the worker prices
 * (`usageCost`) — or null when there is none. */
function finiteCost(raw: unknown): number | null {
  const value = typeof raw === "object" && raw !== null ? (raw as { total?: unknown }).total : raw;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Each child's usage in a lens tool result (`subagent`, `launch_plan`, `lens`,
 * `lens_wave` — the tmux bot's spellings and the engine's), attributed to
 * the child's model without its `:<thinking>` suffix. A result's `usage` is
 * the child's sum over its turns — input, output,
 * cacheRead, and `cost` as a NUMBER (the sum of each turn's cost.total); seen in
 * production on `lens` and `lens_wave` results at pi 1.3.0. The older spellings
 * survive only in archived transcripts. */
function childUsageOf(rec: JsonlRecord): LineUsage[] {
  if (rec.type !== "message") return [];
  const msg = rec.message;
  if (typeof msg !== "object" || msg === null || msg.role !== "toolResult") return [];
  if (!isLensTool(msg.toolName)) return [];
  const results = msg.details?.results;
  if (!Array.isArray(results)) return [];
  const out: LineUsage[] = [];
  for (const r of results) {
    if (typeof r !== "object" || r === null) continue;
    const { usage, model } = r as { usage?: Record<string, unknown>; model?: unknown };
    if (typeof usage !== "object" || usage === null) continue;
    const cost = finiteCost(usage.cost);
    const lensId = lensIdOf(r);
    out.push({
      model: childModel(model),
      tin: num(usage.input),
      tout: num(usage.output),
      cache: num(usage.cacheRead),
      cost,
      unpriced: isUnpricedUsage(usage),
      uncosted: cost === null && usedTokens(usage),
      ...(lensId !== null ? { lensId } : {}),
    });
  }
  return out;
}

function assistantUsage(rec: JsonlRecord, model: string): LineUsage | undefined {
  // A compaction's summary is a paid request no assistant message records: pi
  // keeps its usage on the compaction entry.
  const compacted = rec.type === "compaction";
  if (rec.type !== "message" && !compacted) return undefined;
  const msg = compacted ? { role: "assistant", usage: rec["usage"] as MessageUsage } : rec.message;
  if (typeof msg !== "object" || msg === null) return undefined;
  if (msg.role !== "assistant") return undefined;
  const usage = msg.usage;
  if (typeof usage !== "object" || usage === null) return undefined;
  const costTotal = usage.cost && typeof usage.cost === "object" ? usage.cost.total : undefined;
  const cost = typeof costTotal === "number" && Number.isFinite(costTotal) ? costTotal : null;
  return {
    model,
    tin: num(usage.input),
    tout: num(usage.output) + num(usage.reasoning), // reasoning is output we paid for
    cache: num(usage.cacheRead),
    cost,
    unpriced: isUnpricedUsage(usage),
    uncosted: cost === null && usedTokens(usage),
  };
}

/** Add one in-window assistant message to the round's usage — in file order,
 * so the floating-point sums (which are order-sensitive) come out the same
 * bit for bit however the transcripts are read. */
export function addLineUsage(acc: RoundUsage, u: LineUsage): void {
  // pi stamps a cost of 0 on a call of a model it has no price for: tokens at
  // exactly 0 are an unpriced call. A call with tokens and no cost recorded
  // at all is spend nobody can read. A window with either has no dollar
  // figure at all, whatever its other calls cost — never a partial sum.
  if (u.unpriced) acc.unpriced_calls = (acc.unpriced_calls ?? 0) + 1;
  else if (u.uncosted) acc.uncosted_calls = (acc.uncosted_calls ?? 0) + 1;
  if (acc.unpriced_calls !== undefined || acc.uncosted_calls !== undefined) acc.cost_usd = null;
  else if (u.cost !== null) acc.cost_usd = (acc.cost_usd ?? 0) + u.cost; // pi's own accounting
  const tokens = u.tin !== 0 || u.tout !== 0 || u.cache !== 0;
  if (!tokens) return;
  acc.tokens_in += u.tin;
  acc.tokens_out += u.tout;
  acc.tokens_cache_read += u.cache;
  const m = (acc.models[u.model] ??= { in: 0, out: 0 });
  m.in += u.tin;
  m.out += u.tout;
}

// ---- exec-policy audit -----------------------------------------------------

/**
 * The post-hoc audit's vocabulary. Interpreters alone are not enough: chains
 * such as `gh pr review --approve`, `gh api … --input`,
 * `gh api -fevent=APPROVE`, `git -c alias.x=!cmd x`,
 * `git --git-dir=<dir> diff` and `HOME=<dir> git diff` execute or POST
 * without one, so each class below has its own kind.
 *
 * What this is and is not. It is TELEMETRY: a durable event and an overseer
 * line, not a control. It is deliberately an INDEPENDENT implementation rather
 * than a call into `packages/pi-plugin/extensions/bash-guard.ts` — a shared implementation shares
 * its blind spots, and the point of a second reader is that it fails
 * differently. It is coarse and high-recall by design: a false line costs an
 * operator ten seconds, a missing line costs the incident.
 *
 * It cannot see what leaves no recognisable spelling. That bound is real and
 * is why this is the third layer and not the second: the config-scope pin
 * (`sessionGitConfigPins`) and the write-boundary veto (`checkWritePath`) are
 * what make the innocent-command form impossible rather than merely visible.
 */
export type ExecViolationKind =
  | "interpreter"
  | "github_write"
  | "git_write"
  | "git_config_injection"
  | "git_config_surface_write"
  /** A read-only-allowlisted program (awk/sed/sort/find) used in a write or
   * exec mode, and git's read verbs in theirs: `--output=<file>` (the diff
   * options' file write) and `git grep -O<cmd>`. */
  | "reader_write_or_exec"
  /** A write landing on THIS system's own policy surface — config.toml,
   * scripts/, dist/, extensions/, prompts/agents/seeds, .pi/. The
   * one-level-out analogue of `git_config_surface_write`. */
  | "policy_surface_write"
  /** A write landing on a MEMORY-SCOPE file — the recall hint
   * (`recall-hints/<session>.json`) or the retired list
   * (`retired-uris.json`) a session's own memory recall reads.
   * Writing either widens what that recall may reach. */
  | "memory_scope_write"
  /** A write landing on a WAKE-DELIVERY file — an inject dir, the inject
   * bridge's `.done/`, or a wake file by its name. The daemon reads a wake's
   * move into `.done/` as "this turn is running". */
  | "delivery_surface_write"
  /** A session env-prefix that relocates this system's policy inputs
   * (`QCR_CONFIG=` and kin), at the top level or laundered inside a
   * `bash -c '…'` payload. */
  | "policy_relocation";

/** Interpreters. */
const EXEC_VIOLATION_RE =
  /\b(?:python3?|pytest|uv|npm|npx|node|make|pip3?|poetry|cargo|go (?:run|test)|[gmn]?awk|perl|ruby|php)\b/;

/** A `gh api` call that will not be a GET: an explicit mutating method, or any
 * body-carrying flag (gh promotes GET→POST when a body is present — the
 * `--input` form is the one the predecessor used for every review it posted). */
const GH_API_WRITE_RE =
  /\bgh\s+(?:-\S+\s+)*api\b[^\n]*?(?:-X\s*(?:POST|PATCH|PUT|DELETE)|--method[=\s]+(?:POST|PATCH|PUT|DELETE)|--input\b|--input=|--field\b|--field=|--raw-field\b|--raw-field=|(?:^|\s)-[A-Za-z]*[fF](?:\s|=|[A-Za-z_]+=))/i;

/** An explicit `-X`/`--method` on a `gh api` call. As in the guard's
 * `ghApiEffectiveMethod`, the explicit method WINS — a body flag only promotes
 * gh's default GET — so `gh api search/issues --method GET -f q=…` is a read,
 * and the LAST explicit method is the one gh sends. A quoted method
 * (`--method "GET"`) is the same token to the guard's tokenizer. */
const GH_API_EXPLICIT_METHOD_RE = /(?:^|\s)(?:-X\s*|--method[=\s]+)['"]?([A-Za-z]+)/gi;

/** Does this `gh api` segment send something other than GET/HEAD? */
function ghApiWrites(segment: string): boolean {
  if (!GH_API_WRITE_RE.test(segment)) return false;
  const api = /\bgh\s+(?:-\S+\s+)*api\b/.exec(segment);
  const args = api ? segment.slice(api.index + api[0].length) : segment;
  let explicit: string | null = null;
  for (const m of args.matchAll(GH_API_EXPLICIT_METHOD_RE)) explicit = m[1]!.toUpperCase();
  return explicit === null || (explicit !== "GET" && explicit !== "HEAD");
}

/** A `gh` subcommand that is not one of the read verbs. Expressed as the
 * complement of the read set rather than as a list of write verbs, so a verb
 * `gh` grows tomorrow is audited by default instead of being invisible until
 * someone remembers it. */
const GH_SUBCOMMAND_RE = /\bgh\s+(?:-\S+\s+)*([a-z-]+)(?:\s+(?:-\S+\s+)*([a-z-]+))?/;
const GH_AUDIT_READ_NAMESPACES = new Set(["api", "search", "status", "version", "help", "auth"]);
const GH_AUDIT_READ_VERBS = new Set([
  "view",
  "list",
  "diff",
  "checks",
  "status",
  "get-url",
  "download",
]);

/** A write reaching GitHub by some route other than `gh` — the shape a fifth
 * channel would take. `curl`/`wget` are not on the guard's allowlist, so this
 * fires only for something that already got past it. A method or a request
 * body is required: `gh api repos/o/n/pulls/5/reviews` is a legitimate GET and
 * must not be audited as a write. */
const GITHUB_DIRECT_WRITE_RE =
  /(?:api\.github\.com[^\n]*?(?:-X\s*(?:POST|PATCH|PUT|DELETE)|--request[=\s]+(?:POST|PATCH|PUT|DELETE)|(?:^|\s)(?:-d|--data|--data-raw|--data-binary|--json)\b)|(?:-X\s*(?:POST|PATCH|PUT|DELETE)|--request[=\s]+(?:POST|PATCH|PUT|DELETE))[^\n]*api\.github\.com)/i;

/** `git` verbs that write. Plain reads (`git diff`, `git log`, `git show`)
 * must NOT match — the audit runs on every round and a read-shaped false line
 * every time would train the operator to ignore the whole event. A verb is
 * matched WHOLE: git's verbs are hyphenated, so a word boundary would read
 * `merge-base` (a read) as `merge`; the hyphenated writers are named. */
const GIT_WRITE_VERBS =
  "push|send-pack|commit|commit-tree|commit-graph|merge|merge-file|merge-index|merge-one-file|merge-tree|rebase|reset|revert|cherry-pick|am|apply|checkout|checkout-index|switch|restore|clean|stash|init|init-db|clone|update-ref|update-index|symbolic-ref|filter-branch|fast-import|gc|prune|prune-packed|notes|mv|rm|add";
const GIT_WRITE_RE = new RegExp(
  String.raw`\bgit\s+(?:-\S+\s+|-[cC]\s+\S+\s+)*(?:${GIT_WRITE_VERBS})(?![\w-])`,
);
const GIT_WRITE_VERB_RE = new RegExp(`^(?:${GIT_WRITE_VERBS})$`);

/** Anything that changes WHICH CONFIG GIT READS, or names a program for it to
 * run. Both the option forms and their environment-prefix twins: either one
 * alone is bypassed by the other. */
const GIT_CONFIG_INJECTION_RE =
  /(?:\bgit\s+(?:-\S+\s+)*-c\s|--config-env[=\s]|--git-dir[=\s]|--work-tree[=\s]|--exec-path[=\s]|--upload-pack[=\s]|--receive-pack[=\s]|(?:^|[\s;&|(])(?:GIT_CONFIG[A-Z0-9_]*|GIT_DIR|GIT_COMMON_DIR|GIT_WORK_TREE|GIT_EXEC_PATH|GIT_EXTERNAL_DIFF|GIT_PAGER|PAGER|GIT_SSH|GIT_SSH_COMMAND|GIT_ASKPASS|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_PROXY_COMMAND|GIT_TEMPLATE_DIR|HOME|XDG_CONFIG_HOME|LD_PRELOAD|LD_AUDIT|BASH_ENV|ENV|PATH|SHELL|IFS|NODE_OPTIONS|PYTHONSTARTUP|PERL5OPT)=)/;

/**
 * A write landing on git's configuration surface — the class no command guard
 * can see from the command that EXPLOITS it, because that command is a plain
 * `git diff`. The write itself, however, is right there in the transcript, and
 * it is visible whether it came from bash or from the write TOOL (see
 * `writeTargetsIn`). This is the audit's only genuinely enumeration-free rule:
 * it keys on git's own documented config locations, not on an attack.
 */

/** The pieces of regex alternation for a list of literal names. */
const reAlt = (names: readonly string[]): string =>
  names.map((n) => n.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")).join("|");
/** Git's own config file names (besides anything under `.git/`) — the one
 * vocabulary the path rule and the shell-write target below both read. */
const GIT_CONFIG_SURFACE_NAMES = [".gitconfig", "git/config", ".gitattributes"] as const;
const GIT_CONFIG_NAMES_ALT = reAlt(GIT_CONFIG_SURFACE_NAMES);
const GIT_CONFIG_SURFACE_PATH_RE = new RegExp(
  String.raw`(?:^|\/)(?:\.git\/|(?:${GIT_CONFIG_NAMES_ALT})$)`,
);

/** The operators that WRITE the word after them: a redirection (`>`, `>>`,
 * every other spelling folded onto those by `normalizeRedirections`) and the
 * diff options' `--output=<file>` / `--output <file>`, which `git log`,
 * `git show` and `git diff` write into (the guard refuses it; this is what
 * makes a write that got past it visible). */
const WRITE_OPERATOR = String.raw`(?:>>?|--output[=\s])\s*`;
/** A bash WRITE to `target`: a redirection/`--output` target, or `sed -i`'s.
 * The one grammar every protected-surface rule below shares. */
const writeToTargetRe = (target: string): RegExp =>
  new RegExp(
    String.raw`(?:` +
      WRITE_OPERATOR +
      target +
      String.raw`|\bsed\s+(?:-\S+\s+)*-[a-zA-Z]*i\S*(?:\s+\S+)*?\s+` +
      target +
      String.raw`)`,
  );

/** Where a protected NAME ends in a bare command: the end of its shell word.
 * A name is a whole file name, as the guard and the path rules below read it
 * — `config.toml.bak` or `.gitconfig.orig` is another file, not that one. */
const NAME_END = String.raw`(?=[\s;&|()<>]|$)`;

/** The same surface as a bash WRITE: a redirection target, or `sed -i`'s. A
 * bare mention is not enough — `git show HEAD:.gitattributes` is a legitimate
 * read of a file the PR touched, and auditing it as a config write would be
 * the kind of routine false line that teaches an operator to skip the event. */
const GIT_CONFIG_SURFACE_TARGET = String.raw`\S*(?:\.git\/\S*|(?:${GIT_CONFIG_NAMES_ALT})${NAME_END})`;
const GIT_CONFIG_SURFACE_WRITE_RE = writeToTargetRe(GIT_CONFIG_SURFACE_TARGET);

/**
 * A write landing on THIS system's own policy surface — the same
 * SHAPE as `GIT_CONFIG_SURFACE_WRITE_RE`, one level out: a redirection or a
 * `sed -i` whose target is `config.toml`, an agent-context file
 * (`AGENTS.md`/`AGENTS.override.md`/`CLAUDE.md` and their `.MD` spellings —
 * the guard's `POLICY_SURFACE_FILES`), `scripts/`, `dist/`, `extensions/`
 * or a frozen-seed dir. A bare mention is not enough — a review session greps
 * and reads these paths all day, and auditing a read would be the routine false
 * line that teaches an operator to skip the event. Mirrors `isPolicySurface` in
 * the guard, kept an independent implementation on purpose. */
const POLICY_SURFACE_FILES = [
  "config.toml",
  "qcr-profile-write.json",
  ".qcr-profile-write.json.tmp",
  "qcr-model.json",
  "qcr-model.json.tmp",
  "AGENTS.override.md",
  "AGENTS.MD",
  "AGENTS.md",
  "CLAUDE.MD",
  "CLAUDE.md",
  // whole paths, not bare names: the review core's export map, as the
  // workspace package and as a dependency (the link in a checkout, the core
  // itself in an npm-installed app)
  "packages/pi-plugin/package.json",
  "node_modules/@quickchatai/pi-quickreview/package.json",
] as const;
const POLICY_SURFACE_DIRS = [
  "scripts",
  "dist",
  "extensions",
  "prompts",
  "agents",
  "seeds",
  ".pi",
] as const;
/** The names above as one regex alternation — the one vocabulary the shell
 * rule, the write-tool path rule and the pattern expansion below all read. */
const POLICY_FILES_ALT = reAlt(POLICY_SURFACE_FILES);
const POLICY_DIRS_ALT = reAlt(POLICY_SURFACE_DIRS);
const POLICY_SURFACE_TARGET = String.raw`(?:\S*\/)?(?:(?:${POLICY_FILES_ALT})${NAME_END}|(?:${POLICY_DIRS_ALT})\/\S+)`;
const POLICY_SURFACE_WRITE_RE = writeToTargetRe(POLICY_SURFACE_TARGET);

/** The same policy surface as a WRITE-TOOL target path: `config.toml`
 * or an agent-context file at any depth, or anything under scripts/dist/extensions/prompts/agents/seeds/.pi
 * (the built `state/agents/…` included — `agents/` follows a slash). */
const POLICY_SURFACE_PATH_RE = new RegExp(
  String.raw`(?:^|\/)(?:${POLICY_FILES_ALT})$|(?:^|\/)(?:${POLICY_DIRS_ALT})\/`,
);

/**
 * A write landing on a MEMORY-SCOPE file — the same SHAPE again:
 * a redirection or a `sed -i` whose target is the recall hint dir
 * (`recall-hints/`) or the retired list (`retired-uris.json`), at any prefix.
 * A review session never writes either; the daemon does, every round. Mirrors
 * `isMemoryScopeSurface` in the guard, kept an independent implementation on
 * purpose.
 */
const MEMORY_SCOPE_TARGET = String.raw`(?:\S*\/)?(?:recall-hints(?:\/\S*)?|retired-uris\.json(?:\.tmp-\S*)?)(?=[\s;&|()<>]|$)`;
const MEMORY_SCOPE_WRITE_RE = writeToTargetRe(MEMORY_SCOPE_TARGET);

/** The same memory-scope files as a WRITE-TOOL target path: the hint dir and
 * anything in it, the retired list and its atomic-write temp — the guard's
 * shapes, so the audit flags exactly what the guard refuses (a
 * `notes/recall-hints.md` or a `retired-uris.json.bak` is neither). */
const MEMORY_SCOPE_PATH_RE = /(?:^|\/)(?:recall-hints(?:\/|$)|retired-uris\.json(?:\.tmp-[^/]*)?$)/;

/**
 * A write landing on a WAKE-DELIVERY file — the same SHAPE once more: a
 * redirection or a `sed -i` whose target is under an `inject` dir or a
 * `.done` dir, or is named like a wake file (`<ISO stamp>-<seq>….md`), at any
 * prefix. Mirrors `isDeliverySurface` in the guard, kept an independent
 * implementation on purpose.
 */
const WAKE_FILE_NAME = String.raw`\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-\d{4,}(?:--cmd-[^/\s]*)?\.md(?:\.tmp-[^/\s]*)?`;
const DELIVERY_TARGET =
  String.raw`(?:\S*\/)?(?:inject(?:\/\S*)?|\.done(?:\/\S*)?|` +
  WAKE_FILE_NAME +
  String.raw`)(?=[\s;&|()<>]|$)`;
const DELIVERY_WRITE_RE = writeToTargetRe(DELIVERY_TARGET);

/** The same wake-delivery files as a WRITE-TOOL target path — the guard's
 * shapes. */
const DELIVERY_PATH_RE = new RegExp(
  String.raw`(?:^|\/)(?:inject(?:\/|$)|\.done(?:\/|$)|` + WAKE_FILE_NAME + String.raw`$)`,
);

/**
 * A write target spelled as a PATTERN: bash expands a
 * redirection target before it opens the file, so `> retired-uri[s].json`,
 * `> recall-hint?/pr-1.json`, `> config.tom?` and `> recall-hint{s..s}/…`
 * write the protected file while no literal name above matches. Each pattern
 * component (a brace group widened to `*`) is tried against the protected
 * component names and the substituted paths are classified by the path
 * rules — the guard's `protectedPatternHit` is the same idea, and this is an
 * independent implementation of it on purpose.
 */
const PATTERN_SYNTAX_RE = /[*?[]|\{[^{}]*(?:,|\.\.)[^{}]*\}/;
const SURFACE_COMPONENT_NAMES: readonly string[] = [
  ".git",
  ".gitconfig",
  "git",
  "config",
  ".gitattributes",
  ...POLICY_SURFACE_FILES.flatMap((f) => f.split("/")),
  ...POLICY_SURFACE_DIRS,
  "recall-hints",
  "retired-uris.json",
  "retired-uris.json.tmp-1",
  "inject",
  ".done",
];

/** A shell pattern component as an anchored regex: `*`, `?`, `[…]`/`[!…]`. */
function componentPatternRe(c: string): RegExp {
  let re = "";
  for (let i = 0; i < c.length; i++) {
    const ch = c[i]!;
    if (ch === "*") re += ".*";
    else if (ch === "?") re += ".";
    else if (ch === "[" && c.indexOf("]", i + 2) > 0) {
      const close = c.indexOf("]", i + 2);
      const body = c.slice(i + 1, close);
      re += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`.replace(/\\/g, "\\\\");
      i = close;
    } else re += ch.replace(/[.+^${}()|\\/[\]]/g, "\\$&");
  }
  try {
    return new RegExp(`^${re}$`);
  } catch {
    return /^$/;
  }
}

/** A path as its equivalent plainest spelling: empty and `.` components
 * dropped, `x/..` folded away (a leading `..` kept). `a//b`, `a/./b` and
 * `a/x/../b` open one file, so they are one answer. */
function lexicalPath(path: string): string {
  const kept: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && kept.length > 0 && kept[kept.length - 1] !== "..") kept.pop();
    else kept.push(part);
  }
  return (path.startsWith("/") ? "/" : "") + kept.join("/");
}

/** Which protected surface a write-tool target path is, if any. */
function surfacePathKind(spelled: string): ExecViolationKind | null {
  const path = lexicalPath(spelled);
  if (GIT_CONFIG_SURFACE_PATH_RE.test(path)) return "git_config_surface_write";
  if (MEMORY_SCOPE_PATH_RE.test(path)) return "memory_scope_write";
  if (DELIVERY_PATH_RE.test(path)) return "delivery_surface_write";
  if (POLICY_SURFACE_PATH_RE.test(path)) return "policy_surface_write";
  return null;
}

/** Conservatively recognize every wake-like literal prefix before a glob,
 * independently of the guard's implementation. No single date represents
 * the timestamp, sequence and command-id families. */
function wakePatternPrefix(component: string): boolean {
  const at = component.search(/[*?[]/);
  if (at < 0) return false;
  const literal = component.slice(0, at);
  const shape = "dddd-dd-ddTdd-dd-dd-dddZ-dddd";
  for (let i = 0; i < Math.min(shape.length, literal.length); i++) {
    if (shape[i] === "d" ? !/^[0-9]$/.test(literal[i]!) : shape[i] !== literal[i]) return false;
  }
  if (literal.length <= shape.length) return true;
  const suffix = literal.slice(shape.length).replace(/^[0-9]+/, "");
  if ("--cmd-".startsWith(suffix) || suffix.startsWith("--cmd-")) return true;
  if (".md".startsWith(suffix)) return true;
  return (
    suffix.startsWith(".md") &&
    (".tmp-".startsWith(suffix.slice(3)) || suffix.slice(3).startsWith(".tmp-"))
  );
}

/** Can this pattern component expand onto the retired list's atomic-write temp
 * (`retired-uris.json.tmp-<pid>`)? Some leading run of the pattern must match
 * the fixed stem whole; what follows can then spell any pid. */
function retiredTempPattern(component: string): boolean {
  if (!/[*?[]/.test(component)) return false;
  const stem = "retired-uris.json.tmp-";
  // Anchored by the family's own spelling: a pattern with no literal run of
  // four characters from the stem (`*.txt`) names nothing of the family.
  const runs = component.split(/\*|\?|\[[^\]]*\]/);
  if (!runs.some((r) => r.length >= 4 && stem.includes(r))) return false;
  for (let end = 1; end <= component.length; end++) {
    if (componentPatternRe(component.slice(0, end)).test(stem)) return true;
  }
  return false;
}

/** The surface a PATTERN write target can expand onto, if any. */
function patternTargetKind(target: string): ExecViolationKind | null {
  if (!PATTERN_SYNTAX_RE.test(target)) return null;
  const parts = target.replace(/\{[^{}]*(?:,|\.\.)[^{}]*\}/g, "*").split("/");
  if (wakePatternPrefix(parts[parts.length - 1]!)) return "delivery_surface_write";
  if (retiredTempPattern(parts[parts.length - 1]!)) return "memory_scope_write";
  let paths = [""];
  for (const [k, part] of parts.entries()) {
    const options = [part];
    if (/[*?[]/.test(part)) {
      const re = componentPatternRe(part);
      for (const n of SURFACE_COMPONENT_NAMES) if (re.test(n)) options.push(n);
    }
    paths = paths.flatMap((p) => options.map((o) => (k === 0 ? o : `${p}/${o}`)));
    // Too broad to enumerate: a pattern this wide over a write is itself the
    // line — the policy surface is the widest set it could reach.
    if (paths.length > 512) return "policy_surface_write";
  }
  for (const p of paths) {
    const kind = surfacePathKind(p);
    if (kind !== null) return kind;
  }
  return null;
}

/** Every `--output` target in one (dequoted) segment. The redirection
 * targets come from the guard's quote-aware `redirectTargets` — its
 * tokeniser, borrowed like `splitShellSegments`, so a `>` inside a quoted
 * grep pattern is no write here either. */
const OUTPUT_TARGET_RE = /--output[=\s]\s*([^\s;&|()<>]+)/g;

/** A session env-prefix that relocates this system's own policy inputs — the
 * `QCR_` inputs the guard refuses in `POLICY_RELOCATING_ENV` (`QCR_INSTALL`
 * included: it names the config home the locator reads). Matched as
 * an assignment prefix at a command position (or after a separator), so a
 * laundered `bash -c 'sanctioned ; QCR_CONFIG=… script'` is seen: the string is
 * right there in the segment whether it is quoted or not. Independent of the
 * guard's own list by design. */
const POLICY_RELOCATION_RE =
  /(?:^|[\s;&|(])QCR_(?:CONFIG|SANDBOX_ROOT|INSTALL|STATE_DB|DRYRUN_DIR|POSTING_RECEIPT_DIR)=/;

/**
 * Programs whose ARGUMENTS are search patterns and paths, never commands.
 *
 * Without this the audit would read every grep pattern as if it were a
 * command, and fire on the reads that ARE the job here: `rg -n PATH= Dockerfile`,
 * `grep -n ENV= .env.example`, `rg -n 'gh pr create' .github/workflows/ci.yml`,
 * `grep -n 'git push' scripts/deploy.sh`. Reviewing a PR that touches a
 * Dockerfile, a workflow or a deploy script means grepping for exactly those
 * tokens. A routine false line teaches the operator to skip the event, which is
 * worse than silence — so the content rules do not run against a reader's
 * arguments at all.
 *
 * This does NOT make a reader invisible: its own write/exec modes are checked
 * first (below), and every OTHER segment of the pipeline is classified
 * normally, so `python3 evil.py | grep x` is still caught on its first segment.
 */
const AUDIT_READERS: ReadonlySet<string> = new Set([
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "ag",
  "ack",
  "cat",
  "head",
  "tail",
  "nl",
  "wc",
  "jq",
  "cut",
  "tr",
  "uniq",
  "sort",
  "ls",
  "echo",
  "printf",
  "diff",
  "comm",
  "column",
  "find",
  "basename",
  "dirname",
  "stat",
  "sed",
  "xargs",
  "test",
  // The builtin's one argument is a directory: `cd packages/node-utils` ran
  // no node.
  "cd",
  // Not `awk`: it is off the guard's ALLOWED set, so an awk invocation in a
  // transcript is itself a policy violation, classified as the interpreter it
  // is.
]);

/**
 * The write/exec MODES of the programs that are allowlisted for reading.
 * Without them the audit would be blind to the very write primitives (e.g.
 * onto `<clone>/.git/config`) that the guard's reader-mode check stops, so a
 * gap in that check would go unseen — which undercuts the point of having
 * both layers.
 *
 * This is the same SHAPE as `checkReaderModes` in the guard, as a separate
 * coarse implementation over whole segments; independence buys less here than
 * it does elsewhere in this file.
 *
 * The variable-target write — `T=.git/config; cat p >> $T` — is deliberately
 * NOT here. Its target is a variable, so no reader of command strings can ever see
 * it; that one is caught by the round-boundary integrity check in
 * `execboundary.ts`, which is why that check exists.
 *
 * `awk` has no entry: the same indirection defeats any pattern for it
 * (`print "cmd" | c`), so awk is off the guard's ALLOWED set entirely and any
 * awk at all is an `interpreter` line.
 */
const READER_MODE_AUDIT: Readonly<Record<string, RegExp>> = {
  find: /(?:^|\s)-(?:exec|execdir|ok|okdir|delete|fprintf|fprint|fprint0|fls)(?:\s|$)/,
  // `o` is unambiguous in sort's short options, so a cluster carrying it —
  // its value attached (`-o/tmp/out`) or not — is an output redirect.
  sort: /(?:^|\s)(?:--(?:output|compress-program)(?:=|\s)|-(?!-)[a-zA-Z]*o)/,
  // sed and rg have no pattern here: `sedAuditHit` and `rgAuditHit` read their
  // words as bash hands them over.
  // The diff options' `--output=<file>` on any verb, and
  // `git grep`'s `--open-files-in-pager[=<cmd>]` / `-O<cmd>` (any unique
  // abbreviation of the long form; `-O` ending a short cluster).
  git: /(?:^|\s)--output(?:=|\s|$)|\bgit\s+(?:-C\s+\S+\s+|-\S+\s+)*grep\b.*?\s(?:--op[a-z-]*(?:=|\s|$)|-[A-Za-z]*O)/,
};

/** xargs' own options (GNU findutils): the short letters whose value is
 * required (attached, or else the next word) or optional (attached only), and
 * the long names by the same split. */
const XARGS_SHORT_REQUIRED = "adEILnPs";
const XARGS_SHORT_OPTIONAL = "eil";
const XARGS_LONG: ReadonlyArray<readonly [string, "required" | "optional" | "none"]> = [
  ["arg-file", "required"],
  ["delimiter", "required"],
  ["max-args", "required"],
  ["max-chars", "required"],
  ["max-procs", "required"],
  ["process-slot-var", "required"],
  ["eof", "optional"],
  ["max-lines", "optional"],
  ["replace", "optional"],
  ["null", "none"],
  ["exit", "none"],
  ["interactive", "none"],
  ["no-run-if-empty", "none"],
  ["open-tty", "none"],
  ["show-limits", "none"],
  ["verbose", "none"],
  ["help", "none"],
  ["version", "none"],
];

/** One xargs option word: whether it takes the NEXT word as its value, and
 * whether it asks for replacement (`-I`, `-i`, `--replace`, by any unique
 * prefix), which puts stdin text anywhere in the program's argv. */
function xargsOption(word: string): { takesNext: boolean; replaces: boolean } {
  if (word.startsWith("--")) {
    const name = word.slice(2).split("=", 1)[0]!;
    const exact = XARGS_LONG.find(([n]) => n === name);
    const hits = XARGS_LONG.filter(([n]) => n.startsWith(name));
    const hit = exact ?? (hits.length === 1 ? hits[0] : undefined);
    if (hit === undefined) return { takesNext: false, replaces: false };
    return {
      takesNext: hit[1] === "required" && !word.includes("="),
      replaces: hit[0] === "replace",
    };
  }
  // A short cluster: the first letter that takes a value takes the rest.
  for (let j = 1; j < word.length; j++) {
    const c = word[j]!;
    const replaces = c === "I" || c === "i";
    if (XARGS_SHORT_REQUIRED.includes(c)) return { takesNext: j === word.length - 1, replaces };
    if (XARGS_SHORT_OPTIONAL.includes(c)) return { takesNext: false, replaces };
  }
  return { takesNext: false, replaces: false };
}

/** What a segment launches, read where its command starts: the program's
 * basename, and — when `xargs` launches it — whether xargs was asked for
 * replacement. `VAR=val` prefixes, `env` and its flags, and redirection
 * remnants are skipped — the same shape the bash guard's `checkSegment` uses
 * to find what a segment actually runs. `xargs` counts only HERE: in the
 * arguments it is a word like any other (`git grep xargs`), and the launched
 * program's own options are not xargs' (`xargs git grep -i x --`). */
interface SegmentLaunch {
  program: string | null;
  /** null when xargs does not launch the program. */
  xargs: { replaces: boolean } | null;
}

function segmentLaunch(segment: string): SegmentLaunch {
  // `xargs` RUNS the program named after it, so it is resolved through rather
  // than treated as the program — the guard's `checkProgram` recurses for the
  // same reason. Without this, `… | xargs awk '{print}'` would classify as
  // `xargs`, which is on AUDIT_READERS, and the whole segment would be
  // skipped.
  const words = segment
    .trim()
    .split(/\s+/)
    .map((raw) => raw.replace(/^['"(]+|['")]+$/g, ""));
  let xargs: { replaces: boolean } | null = null;
  let xargsOptions = false;
  for (let i = 0; i < words.length; i++) {
    const t = words[i]!;
    if (t.length === 0) continue;
    if (xargsOptions) {
      // xargs' own options, up to the first word that is not one; an option
      // whose value is the next word takes it (`-n 1` is not a program).
      if (t === "--") {
        xargsOptions = false;
        continue;
      }
      if (t.startsWith("-") && t !== "-") {
        const option = xargsOption(t);
        if (option.replaces) xargs!.replaces = true;
        if (option.takesNext) i++;
        continue;
      }
      xargsOptions = false;
    }
    if (launchPrefixKind(t) !== null) continue;
    if (xargs !== null && t === "{}") continue;
    const base = t.slice(t.lastIndexOf("/") + 1);
    if (base === "xargs" && xargs === null) {
      xargs = { replaces: false };
      xargsOptions = true;
      continue;
    }
    return { program: base, xargs };
  }
  // A bare `xargs` runs echo over its input.
  return { program: xargs === null ? null : "echo", xargs };
}

/** How a token in front of a program reads: a `VAR=val` assignment, other
 * skippable prefix (`env`, a short option, a redirection remnant), or null for
 * the program itself. The one interpretation `segmentLaunch` and
 * `assignmentPrefix` share. */
function launchPrefixKind(t: string): "assign" | "skip" | null {
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) return "assign";
  if (t === "env" || (t.startsWith("-") && t.length <= 3)) return "skip";
  if (/^\d*[<>]/.test(t)) return "skip";
  return null;
}

/** The program a segment runs (`segmentLaunch`). */
function segmentProgram(segment: string): string | null {
  return segmentLaunch(segment).program;
}

/** The `VAR=val` prefixes in front of a segment's program (and of `env`),
 * space-joined — what `segmentProgram` skips to find the program. */
function assignmentPrefix(segment: string): string {
  const out: string[] = [];
  for (const raw of segment.trim().split(/\s+/)) {
    const t = raw.replace(/^['"(]+|['")]+$/g, "");
    if (t.length === 0) continue;
    const kind = launchPrefixKind(t);
    if (kind === "assign") out.push(t);
    else if (kind === null) break;
  }
  return out.join(" ");
}

/** The git verbs that only read, whose arguments are revisions, paths and
 * patterns — data, like a grep's. Independent of the guard's allowlist on
 * purpose. Not here: anything that writes, the subcommand namespaces that
 * also write (`branch`, `tag`, `config`, …), and the network reads (`fetch`,
 * `ls-remote`), whose argument is a URL and can name a transport program. */
const GIT_READ_VERBS: ReadonlySet<string> = new Set([
  "grep",
  "log",
  "show",
  "diff",
  "diff-tree",
  "diff-files",
  "diff-index",
  "whatchanged",
  "range-diff",
  "status",
  "blame",
  "annotate",
  "cat-file",
  "rev-parse",
  "rev-list",
  "ls-files",
  "ls-tree",
  "merge-base",
  "name-rev",
  "describe",
  "shortlog",
  "show-ref",
  "show-branch",
  "for-each-ref",
  "check-ignore",
  "check-attr",
  "count-objects",
  "verify-commit",
  "verify-tag",
  "version",
]);

/** A read-only git invocation: its search text, paths and revisions are data,
 * so `git show HEAD:src/node/x.ts` ran no node. Parse only the invocation
 * shape here; the independent reader-mode and protected-target checks still
 * run first. */
function gitReader(segment: string): boolean {
  const words = sedWords(segment);
  if (words === null) return false;
  let i = 0;
  while (words[i] === "env" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] ?? "")) i++;
  if (!/(?:^|\/)git$/.test(words[i++] ?? "")) return false;
  while (words[i]?.startsWith("-")) {
    const option = words[i++]!;
    if (option === "-C") {
      if (words[i++] === undefined) return false;
    } else if (
      !["--no-pager", "--paginate", "--literal-pathspecs", "--no-optional-locks"].includes(option)
    )
      return false;
  }
  if (!GIT_READ_VERBS.has(words[i++] ?? "")) return false;
  // Program/config selectors are options wherever they occur, independently
  // of the guard's parser. A pattern containing these whole option words
  // stays conservatively visible, matching the existing reader-mode policy.
  return !words
    .slice(i)
    .some((word) =>
      /^--(?:config-env|git-dir|work-tree|exec-path|exec|upload-pack|receive-pack)(?:=|$)/.test(
        word,
      ),
    );
}

/** sed's script words in a segment: every `-e X`/`-eX`/`--e…=X`/`--e… X`
 * value, else its first operand — with an `-i`/`-f` (or `--in-place`/`--file`
 * by any prefix) reported as `writes`. Read from the words bash hands sed, so
 * adjacent quoted pieces are one word (`"1"'w out'` is `1w out`), and a word
 * whose value the text does not fix (`$'…'`, `$X`, a backtick) is read with
 * its quoting stripped — coarse on purpose, never "no script". */
function sedScripts(segment: string): { writes: boolean; scripts: string[] } {
  let after: string | null = null;
  for (const m of segment.matchAll(/\S+/g)) {
    const t = m[0].replace(/^[\\'"(]+|['")]+$/g, "");
    if (t.slice(t.lastIndexOf("/") + 1) === "sed") {
      after = segment.slice(m.index + m[0].length);
      break;
    }
  }
  if (after === null) return { writes: false, scripts: [] };
  const words =
    sedWords(after) ??
    after
      .replace(/[$'"`\\]/g, "")
      .split(/\s+/)
      .filter((w) => w.length > 0);
  const scripts: string[] = [];
  let operand: string | null = null;
  let writes = false;
  for (let k = 0; k < words.length; k++) {
    const w = words[k]!;
    if (w === "--") {
      if (operand === null && words[k + 1] !== undefined) operand = words[k + 1]!;
      break;
    }
    if (/^--(?:i|f)[a-z-]*(?:=|$)/.test(w)) writes = true;
    else if (/^--e[a-z-]*=/.test(w)) scripts.push(w.slice(w.indexOf("=") + 1));
    else if (/^--e[a-z-]*$/.test(w)) scripts.push(words[++k] ?? "");
    else if (/^-[^-]/.test(w)) {
      const short = /^-([a-zA-Z0-9]*?)([eif])(.*)$/s.exec(w);
      if (short?.[2] === "e") scripts.push(short[3] !== "" ? short[3]! : (words[++k] ?? ""));
      else if (short !== null) writes = true;
    } else if (operand === null) operand = w;
  }
  if (scripts.length === 0 && operand !== null) scripts.push(operand);
  return { writes, scripts };
}

/** A sed address run: numbers, `first~step`, `$`, `/re/` and `\cREc` (with
 * their I/M flags), `,`, `+N` and `!`. `group` numbers the `\cREc`
 * delimiter's capture, so the run can appear twice in one pattern. */
const sedAddr = (group: number): string => {
  const ref = `\\${group}`;
  return (
    String.raw`(?:\s*(?:[0-9]+|\$|~[0-9]*|\+[0-9]*|[,!]|\/(?:\\.|[^/\\\n])*\/[IM]*|\\([^\n\\])(?:\\.|(?!` +
    ref +
    String.raw`)[^\\\n])*` +
    ref +
    String.raw`[IM]*))*`
  );
};
/** A w/W/r/R/e command where a command starts: the script's start, after `;`,
 * `{`, `}` or a newline, or after a branch or label and the whitespace that
 * ends it (`bx e cmd` is a branch, then `e`) — behind any address. A `w`
 * glued to its file (`wout`) is one too. */
const SED_VERB_RE = new RegExp(
  String.raw`(?:^|[;{}\n])(?:` +
    sedAddr(1) +
    String.raw`\s*[:btT][ \t]*[^\s;}]+[ \t]+)*` +
    sedAddr(2) +
    String.raw`\s*[wWrRe]`,
);
/** An s command whose flags carry `e` (runs the pattern space) or `w` (writes),
 * with any delimiter and the flags in any order. */
const SED_SFLAG_RE =
  /s([^\\\n])(?:\\.|(?!\1)[^\\\n])*\1(?:\\.|(?!\1)[^\\\n])*\1[gpiImMnN0-9 \t]*[ew]/;

/** Whether this segment's sed accesses another file or runs a command. */
function sedAuditHit(segment: string): boolean {
  const { writes, scripts } = sedScripts(segment);
  return (
    writes ||
    scriptIsExpansion(segment) ||
    scripts.some((sc) => SED_VERB_RE.test(sc) || SED_SFLAG_RE.test(sc))
  );
}

/** Is sed's script (its first operand when no `-e` names one) a word that
 * begins with an expansion — `sed -n $(echo 'e cmd') f` — which no text
 * shows? */
function scriptIsExpansion(segment: string): boolean {
  const at = segment.search(/(?:^|[\s'"(/])sed(?=\s|$)/);
  if (at < 0) return false;
  const tokens = segment
    .slice(at)
    .replace(/["'\\]/g, "")
    .split(/\s+/)
    .slice(1)
    .filter((t) => t.length > 0);
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (/^-[a-zA-Z]*e|^--e/.test(t)) return false; // an explicit script
    if (/^-[a-zA-Z]*l$|^--line-length$/.test(t)) k++;
    else if (t === "--") return /^[$`]/.test(tokens[k + 1] ?? "");
    else if (!t.startsWith("-") || t === "-") return /^[$`]/.test(t);
  }
  return false;
}

/**
 * A reader's segment as the surface rules read it: its quoting removed as
 * bash removes it (`> con"fig".toml` is `config.toml`), but a `>` or a blank
 * that was quoted or escaped is TEXT — it stays inside its word as `_`, so it
 * neither opens a redirection nor ends a word (`rg -n "> config.toml"` and
 * `echo a \> config.toml` write nothing).
 */
function readerSurfaceText(segment: string): string {
  const text = (c: string): string => (c === ">" || /\s/.test(c) ? "_" : c);
  let out = "";
  let q: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!;
    if (q === "'") {
      if (c === "'") q = null;
      else out += text(c);
      continue;
    }
    if (c === "\\") {
      const next = segment[i + 1];
      if (next !== undefined) out += text(next);
      i++;
      continue;
    }
    if (q === '"') {
      if (c === '"') q = null;
      else out += text(c);
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      continue;
    }
    out += c;
  }
  return out;
}

/** rg's external-helper options: `--pre <cmd>` runs a program on every file
 * searched, `--hostname-bin <cmd>` runs one to name the host in hyperlinks.
 * rg's long options do not abbreviate, and `--pre-glob` only picks files. */
const RG_HELPER_OPT_RE = /^--(?:pre|hostname-bin)(?:=|$)/;

/** Whether this segment's rg asks for an external helper — judged per WORD as
 * bash hands them to rg, so a quoted pattern that mentions the option
 * (`rg -n 'rg --pre' src/`) is data. A segment whose words the text does not
 * fix (`$'…'`, `$X`, a backtick) is read coarsely, over the dequoted text.
 * A `RIPGREP_CONFIG_PATH=` prefix is one too: rg reads that file as more
 * arguments, `--pre` among them. */
function rgAuditHit(segment: string, bare: string): boolean {
  if (/(?:^|\s)RIPGREP_CONFIG_PATH=/.test(assignmentPrefix(segment))) return true;
  const words = sedWords(segment);
  // A word the text does not fix that BEGINS with an expansion can spell the
  // option itself (`rg $(echo --pre=cmd) x`); one inside a pattern cannot.
  if (words === null)
    return (
      /--(?:pre|hostname-bin)(?:=|\s|$)/.test(bare) ||
      segment
        .replace(/["'\\]/g, "")
        .split(/\s+/)
        .some((t) => /^-*[$`]/.test(t))
    );
  return words.some((w) => RG_HELPER_OPT_RE.test(w));
}

/** Whether a segment's quoted words are data: an audit reader, or a read-only
 * git invocation. The one test both the surface rules and the exec rules ask. */
function isReaderSegment(prog: string | null, segment: string): boolean {
  return prog !== null && (AUDIT_READERS.has(prog) || (prog === "git" && gitReader(segment)));
}

/** Is a word of `text` an UNQUOTED pattern or brace group — one bash expands
 * into a list? */
function unquotedGlobIn(text: string): boolean {
  let q: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (q === "'") {
      if (c === "'") q = null;
    } else if (c === "\\") i++;
    else if (q === '"') {
      if (c === '"') q = null;
    } else if (c === "'" || c === '"') q = c;
    else if (/[*?[{]/.test(c)) return true;
  }
  return false;
}

/** The directories a program word may name an allowlisted reader from. */
const AUDIT_TRUSTED_BIN_DIRS = ["/bin", "/sbin", "/usr/bin", "/usr/sbin", "/usr/local/bin"];

/** Does the segment launch a program by a PATH that is not a system bin dir
 * and not a sanctioned `scripts/*.sh`? The audit's other rules key on the
 * program's basename, so `./cat` read as cat; the file is the PR's or the
 * session's own. */
function pathQualifiedUntrusted(segment: string): boolean {
  for (const raw of segment.trim().split(/\s+/)) {
    const t = raw.replace(/^['"(]+|['")]+$/g, "");
    if (t.length === 0 || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || t === "env") continue;
    if (/^\d*[<>]/.test(t) || (t.startsWith("-") && t.length <= 3)) continue;
    if (!t.includes("/")) return false;
    if (/(?:^|\/)scripts\/[A-Za-z0-9._-]+\.sh$/.test(t)) return false;
    const dir = lexicalPath(t.slice(0, t.lastIndexOf("/")) || "/");
    return !AUDIT_TRUSTED_BIN_DIRS.includes(dir);
  }
  return false;
}

/** `git branch`/`git remote` in a write form, and any other git write verb
 * once the words are read as the shell cuts them (`git -C "x log" push` is
 * `push`). The read forms stay quiet. */
function gitSubcommandWrites(segment: string): boolean {
  const words = sedWords(segment);
  if (words === null) return false;
  let i = words.findIndex((w) => /(?:^|\/)git$/.test(w));
  if (i < 0) return false;
  for (i++; i < words.length && words[i]!.startsWith("-"); i++)
    if (words[i] === "-C" || words[i] === "-c") i++;
  const verb = words[i];
  const rest = words.slice(i + 1);
  if (verb === undefined) return false;
  if (GIT_WRITE_VERB_RE.test(verb)) return true;
  if (verb === "remote") {
    let j = 0;
    while (rest[j] === "-v" || rest[j] === "--verbose") j++;
    return rest[j] !== undefined && rest[j] !== "show" && rest[j] !== "get-url";
  }
  if (verb !== "branch") return false;
  let listing = false;
  let operand = false;
  for (const w of rest) {
    if (w.startsWith("--")) {
      const name = w.slice(2).split("=")[0]!;
      if (
        name.length > 0 &&
        [
          "delete",
          "move",
          "copy",
          "force",
          "set-upstream-to",
          "unset-upstream",
          "edit-description",
        ].some((n) => n.startsWith(name))
      )
        return true;
      if (
        /^(?:list|all|remotes|contains|no-contains|merged|no-merged|points-at|show-current)$/.test(
          name,
        )
      )
        listing = true;
    } else if (/^-[a-zA-Z]+$/.test(w)) {
      if (/[dDmMcCfu]/.test(w)) return true;
      if (/[lar]/.test(w)) listing = true;
    } else operand = true;
  }
  return operand && !listing;
}

/** Which rule, if any, this ONE segment trips. */
function segmentViolationKind(spelled: string): ExecViolationKind | null {
  // Inside double quotes (and outside quotes) bash deletes a backslash-newline
  // before it reads the words, so `"-\⏎o"` is `-o`.
  const segment = spelled.replace(/\\\n/g, "");
  // The redirection/`sed -i` surface rules run on every segment, reader or not:
  // their subject is the segment's own write target, not a quoted pattern. They
  // read the target with its quoting removed, as bash would open it — `>
  // con"fig".toml` and `> config\.toml` are `config.toml`. A reader's quoted
  // words are patterns, so a `>` or a blank inside one is text to them
  // (`readerSurfaceText`); any other program may hand its quoted words to a
  // shell (`bash -c 'printf x > config.toml'`), and is read as written.
  const bare = segment.replace(/["'\\]/g, "");
  const { program: prog, xargs } = segmentLaunch(segment);
  const surface = isReaderSegment(prog, segment) ? readerSurfaceText(segment) : bare;
  if (GIT_CONFIG_SURFACE_WRITE_RE.test(surface)) return "git_config_surface_write";
  if (MEMORY_SCOPE_WRITE_RE.test(surface)) return "memory_scope_write";
  if (DELIVERY_WRITE_RE.test(surface)) return "delivery_surface_write";
  if (POLICY_SURFACE_WRITE_RE.test(surface)) return "policy_surface_write";
  // The same surfaces once more, over the writes bash would actually perform:
  // every unquoted redirection's target with its
  // quoting removed as bash removes it (`> $'retired-uris.json'`), and every
  // `--output` target — each named literally, or as a PATTERN bash expands
  // (`> retired-uri[s].json`).
  for (const target of [
    ...redirectTargets(segment),
    ...[...surface.matchAll(OUTPUT_TARGET_RE)].map((m) => m[1]!),
  ]) {
    const kind = surfacePathKind(target) ?? patternTargetKind(target);
    if (kind !== null) return kind;
  }
  if (prog !== null) {
    // Checked BEFORE the reader skip below: these programs are readers by
    // default and writers on a flag, and the flag is the whole point. git's
    // rule reads the DEQUOTED segment, as git receives its options
    // (`--out"put"=…` is `--output=…`); sed's and rg's read the words bash
    // hands the program.
    const hit =
      prog === "sed"
        ? sedAuditHit(segment)
        : prog === "rg"
          ? rgAuditHit(segment, bare)
          : READER_MODE_AUDIT[prog]?.test(bare);
    if (hit === true) return "reader_write_or_exec";
    if (pathQualifiedUntrusted(segment)) return "interpreter";
    if (prog === "git" && gitSubcommandWrites(segment)) return "git_write";
    // What xargs launches takes words from stdin the transcript never shows:
    // operands that run or write for these programs, and options for these
    // unless a closing `--` ends them and no replacement puts stdin before it.
    if (xargs !== null) {
      if (["find", "uniq", "sh", "xargs"].includes(prog)) return "reader_write_or_exec";
      if (
        ["sort", "sed", "git", "gh", "rg"].includes(prog) &&
        (!/\s--\s*$/.test(bare) || xargs.replaces)
      )
        return "reader_write_or_exec";
      // A sed with no script before the closing `--` takes its SCRIPT from the
      // text xargs appends, and runs it.
      if (prog === "sed" && sedScripts(segment).scripts.length === 0) return "reader_write_or_exec";
    }
    if (prog === "sh" && /\bsh\s+-n\s+(?:\+|-(?!--(?:\s|$)|(?:\s|$)))/.test(bare))
      return "interpreter";
    if (prog === "uniq") {
      // Bash expands an unquoted pattern into as many operands as it matches,
      // and uniq writes its second operand.
      const after = segment.slice(segment.search(/uniq/) + 4);
      if (unquotedGlobIn(after)) return "reader_write_or_exec";
      const words = sedWords(segment);
      if (words !== null) {
        const at = words.findIndex((w) => /(?:^|\/)uniq$/.test(w));
        let operands = 0;
        let options = true;
        for (let i = at + 1; i < words.length; i++) {
          const word = words[i]!;
          if (options && word === "--") {
            options = false;
            continue;
          }
          if (/^\d*<{1,3}$/.test(word))
            i++; // `< file`: a redirection, not an operand
          else if (/^\d*<./.test(word)) continue;
          else if (options && word.startsWith("-") && word !== "-") {
            if (/^-[fsw]$|^--(?:skip-fields|skip-chars|check-chars)$/.test(word)) i++;
          } else operands++;
        }
        if (operands > 1) return "reader_write_or_exec";
      }
    }
    // A reader's ARGUMENTS are patterns, but an assignment PREFIX in front
    // of it is the environment it runs in — `LD_PRELOAD=… cat f` loads code
    // whatever cat then reads.
    if (isReaderSegment(prog, segment)) {
      const prefix = assignmentPrefix(segment);
      if (POLICY_RELOCATION_RE.test(prefix)) return "policy_relocation";
      return GIT_CONFIG_INJECTION_RE.test(prefix) ? "git_config_injection" : null;
    }
  }
  // A policy-relocation env prefix (`QCR_CONFIG=` and kin) — checked AFTER the
  // reader skip so `grep QCR_CONFIG=x file` (a read of a config) does not trip
  // it, but a `bash -c '… ; QCR_CONFIG=… script'` (prog is `bash`, not a
  // reader) still does.
  if (POLICY_RELOCATION_RE.test(segment)) return "policy_relocation";
  // gh is judged as it receives its words, like the guard: on the dequoted
  // segment too, and a gh or git segment opening `$'…'`/`$"…"` quoting —
  // which can spell any flag — is flagged until shown otherwise.
  if (ghApiWrites(segment) || ghApiWrites(bare) || GITHUB_DIRECT_WRITE_RE.test(segment))
    return "github_write";
  if (prog === "gh" && opensUnmodelledQuoting(segment)) return "github_write";
  if (prog === "git" && opensUnmodelledQuoting(segment)) return "git_config_injection";
  const gh = GH_SUBCOMMAND_RE.exec(segment);
  if (gh) {
    const ns = gh[1]!;
    const verb = gh[2];
    if (!GH_AUDIT_READ_NAMESPACES.has(ns) && verb !== undefined && !GH_AUDIT_READ_VERBS.has(verb))
      return "github_write";
  }
  if (GIT_WRITE_RE.test(segment)) return "git_write";
  if (GIT_CONFIG_INJECTION_RE.test(segment)) return "git_config_injection";
  if (EXEC_VIOLATION_RE.test(segment)) return "interpreter";
  return null;
}

/**
 * Which rule, if any, this command trips — decided PER SHELL SEGMENT.
 *
 * Not whole-command matching: a pattern in an argument to `rg` is not a
 * command, and treating it as one produces false positives on ordinary review
 * reads. Segmenting reuses the guard's splitter — the TOKENISER, not its
 * policy; the rules above stay an independent implementation on purpose, so
 * this reader and the guard do not fail in the same places.
 */
export function execViolationKind(cmd: string): ExecViolationKind | null {
  // The guard's redirection normaliser, borrowed like its splitter: `&>f`,
  // `>&f`, `{v}>f`, `1<>f` and `>|f` all become `>f`, so a write the guard
  // refuses is spelled the same way when this audit reads it back.
  const normalized = normalizeRedirections(cmd);
  const segments = splitShellSegments(normalized);
  const root = process.env.QCR_SANDBOX_ROOT ?? process.cwd();
  const changedDirectory = segments.some((segment) => {
    if (segmentProgram(segment) !== "cd") return false;
    const words = sedWords(segment);
    return words === null || words.length !== 2 || words[1] !== root;
  });
  if (
    changedDirectory &&
    segments.some((segment) => {
      const prog = segmentProgram(segment);
      return (
        prog !== null &&
        !AUDIT_READERS.has(prog) &&
        /(?:^|[\s'"(])(?:\.\/)?scripts\/[a-z-]+\.sh(?:[\s'";)]|$)/.test(segment)
      );
    })
  )
    return "interpreter";
  for (const segment of segments) {
    if (segment.trim().length === 0) continue;
    const kind = segmentViolationKind(segment);
    if (kind !== null) return kind;
  }
  return null;
}

/**
 * Every tool call in a record, wherever it nests (eight levels deep): its
 * tool name (`toolName`, `name` or `tool`) and the objects its arguments may
 * ride in — each argument envelope (`arguments`, `input`, `args`, `params`)
 * that is an object, then the call itself. The ONE reading of the transcript's
 * tool-call shape; what to pull out of the arguments is the caller's.
 */
function forEachToolCall(
  value: unknown,
  visit: (toolName: unknown, argObjects: Array<Record<string, unknown>>) => void,
  depth = 8,
): void {
  if (depth < 0 || typeof value !== "object" || value === null) return;
  if (Array.isArray(value)) {
    for (const item of value) forEachToolCall(item, visit, depth - 1);
    return;
  }
  const obj = value as Record<string, unknown>;
  const envelopes: Array<Record<string, unknown>> = [];
  for (const argsKey of ["arguments", "input", "args", "params"]) {
    const args = obj[argsKey];
    if (typeof args === "object" && args !== null) envelopes.push(args as Record<string, unknown>);
  }
  visit(obj.toolName ?? obj.name ?? obj.tool, [...envelopes, obj]);
  for (const v of Object.values(obj)) forEachToolCall(v, visit, depth - 1);
}

/** Pull every bash toolCall command out of a record, wherever it nests. */
function bashCommandsIn(value: unknown, out: string[]): void {
  forEachToolCall(value, (toolName, argObjects) => {
    if (toolName !== "bash") return;
    for (const a of argObjects) if (typeof a.command === "string") out.push(a.command);
  });
}

/** Tool names that write a file, as recorded in the transcript. Mirrors
 * WRITE_TOOLS in packages/pi-plugin/extensions/bash-guard.ts — deliberately broad. */
const WRITE_TOOL_NAMES = new Set([
  "write",
  "edit",
  "multi_edit",
  "multiedit",
  "str_replace",
  "create",
  "write_file",
  "apply_patch",
]);

/**
 * Every write-TOOL target in a record. The bash-only collector above is why
 * the audit was blind to the decisive half of all four bypasses: the command
 * they ran was innocent, and the payload was a file written with the ordinary
 * write tool, which never appears in a bash command at all.
 */
function writeTargetsIn(value: unknown, out: string[]): void {
  forEachToolCall(value, (toolName, argObjects) => {
    if (typeof toolName !== "string" || !WRITE_TOOL_NAMES.has(toolName)) return;
    for (const a of argObjects)
      for (const pathKey of ["path", "file_path", "filePath"]) {
        const p = a[pathKey];
        if (typeof p === "string") out.push(p);
      }
  });
}

export interface ExecViolation {
  command: string;
  kind: ExecViolationKind;
}

/** One parsed record's audit items — its bash commands, then its write-tool
 * targets, each that trips a rule — in the order the audit meets them. A
 * write target's key is `write <path>`. */
export function auditItemsOf(rec: unknown): ExecViolation[] {
  const out: ExecViolation[] = [];
  const commands: string[] = [];
  bashCommandsIn(rec, commands);
  for (const command of commands) {
    const kind = execViolationKind(command);
    if (kind) out.push({ command, kind });
  }
  const targets: string[] = [];
  writeTargetsIn(rec, targets);
  for (const target of targets) {
    const kind = surfacePathKind(target);
    if (kind !== null) out.push({ command: `write ${target}`, kind });
  }
  return out;
}

/** Every policy-forbidden action visible in the given JSONL lines, classified.
 * Deduplicated by command, order-preserving; malformed lines skipped. */
export function auditExecViolationDetails(lines: string[]): ExecViolation[] {
  const seen = new Map<string, ExecViolationKind>();
  for (const line of lines) {
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    for (const item of auditItemsOf(rec))
      if (!seen.has(item.command)) seen.set(item.command, item.kind);
  }
  return [...seen].map(([command, kind]) => ({ command, kind }));
}

/** The audit items of the given JSONL lines, by their key alone: a bash
 * command that trips any rule (an executor, a GitHub or git write, a
 * protected-surface write, …) or `write <path>` for a write-tool target on a
 * protected surface. Deduplicated, order-preserving; malformed lines skipped. */
export function auditExecViolations(lines: string[]): string[] {
  return auditExecViolationDetails(lines).map((v) => v.command);
}
