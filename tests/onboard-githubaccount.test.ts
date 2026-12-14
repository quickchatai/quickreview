// The github_account step — the wizard's GitHub question and the whole
// own-account route (src/onboard/steps/githubaccount.ts).
//
// Faked: a routed runner (sh / gh / crontab), a fetch over GitHub's `/user`,
// `/user/repos`, `/repos/{o}/{r}` and the label endpoints, temp dirs for the
// config and the secrets. The composed flow (tests/onboard-flow.test.ts) owns
// the handoffs; this file owns the step's own branches and its verify.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TUI_DEFAULTS, loadConfig } from "../src/config.js";
import { CRON_MARKER } from "../src/githubtoken.js";
import { CHOICE_KEYS } from "../src/onboard/choices.js";
import {
  OnboardingEngine,
  type OnboardAdapters,
  type ProcessResult,
} from "../src/onboard/engine.js";
import {
  GITHUB_ACCOUNT_STEP_ID,
  githubAccountStep,
  parseRepoAnswer,
} from "../src/onboard/steps/githubaccount.js";
import { defaultSteps } from "../src/onboard/steps/index.js";
import { readTomlKey, setTomlKey } from "../src/onboard/steps/ingress.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const exampleConfig = readFileSync(join(repoRoot, "config.example.toml"), "utf8");
const GH = "/usr/local/bin/gh";
const TOKEN = "gho_personTokenValue0123456789abcdef";

let root: string;
let secretsDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "qcr-ghaccount-"));
  secretsDir = join(root, "secrets");
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(root, "config.example.toml"), exampleConfig);
  writeFileSync(
    join(root, "config.toml"),
    setTomlKey(exampleConfig, "github", "secrets_dir", secretsDir)!,
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

interface World {
  token: string | null;
  /** Where `command -v gh` finds gh; null: no gh on this machine. */
  ghPath: string | null;
  crontab: string | null;
  hasCrontab: boolean;
  perms: Record<string, boolean>;
  repoStatus: number;
  labels: Set<string>;
  calls: string[];
  /** `docker compose ps`'s exit code on this machine. */
  dockerCode: number;
  /** The line `qcr github-token check` prints in the server's daemon container. */
  serverCheck: string;
}

function world(over: Partial<World> = {}): World {
  return {
    token: TOKEN,
    ghPath: GH,
    crontab: null,
    hasCrontab: true,
    perms: { pull: true, triage: true, push: true },
    repoStatus: 200,
    labels: new Set(),
    calls: [],
    dockerCode: 0,
    serverCheck: JSON.stringify({ ok: true, login: "dana-op", kind: "gho_", expiry: null }),
    ...over,
  };
}

function adapters(w: World, over: Partial<OnboardAdapters> = {}): OnboardAdapters {
  const runner = {
    async run(cmd: string, args: string[]): Promise<ProcessResult> {
      w.calls.push([cmd, ...args].join(" "));
      if (cmd === "sh" && args[1] === "command -v gh")
        return w.ghPath
          ? { code: 0, stdout: `${w.ghPath}\n`, stderr: "" }
          : { code: 1, stdout: "", stderr: "" };
      if (cmd === GH && args.join(" ") === "auth token")
        return w.token
          ? { code: 0, stdout: `${w.token}\n`, stderr: "" }
          : { code: 1, stdout: "", stderr: "not logged in" };
      if (cmd === "sh" && args[1] === "command -v crontab")
        return w.hasCrontab
          ? { code: 0, stdout: "/usr/bin/crontab\n", stderr: "" }
          : { code: 1, stdout: "", stderr: "" };
      if (cmd === "crontab" && args[0] === "-l")
        return w.crontab === null
          ? { code: 1, stdout: "", stderr: "no crontab for dana" }
          : { code: 0, stdout: w.crontab, stderr: "" };
      if (cmd === "crontab" && args.length === 1) {
        w.crontab = readFileSync(args[0]!, "utf8");
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "docker")
        // nothing running, or Docker cannot be asked
        return {
          code: w.dockerCode,
          stdout: "",
          stderr: w.dockerCode ? "docker: daemon down" : "",
        };
      if (cmd === "ssh") {
        // The server route: the last argument is the remote command line.
        const remote = args[args.length - 1]!;
        if (remote.includes(" ps "))
          return { code: 0, stdout: `${TUI_DEFAULTS.container}\n`, stderr: "" };
        if (remote.includes("github-token check"))
          return { code: 0, stdout: `${w.serverCheck}\n`, stderr: "" };
        return { code: 1, stdout: "", stderr: `unrouted ssh: ${remote}` };
      }
      return { code: 127, stdout: "", stderr: `${cmd}: not found` };
    },
  };
  const fetchFn = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    w.calls.push(`${method} ${url.pathname}`);
    const json = (status: number, body: unknown): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${w.token}`)
      return json(401, { message: "Bad credentials" });
    if (url.pathname === "/user") return json(200, { login: "dana-op" });
    if (url.pathname === "/user/repos")
      return json(
        200,
        Array.from({ length: 20 }, (_, i) => ({
          full_name: `acme/repo-${String(i).padStart(2, "0")}`,
          pushed_at: `2026-10-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
          private: i % 2 === 0,
          permissions: { pull: true, push: i !== 19 },
        })),
      );
    const label = /^\/repos\/acme\/web\/labels\/(.+)$/.exec(url.pathname);
    if (method === "GET" && label)
      return w.labels.has(decodeURIComponent(label[1]!))
        ? json(200, {})
        : json(404, { message: "Not Found" });
    if (method === "POST" && url.pathname === "/repos/acme/web/labels") {
      w.labels.add((JSON.parse(String(init?.body)) as { name: string }).name);
      return json(201, {});
    }
    if (url.pathname === "/repos/acme/web")
      return w.repoStatus === 200
        ? json(200, { full_name: "acme/web", permissions: w.perms })
        : json(w.repoStatus, { message: "Not Found" });
    return json(500, { message: `unrouted ${method} ${url.pathname}` });
  }) as unknown as typeof fetch;
  return {
    fetch: fetchFn,
    runner,
    clock: () => new Date("2026-10-24T12:00:00Z"),
    host: { nodeVersion: "v26.0.0", uid: 1000 },
    paths: { stateDir: join(root, "state"), configPath: join(root, "config.toml") },
    log: () => undefined,
    ...over,
  };
}

