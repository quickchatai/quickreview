// `qcr github-token sync` — the own-account route's host-side refresher
// (src/githubtoken.ts). Everything faked: a routed fake runner stands in for
// gh / sh / crontab, a fake fetch for GitHub's `GET /user`, a temp dir for the
// secrets dir. The properties pinned:
//   * the file is the token alone, 0600 under a 0700 dir, replaced atomically;
//   * gh first (the binary the caller names), then GH_TOKEN, then GITHUB_TOKEN;
//   * a token GitHub refuses never reaches the file;
//   * no line the module prints carries the token;
//   * the crontab entry is idempotent and runs the resolved gh, not cron's PATH.
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CRON_MARKER,
  GITHUB_TOKEN_FILE,
  cmdGithubToken,
  cronEntryState,
  cronLine,
  defaultCliPath,
  installCronEntry,
  mergeCrontab,
  parseCheckLine,
  parseGithubTokenArgs,
  readPersonToken,
  renderSync,
  resolveGhPath,
  syncGithubToken,
  tokenKind,
  writeTokenFile,
  type TokenPipe,
  type TokenRunner,
} from "../src/githubtoken.js";
import { binRoute } from "../src/qcrbin.js";
import { SQLITE_FREE_VERBS } from "../src/sqlitehint.js";
import { resolveSpecifier, runtimeSpecifiers } from "./helpers/layers.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

const TOKEN = "gho_abcdefghijklmnopqrstuvwxyz012345";
const BROKER_GH = "/usr/local/bin/gh";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qcr-ghtoken-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

interface FakeHost {
  runner: TokenRunner;
  calls: string[][];
  crontab: { text: string | null };
}

function host(
  o: { ghToken?: string | null; ghAt?: string | null; crontab?: boolean } = {},
): FakeHost {
  const calls: string[][] = [];
  const crontab = { text: null as string | null };
  const ghAt = o.ghAt === undefined ? BROKER_GH : o.ghAt;
  const token = o.ghToken === undefined ? TOKEN : o.ghToken;
  return {
    calls,
    crontab,
    runner: {
      run: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === "sh" && args[1] === "command -v gh")
          return ghAt
            ? { code: 0, stdout: `${ghAt}\n`, stderr: "" }
            : { code: 1, stdout: "", stderr: "" };
        if (cmd === "sh" && args[1] === "command -v crontab")
          return o.crontab === false
            ? { code: 1, stdout: "", stderr: "" }
            : { code: 0, stdout: "/usr/bin/crontab\n", stderr: "" };
        if ((cmd === ghAt || cmd === "gh") && args.join(" ") === "auth token")
          return token
            ? { code: 0, stdout: `${token}\n`, stderr: "" }
            : { code: 1, stdout: "", stderr: "You are not logged into any GitHub hosts." };
        if (cmd === "crontab" && args[0] === "-l")
          return crontab.text === null
            ? { code: 1, stdout: "", stderr: "no crontab for dana" }
            : { code: 0, stdout: crontab.text, stderr: "" };
        if (cmd === "crontab" && args.length === 1) {
          crontab.text = readFileSync(args[0]!, "utf8");
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 127, stdout: "", stderr: `${cmd}: not found` };
      },
    },
  };
}

interface FakePipe {
  pipe: TokenPipe;
  calls: Array<{ cmd: string; args: string[]; input: string }>;
}

/** The ssh the push runs: records what it was handed and answers as the
 * server's half would. */
function server(
  answer: { code: number; stdout: string; stderr: string } = {
    code: 0,
    stdout: "replaced\n",
    stderr: "",
  },
): FakePipe {
  const calls: FakePipe["calls"] = [];
  return {
    calls,
    pipe: {
      pipe: async (cmd, args, input) => {
        calls.push({ cmd, args: [...args], input });
        return answer;
      },
    },
  };
}

function github(status = 200, login = "dana-op", expiry?: string): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    expect(auth.startsWith("Bearer ")).toBe(true);
    return new Response(
      JSON.stringify(status === 200 ? { login } : { message: "Bad credentials" }),
      {
        status,
        headers: expiry ? { "github-authentication-token-expiration": expiry } : {},
      },
    );
  }) as unknown as typeof fetch;
}

