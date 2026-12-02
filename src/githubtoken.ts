// The host-side GitHub token refresher — `qcr github-token sync`.
//
// On the own-account route (`[github] auth = "user"`) the daemon runs on the
// person's own GitHub credential instead of a GitHub App, and that credential
// reaches it as ONE FILE: `<secrets dir>/github_token`, mode 0600, the token
// alone with no newline, rewritten atomically. Never env, never argv: the
// daemon's UserTokenSource re-reads the file, and nothing here hands it a
// token any other way.
//
// This module is the only writer of that file. It runs on the HOST, as the
// person, where their GitHub sign-in lives:
//
//   1. the token comes from `gh auth token` — the gh binary the wizard
//      resolved (`--gh <abs path>`, recorded at onboarding because cron's PATH
//      is not the wizard's: on a Boxes VM the signed-in gh is the broker
//      wrapper in /usr/local/bin, and a /usr/bin/gh beside it has no login) —
//      or, when there is no gh at all, from GH_TOKEN / GITHUB_TOKEN;
//   2. `GET /user` with it proves it works and names the login — and, for a
//      refresh pinned to its reviewer (`--login <login>`, recorded at
//      onboarding), that it is THAT account: a gh switched to another account
//      never hands the reviewer someone else's credential;
//   3. only then is the file rewritten (tmp + rename, 0600 under a 0700 dir).
//
// It prints the login and the token's KIND (ghu_/gho_/ghp_/github_pat_), and
// the expiry GitHub states for it, never the token: no line this module
// produces carries a token value.
//
// The wizard installs a user crontab entry that runs this every 20 minutes,
// through the bin's front door (dist/src/qcrbin.js), which routes the verb
// without the state store's optional SQLite driver. It is marked `# qcr
// github-token sync` so a re-run for the same secrets dir replaces it instead
// of adding a second (another install's entry, with its own secrets dir, is
// left alone). Boxes' gh hands out an 8 h `ghu_` token
// from its broker, so there the refresh is what keeps the reviewer signed in;
// a `gho_`/`ghp_` token does not expire and the entry is merely harmless.
//
// On the server route (`--push <ssh alias>`, recorded at onboarding) the
// daemon reads its own copy of the file, `<SANDBOX_ROOT>/secrets/github_token`
// on the server, which `deploy.sh provision` ships. The same refresh ships the
// token there too, once it is proven and written here: `ssh -o BatchMode=yes
// <alias> sudo -n sh -c <pushScript>`, the token on ssh's stdin and nowhere
// else. The server's half replaces only the file the deploy placed, keeping
// its owner and mode, and refuses a server the deploy never shipped one to.
// A push that fails is said in the sync's line and its exit code; the wizard's
// verify asks the server's daemon whether its copy signs in.
//
// The daemon never imports this module (it reads no personal token itself):
// the CLI (the bin's front door and the image's cli.js) and the onboarding
// wizard are its only callers.
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { USER_TOKEN_FILE } from "@quickchatai/pi-quickreview/src/githubAuth.js";
import { sshArgv } from "./onboard/steps/ssh.js";
import { SSH_ALIAS_RE } from "./onboard/steps/topology.js";

/** The token file's name in the secrets dir — the one the daemon's UserTokenSource reads. */
export const GITHUB_TOKEN_FILE = USER_TOKEN_FILE;

/** The marker that makes the crontab entry idempotent. */
export const CRON_MARKER = "# qcr github-token sync";

/** How often the crontab entry refreshes the file. */
export const CRON_SCHEDULE = "*/20 * * * *";