function engineFor(
  w: World,
  over: Partial<OnboardAdapters> = {},
  env: Record<string, string> = {},
): OnboardingEngine {
  return new OnboardingEngine(
    [
      githubAccountStep({
        env,
        nodePath: "/usr/bin/node",
        cliPath: "/opt/qcr/dist/src/cli.js",
      }),
    ],
    adapters(w, over),
  );
}

const configText = (): string => readFileSync(join(root, "config.toml"), "utf8");
const tokenPath = (): string => join(secretsDir, "github_token");

/** Add recorded choices to the checklist on disk, as another step would. */
function recordChoices(extra: Record<string, unknown>): void {
  const path = join(root, "state", "onboarding", "checklist.json");
  const file = JSON.parse(readFileSync(path, "utf8")) as { choices: Record<string, unknown> };
  file.choices = { ...file.choices, ...extra };
  writeFileSync(path, JSON.stringify(file));
}

describe("which of the GitHub steps run, by route", () => {
  // The enabled matrix, over the REAL registry. Exactly one of github_account
  // and github_app runs once the route is answered.
  const matrix = (choices: Record<string, unknown>): Record<string, boolean> =>
    Object.fromEntries(
      defaultSteps()
        .filter((s) => ["github_account", "github_app", "app_slug_reconcile"].includes(s.id))
        .map((s) => [s.id, s.enabled ? s.enabled(choices) : true]),
    );

  it("user: github_account only", () => {
    expect(matrix({ [CHOICE_KEYS.githubAuth]: "user" })).toEqual({
      github_account: true,
      github_app: false,
      app_slug_reconcile: false,
    });
  });

  it("app: the App steps, and github_account stays enabled so it can switch back", () => {
    expect(matrix({ [CHOICE_KEYS.githubAuth]: "app" })).toEqual({
      github_account: true,
      github_app: true,
      app_slug_reconcile: true,
    });
  });

  it("unanswered: github_account runs first (33) and asks; the App steps stay for older checklists", () => {
    expect(matrix({})).toEqual({
      github_account: true,
      github_app: true,
      app_slug_reconcile: true,
    });
    const order = defaultSteps().map((s) => [s.id, s.order] as const);
    const at = (id: string): number => order.find(([i]) => i === id)![1];
    expect(at("github_account")).toBe(33);
    expect(at("github_account")).toBeLessThan(at("config_fill"));
    expect(at("config_fill")).toBeLessThan(at("github_app"));
  });
});