describe("the token file", () => {
  it("is the token alone, 0600 under a 0700 dir, with no temp file left behind", () => {
    const secrets = join(dir, "secrets");
    const path = writeTokenFile(secrets, TOKEN);
    expect(path).toBe(join(secrets, GITHUB_TOKEN_FILE));
    expect(readFileSync(path, "utf8")).toBe(TOKEN);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(secrets).mode & 0o777).toBe(0o700);
    expect(readdirSync(secrets)).toEqual([GITHUB_TOKEN_FILE]);
  });

  it("replaces an existing file atomically and tightens a loose one", () => {
    const path = join(dir, GITHUB_TOKEN_FILE);
    writeFileSync(path, "old", { mode: 0o644 });
    writeTokenFile(dir, "ghu_newtokennewtokennewtoken01");
    expect(readFileSync(path, "utf8")).toBe("ghu_newtokennewtokennewtoken01");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("refuses to write something that is not a token", () => {
    expect(() => writeTokenFile(dir, "not a token\n")).toThrow(/not a token/);
  });
});

describe("where the token comes from", () => {
  it("gh first — the binary the caller resolved — and env is never read then", async () => {
    const h = host();
    const got = await readPersonToken({
      runner: h.runner,
      env: { GH_TOKEN: "ghp_envenvenvenvenvenvenv0000" },
      gh: BROKER_GH,
    });
    expect(got).toEqual({ ok: true, token: TOKEN, source: "gh" });
    expect(h.calls[0]).toEqual([BROKER_GH, "auth", "token"]);
  });

  it("falls back to GH_TOKEN, then GITHUB_TOKEN, when gh gives nothing", async () => {
    const h = host({ ghToken: null, ghAt: null });
    expect(
      await readPersonToken({
        runner: h.runner,
        env: {
          GH_TOKEN: "ghp_envenvenvenvenvenvenv0000",
          GITHUB_TOKEN: "ghp_other0000000000000000000",
        },
      }),
    ).toMatchObject({ ok: true, source: "env:GH_TOKEN" });
    expect(
      await readPersonToken({
        runner: h.runner,
        env: { GITHUB_TOKEN: "ghp_other0000000000000000000" },
      }),
    ).toMatchObject({ ok: true, source: "env:GITHUB_TOKEN" });
    const none = await readPersonToken({ runner: h.runner, env: {} });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.problem).toMatch(/gh auth login/);
  });

  it("resolveGhPath reports the gh THIS environment resolves", async () => {
    expect(await resolveGhPath(host().runner)).toBe(BROKER_GH);
    expect(await resolveGhPath(host({ ghAt: null }).runner)).toBeNull();
  });

  it("names a token's kind without its value", () => {
    expect(tokenKind("ghu_x").prefix).toBe("ghu_");
    expect(tokenKind("ghu_x").label).toMatch(/8 hours/);
    expect(tokenKind("gho_x")).toMatchObject({ prefix: "gho_", expires: false });
    expect(tokenKind("ghp_x").prefix).toBe("ghp_");
    expect(tokenKind("github_pat_x").prefix).toBe("github_pat_");
    expect(tokenKind("zzz").prefix).toBe("unknown");
  });
});

