// The companion's read-only GitHub token, minted on the host.
// What matters is external: what is ASKED of GitHub (read-only permissions,
// one repository), what is REFUSED (a grant wider than read), and what lands
// in the env file the companion mounts (the token, never the App key).
//
// The file is `source`d in the container, so one test sources it
// with the real `sh`. That makes this a process suite
// (tests/helpers/suite-timeouts.ts PROCESS_SUITES).
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  CHECK_EVERY_MS,
  COMPANION_GITHUB_PERMISSIONS,
  CompanionGithubToken,
  EXPIRES_VAR,
  REFRESH_MARGIN_MS,
  REPO_VAR,
  TOKEN_FILE,
  TOKEN_VAR,
  mintReadOnlyToken,
  readOnlyGrantProblem,
  renderTokenEnv,
  tokenExpiry,
  tokenOutcomeLine,
  writeTokenEnv,
} from "../src/tui/ghread.js";
import { companionGithubDir, configHome, stateHome } from "../src/install.js";
import { tokenFileGitHubReader } from "../src/setup/adapters.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const NOW = Date.parse("2026-09-29T10:00:00Z");
const EXPIRES = "2026-09-29T11:00:00Z";

/**
 * A SYNTHETIC token in GitHub's installation-token format: `ghs_`, then three
 * base64url segments joined by dots, 383 characters. The shape was measured on
 * a real token: segments of 48 (with the prefix), 247 and 86 characters, with
 * `-`, `.` and `_` beside the alphanumerics. No real token is in this file.
 */
function realFormatToken(): string {
  const b64url = (n: number, seed: string): string => {
    let s = "";
    while (s.length < n)
      s += createHash("sha256").update(`${seed}:${s.length}`).digest("base64url");
    return s.slice(0, n);
  };
  return `ghs_${b64url(44, "installation")}.${b64url(247, "claims")}.${b64url(86, "signature")}`;
}
const REAL_FORMAT_TOKEN = realFormatToken();

interface Call {
  url: string;
  method: string;
  body?: unknown;
  auth?: string;
}