describe("the own-account route", () => {
  it("writes the route's config — and the result loads", async () => {
    const w = world();
    const r = await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    expect(r.ok, r.failures.join("; ")).toBe(true);
    const text = configText();
    expect(readTomlKey(text, "github", "auth")).toBe("user");
    expect(readTomlKey(text, "github", "bot_login")).toBe("dana-op");
    expect(readTomlKey(text, "github", "app_slug")).toBe("");
    expect(readTomlKey(text, "ingress", "shape")).toBe("polling");
    expect(loadConfig(join(root, "config.toml")).ingress.shape).toBe("polling");
    expect(r.checks[0]).toMatchObject({ name: "route" });
    expect(r.checks[0]!.detail).toMatch(/the default: gh is signed in here/);
  });

  it("lists at most 15 repos, most recently pushed first, and records nothing until one is picked", async () => {
    const w = world();
    const e = engineFor(w);
    const r = await e.runStep(GITHUB_ACCOUNT_STEP_ID);
    expect(r.ok).toBe(false);
    const offer = r.checks.find((c) => c.name === "repo")!.detail;
    const listed = offer.split("\n").filter((l) => l.startsWith("  acme/"));
    expect(listed).toHaveLength(15);
    expect(listed[0]).toContain("acme/repo-19");
    expect(listed[0]).toContain("(read only)");
    expect(offer).not.toContain("acme/repo-04");
    expect(e.choices()[CHOICE_KEYS.githubAuth]).toBeUndefined();
  });

  it("parses the repo answer as owner/name or any github.com URL inside it", () => {
    expect(parseRepoAnswer("acme/web")).toEqual({ owner: "acme", name: "web" });
    expect(parseRepoAnswer("https://github.com/acme/web.git")).toEqual({
      owner: "acme",
      name: "web",
    });
    expect(parseRepoAnswer("github.com/acme/web/pull/12")).toEqual({ owner: "acme", name: "web" });
    expect(parseRepoAnswer("acme")).toBeNull();
    expect(parseRepoAnswer("https://gitlab.com/acme/web")).toBeNull();
  });

  it("a repo the account cannot see is red, and nothing is recorded", async () => {
    const w = world({ repoStatus: 404 });
    const e = engineFor(w);
    const r = await e.runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    expect(r.ok).toBe(false);
    expect(r.failures.join(" ")).toMatch(/cannot see acme\/web/);
    expect(e.choices()[CHOICE_KEYS.githubAuth]).toBeUndefined();
    expect(readTomlKey(configText(), "github", "auth")).toBeNull();
  });

  it("read access is enough: without triage the labels are skipped, with the reason", async () => {
    const w = world({ perms: { pull: true, triage: false, push: false } });
    const r = await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    expect(r.ok, r.failures.join("; ")).toBe(true);
    expect(r.checks.find((c) => c.name === "labels")!.detail).toMatch(/cannot manage labels/);
    expect(w.calls.some((c) => c.startsWith("POST "))).toBe(false);
  });

  it("with triage or better the three labels are created, idempotently", async () => {
    const w = world();
    await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    expect([...w.labels].sort()).toEqual([
      "AI review in progress",
      "AI review requested",
      "Automatic Review",
    ]);
    const again = await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    expect(
      again.checks
        .filter((c) => c.name.startsWith("label "))
        .every((c) => /already present/.test(c.detail)),
    ).toBe(true);
  });

  it("no crontab: says what lapses for an 8 h ghu_ token, and gives the manual command with the resolved gh", async () => {
    const w = world({ hasCrontab: false, token: "ghu_brokerTokenValue0123456789abcd" });
    const r = await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    expect(r.ok, r.failures.join("; ")).toBe(true);
    const refresh = r.checks.find((c) => c.name === "refresh")!.detail;
    expect(refresh).toMatch(/no `crontab`/);
    expect(refresh).toMatch(/expires within 8 hours/);
    expect(refresh).toContain(
      `/usr/bin/node /opt/qcr/dist/src/cli.js github-token sync --gh ${GH} --login dana-op --secrets-dir ${secretsDir}`,
    );
    expect(JSON.stringify(r)).not.toContain("ghu_brokerTokenValue");
  });

  it("the repo check claims read access only, never that the token may post", async () => {
    const r = await engineFor(world()).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    const access = r.checks.find((c) => c.name === "repo access")!.detail;
    expect(access).toMatch(/can read acme\/web/);
    expect(access).not.toMatch(/review|comment|post/i);
  });

  it("a refused run leaves the token file the daemon reads, and the crontab, as they were", async () => {
    mkdirSync(secretsDir, { recursive: true });
    const working = "gho_theWorkingDaemonToken0123456789ab";
    writeFileSync(tokenPath(), working, { mode: 0o600 });
    const w = world({ repoStatus: 404 });
    const r = await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    expect(r.ok).toBe(false);
    expect(readFileSync(tokenPath(), "utf8")).toBe(working);
    expect(w.crontab).toBeNull();
    // The listing round trip (no repo yet) writes nothing either.
    const listed = await engineFor(world()).runStep(GITHUB_ACCOUNT_STEP_ID);
    expect(listed.ok).toBe(false);
    expect(readFileSync(tokenPath(), "utf8")).toBe(working);
  });

  it("a repo answer that does not parse is refused as itself, never swapped for the one before", async () => {
    const w = world();
    await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    w.calls.length = 0;
    const r = await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme web" });
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.name === "repo")!.detail).toMatch(
      /"acme web" is not a repository/,
    );
    expect(w.calls.some((c) => c.includes("/repos/acme/web"))).toBe(false);
  });

  it("a token read from GH_TOKEN gets no crontab entry, which would have no credential to read", async () => {
    const w = world({ ghPath: null });
    // No gh here, so the route is answered rather than defaulted.
    const r = await engineFor(w, {}, { GH_TOKEN: TOKEN }).runStep(GITHUB_ACCOUNT_STEP_ID, {
      github_auth: "user",
      repo: "acme/web",
    });
    expect(r.ok, r.failures.join("; ")).toBe(true);
    expect(r.checks.find((c) => c.name === "refresh")!.detail).toMatch(
      /came from GH_TOKEN, which a scheduled job does not see/,
    );
    expect(w.calls.some((c) => c.startsWith("crontab"))).toBe(false);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it.skipIf(process.getuid?.() === 0)(
    "an existing config.toml it cannot read is refused, never replaced by the template",
    async () => {
      const mine = `${configText()}\n# the operator's own edits\n`;
      writeFileSync(join(root, "config.toml"), mine);
      chmodSync(join(root, "config.toml"), 0o000);
      try {
        const r = await engineFor(world()).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
        expect(r.ok).toBe(false);
        expect(r.checks.find((c) => c.name === "config")!.detail).toMatch(
          /exists but cannot be read/,
        );
      } finally {
        chmodSync(join(root, "config.toml"), 0o600);
      }
      expect(configText()).toBe(mine);
    },
  );

  it("edits the TOML parser would refuse are never written", async () => {
    // `[ ingress ]` is valid TOML for [ingress]; the section surgery does not
    // see that spelling and would add a second [ingress] table.
    const spelled = configText().replace(
      /^\[daemon\]/m,
      '[ ingress ]\nshape = "tunnel-file"\n\n[daemon]',
    );
    writeFileSync(join(root, "config.toml"), spelled);
    const r = await engineFor(world()).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.name === "config")!.detail).toMatch(/would not parse/);
    expect(configText()).toBe(spelled);
    // Refused before anything was written: no token file either.
    expect(existsSync(tokenPath())).toBe(false);
  });

  it("inside a container no crontab entry is attempted", async () => {
    const w = world();
    const r = await engineFor(w, {
      host: { nodeVersion: "v26.0.0", uid: 1000, inContainer: true },
    }).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    expect(r.ok).toBe(true);
    expect(r.checks.find((c) => c.name === "refresh")!.detail).toMatch(/inside a container/);
    expect(w.calls.some((c) => c.startsWith("crontab"))).toBe(false);
  });
});