describe("the sync", () => {
  it("proves the token with GET /user, then writes it, and prints login + kind, never the token", async () => {
    const r = await syncGithubToken({
      runner: host().runner,
      env: {},
      fetch: github(200, "dana-op", "2026-11-01 00:00:00 UTC"),
      secretsDir: dir,
      gh: BROKER_GH,
    });
    expect(r).toMatchObject({
      ok: true,
      login: "dana-op",
      source: "gh",
      expiry: "2026-11-01 00:00:00 UTC",
    });
    expect(readFileSync(join(dir, GITHUB_TOKEN_FILE), "utf8")).toBe(TOKEN);
    const line = renderSync(r);
    expect(line).toContain("dana-op");
    expect(line).toContain("gho_");
    expect(line).toContain("2026-11-01");
    expect(line).not.toContain(TOKEN);
  });

  it("a token GitHub refuses never reaches the file", async () => {
    writeFileSync(join(dir, GITHUB_TOKEN_FILE), "ghp_previousgoodtoken000000000", { mode: 0o600 });
    const r = await syncGithubToken({
      runner: host().runner,
      env: {},
      fetch: github(401),
      secretsDir: dir,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).toMatch(/rejected the token .* left as it was/);
    expect(readFileSync(join(dir, GITHUB_TOKEN_FILE), "utf8")).toBe(
      "ghp_previousgoodtoken000000000",
    );
    expect(renderSync(r)).not.toContain(TOKEN);
  });

  // MUTATION: drop the login check in syncGithubToken — gh switched to
  // another account, and the refresh hands this install's reviewer that
  // account's credential.
  it("a refresh pinned to a login refuses a token for another account, and leaves the file", async () => {
    writeFileSync(join(dir, GITHUB_TOKEN_FILE), "gho_reviewerstoken0000000000000", { mode: 0o600 });
    const r = await syncGithubToken({
      runner: host().runner,
      env: {},
      fetch: github(200, "someone-else"),
      secretsDir: dir,
      gh: BROKER_GH,
      login: "dana-op",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.problem).toMatch(/signs in as someone-else.*dana-op/);
      expect(r.problem).toMatch(/left as it was/);
    }
    expect(readFileSync(join(dir, GITHUB_TOKEN_FILE), "utf8")).toBe(
      "gho_reviewerstoken0000000000000",
    );
    // GitHub's logins are case-insensitive: the same account, however spelt.
    const same = await syncGithubToken({
      runner: host().runner,
      env: {},
      fetch: github(200, "Dana-Op"),
      secretsDir: dir,
      gh: BROKER_GH,
      login: "dana-op",
    });
    expect(same).toMatchObject({ ok: true, login: "Dana-Op" });
    expect(readFileSync(join(dir, GITHUB_TOKEN_FILE), "utf8")).toBe(TOKEN);
  });

  it("the CLI verb carries --login through to the sync", async () => {
    const lines: string[] = [];
    const args = ["sync", "--gh", BROKER_GH, "--login", "dana-op", "--secrets-dir", dir];
    const deps = { runner: host().runner, env: {}, log: (l: string) => lines.push(l) };
    expect(await cmdGithubToken(args, { ...deps, fetch: github(200, "someone-else") })).toBe(1);
    expect(() => readFileSync(join(dir, GITHUB_TOKEN_FILE))).toThrow(/ENOENT/);
    expect(await cmdGithubToken(args, { ...deps, fetch: github(200, "dana-op") })).toBe(0);
    expect(lines.join("\n")).not.toContain(TOKEN);
  });

  it("the CLI verb prints one line with no token in it, and exits by the outcome", async () => {
    const lines: string[] = [];
    const ok = await cmdGithubToken(["sync", "--gh", BROKER_GH, "--secrets-dir", dir], {
      runner: host().runner,
      env: {},
      fetch: github(),
      secretsDir: () => "/nowhere",
      log: (l) => lines.push(l),
    });
    expect(ok).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines.join("\n")).not.toContain(TOKEN);
    expect(readFileSync(join(dir, GITHUB_TOKEN_FILE), "utf8")).toBe(TOKEN);
    const bad = await cmdGithubToken(["sync"], {
      runner: host({ ghToken: null, ghAt: null }).runner,
      env: {},
      fetch: github(),
      secretsDir: () => dir,
      log: (l) => lines.push(l),
    });
    expect(bad).toBe(1);
  });

  it("parses its arguments strictly", () => {
    expect(parseGithubTokenArgs(["sync"])).toEqual({
      verb: "sync",
      gh: null,
      login: null,
      push: null,
      secretsDir: null,
    });
    expect(
      parseGithubTokenArgs(["sync", "--gh", "/x/gh", "--login", "dana-op", "--secrets-dir", "/s"]),
    ).toEqual({
      verb: "sync",
      gh: "/x/gh",
      login: "dana-op",
      push: null,
      secretsDir: "/s",
    });
    expect(parseGithubTokenArgs(["check", "--secrets-dir", "/s"])).toEqual({
      verb: "check",
      gh: null,
      login: null,
      push: null,
      secretsDir: "/s",
    });
    for (const bad of [
      [],
      ["sync", "--gh"],
      ["sync", "--login"],
      ["sync", "--token", "x"],
      ["refresh"],
      ["check", "--gh", "/x/gh"],
      ["check", "--login", "dana-op"],
    ])
      expect(() => parseGithubTokenArgs(bad)).toThrow(/usage/);
  });

  it("check reads the file, proves it with GET /user, and prints one JSON line with no token", async () => {
    writeTokenFile(dir, TOKEN);
    const lines: string[] = [];
    const deps = { secretsDir: () => dir, log: (l: string) => lines.push(l) };
    expect(await cmdGithubToken(["check"], { ...deps, fetch: github(200, "dana-op") })).toBe(0);
    expect(parseCheckLine(lines[0]!)).toEqual({ ok: true, login: "dana-op", kind: "gho_" });
    expect(await cmdGithubToken(["check"], { ...deps, fetch: github(401) })).toBe(1);
    expect(parseCheckLine(lines[1]!)).toMatchObject({ ok: false });
    rmSync(join(dir, GITHUB_TOKEN_FILE));
    expect(await cmdGithubToken(["check"], { ...deps, fetch: github() })).toBe(1);
    expect(parseCheckLine(lines[2]!)).toMatchObject({
      ok: false,
      problem: expect.stringMatching(/ENOENT/),
    });
    expect(lines.join("\n")).not.toContain(TOKEN);
    // It writes nothing and runs no gh.
    expect(readdirSync(dir)).toEqual([]);
  });
});

