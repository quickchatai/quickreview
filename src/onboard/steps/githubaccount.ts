// GitHub account — the wizard's GitHub question, and the whole of the
// own-account route.
//
// Two ways for the daemon to reach GitHub, and this step asks which
// (`github_auth`, answered as its input like topology's `choice`):
//
//   user  the person's OWN GitHub account — the gh sign-in already on this
//         machine (on a Boxes VM the Boxes GitHub connector signs gh in).
//         No App to create, no secrets to paste, any repo the account can
//         reach. Polling only: webhooks are delivered to Apps, so the
//         reconcile poll is the one trigger path. Reviews post AS the person,
//         as COMMENT events with the verdict stated in the body.
//   app   a GitHub App (the github_app step, order 40): its own bot identity,
//         webhooks, the trigger label. The step only records the answer: a
//         config.toml still on `auth = "user"` stays there, so the daemon
//         keeps a credential it can use, until app_slug_reconcile has the
//         App's own answer and moves auth, app_slug and bot_login at once.
//
// The DEFAULT is "user" whenever `gh auth token` works here: the person
// already signed in, and that is the fast path. Without a working gh and no
// answer, the step offers both and records nothing — it never picks the App
// route for anyone.
//
// The "user" route, end to end (each a ✓/✗ line):
//   1. the token, through the same code as `qcr github-token sync`
//      (src/githubtoken.ts): `gh auth token` with the gh THIS environment
//      resolves, then `GET /user` for the login. The login and the token's
//      kind are reported, never the token. It is held in memory until every
//      check below has passed, and only then written to
//      `<secrets>/github_token` (atomically, 0600): the daemon reads that
//      file, so a run that stops short leaves the credential it runs on as
//      it was;
//   2. the repo: picked from the repos the account reaches (`repo` input; the
//      15 most recently pushed are offered), then `GET /repos/{o}/{r}` proves
//      the account can read it. A repo given that does not parse is refused
//      as itself, never swapped for an earlier one;
//   3. the trigger labels, created exactly as the github_app step creates them
//      (label DEFINITIONS, POST /repos/{o}/{r}/labels — not a MutationKind:
//      never a review, a PR label, a comment or a push) with the person's
//      token, when the account may (triage or better); otherwise skipped with
//      the reason, since "review this one PR now" needs no label;
//   4. the config edits, made in memory and parsed back: a result the TOML
//      parser refuses, or that does not read back as the route, is never
//      written. An existing config.toml that cannot be read is refused, never
//      replaced by the template;
//   5. the token file, written;
//   6. the refresher: an idempotent user crontab entry every 20 minutes,
//      running absolute node + the built bin's front door (dist/src/qcrbin.js,
//      which runs the refresh without the state store's optional SQLite
//      driver) with `--gh <the resolved gh>`, `--login <the login>` (it
//      writes that account's token or nothing, so a gh switched to another
//      account never replaces the reviewer's credential), on the server route
//      `--push <the ssh alias>` (each proven token is also shipped to the
//      server's copy, which the daemon there reads: src/githubtoken.ts
//      `pushTokenToServer`) and the secrets dir (cron's PATH and env are not
//      the wizard's), one entry per secrets dir so two installs keep one
//      each. A
//      token read from GH_TOKEN / GITHUB_TOKEN gets no entry: a scheduled job
//      does not see the variable, so it would have nothing to refresh from.
//      No crontab ⇒ said plainly, with what lapses (a `ghu_` token in 8 h)
//      and the manual command;
//   7. config.toml: `[github] auth = "user"`, `bot_login = <login>`,
//      `app_slug = ""`, and `[ingress] shape = "polling"` (the route forbids any
//      other shape, so the file is never left in a state the loader refuses).
//
// The step stays enabled on both routes, so it can always switch: github_app
// and app_slug_reconcile are enabled only off the own-account route. This
// step (order 33) is the one that answers.
//
// verify() re-checks reality: the token file and its mode, `GET /user` with
// it, config.toml, this install's crontab entry, the repo config.toml now
// names, a config delivery still owed, and — on the server route, where the
// daemon reads the copy the deploy shipped and the refresh keeps current —
// whether that copy signs in, asked in the daemon's container (`qcr
// github-token check`, no token in its line): a push that keeps failing
// shows there. An entry that does not ship to this install's server is stale.
import {
  CHOICE_KEYS,
  GITHUB_AUTH_CHOICES,
  REPO_SLUG_RE,
  githubAuthOf,
  memberOf,
  type GithubAuth,
} from "../choices.js";
import {
  readTextOrNull,
  writeAtomic,
  type CheckResult,
  type OnboardingStep,
  type StepContext,
  type StepReport,
} from "../engine.js";
import {
  CRON_MARKER,
  GITHUB_TOKEN_FILE,
  cronEntryState,
  cronLine,
  defaultCliPath,
  githubLogin,
  installCronEntry,
  parseCheckLine,
  proveGithubToken,
  readPersonToken,
  resolveGhPath,
  syncCommandLine,
  writeProvenToken,
  type TokenKind,
} from "../../githubtoken.js";
import { tomlValueAt } from "../toml.js";
import { configExamplePathFor } from "./llmauth.js";
import { configDeliveryChecks, deliverConfigChange } from "./configdelivery.js";
import { api, ensureLabel, labelSpecs, parseRepoSlug, type RepoSlug } from "./githubapp.js";
import {
  ingressBlock,
  optionFor,
  patchTomlSection,
  readTomlKey,
  secretsDirFor,
  setTomlKey,
} from "./ingress.js";
import { sshAliasOf, topologyOf } from "./topology.js";
import { stackTransportFor } from "./transport.js";
import { parse as parseToml } from "smol-toml";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const GITHUB_ACCOUNT_STEP_ID = "github_account";