/** A GitHub that answers the installation lookup and the token mint. */
function fakeGithub(
  grant: Record<string, unknown> = { ...COMPANION_GITHUB_PERMISSIONS, metadata: "read" },
  token = "ghs_readonly123",
) {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: headers.authorization,
    });
    if (url.endsWith("/repos/acme/widgets/installation"))
      return new Response(JSON.stringify({ id: 42 }), { status: 200 });
    if (url.endsWith("/app/installations/42/access_tokens"))
      return new Response(
        JSON.stringify({
          token,
          expires_at: EXPIRES,
          permissions: grant,
          repositories: [{ name: "widgets" }],
        }),
        { status: 201 },
      );
    return new Response("nope", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

const tmp = mkdtempSync(join(tmpdir(), "qcr-ghread-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function secrets(): string {
  const dir = mkdtempSync(join(tmp, "secrets-"));
  writeFileSync(join(dir, "app_id"), "12345\n");
  writeFileSync(join(dir, "app.pem"), PEM);
  return dir;
}

describe("mintReadOnlyToken", () => {
  it("asks GitHub for read-only contents / issues / pull requests on ONE repository", async () => {
    const gh = fakeGithub();
    const tok = await mintReadOnlyToken({
      appId: "12345",
      pem: PEM,
      repo: "acme/widgets",
      fetchFn: gh.fetchFn,
      now: () => NOW,
    });
    expect(tok.token).toBe("ghs_readonly123");
    const mint = gh.calls.find((c) => c.method === "POST")!;
    expect(mint.url).toBe("https://api.github.com/app/installations/42/access_tokens");
    expect(mint.body).toEqual({
      repositories: ["widgets"],
      permissions: { contents: "read", issues: "read", pull_requests: "read" },
    });
    // JWT-authed as the App — the host holds the key, the companion never does.
    expect(mint.auth).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  });

  it("pins the permission set to reads only", () => {
    expect(COMPANION_GITHUB_PERMISSIONS).toEqual({
      contents: "read",
      issues: "read",
      pull_requests: "read",
    });
    expect(Object.isFrozen(COMPANION_GITHUB_PERMISSIONS)).toBe(true);
  });

  it("refuses a token whose reported grant is wider than read", async () => {
    for (const grant of [
      { contents: "write", issues: "read", pull_requests: "read" },
      { contents: "read", pull_requests: "read", issues: "read", checks: "read" },
      { contents: "read", administration: "write" },
    ]) {
      await expect(
        mintReadOnlyToken({
          appId: "1",
          pem: PEM,
          repo: "acme/widgets",
          fetchFn: fakeGithub(grant).fetchFn,
        }),
      ).rejects.toThrow(/refused the minted token/);
    }
    expect(readOnlyGrantProblem(undefined)).toBeDefined();
    expect(readOnlyGrantProblem({})).toBeDefined();
    expect(readOnlyGrantProblem({ contents: "read", metadata: "read" })).toBeUndefined();
  });

  it("refuses a repo that is not owner/name before calling anything", async () => {
    const gh = fakeGithub();
    await expect(
      mintReadOnlyToken({ appId: "1", pem: PEM, repo: "../etc", fetchFn: gh.fetchFn }),
    ).rejects.toThrow(/owner\/name/);
    expect(gh.calls).toEqual([]);
  });
});

describe("CompanionGithubToken — the env file the companion mounts", () => {
  it("writes the token as a 0600 env file in a 0700 dir, and never the App key", async () => {
    const dir = join(tmp, "out-1");
    const t = new CompanionGithubToken({
      dir,
      repo: "acme/widgets",
      secretsDir: secrets(),
      fetchFn: fakeGithub().fetchFn,
      now: () => NOW,
    });
    const outcome = await t.refresh();
    expect(outcome).toEqual({ kind: "minted", expiresAt: EXPIRES });
    const text = readFileSync(join(dir, TOKEN_FILE), "utf8");
    expect(text).toContain(`${TOKEN_VAR}=ghs_readonly123\n`);
    expect(text).toContain(`${EXPIRES_VAR}=${EXPIRES}\n`);
    expect(text).toContain(`${REPO_VAR}=acme/widgets\n`);
    expect(text).not.toContain("PRIVATE KEY");
    expect(text).not.toContain("12345");
    // Never a name any tool picks up on its own.
    expect(text).not.toMatch(/^(GH_TOKEN|GITHUB_TOKEN)=/m);
    // A docker env file and `source`-able: NAME=value lines or comments only.
    for (const line of text.split("\n").filter((l) => l !== "" && !l.startsWith("#")))
      expect(line).toMatch(/^[A-Z_]+=[^\s'"$`]+$/);
    expect(statSync(join(dir, TOKEN_FILE)).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("re-mints only inside the refresh margin", async () => {
    const dir = join(tmp, "out-2");
    const gh = fakeGithub();
    let now = NOW;
    const t = new CompanionGithubToken({
      dir,
      repo: "acme/widgets",
      secretsDir: secrets(),
      fetchFn: gh.fetchFn,
      now: () => now,
    });
    expect((await t.refresh()).kind).toBe("minted");
    const mints = () => gh.calls.filter((c) => c.method === "POST").length;
    now = Date.parse(EXPIRES) - REFRESH_MARGIN_MS - 60_000;
    expect((await t.refresh()).kind).toBe("fresh");
    expect(mints()).toBe(1);
    now = Date.parse(EXPIRES) - REFRESH_MARGIN_MS + 60_000;
    expect((await t.refresh()).kind).toBe("minted");
    expect(mints()).toBe(2);
  });

  it("a token minted for another repo is not fresh — a changed [github] repo re-mints at once", async () => {
    const dir = join(tmp, "out-5");
    const gh = fakeGithub();
    const t = new CompanionGithubToken({
      dir,
      repo: "acme/widgets",
      secretsDir: secrets(),
      fetchFn: gh.fetchFn,
      now: () => NOW,
    });
    expect((await t.refresh()).kind).toBe("minted");
    writeFileSync(
      join(dir, TOKEN_FILE),
      readFileSync(join(dir, TOKEN_FILE), "utf8").replace("acme/widgets", "acme/other"),
    );
    expect((await t.refresh()).kind).toBe("minted");
    expect(gh.calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });

  // MUTATION: compare only the repository in withdrawForeign
  // (src/tui/ghread.ts) — the person's copied token survives the failed App
  // mint below, standing in for the read-only one, and this fails.
  it("a switch from auth = user to the App never leaves the person's token with the companion", async () => {
    const dir = join(tmp, "switch-user-app");
    const personal = mkdtempSync(join(tmp, "user-secrets-"));
    writeFileSync(join(personal, "github_token"), "ghu_personal", { mode: 0o600 });
    const asUser = new CompanionGithubToken({
      dir,
      repo: "acme/widgets",
      secretsDir: personal,
      auth: "user",
      now: () => NOW,
    });
    expect((await asUser.refresh()).kind).toBe("copied");

    const gh = fakeGithub();
    const asApp = new CompanionGithubToken({
      dir,
      repo: "acme/widgets",
      secretsDir: secrets(),
      auth: "app",
      fetchFn: gh.fetchFn,
      now: () => NOW + 60_000,
    });
    expect((await asApp.refresh()).kind).toBe("minted");
    const text = readFileSync(join(dir, TOKEN_FILE), "utf8");
    expect(text).toContain(`${TOKEN_VAR}=ghs_readonly123\n`);
    expect(text).not.toContain("ghu_personal");

    // …and when the App cannot mint, the person's token is withdrawn rather
    // than left standing in for the read-only one.
    const again = join(tmp, "switch-user-app-fail");
    await new CompanionGithubToken({
      dir: again,
      repo: "acme/widgets",
      secretsDir: personal,
      auth: "user",
      now: () => NOW,
    }).refresh();
    const failing = new CompanionGithubToken({
      dir: again,
      repo: "acme/widgets",
      secretsDir: secrets(),
      auth: "app",
      fetchFn: (async () => new Response("down", { status: 502 })) as unknown as typeof fetch,
      now: () => NOW + 60_000,
    });
    expect((await failing.refresh()).kind).toBe("failed");
    expect(existsSync(join(again, TOKEN_FILE))).toBe(false);
  });

  // MUTATION: drop the withdrawForeign call at the top of doRefresh
  // (src/tui/ghread.ts) — the token minted for acme/widgets is still in the
  // file after the mint for acme/gadgets fails, and this fails.
  it("a failed mint after a repository change leaves no token for the previous repository", async () => {
    const dir = join(tmp, "out-repo-change-fail");
    const other = new CompanionGithubToken({
      dir,
      repo: "acme/widgets",
      secretsDir: secrets(),
      fetchFn: fakeGithub().fetchFn,
      now: () => NOW,
    });
    expect((await other.refresh()).kind).toBe("minted");
    // [github] repo now names another repository, and GitHub refuses the mint.
    const changed = new CompanionGithubToken({
      dir,
      repo: "acme/gadgets",
      secretsDir: secrets(),
      fetchFn: fakeGithub().fetchFn, // knows only acme/widgets: the lookup 404s
      now: () => NOW,
    });
    const o = await changed.refresh();
    expect(o.kind).toBe("failed");
    expect(existsSync(join(dir, TOKEN_FILE))).toBe(false);
    // The same with no App credential at all on this host.
    expect((await other.refresh()).kind).toBe("minted");
    const bare = new CompanionGithubToken({
      dir,
      repo: "acme/gadgets",
      secretsDir: join(tmp, "no-such-secrets"),
      now: () => NOW,
    });
    expect((await bare.refresh()).kind).toBe("unavailable");
    expect(existsSync(join(dir, TOKEN_FILE))).toBe(false);
  });

  it("bounds every GitHub call with a timeout — a hung API cannot hold the bring-up", async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const inner = fakeGithub().fetchFn;
    const fetchFn = ((url: string, init?: RequestInit) => {
      signals.push(init?.signal);
      return inner(url, init);
    }) as unknown as typeof fetch;
    await mintReadOnlyToken({
      appId: "1",
      pem: PEM,
      repo: "acme/widgets",
      fetchFn,
      now: () => NOW,
    });
    expect(signals).toHaveLength(2);
    for (const sig of signals) expect(sig).toBeInstanceOf(AbortSignal);
  });

  it("is total: no App credential, or GitHub failing, is an outcome — never a throw", async () => {
    const none = new CompanionGithubToken({
      dir: join(tmp, "out-3"),
      repo: "acme/widgets",
      secretsDir: join(tmp, "no-such-secrets"),
      fetchFn: fakeGithub().fetchFn,
    });
    const u = await none.refresh();
    expect(u.kind).toBe("unavailable");
    expect(tokenOutcomeLine(u)).toMatch(/no read-only GitHub token/);

    const wide = new CompanionGithubToken({
      dir: join(tmp, "out-4"),
      repo: "acme/widgets",
      secretsDir: secrets(),
      fetchFn: fakeGithub({ contents: "write" }).fetchFn,
      now: () => NOW,
    });
    const f = await wide.refresh();
    expect(f.kind).toBe("failed");
    // A refused grant writes NOTHING the companion could pick up.
    expect(() => readFileSync(join(tmp, "out-4", TOKEN_FILE))).toThrow();
  });
});

// GitHub's installation tokens contain `.` and `-` as well as [A-Za-z0-9_].
// An env-file renderer that accepted only plain word characters would refuse
// every real token, so the companion would never receive one and every refresh
// would mint a token and throw it away.
describe('CompanionGithubToken under [github] auth = "user" — a copy of the person\'s token file', () => {
  const userSecrets = (token: string | null): string => {
    const dir = mkdtempSync(join(tmp, "user-secrets-"));
    if (token !== null) writeFileSync(join(dir, "github_token"), token, { mode: 0o600 });
    return dir;
  };

  it("copies the token file in, says it is the person's and not down-scoped, and calls no App route", async () => {
    const dir = join(tmp, "user-out-1");
    const gh = fakeGithub();
    const t = new CompanionGithubToken({
      dir,
      repo: "acme/widgets",
      secretsDir: userSecrets("ghu_person123\n"),
      auth: "user",
      fetchFn: gh.fetchFn,
      now: () => NOW,
    });
    const outcome = await t.refresh();
    expect(outcome.kind).toBe("copied");
    expect(gh.calls).toEqual([]);
    const text = readFileSync(join(dir, TOKEN_FILE), "utf8");
    expect(text).toContain(`${TOKEN_VAR}=ghu_person123\n`);
    expect(text).toContain(`${REPO_VAR}=acme/widgets\n`);
    expect(text).toMatch(/NOT down-scoped/);
    expect(text).not.toMatch(/^(GH_TOKEN|GITHUB_TOKEN)=/m);
    expect(statSync(join(dir, TOKEN_FILE)).mode & 0o777).toBe(0o600);
    expect(tokenOutcomeLine(outcome)).toMatch(/copied from the person's own token file/);
    expect(tokenOutcomeLine(outcome)).not.toContain("ghu_person123");
  });

  it("re-copies when the host refresher rewrote the file, and only then", async () => {
    const dir = join(tmp, "user-out-2");
    const src = userSecrets("ghu_one");
    const t = new CompanionGithubToken({
      dir,
      repo: "acme/widgets",
      secretsDir: src,
      auth: "user",
      now: () => NOW,
    });
    expect((await t.refresh()).kind).toBe("copied");
    expect((await t.refresh()).kind).toBe("unchanged");
    writeFileSync(join(src, "github_token"), "ghu_two");
    expect((await t.refresh()).kind).toBe("copied");
    expect(readFileSync(join(dir, TOKEN_FILE), "utf8")).toContain(`${TOKEN_VAR}=ghu_two\n`);
  });

  // A restart finds the env file already holding the person's token. That
  // token is not down-scoped, and the time in the file is when the host
  // re-checks, not when the token expires — the line must say neither.
  it("an unchanged personal token, found on restart, is never called read-only or given an expiry", async () => {
    const dir = join(tmp, "user-out-restart");
    const src = userSecrets("ghu_person123");
    const opts = { dir, repo: "acme/widgets", secretsDir: src, auth: "user" as const };
    expect((await new CompanionGithubToken({ ...opts, now: () => NOW }).refresh()).kind).toBe(
      "copied",
    );
    const restarted = new CompanionGithubToken({ ...opts, now: () => NOW + 60_000 });
    const outcome = await restarted.refresh();
    const line = tokenOutcomeLine(outcome);
    expect(line).not.toMatch(/read-only GitHub token/);
    expect(line).not.toMatch(/valid until/);
    expect(line).not.toContain(new Date(NOW + REFRESH_MARGIN_MS * 2).toISOString());
    expect(line).toMatch(/the person's own token file/);
    expect(line).toMatch(/not down-scoped/);
    expect(line).not.toContain("ghu_person123");
  });

  // MUTATION: drop the `heldUntil - now > REFRESH_MARGIN_MS` condition in
  // copyUserToken (src/tui/ghread.ts) — the file keeps the expiry of its first
  // copy, the companion's reader refuses it 30 minutes later, and this fails.
  it("re-stamps an unchanged token before its recorded expiry, so the companion's reader never refuses a live one", async () => {
    const dir = join(tmp, "user-out-restamp");
    let now = NOW;
    const t = new CompanionGithubToken({
      dir,
      repo: "acme/widgets",
      secretsDir: userSecrets("ghu_steady"),
      auth: "user",
      now: () => now,
    });
    expect((await t.refresh()).kind).toBe("copied");
    const reader = (at: number) =>
      tokenFileGitHubReader({
        envFile: join(dir, TOKEN_FILE),
        fetch: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
        clock: () => new Date(at),
      });
    // The refresher's own cadence, for an hour: every check either leaves a
    // file with more than the margin left or writes a new expiry.
    for (let step = 1; step <= 12; step++) {
      now = NOW + step * CHECK_EVERY_MS;
      const o = await t.refresh();
      expect(["unchanged", "copied"]).toContain(o.kind);
      expect(tokenExpiry(dir, "acme/widgets")! - now).toBeGreaterThan(REFRESH_MARGIN_MS);
      expect((await reader(now).get("/repos/acme/widgets")).ok, `refused at +${step * 5} min`).toBe(
        true,
      );
    }
    expect(readFileSync(join(dir, TOKEN_FILE), "utf8")).toContain(`${TOKEN_VAR}=ghu_steady\n`);
  });

  it("no token file is an outcome naming the refresher — never a throw, never the App's files", async () => {
    const t = new CompanionGithubToken({
      dir: join(tmp, "user-out-3"),
      repo: "acme/widgets",
      secretsDir: userSecrets(null),
      auth: "user",
      now: () => NOW,
    });
    const outcome = await t.refresh();
    expect(outcome.kind).toBe("unavailable");
    expect(tokenOutcomeLine(outcome)).toMatch(/qcr github-token sync/);
    expect(tokenOutcomeLine(outcome)).not.toMatch(/app\.pem/);
  });

  // The copy is the person's own credential, held only while their token
  // file holds it. A deleted (or emptied) file withdraws it: the companion
  // must not keep reading GitHub as the person until the re-check stamp runs
  // out. MUTATION: return `unavailable` from copyUserToken without removing
  // the env file (src/tui/ghread.ts) — the token survives, and this fails.
  it.each([
    ["deleted", (src: string) => rmSync(join(src, "github_token"))],
    ["emptied", (src: string) => writeFileSync(join(src, "github_token"), "\n")],
  ])(
    "a person's token file that is %s withdraws the copy the companion held",
    async (_how, gone) => {
      const dir = mkdtempSync(join(tmp, "user-out-withdrawn-"));
      const src = userSecrets("ghu_person123");
      const t = new CompanionGithubToken({
        dir,
        repo: "acme/widgets",
        secretsDir: src,
        auth: "user",
        now: () => NOW,
      });
      expect((await t.refresh()).kind).toBe("copied");
      gone(src);
      const outcome = await t.refresh();
      expect(outcome.kind).toBe("unavailable");
      expect(existsSync(join(dir, TOKEN_FILE))).toBe(false);
      expect(tokenOutcomeLine(outcome)).toMatch(/withdrawn/);
      expect(tokenOutcomeLine(outcome)).not.toContain("ghu_person123");
    },
  );
});

describe("GitHub's current token format — the env file carries it, and only safe characters", () => {
  it("the sample has the real token's shape", () => {
    expect(REAL_FORMAT_TOKEN).toHaveLength(383);
    expect(REAL_FORMAT_TOKEN.startsWith("ghs_")).toBe(true);
    expect(REAL_FORMAT_TOKEN.split(".").map((s) => s.length)).toEqual([48, 247, 86]);
    // The two characters beyond a plain-word character class.
    expect(REAL_FORMAT_TOKEN).toContain("-");
    expect(REAL_FORMAT_TOKEN).toContain(".");
  });

  it("a real-format token is minted and written to the env file whole", async () => {
    const dir = join(tmp, "out-real");
    const t = new CompanionGithubToken({
      dir,
      repo: "acme/widgets",
      secretsDir: secrets(),
      fetchFn: fakeGithub(undefined, REAL_FORMAT_TOKEN).fetchFn,
      now: () => NOW,
    });
    expect(await t.refresh()).toEqual({ kind: "minted", expiresAt: EXPIRES });
    const text = readFileSync(join(dir, TOKEN_FILE), "utf8");
    expect(text).toContain(`\n${TOKEN_VAR}=${REAL_FORMAT_TOKEN}\n`);
    for (const line of text.split("\n").filter((l) => l !== "" && !l.startsWith("#")))
      expect(line).toMatch(/^[A-Z_]+=[^\s'"$`\\#]+$/);
    // Fresh now: the next check mints nothing.
    expect((await t.refresh()).kind).toBe("fresh");
  });

  it("publishes through its own staging file, never a shared fixed name", () => {
    const dir = join(tmp, "out-staging");
    mkdirSync(dir, { recursive: true });
    // A fixed-name staging path another writer is using right now.
    mkdirSync(join(dir, ".github-read.env.tmp"));
    const file = writeTokenEnv(dir, renderTokenEnv(tokenOf(REAL_FORMAT_TOKEN), "acme/widgets"));
    expect(readFileSync(file, "utf8")).toContain(REAL_FORMAT_TOKEN);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // Nothing of this write's own is left behind.
    expect(
      readdirSync(dir).filter((n) => n.endsWith(".tmp") && n !== ".github-read.env.tmp"),
    ).toEqual([]);
  });

  it("sourced by a real shell, the file yields exactly the token, the expiry and the repo", () => {
    const dir = join(tmp, "out-sourced");
    const file = writeTokenEnv(dir, renderTokenEnv(tokenOf(REAL_FORMAT_TOKEN), "acme/widgets"));
    // The way prompts/companion.md tells the companion to read it.
    const out = execFileSync(
      "sh",
      [
        "-c",
        '. "$1" && printf "%s\\n%s\\n%s" "$QCR_GITHUB_READ_TOKEN" "$QCR_GITHUB_READ_EXPIRES_AT" "$QCR_GITHUB_REPO"',
        "sh",
        file,
      ],
      { encoding: "utf8", cwd: dir },
    );
    expect(out).toBe(`${REAL_FORMAT_TOKEN}\n${EXPIRES}\nacme/widgets`);
  });

  it("the container's reader sends the whole token as the bearer", async () => {
    const file = writeTokenEnv(
      join(tmp, "out-reader"),
      renderTokenEnv(tokenOf(REAL_FORMAT_TOKEN), "acme/widgets"),
    );
    const auths: string[] = [];
    const gh = tokenFileGitHubReader({
      envFile: file,
      fetch: (async (_url: string, init?: RequestInit) => {
        auths.push((init?.headers as Record<string, string>).Authorization!);
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
      clock: () => new Date(NOW),
    });
    expect((await gh.get("/repos/acme/widgets")).ok).toBe(true);
    expect(auths).toEqual([`Bearer ${REAL_FORMAT_TOKEN}`]);
  });

  it("still refuses a token with whitespace, quotes, $, a backtick, a backslash, # or a newline", async () => {
    const bad = [
      "ghs_a b",
      "ghs_a\tb",
      "ghs_a'b",
      'ghs_a"b',
      "ghs_a$b",
      "ghs_$(id)",
      "ghs_a`id`",
      "ghs_a\\b",
      "ghs_a#b",
      "ghs_a*",
      "ghs_a\nGH_TOKEN=x",
      "ghs_a\r",
      "ghs_a;id",
      "",
      `${REAL_FORMAT_TOKEN} `,
    ];
    for (const token of bad) {
      expect(() => renderTokenEnv(tokenOf(token), "acme/widgets"), JSON.stringify(token)).toThrow(
        /a character an env file cannot carry safely/,
      );
    }
    // Through the refresh too: a failed outcome that never echoes the token,
    // and no file the companion could pick up.
    const dir = join(tmp, "out-bad-token");
    const t = new CompanionGithubToken({
      dir,
      repo: "acme/widgets",
      secretsDir: secrets(),
      fetchFn: fakeGithub(undefined, "ghs_secret$(id)").fetchFn,
      now: () => NOW,
    });
    const o = await t.refresh();
    expect(o.kind).toBe("failed");
    expect(tokenOutcomeLine(o)).not.toContain("ghs_secret");
    expect(existsSync(join(dir, TOKEN_FILE))).toBe(false);
  });

  it("widening the charset widened nothing else: a wider grant is still refused", async () => {
    for (const grant of [
      { contents: "write", issues: "read", pull_requests: "read", metadata: "read" },
      { ...COMPANION_GITHUB_PERMISSIONS, actions: "read" },
    ]) {
      await expect(
        mintReadOnlyToken({
          appId: "1",
          pem: PEM,
          repo: "acme/widgets",
          fetchFn: fakeGithub(grant, REAL_FORMAT_TOKEN).fetchFn,
          now: () => NOW,
        }),
      ).rejects.toThrow(/refused the minted token/);
    }
    const dir = join(tmp, "out-real-wide");
    const t = new CompanionGithubToken({
      dir,
      repo: "acme/widgets",
      secretsDir: secrets(),
      fetchFn: fakeGithub({ contents: "write" }, REAL_FORMAT_TOKEN).fetchFn,
      now: () => NOW,
    });
    expect((await t.refresh()).kind).toBe("failed");
    expect(existsSync(join(dir, TOKEN_FILE))).toBe(false);
  });
});

function tokenOf(token: string) {
  return { token, expires_at: EXPIRES, permissions: { contents: "read" } };
}

describe("where the token dir lives", () => {
  it("sits outside both install homes and the operator's config tree", () => {
    const env = { HOME: "/h", XDG_CONFIG_HOME: "/h/cfg", XDG_STATE_HOME: "/h/st" };
    const dir = companionGithubDir(env);
    expect(dir).toBe("/h/st/qcr-operator/default/companion-github");
    // Not inside the state home (mounted rw into the companion) nor the
    // config home (shipped to the VM, and it holds secrets/).
    expect(dir.startsWith(`${stateHome(env)}/`)).toBe(false);
    expect(dir.startsWith(`${configHome(env)}/`)).toBe(false);
  });
});