// The server route: the daemon there reads its own copy of the token file,
// which the deploy shipped. The refresh that renews this machine's copy also
// ships the proven token to it, over the same ssh alias, on stdin.
describe("the push to the server", () => {
  const sync = (o: { fetch?: typeof fetch; login?: string | null; pipe: TokenPipe }) =>
    syncGithubToken({
      runner: host().runner,
      env: {},
      fetch: o.fetch ?? github(),
      secretsDir: dir,
      gh: BROKER_GH,
      login: o.login === undefined ? "dana-op" : o.login,
      push: "review-box",
      pipe: o.pipe,
    });

  // MUTATION: hand the token to the push as an argument of the ssh command
  // (or drop `input`) — the token is on a command line, or never arrives:
  // this fails.
  it("ships the proven token to the server's copy over ssh, on stdin, never on its command line", async () => {
    const s = server();
    const r = await sync({ pipe: s.pipe });
    expect(r).toMatchObject({ ok: true, pushed: { ok: true, to: "review-box", changed: true } });
    expect(readFileSync(join(dir, GITHUB_TOKEN_FILE), "utf8")).toBe(TOKEN);
    expect(s.calls).toHaveLength(1);
    const call = s.calls[0]!;
    expect(call.cmd).toBe("ssh");
    // The onboarding ssh options: a prompt would be a hang, so none is allowed.
    expect(call.args.slice(0, 5)).toEqual([
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "review-box",
    ]);
    // root on the server without a password prompt (stdin is the token's)
    expect(call.args.at(-1)).toMatch(/^sudo -n sh -c '/);
    expect(call.args.join(" ")).not.toContain(TOKEN);
    expect(call.input).toBe(TOKEN);
    const line = renderSync(r);
    expect(line).toMatch(/^✓/);
    expect(line).toContain("review-box");
    expect(line).not.toContain(TOKEN);
    // A server that already holds this token says so.
    const same = await sync({ pipe: server({ code: 0, stdout: "unchanged\n", stderr: "" }).pipe });
    expect(same).toMatchObject({ ok: true, pushed: { ok: true, changed: false } });
  });

  // MUTATION: push before the GET /user proof (or before the login pin) in
  // syncGithubToken — a token GitHub refuses, or another account's, reaches
  // the server's daemon: this fails.
  it("ships nothing the proof refused: a token GitHub rejects, or another account's", async () => {
    const s = server();
    expect((await sync({ fetch: github(401), pipe: s.pipe })).ok).toBe(false);
    expect((await sync({ fetch: github(200, "someone-else"), pipe: s.pipe })).ok).toBe(false);
    expect(s.calls).toEqual([]);
  });

  // MUTATION: return 0 from cmdGithubToken whenever the local file was
  // written — a server whose copy lapses reads as a good refresh: this fails.
  it("a failed push is said, with no token in it, and exits 1; this machine's file is written all the same", async () => {
    const s = server({
      code: 4,
      stdout: "",
      stderr:
        "/opt/quickreview/secrets/github_token is not there: provision ships the first copy\n",
    });
    const lines: string[] = [];
    const args = [
      "sync",
      "--gh",
      BROKER_GH,
      "--login",
      "dana-op",
      "--push",
      "review-box",
      "--secrets-dir",
      dir,
    ];
    const code = await cmdGithubToken(args, {
      runner: host().runner,
      env: {},
      fetch: github(),
      pipe: s.pipe,
      log: (l) => lines.push(l),
    });
    expect(code).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^✗/);
    expect(lines[0]).toContain("review-box");
    expect(lines[0]).toContain("provision ships the first copy");
    expect(lines[0]).not.toContain(TOKEN);
    expect(readFileSync(join(dir, GITHUB_TOKEN_FILE), "utf8")).toBe(TOKEN);
    // A server whose answer echoed the token would still not print it.
    const echo = server({ code: 1, stdout: "", stderr: `bad: ${TOKEN}\n` });
    const r = await sync({ pipe: echo.pipe });
    expect(renderSync(r)).not.toContain(TOKEN);
    // No --push: no ssh at all.
    const none = server();
    expect(
      await cmdGithubToken(["sync", "--gh", BROKER_GH, "--secrets-dir", dir], {
        runner: host().runner,
        env: {},
        fetch: github(),
        pipe: none.pipe,
        log: () => {},
      }),
    ).toBe(0);
    expect(none.calls).toEqual([]);
  });

  // MUTATION: drop the SSH_ALIAS_RE check in parseGithubTokenArgs — a
  // "-oProxyCommand=…" alias becomes an ssh option the cron line runs: this fails.
  it("the verb takes --push <ssh alias>, never one ssh would read as an option", () => {
    expect(
      parseGithubTokenArgs([
        "sync",
        "--login",
        "dana-op",
        "--push",
        "review-box",
        "--secrets-dir",
        "/s",
      ]),
    ).toEqual({ verb: "sync", gh: null, login: "dana-op", push: "review-box", secretsDir: "/s" });
    for (const bad of [
      ["sync", "--push"],
      ["sync", "--push", "-oProxyCommand=touch /tmp/x"],
      ["sync", "--push", "user@host:22"],
      ["check", "--push", "review-box"],
    ])
      expect(() => parseGithubTokenArgs(bad), bad.join(" ")).toThrow(/usage/);
  });
});