/** A string input or choice, else "" — never an object's stringification. */
function textOf(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Asked in the daemon's container on the server route: does the token file
 * it reads sign in? One JSON line back, with no token in it. */
export const DAEMON_TOKEN_CHECK: readonly string[] = [
  "node",
  "dist/src/cli.js",
  "github-token",
  "check",
];

/** How many of the account's repos the offer lists. */
export const REPO_OFFER_SIZE = 15;

export interface GithubAccountStepOptions {
  apiBase?: string;
  /** Where GH_TOKEN / GITHUB_TOKEN are read when there is no gh. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Secrets dir; default: the one resolution every step uses. */
  secretsDir?: string;
  /** Absolute node and qcr entry for the crontab entry; default: this
   * node and the built bin's front door (`defaultCliPath`). */
  nodePath?: string;
  cliPath?: string;
}

function log(ctx: StepContext, line: string): void {
  ctx.adapters.log?.(`${GITHUB_ACCOUNT_STEP_ID}: ${line}`);
}

function routeAnswer(input: Readonly<Record<string, unknown>>): GithubAuth | null {
  const raw = textOf(input.github_auth).trim().toLowerCase();
  if (raw === "own" || raw === "account" || raw === "personal" || raw === "me") return "user";
  if (raw === "github_app" || raw === "github-app") return "app";
  return memberOf(GITHUB_AUTH_CHOICES, raw);
}

/** "owner/name", a github.com URL of the repo (or of anything inside it). */
export function parseRepoAnswer(value: unknown): RepoSlug | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  const url =
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:[/?#].*)?$/.exec(
      v,
    );
  if (url) return parseRepoSlug(`${url[1]}/${url[2]}`);
  return parseRepoSlug(v.replace(/\.git$/, ""));
}

interface RepoRow {
  full_name: string;
  pushed_at: string;
  private: boolean;
  canPush: boolean;
}