export interface TokenRunner {
  run(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
}

/** The one way a token leaves this process for another: on a child's stdin. */
export interface TokenPipe {
  pipe(
    cmd: string,
    args: string[],
    input: string,
  ): Promise<{ code: number; stdout: string; stderr: string }>;
}

/** A token's shape, without its value. */
export interface TokenKind {
  /** The prefix family: "ghu_", "gho_", "ghp_", "github_pat_", "ghs_", or "unknown". */
  prefix: string;
  /** What the person reads. */
  label: string;
  /** Does a token of this kind lapse on its own? null = cannot tell. */
  expires: boolean | null;
}

export function tokenKind(token: string): TokenKind {
  if (token.startsWith("github_pat_"))
    return {
      prefix: "github_pat_",
      label: "fine-grained personal access token (expires on the date you set)",
      expires: true,
    };
  if (token.startsWith("ghu_"))
    return {
      prefix: "ghu_",
      label: "GitHub App user token (expires after 8 hours — the crontab refresh keeps it current)",
      expires: true,
    };
  if (token.startsWith("gho_"))
    return { prefix: "gho_", label: "OAuth token from gh (does not expire)", expires: false };
  if (token.startsWith("ghp_"))
    return {
      prefix: "ghp_",
      label: "classic personal access token (expires only if you set one)",
      expires: null,
    };
  if (token.startsWith("ghs_"))
    return {
      prefix: "ghs_",
      label: "GitHub App installation token (expires within the hour)",
      expires: true,
    };
  return { prefix: "unknown", label: "token of an unrecognised kind", expires: null };
}

/** A token is one line of word characters; anything else is not a token. */
const TOKEN_RE = /^[A-Za-z0-9_]{20,255}$/;

export type TokenSource = "gh" | "env:GH_TOKEN" | "env:GITHUB_TOKEN";

export type PersonToken =
  { ok: true; token: string; source: TokenSource } | { ok: false; problem: string };

/** The absolute path of the `gh` the CALLER's environment resolves, or null.
 * Recorded at onboarding so the crontab entry runs that same binary. */
export async function resolveGhPath(runner: TokenRunner): Promise<string | null> {
  const r = await runner.run("sh", ["-c", "command -v gh"]);
  const path = r.code === 0 ? r.stdout.trim().split("\n")[0]!.trim() : "";
  return path.startsWith("/") ? path : null;
}

/**
 * The person's token: `gh auth token` first (the named binary, else `gh` on
 * PATH), then GH_TOKEN, then GITHUB_TOKEN. Env is read only when gh cannot
 * answer at all — a gh that exists but is signed out is said as itself.
 */
export async function readPersonToken(o: {
  runner: TokenRunner;
  env: Readonly<Record<string, string | undefined>>;
  gh?: string | null;
}): Promise<PersonToken> {
  const gh = o.gh && o.gh.trim() !== "" ? o.gh : "gh";
  const r = await o.runner.run(gh, ["auth", "token"]);
  const out = r.code === 0 ? r.stdout.trim() : "";
  if (out !== "") {
    if (!TOKEN_RE.test(out))
      return { ok: false, problem: `\`${gh} auth token\` printed something that is not a token` };
    return { ok: true, token: out, source: "gh" };
  }
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN"] as const) {
    const v = (o.env[name] ?? "").trim();
    if (v === "") continue;
    if (!TOKEN_RE.test(v)) return { ok: false, problem: `${name} is set but is not a token` };
    return { ok: true, token: v, source: `env:${name}` };
  }
  const why = (r.stderr || r.stdout).trim().split("\n")[0]?.slice(0, 160) ?? "";
  return {
    ok: false,
    problem:
      `no GitHub sign-in found: \`${gh} auth token\` gave no token${why ? ` (${why})` : ""} and neither GH_TOKEN nor ` +
      "GITHUB_TOKEN is set. Sign in with `gh auth login`, then run this again",
  };
}

export type LoginLookup =
  | { ok: true; login: string; expiry: string | null }
  | { ok: false; status: number; detail: string };