describe("the crontab entry", () => {
  const words = {
    node: "/usr/bin/node",
    cli: "/opt/qcr app/dist/src/cli.js",
    gh: BROKER_GH,
    login: "dana-op",
    secretsDir: "/home/dana/.config/qcr/default/secrets",
  };

  it("is every 20 minutes, absolute paths throughout, quoted where needed, and marked", () => {
    const line = cronLine(words);
    expect(line).toBe(
      "*/20 * * * * /usr/bin/node '/opt/qcr app/dist/src/cli.js' github-token sync --gh /usr/local/bin/gh " +
        `--login dana-op --secrets-dir /home/dana/.config/qcr/default/secrets >/dev/null 2>&1 ${CRON_MARKER}`,
    );
  });

  // MUTATION: drop the login check in cronEntryState — an entry installed
  // before the refresh was pinned to its reviewer, which writes whatever
  // account gh is on, verifies as present.
  it("an entry not pinned to this install's login is stale", async () => {
    const h = host();
    h.crontab.text = `${cronLine({ ...words, login: null })}\n`;
    expect(await cronEntryState(h.runner, BROKER_GH, words.secretsDir, "dana-op")).toBe("stale");
    h.crontab.text = `${cronLine({ ...words, login: "someone-else" })}\n`;
    expect(await cronEntryState(h.runner, BROKER_GH, words.secretsDir, "dana-op")).toBe("stale");
    h.crontab.text = `${cronLine(words)}\n`;
    expect(await cronEntryState(h.runner, BROKER_GH, words.secretsDir, "dana-op")).toBe("present");
  });

  it("on the server route it also ships the token: --push <alias>, with --secrets-dir still last", () => {
    expect(cronLine({ ...words, push: "review-box" })).toBe(
      "*/20 * * * * /usr/bin/node '/opt/qcr app/dist/src/cli.js' github-token sync --gh /usr/local/bin/gh " +
        `--login dana-op --push review-box --secrets-dir /home/dana/.config/qcr/default/secrets >/dev/null 2>&1 ${CRON_MARKER}`,
    );
    // Still one line per install: the push replaces the entry without it.
    const merged = mergeCrontab(`${cronLine(words)}\n`, cronLine({ ...words, push: "review-box" }));
    expect(merged.text.split("\n").filter((l) => l.includes(CRON_MARKER))).toEqual([
      cronLine({ ...words, push: "review-box" }),
    ]);
  });

  // MUTATION: drop the push check in cronEntryState — an entry installed
  // before the refresh shipped to the server, which lets the server's copy
  // lapse, verifies as present: this fails.
  it("an entry that does not ship to this install's server, or ships where there is none, is stale", async () => {
    const h = host();
    h.crontab.text = `${cronLine(words)}\n`;
    expect(
      await cronEntryState(h.runner, BROKER_GH, words.secretsDir, "dana-op", "review-box"),
    ).toBe("stale");
    h.crontab.text = `${cronLine({ ...words, push: "old-box" })}\n`;
    expect(
      await cronEntryState(h.runner, BROKER_GH, words.secretsDir, "dana-op", "review-box"),
    ).toBe("stale");
    h.crontab.text = `${cronLine({ ...words, push: "review-box" })}\n`;
    expect(
      await cronEntryState(h.runner, BROKER_GH, words.secretsDir, "dana-op", "review-box"),
    ).toBe("present");
    // An install with no server: an entry that still ships to one is stale.
    expect(await cronEntryState(h.runner, BROKER_GH, words.secretsDir, "dana-op", null)).toBe(
      "stale",
    );
  });

  // MUTATION: point defaultCliPath at dist/src/cli.js again — the app's
  // main loads the state store's optional SQLite driver before the verb
  // runs, and the refresh dies where the driver cannot load.
  it("runs the built bin's front door, a SQLite-free route, also when this module was loaded from source", () => {
    // pi loads the home's extension as TypeScript, so this module can be
    // src/githubtoken.ts; src/ ships no .js, the build's is under dist/src/.
    expect(defaultCliPath(pathToFileURL("/opt/qcr/src/githubtoken.ts").href)).toBe(
      "/opt/qcr/dist/src/qcrbin.js",
    );
    expect(defaultCliPath(pathToFileURL("/opt/qcr/dist/src/githubtoken.js").href)).toBe(
      "/opt/qcr/dist/src/qcrbin.js",
    );
    // the front door routes the refresh itself, never to the app's main
    expect(SQLITE_FREE_VERBS).toContain("github-token");
    expect(binRoute(["github-token", "sync", "--secrets-dir", "/s"]).route).toBe("github-token");
  });

  it("mergeCrontab replaces the marked line, keeps the rest, and is idempotent", () => {
    const line = cronLine(words);
    const first = mergeCrontab("MAILTO=x\n0 1 * * * backup\n", line);
    expect(first.changed).toBe(true);
    expect(first.text).toBe(`MAILTO=x\n0 1 * * * backup\n${line}\n`);
    expect(mergeCrontab(first.text, line)).toEqual({ text: first.text, changed: false });
    const moved = mergeCrontab(first.text, cronLine({ ...words, gh: "/opt/gh" }));
    expect(moved.text.split("\n").filter((l) => l.includes(CRON_MARKER))).toHaveLength(1);
    expect(moved.text).toContain("--gh /opt/gh");
  });

  it("two installs under one user keep one entry each, and each verifies only its own", async () => {
    const other = { ...words, secretsDir: "/home/dana/.config/qcr/work/secrets" };
    const both = mergeCrontab(mergeCrontab("", cronLine(words)).text, cronLine(other));
    expect(both.text.split("\n").filter((l) => l.includes(CRON_MARKER))).toHaveLength(2);
    // A re-run of either replaces its own line only.
    const again = mergeCrontab(both.text, cronLine({ ...other, gh: "/opt/gh" }));
    expect(again.text).toContain(cronLine(words));
    expect(again.text).not.toContain(cronLine(other));
    // Only the other install's entry is there: this one's is absent.
    const h = host();
    h.crontab.text = `${cronLine(other)}\n`;
    expect(await cronEntryState(h.runner, BROKER_GH, words.secretsDir, words.login)).toBe("absent");
    expect(await cronEntryState(h.runner, BROKER_GH, other.secretsDir, words.login)).toBe(
      "present",
    );
  });

  it("installs through `crontab <file>` (an empty crontab included), then reports unchanged", async () => {
    const h = host();
    const line = cronLine(words);
    expect(await installCronEntry({ runner: h.runner, line, scratchDir: dir })).toEqual({
      kind: "installed",
      line,
    });
    expect(h.crontab.text).toBe(`${line}\n`);
    expect(await installCronEntry({ runner: h.runner, line, scratchDir: dir })).toEqual({
      kind: "unchanged",
      line,
    });
    // The scratch file never outlives the install.
    expect(readdirSync(dir)).toEqual([]);
    expect(await cronEntryState(h.runner, BROKER_GH, words.secretsDir, words.login)).toBe(
      "present",
    );
    expect(await cronEntryState(h.runner, "/usr/bin/gh", words.secretsDir, words.login)).toBe(
      "stale",
    );
  });

  // MUTATION: drop the comment check in cronEntryState — the disabled line
  // still carries the marker, this secrets dir and this gh, and verify
  // calls a refresh that never runs "present".
  it("a commented-out entry is not an entry: verify reads it as absent", async () => {
    const h = host();
    const line = cronLine(words);
    for (const disabled of [`#${line}`, `# ${line}`, `  #${line}`]) {
      h.crontab.text = `MAILTO=x\n${disabled}\n`;
      expect(
        await cronEntryState(h.runner, BROKER_GH, words.secretsDir, words.login),
        disabled,
      ).toBe("absent");
    }
    // ...and an active line beside a disabled one is what is verified.
    h.crontab.text = `#${cronLine({ ...words, gh: "/opt/gh" })}\n${line}\n`;
    expect(await cronEntryState(h.runner, BROKER_GH, words.secretsDir, words.login)).toBe(
      "present",
    );
  });

  it("a machine without crontab is reported as such, never an error", async () => {
    const h = host({ crontab: false });
    expect((await installCronEntry({ runner: h.runner, line: "x", scratchDir: dir })).kind).toBe(
      "no-crontab",
    );
    expect(await cronEntryState(h.runner, BROKER_GH, words.secretsDir, words.login)).toBe(
      "no-crontab",
    );
  });
});