/** The repos the account reaches, most recently pushed first. */
export async function listAccountRepos(
  fetchFn: typeof fetch,
  apiBase: string,
  token: string,
): Promise<{ rows: RepoRow[]; problem: string }> {
  const r = await api(
    fetchFn,
    `${apiBase}/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  if (r.status !== 200 || !Array.isArray(r.body))
    return { rows: [], problem: `GET /user/repos answered HTTP ${r.status}` };
  const rows: RepoRow[] = [];
  for (const raw of r.body as Array<Record<string, unknown>>) {
    if (typeof raw.full_name !== "string" || raw.archived === true) continue;
    const perms = (raw.permissions ?? {}) as Record<string, unknown>;
    rows.push({
      full_name: raw.full_name,
      pushed_at: typeof raw.pushed_at === "string" ? raw.pushed_at : "",
      private: raw.private === true,
      canPush: perms.push === true || perms.admin === true || perms.maintain === true,
    });
  }
  rows.sort((a, b) => b.pushed_at.localeCompare(a.pushed_at));
  return { rows, problem: "" };
}

export interface RepoAccess {
  ok: boolean;
  /** May the account create label definitions (triage or better)? */
  canLabel: boolean;
  check: CheckResult;
}

/** `GET /repos/{o}/{r}` with the person's token: can they read it, and may
 * they manage its labels? A read proves nothing about posting: what the token
 * may write is its own scope, which this call does not show. */
export async function repoAccess(
  fetchFn: typeof fetch,
  apiBase: string,
  token: string,
  repo: RepoSlug,
): Promise<RepoAccess> {
  const slug = `${repo.owner}/${repo.name}`;
  const r = await api(fetchFn, `${apiBase}/repos/${repo.owner}/${repo.name}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (r.status === 404 || r.status === 403)
    return {
      ok: false,
      canLabel: false,
      check: {
        name: "repo access",
        ok: false,
        detail:
          `your account cannot see ${slug} (HTTP ${r.status}) — check the spelling, or ask for access to it. If it belongs to ` +
          "an organisation that restricts third-party access, the org must allow the GitHub CLI (or your Boxes connector)",
      },
    };
  if (r.status !== 200)
    return {
      ok: false,
      canLabel: false,
      check: {
        name: "repo access",
        ok: false,
        detail: `could not read ${slug} with your account (HTTP ${r.status}) — run this step again`,
      },
    };
  const body = (r.body ?? {}) as Record<string, unknown>;
  const perms = (body.permissions ?? {}) as Record<string, unknown>;
  if (body.archived === true)
    return {
      ok: false,
      canLabel: false,
      check: {
        name: "repo access",
        ok: false,
        detail: `${slug} is archived — nobody can comment on its pull requests; pick another repository`,
      },
    };
  const pull = perms.pull === true || perms.triage === true || perms.push === true;
  const canLabel =
    perms.triage === true || perms.push === true || perms.maintain === true || perms.admin === true;
  if (!pull && Object.keys(perms).length > 0)
    return {
      ok: false,
      canLabel: false,
      check: {
        name: "repo access",
        ok: false,
        detail: `your account can see ${slug} but has no read access to it, so it cannot review there — ask for access`,
      },
    };
  return {
    ok: true,
    canLabel,
    check: {
      name: "repo access",
      ok: true,
      detail: `your account can read ${slug}${canLabel ? " and manage its labels" : ""}`,
    },
  };
}

function offerRoutes(ghWorks: boolean): CheckResult {
  return {
    name: "github_auth",
    ok: false,
    detail:
      "How should the reviewer reach GitHub? Read both out, then run this step again with the answer.\n" +
      "  user: your own GitHub account (RECOMMENDED, fastest) — the gh sign-in on this machine; no App to create, any repo " +
      "you can reach. It checks for work by polling (no webhooks), and reviews post as you, as comments that state the verdict.\n" +
      "  app: a GitHub App — its own bot identity, webhooks and the trigger label; you create and install it in a browser.\n" +
      (ghWorks
        ? ""
        : 'No working gh sign-in was found here (`gh auth token` gave nothing), so for "user" sign in first with ' +
          "`gh auth login` — or set GH_TOKEN — then run this step again.\n") +
      'Call this step with github_auth: "user" or github_auth: "app".',
  };
}

/** The config edits the "user" route owns. Returns the new text, or a reason.
 * The edits are text surgery, so the result is parsed back before anyone
 * writes it: a spelling the surgery missed (a key or table it then adds a
 * second time, which the loader refuses) is a reason, never a file. */
function userConfig(text: string, login: string): string | string[] {
  const wanted = [
    ["github", "auth", "user"],
    ["github", "bot_login", login],
    ["github", "app_slug", ""],
    ["ingress", "shape", "polling"],
  ] as const;
  let next: string | null = text;
  for (const [section, key, value] of wanted) {
    if (section === "github") next = next === null ? null : setTomlKey(next, section, key, value);
  }
  if (next === null) return ["config.toml has no [github] table to write the route into"];
  const polling = optionFor("polling")!;
  next = patchTomlSection(next, "ingress", ingressBlock(polling));
  let parsed: unknown;
  try {
    parsed = parseToml(next);
  } catch (err) {
    return [
      `config.toml would not parse after this step's edits (${err instanceof Error ? err.message.split("\n")[0] : String(err)}), ` +
        "so nothing was written — check its [github] and [ingress] tables for a spelling this step cannot edit, " +
        'or set [github] auth = "user", bot_login, app_slug = "" and [ingress] shape = "polling" by hand',
    ];
  }
  const off = wanted.filter(([section, key, value]) => tomlValueAt(parsed, section, key) !== value);
  if (off.length > 0)
    return [
      `config.toml would not read back as this route after this step's edits (${off.map(([s, k]) => `[${s}] ${k}`).join(", ")}), ` +
        "so nothing was written — set those by hand, or check how they are spelled there",
    ];
  return next;
}

/** Read config.toml, seeding it from the shipped template on a fresh install:
 * no earlier step writes one (the model step, order 30, writes no file). Only
 * a config.toml that does not exist is a fresh install: one that exists and
 * cannot be read is refused, never replaced by the template. */
function configText(ctx: StepContext): { text: string | null; seeded: boolean; detail: string } {
  const path = ctx.adapters.paths.configPath;
  try {
    return { text: readFileSync(path, "utf8"), seeded: false, detail: "" };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT")
      return {
        text: null,
        seeded: false,
        detail: `${path} exists but cannot be read (${code ?? String(err)}) — nothing was written; fix its permissions and run this step again`,
      };
  }
  const example = readTextOrNull(configExamplePathFor(ctx.adapters.paths.stateDir));
  if (example === null)
    return {
      text: null,
      seeded: false,
      detail: `neither ${path} nor config.example.toml exists — is this a complete QuickReview install?`,
    };
  return { text: example, seeded: true, detail: "" };
}

function mode(path: string): number | null {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return null;
  }
}