/** `GET /user` — which account the token is, and when GitHub says it lapses. */
export async function githubLogin(
  fetchFn: typeof fetch,
  token: string,
  apiBase = "https://api.github.com",
): Promise<LoginLookup> {
  try {
    const res = await fetchFn(`${apiBase}/user`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "user-agent": "quickreview-github-token-sync",
      },
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    const login = (body as { login?: unknown } | null)?.login;
    if (res.status === 200 && typeof login === "string" && login !== "") {
      const expiry = res.headers?.get?.("github-authentication-token-expiration") ?? null;
      return { ok: true, login, expiry: expiry && expiry.trim() !== "" ? expiry.trim() : null };
    }
    const message = (body as { message?: unknown } | null)?.message;
    return {
      ok: false,
      status: res.status,
      detail: `GET /user answered HTTP ${res.status}${typeof message === "string" ? `: ${message}` : ""}`,
    };
  } catch (err) {
    return { ok: false, status: 0, detail: `GET /user failed: ${String(err)}` };
  }
}

/** Write the token file: 0600 under a 0700 dir, the token alone, tmp+rename so
 * a reader never sees half a token. Returns the file's path. */
export function writeTokenFile(secretsDir: string, token: string): string {
  if (!TOKEN_RE.test(token)) throw new Error("refusing to write something that is not a token");
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  chmodSync(secretsDir, 0o700);
  const path = join(secretsDir, GITHUB_TOKEN_FILE);
  const tmp = join(secretsDir, `.${GITHUB_TOKEN_FILE}.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, token, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
  return path;
}

export type SyncResult =
  | {
      ok: true;
      login: string;
      kind: TokenKind;
      source: TokenSource;
      expiry: string | null;
      path: string;
      /** The ship to the server's copy, on the server route (`--push`). */
      pushed?: PushResult;
    }
  | { ok: false; problem: string };

/** What a push to the server's copy did. `changed` false: it held this token. */
export type PushResult =
  | { ok: true; to: string; changed: boolean }
  | { ok: false; to: string; problem: string };

export type ProvenToken =
  | {
      ok: true;
      /** The token itself: held in memory by the caller, never printed. */
      token: string;
      login: string;
      kind: TokenKind;
      source: TokenSource;
      expiry: string | null;
    }
  | { ok: false; problem: string };

/** Read the person's token and prove it with `GET /user`, writing nothing:
 * the first half of a sync, for a caller that writes the file only once its
 * own checks have passed. */
export async function proveGithubToken(o: {
  runner: TokenRunner;
  env: Readonly<Record<string, string | undefined>>;
  fetch: typeof fetch;
  gh?: string | null;
  apiBase?: string;
}): Promise<ProvenToken> {
  const got = await readPersonToken(o);
  if (!got.ok) return got;
  const who = await githubLogin(o.fetch, got.token, o.apiBase);
  if (!who.ok)
    return {
      ok: false,
      problem:
        who.status === 401
          ? `GitHub rejected the token from ${got.source} (${who.detail}) — sign in again (\`gh auth login\`); the token file was left as it was`
          : `could not check the token from ${got.source} with GitHub (${who.detail}); the token file was left as it was`,
    };
  return {
    ok: true,
    token: got.token,
    login: who.login,
    kind: tokenKind(got.token),
    source: got.source,
    expiry: who.expiry,
  };
}

/** Write a proven token to the file; the problem, never a throw. */
export function writeProvenToken(
  secretsDir: string,
  proven: Extract<ProvenToken, { ok: true }>,
): SyncResult {
  let path: string;
  try {
    path = writeTokenFile(secretsDir, proven.token);
  } catch (err) {
    return {
      ok: false,
      problem: `could not write ${join(secretsDir, GITHUB_TOKEN_FILE)}: ${String(err)}`,
    };
  }
  return {
    ok: true,
    login: proven.login,
    kind: proven.kind,
    source: proven.source,
    expiry: proven.expiry,
    path,
  };
}

// ---- the push to the server's copy -------------------------------------------

/** The run spec `deploy.sh provision` installs on the server: its
 * `SANDBOX_ROOT=` names where the deploy put the secrets. */
export const RUNSPEC_PATH = "/etc/qcr/update.conf";

/**
 * The server's half of the push, run as root (`sudo -n`: never a password
 * prompt, since stdin is the token's) with the token alone on its stdin. It
 * replaces the token file the deploy placed, `<SANDBOX_ROOT>/secrets/
 * github_token` (SANDBOX_ROOT from the run spec), through a temp file beside
 * it renamed over it, with the deployed file's owner and mode. It refuses a
 * run spec with no absolute plain SANDBOX_ROOT, a server with no deployed
 * file (provision ships the first copy, to the container user), and stdin
 * that is not exactly one token. Its one line is "replaced" or "unchanged";
 * nothing it prints carries the token.
 */
export function pushScript(runspec: string = RUNSPEC_PATH): string {
  return [
    "set -eu",
    "umask 077",
    `conf=${shq(runspec)}`,
    `root=$(sed -n 's/^SANDBOX_ROOT=//p' "$conf" 2>/dev/null | tail -n 1) || root=""`,
    `case "$root" in /*) ;; *) echo "no absolute SANDBOX_ROOT in $conf: provision this server first" >&2; exit 3 ;; esac`,
    `case "$root" in *[!A-Za-z0-9._/-]*) echo "SANDBOX_ROOT in $conf is not a plain path" >&2; exit 3 ;; esac`,
    `dest="$root/secrets/${GITHUB_TOKEN_FILE}"`,
    `if [ ! -f "$dest" ] || [ -L "$dest" ]; then echo "$dest is not there: provision ships the first copy" >&2; exit 4; fi`,
    `tmp="$root/secrets/.${GITHUB_TOKEN_FILE}.push.$$"`,
    `trap 'rm -f "$tmp"' EXIT`,
    `head -c 300 > "$tmp"`,
    `if [ "$(wc -l < "$tmp")" -ne 0 ] || ! grep -Eqx '[A-Za-z0-9_]{20,255}' "$tmp"; then echo "stdin is not one token" >&2; exit 5; fi`,
    `if cmp -s "$tmp" "$dest"; then echo unchanged; exit 0; fi`,
    `chown --reference="$dest" "$tmp"`,
    `chmod --reference="$dest" "$tmp"`,
    `mv -f "$tmp" "$dest"`,
    "echo replaced",
  ].join("\n");
}

/** Ship a proven token to the server's copy: `ssh -o BatchMode=yes <alias>
 * sudo -n sh -c <pushScript>` with the token on stdin. Total: a failure is
 * the problem, never a throw, and no token appears in it. */
export async function pushTokenToServer(o: {
  pipe: TokenPipe;
  alias: string;
  token: string;
}): Promise<PushResult> {
  const to = o.alias;
  if (!SSH_ALIAS_RE.test(to)) return { ok: false, to, problem: `"${to}" is not an ssh alias` };
  if (!TOKEN_RE.test(o.token)) return { ok: false, to, problem: "that is not a token" };
  let r: { code: number; stdout: string; stderr: string };
  try {
    r = await o.pipe.pipe("ssh", sshArgv(to, ["sudo", "-n", "sh", "-c", pushScript()]), o.token);
  } catch (err) {
    r = { code: 1, stdout: "", stderr: String(err) };
  }
  const said = r.stdout.trim().split("\n").pop()?.trim() ?? "";
  if (r.code === 0 && (said === "replaced" || said === "unchanged"))
    return { ok: true, to, changed: said === "replaced" };
  const why = (r.stderr.trim() || r.stdout.trim()).split("\n").pop()?.trim().slice(0, 200) ?? "";
  return {
    ok: false,
    to,
    problem: `ssh ${to} exited ${r.code}${why ? `: ${why.split(o.token).join("<token>")}` : ""}`,
  };
}

/** The whole refresh: read the person's token, prove it with `GET /user`, and
 * only then rewrite the file. A token GitHub refuses never reaches the file,
 * and neither does one for another account than `login`, the reviewer this
 * install signed in as (GitHub's logins are case-insensitive). On the server
 * route (`push`, its ssh alias) the written token is then shipped to the
 * server's copy; nothing unproven is ever shipped. */
export async function syncGithubToken(o: {
  runner: TokenRunner;
  env: Readonly<Record<string, string | undefined>>;
  fetch: typeof fetch;
  secretsDir: string;
  gh?: string | null;
  login?: string | null;
  push?: string | null;
  pipe?: TokenPipe;
  apiBase?: string;
}): Promise<SyncResult> {
  const proven = await proveGithubToken(o);
  if (!proven.ok) return proven;
  const want = o.login?.trim() ?? "";
  if (want !== "" && proven.login.toLowerCase() !== want.toLowerCase())
    return {
      ok: false,
      problem:
        `the token from ${proven.source} signs in as ${proven.login}, but this install's reviewer is ${want}; ` +
        `the token file was left as it was — switch gh back (\`gh auth switch --user ${want}\`), or run the ` +
        `onboarding step again to make ${proven.login} the reviewer`,
    };
  const written = writeProvenToken(o.secretsDir, proven);
  const push = o.push?.trim() ?? "";
  if (!written.ok || push === "") return written;
  return {
    ...written,
    pushed: await pushTokenToServer({ pipe: o.pipe ?? execPipe, alias: push, token: proven.token }),
  };
}

export type TokenFileCheck =
  | { ok: true; login: string; kind: TokenKind; expiry: string | null }
  | { ok: false; problem: string };

/** Does the token file in `secretsDir` sign in? Reads it and asks `GET /user`
 * — what the daemon on this host would be using. Writes nothing; the result
 * carries the login and the token's kind, never the token. */
export async function checkTokenFile(o: {
  fetch: typeof fetch;
  secretsDir: string;
  apiBase?: string;
}): Promise<TokenFileCheck> {
  const path = join(o.secretsDir, GITHUB_TOKEN_FILE);
  let token: string;
  try {
    token = readFileSync(path, "utf8").trim();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "unreadable";
    return { ok: false, problem: `${path} cannot be read (${code})` };
  }
  if (!TOKEN_RE.test(token)) return { ok: false, problem: `${path} does not hold one token` };
  const who = await githubLogin(o.fetch, token, o.apiBase);
  if (!who.ok)
    return { ok: false, problem: `the token in ${path} does not sign in (${who.detail})` };
  return { ok: true, login: who.login, kind: tokenKind(token), expiry: who.expiry };
}

/** The one JSON line `qcr github-token check` prints: no token value in it. */
export function renderCheck(r: TokenFileCheck): string {
  return JSON.stringify(
    r.ok
      ? { ok: true, login: r.login, kind: r.kind.prefix, expiry: r.expiry }
      : { ok: false, problem: r.problem },
  );
}

/** Read `qcr github-token check`'s line back; null when it is not one. */
export function parseCheckLine(
  stdout: string,
): { ok: true; login: string; kind: string } | { ok: false; problem: string } | null {
  const line = stdout.trim().split("\n").pop() ?? "";
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (o.ok === true && typeof o.login === "string" && o.login !== "")
    return { ok: true, login: o.login, kind: typeof o.kind === "string" ? o.kind : "unknown" };
  if (o.ok === false && typeof o.problem === "string") return { ok: false, problem: o.problem };
  return null;
}

/** The one line a sync reports. No token value can appear in it. A push that
 * failed makes it a ✗ line, though this machine's file was written. */
export function renderSync(r: SyncResult): string {
  if (!r.ok) return `✗ github-token sync: ${r.problem}`;
  const p = r.pushed;
  const shipped =
    p === undefined
      ? ""
      : p.ok
        ? `; ${p.changed ? "shipped to" : "already current on"} ${p.to}`
        : `; but NOT shipped to ${p.to}, whose daemon keeps the copy it has (${p.problem})`;
  return (
    `${p?.ok === false ? "✗" : "✓"} github-token sync: signed in as ${r.login} — ${r.kind.prefix} ${r.kind.label}` +
    `${r.expiry ? `, GitHub says it expires ${r.expiry}` : ""}; from ${r.source}, written to ${r.path} (0600)${shipped}`
  );
}

// ---- the crontab entry -------------------------------------------------------

/** POSIX single-quoting for one word of the crontab command. */
function shq(word: string): string {
  return /^[A-Za-z0-9_./=:@%+-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** The built bin's front door, dist/src/qcrbin.js, which a host command
 * (the refresh the crontab runs, the wizard's `model --json`) runs by path.
 * It routes those verbs itself, without the state store's SQLite driver: an
 * optional dependency, which an install can lack (src/sqlitehint.ts). The
 * app's cli.js would load that driver before any verb ran. Built, this
 * module is dist/src/githubtoken.js and qcrbin.js sits beside it; loaded
 * from source (pi loads the home's extension as TypeScript), it is
 * src/githubtoken.ts, and the file a command can run is still
 * dist/src/qcrbin.js under the same root — src/ ships no .js. */
export function defaultCliPath(moduleUrl: string = import.meta.url): string {
  const file = fileURLToPath(moduleUrl);
  return extname(file) === ".ts"
    ? resolve(dirname(file), "..", "dist", "src", "qcrbin.js")
    : resolve(dirname(file), "qcrbin.js");
}

/** The command a refresh runs: absolute node, absolute cli.js, the gh the
 * wizard resolved, the login it signed in as (the refresh writes that
 * account's token or nothing), on the server route the ssh alias it ships
 * the token to, and the secrets dir it wrote to — cron's environment knows
 * none of them. `--secrets-dir` stays last: a marked line is told from
 * another install's by it. */
export function syncCommandWords(o: {
  node: string;
  cli: string;
  gh: string | null;
  login: string | null;
  push?: string | null;
  secretsDir: string;
}): string[] {
  return [
    o.node,
    o.cli,
    "github-token",
    "sync",
    ...(o.gh ? ["--gh", o.gh] : []),
    ...(o.login ? ["--login", o.login] : []),
    ...(o.push ? ["--push", o.push] : []),
    "--secrets-dir",
    o.secretsDir,
  ];
}

export function syncCommandLine(o: Parameters<typeof syncCommandWords>[0]): string {
  return syncCommandWords(o).map(shq).join(" ");
}

export function cronLine(o: Parameters<typeof syncCommandWords>[0]): string {
  return `${CRON_SCHEDULE} ${syncCommandLine(o)} >/dev/null 2>&1 ${CRON_MARKER}`;
}

/** The words that say which install a marked line refreshes: its
 * `--secrets-dir <dir>`, as cronLine quotes it. Each install has its own
 * secrets dir, so two installs under one OS user keep one entry each. */
function cronInstallWords(line: string): string | null {
  const at = line.indexOf(" --secrets-dir ");
  if (at < 0) return null;
  const end = line.indexOf(" >/dev/null", at);
  return line.slice(at, end < 0 ? undefined : end);
}

/** Replace the marked line for the same secrets dir with `line` (or add it);
 * another install's marked line is kept. Idempotent: a crontab that already
 * carries exactly this line comes back unchanged. */
export function mergeCrontab(existing: string, line: string): { text: string; changed: boolean } {
  const lines = existing.split("\n").filter((l, i, all) => !(l === "" && i === all.length - 1));
  const mine = cronInstallWords(line);
  const kept = lines.filter((l) => !l.includes(CRON_MARKER) || cronInstallWords(l) !== mine);
  const text = `${[...kept, line].join("\n")}\n`;
  const before = lines.length === 0 ? "" : `${lines.join("\n")}\n`;
  return { text, changed: text !== before };
}

export type CronOutcome =
  | { kind: "installed"; line: string }
  | { kind: "unchanged"; line: string }
  | { kind: "no-crontab"; line: string }
  | { kind: "failed"; line: string; detail: string };

/**
 * Install (or refresh) the marked user crontab entry, through the runner:
 * `crontab -l`, merge, write the result to a 0600 scratch file, `crontab
 * <file>`. A machine with no `crontab` is reported as such, never an error.
 */
export async function installCronEntry(o: {
  runner: TokenRunner;
  line: string;
  scratchDir: string;
}): Promise<CronOutcome> {
  const which = await o.runner.run("sh", ["-c", "command -v crontab"]);
  if (which.code !== 0 || which.stdout.trim() === "") return { kind: "no-crontab", line: o.line };
  const current = await o.runner.run("crontab", ["-l"]);
  let existing = "";
  if (current.code === 0) existing = current.stdout;
  else if (!/no crontab/i.test(current.stderr + current.stdout))
    return {
      kind: "failed",
      line: o.line,
      detail: `crontab -l exited ${current.code}: ${(current.stderr || current.stdout).trim().slice(0, 200)}`,
    };
  const merged = mergeCrontab(existing, o.line);
  if (!merged.changed) return { kind: "unchanged", line: o.line };
  mkdirSync(o.scratchDir, { recursive: true });
  const file = join(o.scratchDir, "crontab.qcr.new");
  try {
    writeFileSync(file, merged.text, { mode: 0o600 });
    const put = await o.runner.run("crontab", [file]);
    if (put.code !== 0)
      return {
        kind: "failed",
        line: o.line,
        detail: `crontab ${file} exited ${put.code}: ${(put.stderr || put.stdout).trim().slice(0, 200)}`,
      };
  } finally {
    rmSync(file, { force: true });
  }
  return { kind: "installed", line: o.line };
}

/** Is this crontab line a comment? cron runs none of it, whatever it says. */
function cronComment(line: string): boolean {
  return line.trimStart().startsWith("#");
}

/** Does the user crontab carry the marked entry for THIS secrets dir, and
 * does it run THIS gh, pinned to THIS login, shipping to THIS server (`push`,
 * its ssh alias; null: none)? Another install's entry is not this one's, and
 * a commented-out line is no entry at all: cron never runs it. An entry
 * without the pin (one installed before the refresh was pinned to its
 * reviewer) is stale: it writes whatever account gh is on. So is one that
 * does not ship to this install's server (the server's copy lapses), or
 * ships to a server this install does not have. */
export async function cronEntryState(
  runner: TokenRunner,
  gh: string | null,
  secretsDir: string,
  login: string | null,
  push: string | null = null,
): Promise<"present" | "stale" | "absent" | "no-crontab"> {
  const which = await runner.run("sh", ["-c", "command -v crontab"]);
  if (which.code !== 0 || which.stdout.trim() === "") return "no-crontab";
  const current = await runner.run("crontab", ["-l"]);
  const mine = ` --secrets-dir ${shq(secretsDir)}`;
  const line = (current.code === 0 ? current.stdout : "")
    .split("\n")
    .find((l) => !cronComment(l) && l.includes(CRON_MARKER) && cronInstallWords(l) === mine);
  if (!line) return "absent";
  if (gh && !line.includes(` --gh ${shq(gh)} `)) return "stale";
  if (login && !line.includes(` --login ${shq(login)} `)) return "stale";
  if (push ? !line.includes(` --push ${shq(push)} `) : line.includes(" --push ")) return "stale";
  return "present";
}

// ---- the CLI verb ------------------------------------------------------------

export const GITHUB_TOKEN_USAGE =
  "usage: qcr github-token sync [--gh <path to gh>] [--login <login>] [--push <ssh alias>] [--secrets-dir <dir>]\n" +
  "       qcr github-token check [--secrets-dir <dir>]";

export function parseGithubTokenArgs(rest: readonly string[]): {
  verb: "sync" | "check";
  gh: string | null;
  login: string | null;
  push: string | null;
  secretsDir: string | null;
} {
  const verb = rest[0];
  if (verb !== "sync" && verb !== "check") throw new Error(GITHUB_TOKEN_USAGE);
  let gh: string | null = null;
  let login: string | null = null;
  let push: string | null = null;
  let secretsDir: string | null = null;
  for (let i = 1; i < rest.length; i++) {
    const a = rest[i]!;
    const v = rest[i + 1];
    // `check` reads the file and runs no gh and no ssh, so it takes no
    // --gh, --login or --push.
    const known =
      a === "--secrets-dir" ||
      ((a === "--gh" || a === "--login" || a === "--push") && verb === "sync");
    // An alias with a leading dash would be read by ssh as an option.
    const fits = a !== "--push" || (v !== undefined && SSH_ALIAS_RE.test(v));
    if (known && fits && v !== undefined && v.trim() !== "") {
      if (a === "--gh") gh = v;
      else if (a === "--login") login = v;
      else if (a === "--push") push = v;
      else secretsDir = v;
      i++;
    } else throw new Error(GITHUB_TOKEN_USAGE);
  }
  return { verb, gh, login, push, secretsDir };
}

/** A real runner for the CLI: execFile, never a shell, never a throw. */
export const execRunner: TokenRunner = {
  run: (cmd, args) =>
    new Promise((done) => {
      execFile(cmd, args, { timeout: 30_000 }, (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof err.code === "number" ? err.code : 1;
        done({
          code,
          stdout: String(stdout),
          stderr: err && !stderr ? String(err.message) : String(stderr),
        });
      });
    }),
};

/** A real pipe for the push: execFile (never a shell here), the input on the
 * child's stdin, never a throw. */
export const execPipe: TokenPipe = {
  pipe: (cmd, args, input) =>
    new Promise((done) => {
      const child = execFile(cmd, args, { timeout: 60_000 }, (err, stdout, stderr) => {
        const code = err === null ? 0 : typeof err.code === "number" ? err.code : 1;
        done({
          code,
          stdout: String(stdout),
          stderr: err && !stderr ? String(err.message) : String(stderr),
        });
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    }),
};

/** The secrets dir a verb without `--secrets-dir` uses: the loaded config's,
 * else the secrets home. Loaded only then; neither reaches the state store. */
async function configuredSecretsDir(): Promise<string> {
  const [{ loadConfig }, { locateSecrets }] = await Promise.all([
    import("./config.js"),
    import("./homes.js"),
  ]);
  try {
    return loadConfig().github.secrets_dir;
  } catch {
    return locateSecrets({}).path;
  }
}

/** `qcr github-token sync`: exit 0 on a written, proven token (and, with
 * `--push`, one shipped to the server's copy); 1 otherwise.
 * `qcr github-token check`: one JSON line saying whether the token file signs
 * in, and as whom (the onboarding wizard runs it in a server's daemon
 * container); exit 0 when it does. */
export async function cmdGithubToken(
  rest: readonly string[],
  deps: {
    runner?: TokenRunner;
    /** The ssh a push runs, the token on its stdin. */
    pipe?: TokenPipe;
    env?: Readonly<Record<string, string | undefined>>;
    fetch?: typeof fetch;
    /** The secrets dir when `--secrets-dir` is not given (default: the
     * config's, else the secrets home). */
    secretsDir?: () => string;
    log?: (line: string) => void;
  } = {},
): Promise<number> {
  const args = parseGithubTokenArgs(rest);
  const log = deps.log ?? ((l: string) => console.log(l));
  const secretsDir = async (): Promise<string> =>
    args.secretsDir ?? (deps.secretsDir ? deps.secretsDir() : await configuredSecretsDir());
  if (args.verb === "check") {
    const checked = await checkTokenFile({
      fetch: deps.fetch ?? fetch,
      secretsDir: await secretsDir(),
    });
    log(renderCheck(checked));
    return checked.ok ? 0 : 1;
  }
  const result = await syncGithubToken({
    runner: deps.runner ?? execRunner,
    env: deps.env ?? process.env,
    fetch: deps.fetch ?? fetch,
    secretsDir: await secretsDir(),
    gh: args.gh,
    login: args.login,
    push: args.push,
    ...(deps.pipe ? { pipe: deps.pipe } : {}),
  });
  log(renderSync(result));
  return result.ok && result.pushed?.ok !== false ? 0 : 1;
}