describe("the daemon never reads a personal token itself", () => {
  // The token reaches the daemon as a FILE; this module, which runs gh and
  // reads GH_TOKEN, is the host's. Every runtime edge from the daemon's and
  // workers' process entries is walked (a direct-import grep cannot see a
  // module that imports something that imports it).
  // MUTATION: import { tokenKind } from "./githubtoken.js" in src/reviewnow.ts — this fails.
  // Reads every module the five entries reach: 5.4 s on a loaded CI runner.
  it(
    "no daemon or worker entry reaches src/githubtoken.ts, however indirectly",
    { timeout: HEAVY_TIMEOUT_MS },
    () => {
      const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
      const entries = [
        "src/wire.ts",
        "src/botworker.ts",
        "src/answerworker.ts",
        "src/loginrefresh/main.ts",
        "src/openviking/sidecar-main.ts",
      ];
      const seen = new Set<string>();
      const queue = [...entries];
      while (queue.length > 0) {
        const f = queue.shift()!;
        if (seen.has(f)) continue;
        seen.add(f);
        for (const spec of runtimeSpecifiers(readFileSync(join(ROOT, f), "utf8"))) {
          const to = resolveSpecifier(ROOT, f, spec);
          if (to !== null && !seen.has(to)) queue.push(to);
        }
      }
      expect(seen.size).toBeGreaterThan(100);
      expect(seen.has("src/reviewnow.ts")).toBe(true);
      expect(seen.has("src/githubtoken.ts")).toBe(false);
      // Nor the wizard's step registry, which imports it (src/version.ts reads
      // the pi pin from the leaf src/onboard/pipin.ts, never from launch.ts).
      expect(seen.has("src/onboard/steps/index.ts")).toBe(false);
    },
  );
});