describe("verify re-checks reality", () => {
  it("holds after a run, and demotes on a loose token file, a lost cron entry or an edited config", async () => {
    const w = world();
    await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    expect((await engineFor(w).verifyAll()).ok).toBe(true);

    chmodSync(join(secretsDir, "github_token"), 0o644);
    expect((await engineFor(w).verifyAll()).results[0]!.failures.join(" ")).toMatch(
      /readable by others/,
    );
    chmodSync(join(secretsDir, "github_token"), 0o600);

    const saved = w.crontab;
    w.crontab = "";
    expect((await engineFor(w).verifyAll()).results[0]!.failures.join(" ")).toMatch(
      /crontab refresh entry is gone/,
    );
    // Disabled by commenting it out: cron runs none of it.
    w.crontab = (saved ?? "").replace(/^/gm, "#");
    expect((await engineFor(w).verifyAll()).results[0]!.failures.join(" ")).toMatch(
      /crontab refresh entry is gone/,
    );
    w.crontab = saved;

    writeFileSync(join(root, "config.toml"), setTomlKey(configText(), "github", "auth", "app")!);
    expect((await engineFor(w).verifyAll()).results[0]!.failures.join(" ")).toMatch(/auth = "app"/);
  });

  it("a config delivery still owed keeps verify red", async () => {
    // Docker cannot be asked, so the restart onto the new config is owed.
    const w = world({ dockerCode: 1 });
    const r = await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    expect(r.ok).toBe(false);
    w.dockerCode = 0;
    const all = await engineFor(w).verifyAll();
    expect(all.ok).toBe(false);
    expect(all.results[0]!.failures.join(" ")).toMatch(/delivery is still owed/);
    expect(engineFor(w).list()[0]!.status).toBe("pending");
  });

  // MUTATION: drop `--login` from the words githubaccount.ts gives cronLine
  // — the refresh writes whatever account gh is signed in as into this
  // reviewer's token file.
  it("the refresh is pinned to the account onboarding signed in, and an unpinned entry is stale", async () => {
    const w = world();
    await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    const marked = (w.crontab ?? "").split("\n").filter((l) => l.includes(CRON_MARKER));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toContain(` --login dana-op --secrets-dir ${secretsDir} `);
    expect((await engineFor(w).verifyAll()).ok).toBe(true);
    // An entry from before the pin refreshes any account gh is on.
    w.crontab = (w.crontab ?? "").replace(" --login dana-op ", " ");
    expect((await engineFor(w).verifyAll()).results[0]!.failures.join(" ")).toMatch(
      /crontab refresh entry .*dana-op.*run this step again/,
    );
  });

  it("another install's crontab entry is not this one's", async () => {
    const w = world();
    await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    w.crontab = (w.crontab ?? "").replace(
      ` --secrets-dir ${secretsDir} `,
      " --secrets-dir /elsewhere/secrets ",
    );
    expect((await engineFor(w).verifyAll()).results[0]!.failures.join(" ")).toMatch(
      /crontab refresh entry is gone/,
    );
  });

  it("probes the repo config.toml names now, not the one onboarding recorded", async () => {
    const w = world();
    await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    writeFileSync(
      join(root, "config.toml"),
      setTomlKey(configText(), "github", "repo", "acme/other")!,
    );
    const all = await engineFor(w).verifyAll();
    expect(all.ok).toBe(false);
    expect(all.results[0]!.failures.join(" ")).toMatch(/acme\/other/);
  });

  // MUTATION: drop `push` from the words githubaccount.ts gives cronLine —
  // the refresh renews this machine's copy only, and the server's 8-hour
  // token lapses: this fails.
  it("on the server route the refresh also ships the token there, and an entry that does not is stale", async () => {
    const w = world();
    await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    const local = (w.crontab ?? "").split("\n").filter((l) => l.includes(CRON_MARKER));
    expect(local).toHaveLength(1);
    expect(local[0]).not.toContain("--push");
    recordChoices({ [CHOICE_KEYS.topology]: "vm", [CHOICE_KEYS.sshAlias]: "review-box" });
    // An entry from before the push renews this machine's copy only.
    expect((await engineFor(w).verifyAll()).results[0]!.failures.join(" ")).toMatch(
      /crontab refresh entry .*review-box.*run this step again/,
    );
    await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    const marked = (w.crontab ?? "").split("\n").filter((l) => l.includes(CRON_MARKER));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toContain(` --login dana-op --push review-box --secrets-dir ${secretsDir} `);
    const green = await engineFor(w).verifyAll();
    expect(green.ok, green.results[0]!.failures.join("; ")).toBe(true);
  });

  it("on the server route, asks the daemon's container whether the token it reads signs in", async () => {
    const w = world();
    await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    recordChoices({ [CHOICE_KEYS.topology]: "vm", [CHOICE_KEYS.sshAlias]: "review-box" });
    // run on the server route, as the wizard runs it after the topology step
    await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    const green = await engineFor(w).verifyAll();
    expect(green.ok, green.results[0]!.failures.join("; ")).toBe(true);
    expect(w.calls.some((c) => c.startsWith("ssh ") && c.includes("github-token check"))).toBe(
      true,
    );
    // The copy the deploy shipped no longer signs in: this machine's file
    // still does, and the step is red all the same.
    w.serverCheck = JSON.stringify({
      ok: false,
      problem:
        "the token in /opt/quickreview/secrets/github_token does not sign in (GET /user answered HTTP 401)",
    });
    const red = await engineFor(w).verifyAll();
    expect(red.ok).toBe(false);
    // The fix names the refresh that ships it, as a command to run now.
    expect(red.results[0]!.failures.join(" ")).toMatch(
      /daemon reads .* does not work.*github-token sync .*--push review-box .*vm_deploy/,
    );
    // Another account's token there is red too.
    w.serverCheck = JSON.stringify({ ok: true, login: "someone-else", kind: "gho_", expiry: null });
    expect((await engineFor(w).verifyAll()).results[0]!.failures.join(" ")).toMatch(
      /signs in as someone-else, but onboarding recorded dana-op/,
    );
  });

  it("an expired token is red with the refresh command named", async () => {
    const w = world();
    await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    w.token = "gho_aDifferentTokenNowSignedIn0000000";
    const all = await engineFor(w).verifyAll();
    expect(all.ok).toBe(false);
    expect(all.results[0]!.failures.join(" ")).toMatch(/qcr github-token sync/);
  });

  it("an older checklist with App credentials on disk verifies as the App route", async () => {
    mkdirSync(secretsDir, { recursive: true });
    for (const f of ["app_id", "app.pem", "webhook_secret"])
      writeFileSync(join(secretsDir, f), "x");
    expect((await engineFor(world()).verifyAll()).ok).toBe(true);
    rmSync(join(secretsDir, "app.pem"));
    expect((await engineFor(world()).verifyAll()).ok).toBe(false);
  });
});