function cronNote(kind: TokenKind, manual: string): string {
  const lapse =
    kind.prefix === "ghu_" || kind.prefix === "ghs_"
      ? `Your token is a ${kind.prefix} token, which GitHub expires within 8 hours: without a refresh the reviewer loses ` +
        "GitHub access then, until you run the command below again."
      : kind.expires === false
        ? `Your token is a ${kind.prefix} token, which does not expire — nothing lapses; run the command below only after you sign in again.`
        : `Your token is a ${kind.prefix} token; if it has an expiry, the reviewer loses GitHub access when it lapses.`;
  return `${lapse} The refresh command, to run by hand or from any scheduler:\n    ${manual}`;
}

export function githubAccountStep(opts: GithubAccountStepOptions = {}): OnboardingStep {
  const apiBase = opts.apiBase ?? "https://api.github.com";
  const env = opts.env ?? process.env;

  function secretsDir(ctx: StepContext): string {
    return opts.secretsDir ?? secretsDirFor(ctx.adapters, ctx.choices);
  }

  /** The server the refresh ships the token to: the server route's ssh
   * alias, else none. */
  function pushTo(ctx: StepContext): string | null {
    return topologyOf(ctx.choices) === "vm" ? sshAliasOf(ctx.choices) || null : null;
  }

  /** The refresh's command words: absolute node and the bin's front door,
   * the gh, the login, the server it ships to, the secrets dir. */
  function refreshWords(ctx: StepContext, gh: string | null, login: string | null) {
    return {
      node: opts.nodePath ?? process.execPath,
      cli: opts.cliPath ?? defaultCliPath(),
      gh,
      login,
      push: pushTo(ctx),
      secretsDir: secretsDir(ctx),
    };
  }

  async function runUser(ctx: StepContext, switching: boolean): Promise<StepReport> {
    const checks: CheckResult[] = [];
    if (switching)
      checks.push({
        name: "route",
        ok: true,
        detail:
          "switched to your own account. Your App and its secrets are left exactly where they are — nothing is deleted; " +
          'switching back is this step with github_auth: "app"',
      });
    const dir = secretsDir(ctx);

    // 1. the token, read and proven through the one sync implementation, and
    //    held in memory: it reaches the file only once every check below has
    //    passed, because the daemon reads that file.
    const gh = await resolveGhPath(ctx.adapters.runner);
    log(ctx, `reading your GitHub sign-in (${gh ?? "gh on PATH"}, then GH_TOKEN/GITHUB_TOKEN)`);
    const proven = await proveGithubToken({
      runner: ctx.adapters.runner,
      env,
      fetch: ctx.adapters.fetch,
      gh,
      apiBase,
    });
    if (!proven.ok) {
      checks.push({ name: "token", ok: false, detail: proven.problem });
      return { ok: false, checks };
    }
    const login = proven.login;
    const token = proven.token;
    checks.push({
      name: "token",
      ok: true,
      detail:
        `signed in as ${login} — a ${proven.kind.prefix} ${proven.kind.label}${proven.expiry ? `, expiring ${proven.expiry}` : ""}` +
        ". The token itself is never shown or logged",
    });

    // 2. the repo. One given now is the answer even when it does not parse:
    //    an earlier answer would be checked (and labelled) in its place.
    const recorded = ctx.choices[CHOICE_KEYS.accountRepo];
    const currentText = readTextOrNull(ctx.adapters.paths.configPath);
    const configured = currentText ? readTomlKey(currentText, "github", "repo") : null;
    const typed = typeof ctx.input.repo === "string" && ctx.input.repo.trim() !== "";
    const repo = typed
      ? parseRepoAnswer(ctx.input.repo)
      : (parseRepoAnswer(recorded) ??
        (configured && REPO_SLUG_RE.test(configured) ? parseRepoSlug(configured) : null));
    if (repo === null) {
      const listed = await listAccountRepos(ctx.adapters.fetch, apiBase, token);
      const offer = listed.rows
        .slice(0, REPO_OFFER_SIZE)
        .map(
          (r) =>
            `  ${r.full_name}${r.private ? " (private)" : ""}${r.canPush ? "" : " (read only)"}`,
        );
      checks.push({
        name: "repo",
        ok: false,
        detail:
          (typed
            ? `"${String(ctx.input.repo)}" is not a repository — give it as "owner/name" or its GitHub URL.\n`
            : "") +
          (offer.length > 0
            ? `Which repository should the reviewer review? Your ${offer.length} most recently pushed:\n${offer.join("\n")}\n`
            : `Which repository should the reviewer review?${listed.problem ? ` (the list could not be read: ${listed.problem})` : ""}\n`) +
          'Run this step again with repo: "owner/name" (any repo your account can read, listed or not).',
      });
      return {
        ok: false,
        checks,
        data: { route: "user", login, token_kind: proven.kind.prefix, gh_path: gh },
      };
    }
    const access = await repoAccess(ctx.adapters.fetch, apiBase, token, repo);
    checks.push(access.check);
    if (!access.ok) return { ok: false, checks };

    // 3. the trigger labels — the github_app step's own idempotent creation.
    if (access.canLabel) {
      for (const label of labelSpecs(currentText, ctx.choices))
        checks.push(await ensureLabel(ctx.adapters.fetch, apiBase, token, repo, label, true));
    } else {
      checks.push({
        name: "labels",
        ok: true,
        detail:
          `your account cannot manage labels on ${repo.owner}/${repo.name}, so the trigger labels were not created. Nothing ` +
          "needs them now — the last step reviews one PR directly. A maintainer can create them later for label-triggered reviews",
      });
    }
    if (!checks.every((c) => c.ok)) return { ok: false, checks };

    // 4. the config the route owns, made and parsed back before anything is
    //    written.
    const source = configText(ctx);
    if (source.text === null) {
      checks.push({ name: "config", ok: false, detail: source.detail });
      return { ok: false, checks };
    }
    const next = userConfig(source.text, login);
    if (Array.isArray(next)) {
      checks.push({ name: "config", ok: false, detail: next.join("; ") });
      return { ok: false, checks };
    }

    // 5. the token file: every check above passed.
    const written = writeProvenToken(dir, proven);
    if (!written.ok) {
      checks.push({ name: "token-file", ok: false, detail: written.problem });
      return { ok: false, checks };
    }
    checks.push({
      name: "token-file",
      ok: true,
      detail: `written to ${written.path} (0600)`,
    });

    // 6. the refresher. Pinned to the account just proven: the refresh
    // writes that account's token or nothing, whichever account gh is
    // switched to later. On the server route it also ships the token to the
    // server's copy, the one the daemon there reads.
    const words = refreshWords(ctx, gh, login);
    const manual = syncCommandLine(words);
    let cron: string;
    if (ctx.adapters.host.inContainer) {
      cron = "skipped";
      checks.push({
        name: "refresh",
        ok: true,
        detail:
          "this wizard runs inside a container, where a crontab entry would not outlive it — add the refresh on the host " +
          `instead. ${cronNote(proven.kind, manual)}`,
      });
    } else if (proven.source !== "gh") {
      // A scheduled job does not see this shell's environment: the entry
      // would find no credential and refresh nothing.
      cron = "skipped";
      const variable = proven.source.slice("env:".length);
      checks.push({
        name: "refresh",
        ok: true,
        detail:
          `your token came from ${variable}, which a scheduled job does not see, so no crontab entry was installed — it ` +
          `would have no credential to refresh from. Run the command below in a shell where ${variable} is set, or sign in ` +
          `with \`gh auth login\` and run this step again for an automatic refresh. ${cronNote(proven.kind, manual)}`,
      });
    } else {
      const outcome = await installCronEntry({
        runner: ctx.adapters.runner,
        line: cronLine(words),
        scratchDir: join(ctx.adapters.paths.stateDir, "onboarding"),
      });
      cron = outcome.kind;
      if (outcome.kind === "installed" || outcome.kind === "unchanged")
        checks.push({
          name: "refresh",
          ok: true,
          detail:
            `${outcome.kind === "installed" ? "added" : "already present:"} a user crontab entry that refreshes the token file every ` +
            `20 minutes (marked "${CRON_MARKER}"), running ${gh ?? "gh from PATH"} — the gh this wizard found signed in` +
            (words.push
              ? `; it also ships each proven token to ${words.push}, whose daemon reads its own copy (over ssh with BatchMode: ` +
                "from cron, without your ssh agent, so the alias needs a key ssh can use on its own)"
              : ""),
        });
      else if (outcome.kind === "no-crontab")
        checks.push({
          name: "refresh",
          ok: true,
          detail: `this machine has no \`crontab\`, so no automatic refresh was installed. ${cronNote(proven.kind, manual)}`,
        });
      else
        checks.push({
          name: "refresh",
          ok: false,
          detail: `could not install the refresh entry (${outcome.detail}). ${cronNote(proven.kind, manual)}`,
        });
    }

    // 7. the config.
    const changed = source.seeded || next !== source.text;
    if (changed) writeAtomic(ctx.adapters.paths.configPath, next);
    checks.push({
      name: "config",
      ok: true,
      detail:
        `[github] auth = "user", bot_login = "${login}", app_slug = "" and [ingress] shape = "polling" ` +
        `${changed ? `written to ${ctx.adapters.paths.configPath}` : "already in place"} — no App secrets are needed on this route`,
    });
    const delivery = await deliverConfigChange(
      ctx,
      undefined,
      (changed && !source.seeded) || ctx.data.restart_owed === true,
      GITHUB_ACCOUNT_STEP_ID,
    );
    checks.push(...delivery.checks);

    const slug = `${repo.owner}/${repo.name}`;
    ctx.recordChoice(CHOICE_KEYS.githubAuth, "user");
    ctx.recordChoice(CHOICE_KEYS.accountLogin, login);
    ctx.recordChoice(CHOICE_KEYS.accountRepo, slug);
    ctx.recordChoice(CHOICE_KEYS.botLogin, login);
    return {
      ok: checks.every((c) => c.ok),
      checks,
      data: {
        route: "user",
        login,
        repo: slug,
        token_kind: proven.kind.prefix,
        cron,
        gh_path: gh,
        labels: access.canLabel,
        restart_owed: delivery.restartOwed,
      },
    };
  }

  async function verifyUser(ctx: StepContext): Promise<StepReport> {
    const checks: CheckResult[] = [];
    const dir = secretsDir(ctx);
    const path = join(dir, GITHUB_TOKEN_FILE);
    const token = (readTextOrNull(path) ?? "").trim();
    if (token === "") {
      return {
        ok: false,
        checks: [
          {
            name: "token",
            ok: false,
            detail: `${path} is missing or empty — run this step (or \`qcr github-token sync\`) to write it`,
          },
        ],
      };
    }
    const m = mode(path);
    checks.push(
      m !== null && (m & 0o077) === 0
        ? {
            name: "token-file",
            ok: true,
            detail: `${path} is private to you (mode ${m.toString(8)})`,
          }
        : {
            name: "token-file",
            ok: false,
            detail: `${path} is readable by others (mode ${m?.toString(8) ?? "unknown"}) — \`chmod 600 ${path}\`, or run this step again`,
          },
    );
    const who = await githubLogin(ctx.adapters.fetch, token, apiBase);
    const login = textOf(ctx.choices[CHOICE_KEYS.accountLogin]);
    checks.push(
      !who.ok
        ? {
            name: "token",
            ok: false,
            detail: `the token in ${path} no longer works (${who.detail}) — run \`qcr github-token sync\` or this step again`,
          }
        : login !== "" && who.login !== login
          ? {
              name: "token",
              ok: false,
              detail: `the token file is ${who.login}'s, but onboarding recorded ${login} — run this step again`,
            }
          : { name: "token", ok: true, detail: `the token file signs in as ${who.login}` },
    );
    const text = readTextOrNull(ctx.adapters.paths.configPath) ?? "";
    const auth = readTomlKey(text, "github", "auth");
    const bot = readTomlKey(text, "github", "bot_login");
    checks.push(
      auth === "user" && (login === "" || bot === login)
        ? { name: "config", ok: true, detail: `[github] auth = "user", bot_login = "${bot ?? ""}"` }
        : {
            name: "config",
            ok: false,
            detail: `config.toml says auth = ${JSON.stringify(auth ?? "(absent: app)")}, bot_login = ${JSON.stringify(bot ?? "")} — run this step again`,
          },
    );
    const gh = typeof ctx.data.gh_path === "string" ? ctx.data.gh_path : null;
    if (ctx.data.cron === "installed" || ctx.data.cron === "unchanged") {
      const push = pushTo(ctx);
      const state = await cronEntryState(ctx.adapters.runner, gh, dir, login || null, push);
      checks.push(
        state === "present"
          ? {
              name: "refresh",
              ok: true,
              detail: `the crontab refresh entry is in place (${gh ?? "gh from PATH"})`,
            }
          : {
              name: "refresh",
              ok: false,
              detail:
                state === "stale"
                  ? `the crontab refresh entry is not this install's: it runs a different gh than ${gh ?? "gh from PATH"}, ` +
                    `does not refresh ${login || "the recorded account"}'s token only, or ` +
                    (push
                      ? `does not ship it to ${push}, whose daemon reads its own copy`
                      : "ships it to a server this install does not use") +
                    " — run this step again"
                  : "the crontab refresh entry is gone — run this step again to put it back",
            },
      );
    }
    // The repo the daemon reviews is the one config.toml names; the recorded
    // answer stands in only while the file names none.
    const configuredRepo = readTomlKey(text, "github", "repo")?.trim() ?? "";
    const repo =
      configuredRepo !== ""
        ? parseRepoSlug(configuredRepo)
        : parseRepoAnswer(ctx.choices[CHOICE_KEYS.accountRepo]);
    if (configuredRepo !== "" && repo === null)
      checks.push({
        name: "repo access",
        ok: false,
        detail: `config.toml [github] repo is "${configuredRepo}", which is not "owner/name" — the daemon reviews exactly that value; fix it there`,
      });
    else if (repo && who.ok)
      checks.push((await repoAccess(ctx.adapters.fetch, apiBase, token, repo)).check);
    if (topologyOf(ctx.choices) === "vm") checks.push(await daemonTokenCheck(ctx, login));
    checks.push(...configDeliveryChecks(ctx));
    return { ok: checks.every((c) => c.ok), checks };
  }

  /** On the server route the daemon reads its own copy of the token file —
   * the one the deploy shipped, which this machine's refresh then keeps
   * current by shipping each proven token there. Its container is asked
   * whether that copy signs in, and as whom; the answer carries a login and
   * a token kind, never the token. A push that failed shows here. */
  async function daemonTokenCheck(ctx: StepContext, login: string): Promise<CheckResult> {
    const transport = stackTransportFor(ctx);
    const gh = typeof ctx.data.gh_path === "string" ? ctx.data.gh_path : null;
    const ship =
      `the crontab refresh ships this machine's token there every 20 minutes: run \`${syncCommandLine(refreshWords(ctx, gh, login || null))}\` ` +
      "to ship it now and see why a push fails (its ssh runs with BatchMode, and from cron without your ssh agent), " +
      'or ship it with the vm_deploy step, mode "provision"';
    const state = await transport.daemonState();
    if (state.state === "unknown")
      return {
        name: "daemon-token",
        ok: false,
        detail: `could not ask the daemon ${transport.where} which token it reads (${state.detail}) — restore access and run this step again`,
      };
    if (state.state === "stopped")
      return {
        name: "daemon-token",
        ok: true,
        detail: `the daemon is not running ${transport.where}, so it holds no token yet — the deploy ships this machine's token file to it, and the refresh keeps that copy current`,
      };
    const r = await transport.exec(DAEMON_TOKEN_CHECK);
    const said = parseCheckLine(r.stdout);
    if (said === null)
      return {
        name: "daemon-token",
        ok: false,
        detail: `the daemon ${transport.where} gave no answer about its token (exit ${r.code}${(r.stderr || r.stdout).trim() ? `: ${(r.stderr || r.stdout).trim().slice(0, 200)}` : ""}) — run this step again`,
      };
    if (!said.ok)
      return {
        name: "daemon-token",
        ok: false,
        detail: `the token the daemon reads ${transport.where} does not work (${said.problem}) — ${ship}`,
      };
    if (login !== "" && said.login !== login)
      return {
        name: "daemon-token",
        ok: false,
        detail: `the token the daemon reads ${transport.where} signs in as ${said.login}, but onboarding recorded ${login} — ${ship}`,
      };
    return {
      name: "daemon-token",
      ok: true,
      detail: `the token the daemon reads ${transport.where} signs in as ${said.login} (a ${said.kind} token)`,
    };
  }

  return {
    id: GITHUB_ACCOUNT_STEP_ID,
    title: "GitHub: your own account, or a GitHub App",
    explain:
      "How the reviewer reaches GitHub. The fast path is your own account — the gh sign-in already on this machine (a Boxes " +
      "VM has one): no App to create, nothing to paste, any repo you can reach; it polls for work, and its reviews post as " +
      "you, as comments stating the verdict. The alternative is a GitHub App (webhooks, its own bot identity). Call this tool " +
      "with no arguments: where gh is signed in it goes straight down the own-account route, saves your token (0600, never " +
      "shown), sets up its refresh, and lists your repositories to pick one from — then call it again with repo.",
    // 33: after the model step (30), which writes no file, BEFORE the interview (35)
    // — which asks the App questions only on the App route and reads the
    // repo and login this step records — and before the App step (40).
    order: 33,
    // Enabled on both routes: this step is where the route is switched, either
    // way, so an App route on record must not lock it.
    parameters: {
      type: "object",
      properties: {
        github_auth: {
          type: "string",
          enum: GITHUB_AUTH_CHOICES,
          description:
            '"user" = your own GitHub account (recommended; the default when gh is signed in here); "app" = a GitHub App. ' +
            "Omit to take the default.",
        },
        repo: {
          type: "string",
          description:
            'The repository to review, "owner/name" or its GitHub URL. Omit on the first call to get your recent repositories listed.',
        },
      },
    },

    async run(ctx): Promise<StepReport> {
      const recorded = githubAuthOf(ctx.choices);
      const answered = routeAnswer(ctx.input);
      const typed =
        typeof ctx.input.github_auth === "string" && ctx.input.github_auth.trim() !== "";
      if (typed && answered === null) return { ok: false, checks: [offerRoutes(true)] };
      let route = answered ?? recorded;
      let defaulted = false;
      if (route === null) {
        // The default: "user" where this machine's gh is signed in.
        const gh = await resolveGhPath(ctx.adapters.runner);
        const probe = await readPersonToken({ runner: ctx.adapters.runner, env: {}, gh });
        if (!probe.ok) return { ok: false, checks: [offerRoutes(false)] };
        route = "user";
        defaulted = true;
      }
      const switching = recorded !== null && recorded !== route;
      if (route === "app") {
        ctx.recordChoice(CHOICE_KEYS.githubAuth, "app");
        const checks: CheckResult[] = [
          {
            name: "route",
            ok: true,
            detail:
              "a GitHub App — the github_app step creates it next (one click in your browser), installs it on your repo and " +
              "creates the trigger labels",
          },
        ];
        // config.toml is what the daemon runs on. Moving its auth line now,
        // before the App's credentials exist, would boot the daemon at its
        // next restart with no credential at all — so this step leaves the
        // file alone, and app_slug_reconcile moves it once GitHub answers
        // for the App: auth, app_slug and bot_login in one write.
        const text = readTextOrNull(ctx.adapters.paths.configPath);
        if (text !== null && readTomlKey(text, "github", "auth") === "user")
          checks.push({
            name: "config",
            ok: true,
            detail:
              '[github] auth stays "user" for now: the reviewer keeps running on your own account until the App exists. ' +
              "The github_app step creates it, then app_slug_reconcile moves config.toml to it (auth, app_slug and bot_login " +
              "together) and restarts the daemon. Your token file is left in place",
          });
        return { ok: true, checks, data: { route: "app" } };
      }
      const report = await runUser(ctx, switching);
      if (defaulted)
        report.checks.unshift({
          name: "route",
          ok: true,
          detail:
            'your own GitHub account (the default: gh is signed in here). For a GitHub App instead, run this step with github_auth: "app"',
        });
      return report;
    },

    async verify(ctx): Promise<StepReport> {
      const route = githubAuthOf(ctx.choices);
      if (route === "user") return verifyUser(ctx);
      if (route === "app")
        return {
          ok: true,
          checks: [
            {
              name: "route",
              ok: true,
              detail: "the GitHub App route — the github_app step verifies the App",
            },
          ],
        };
      // Unanswered: a checklist from before the question existed, whose App
      // credentials are on disk, is the App route in all but the record.
      const dir = secretsDir(ctx);
      const legacyApp = ["app_id", "app.pem", "webhook_secret"].every((f) =>
        existsSync(join(dir, f)),
      );
      return legacyApp
        ? {
            ok: true,
            checks: [
              {
                name: "route",
                ok: true,
                detail: `App credentials are in ${dir}, so this install is on the GitHub App route; run this step to record it or to switch`,
              },
            ],
          }
        : {
            ok: false,
            checks: [
              { name: "github_auth", ok: false, detail: "not answered yet — run this step" },
            ],
          };
    },
  };
}