describe("the App route", () => {
  it("records the answer, says what comes next, and stays enabled", async () => {
    const w = world();
    const e = engineFor(w);
    const r = await e.runStep(GITHUB_ACCOUNT_STEP_ID, { github_auth: "app" });
    expect(r.ok).toBe(true);
    expect(r.checks[0]!.detail).toMatch(/github_app step creates it next/);
    expect(e.choices()[CHOICE_KEYS.githubAuth]).toBe("app");
    expect(e.list()[0]!.status).toBe("done");
    // Nothing of the own-account route ran.
    expect(w.calls.some((c) => c.includes("auth token") || c.startsWith("GET /user"))).toBe(false);
  });

  // MUTATION: write [github] auth = "app" in the App branch again — this fails.
  it("switching to the App leaves config.toml on your account until the App exists, and the token file alone", async () => {
    // The daemon runs on config.toml's auth line: moved now, a restart before
    // the App's credentials exist would leave it with none.
    const w = world();
    await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { repo: "acme/web" });
    const before = configText();
    const r = await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, { github_auth: "app" });
    expect(r.ok).toBe(true);
    expect(configText()).toBe(before);
    expect(readTomlKey(configText(), "github", "auth")).toBe("user");
    expect(r.checks.find((c) => c.name === "config")!.detail).toMatch(
      /stays "user".*app_slug_reconcile moves/s,
    );
    expect(readFileSync(tokenPath(), "utf8")).toBe(TOKEN);
  });

  it("an App route on record can be switched back to your own account by running the step again", async () => {
    const w = world();
    const e = engineFor(w);
    await e.runStep(GITHUB_ACCOUNT_STEP_ID, { github_auth: "app" });
    const r = await engineFor(w).runStep(GITHUB_ACCOUNT_STEP_ID, {
      github_auth: "user",
      repo: "acme/web",
    });
    expect(r.ok, r.failures.join("; ")).toBe(true);
    expect(r.checks[0]).toMatchObject({ name: "route" });
    expect(r.checks[0]!.detail).toMatch(/switched to your own account/);
    expect(engineFor(w).choices()[CHOICE_KEYS.githubAuth]).toBe("user");
    expect(readTomlKey(configText(), "github", "auth")).toBe("user");
  });

  it("a signed-out gh with no answer offers both routes", async () => {
    const r = await engineFor(world({ token: null })).runStep(GITHUB_ACCOUNT_STEP_ID);
    expect(r.ok).toBe(false);
    expect(r.failures.join(" ")).toMatch(/user: your own GitHub account \(RECOMMENDED/);
    expect(r.failures.join(" ")).toMatch(/gh auth login/);
  });
});
