// `qcr config check [--json] [--config-home <dir>]` — the VM updater runs it
// with the NEW image on the staged config home, before it stops anything.
// It loads the home through config.ts with all its refusals, prints EVERY
// error, and exits non-zero on any.
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkConfigHome, cmdConfig } from "../src/configcheck.js";
import { main } from "../src/cli.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// The shipped example is a config the parser accepts.
const GOOD = readFileSync(join(root, "config.example.toml"), "utf8");

const withProfile = (name: string): string =>
  GOOD.replace(/^profile = ""$/m, `profile = "${name}"`);

function home(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "qcr-cfgcheck-"));
  dirs.push(d);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(d, rel)), { recursive: true });
    writeFileSync(join(d, rel), body);
  }
  return d;
}

function check(h: string, json = false): { code: number; out: string[] } {
  const out: string[] = [];
  const code = cmdConfig(["check", ...(h ? ["--config-home", h] : [])], json, {
    defaultConfig: () => ({ home: h, file: join(h, "config.toml") }),
    out: (l) => out.push(l),
    root,
  });
  return { code, out };
}

describe("qcr config check", () => {
  it("exits 0 on a clean home and says so", () => {
    const h = home({ "config.toml": GOOD });
    const r = check(h);
    expect(r.code).toBe(0);
    expect(r.out.join("\n")).toContain("config ok");
    const j = check(h, true);
    expect(j.code).toBe(0);
    expect(JSON.parse(j.out[0]!)).toEqual({
      ok: true,
      config_home: h,
      config_file: join(h, "config.toml"),
      errors: [],
      memory_enabled: true,
      session_dir: "state/pi-sessions",
    });
  });

  // The VM's updater reads these from the new image's check of the staged
  // config: memory off means the sidecar idles and serves no /ready, and the
  // session dir is what it snapshots and the preflight resumes.
  // MUTATION: leave memory_enabled out of checkConfigHome's result — this fails.
  it("--json reports whether memory is on and where the sessions live, for a config that loaded", () => {
    const off = GOOD.replace(/^enabled = true$/m, "enabled = false").replace(
      'session_dir = "state/pi-sessions"',
      'session_dir = "state/sessions"',
    );
    const h = home({ "config.toml": off });
    const j = JSON.parse(check(h, true).out[0]!) as Record<string, unknown>;
    expect(j["memory_enabled"]).toBe(false);
    expect(j["session_dir"]).toBe("state/sessions");
    // a config that does not load reports neither
    const bad = JSON.parse(check(home({ "config.toml": "this is = not [valid" }), true).out[0]!);
    expect(bad).not.toHaveProperty("memory_enabled");
    expect(bad).not.toHaveProperty("session_dir");
  });

  it("reports a RETIRED key and exits non-zero (--json carries the error)", () => {
    const h = home({ "config.toml": GOOD.replace(/^\[slack\]$/m, "[slack]\ninbound = true") });
    const r = check(h, true);
    expect(r.code).toBe(1);
    const j = JSON.parse(r.out[0]!) as {
      ok: boolean;
      errors: { where: string; message: string }[];
    };
    expect(j.ok).toBe(false);
    expect(j.errors).toHaveLength(1);
    expect(j.errors[0]!.where).toContain("config.toml");
    expect(j.errors[0]!.message).toMatch(/inbound.*retired|retired.*inbound/);
    // the text form prints it too
    const t = check(h);
    expect(t.code).toBe(1);
    expect(t.out.join("\n")).toMatch(/inbound/);
    expect(t.out.join("\n")).toContain("config check failed: 1 error(s)");
  });

  it("reports a bad value", () => {
    const h = home({ "config.toml": GOOD.replace(/^preset = ".*"$/m, 'preset = "bogus"') });
    const r = check(h, true);
    expect(r.code).toBe(1);
    expect((JSON.parse(r.out[0]!) as { errors: unknown[] }).errors.length).toBeGreaterThan(0);
  });

  it("reports a missing config.toml", () => {
    const h = home({ "profiles/x/profile.toml": "# x\n" });
    const r = check(h, true);
    expect(r.code).toBe(1);
    expect(r.out[0]).toContain("no config.toml in the config home");
  });

  it("reports a named profile the home does not hold, once, and one it holds that is broken", () => {
    let h = home({ "config.toml": withProfile("house") });
    let r = check(h, true);
    expect(r.code).toBe(1);
    const missing = JSON.parse(r.out[0]!) as { errors: { message: string }[] };
    expect(missing.errors).toHaveLength(1);
    expect(missing.errors[0]!.message).toContain('profile "house" not found');
    // a profile found in the HOME (never the operator's own XDG home) parses
    h = home({
      "config.toml": withProfile("house"),
      "profiles/house/profile.toml": 'extends = "default"\n',
    });
    expect(check(h).code).toBe(0);
    // …and one whose profile.toml is broken is an error naming it
    h = home({
      "config.toml": withProfile("house"),
      "profiles/house/profile.toml": 'ecosystem = "cobol"\n',
    });
    r = check(h, true);
    expect(r.code).toBe(1);
    expect(r.out[0]).toContain("cobol");
    expect(r.out[0]).toContain("profile house");
  });

  // MUTATION: drop the "state machines" loader from checkConfigHome — the
  // malformed table passes the check (exit 0) and this fails.
  it("reports a profile whose [state_machines] table the daemon would refuse", () => {
    const h = home({
      "config.toml": withProfile("house"),
      "profiles/house/profile.toml": 'extends = "default"\n[state_machines]\nonly = "yes"\n',
    });
    const r = check(h, true);
    expect(r.code).toBe(1);
    expect(r.out[0]).toContain("profile house (state machines)");
  });

  it("is wired into qcr as `config check` (exit code, --json, --config-home)", async () => {
    const h = home({ "config.toml": GOOD.replace(/^\[slack\]$/m, "[slack]\ninbound = true") });
    const logs: string[] = [];
    const orig = console.log;
    console.log = (l: unknown) => void logs.push(String(l));
    const prev = process.exitCode;
    try {
      await main(["config", "check", "--json", "--config-home", h]);
      expect(process.exitCode).toBe(1);
      expect((JSON.parse(logs[0]!) as { ok: boolean }).ok).toBe(false);
      logs.length = 0;
      await main(["config", "check", "--json", "--config-home", home({ "config.toml": GOOD })]);
      expect(process.exitCode).toBe(0);
      expect((JSON.parse(logs[0]!) as { ok: boolean }).ok).toBe(true);
    } finally {
      console.log = orig;
      process.exitCode = prev;
    }
  });

  it("a usage error is exit 2", () => {
    expect(
      cmdConfig(["wat"], false, { defaultConfig: () => ({ home: "", file: "" }), out: () => {} }),
    ).toBe(2);
    expect(
      cmdConfig(["check", "--nope"], false, {
        defaultConfig: () => ({ home: "", file: "" }),
        out: () => {},
      }),
    ).toBe(2);
  });

  it("checkConfigHome is total over a missing directory", () => {
    const r = checkConfigHome({ home: join(tmpdir(), "qcr-no-such-home"), root });
    expect(r.ok).toBe(false);
  });

  // A config whose Slack token files are missing still parsed: the profile it
  // names is known, so the check reports both, as a fix of one would leave the
  // other for the next update to refuse.
  // MUTATION: put validateSlackConfig back inside the parse's try in
  // checkConfigHome — the profile error goes unreported and this fails.
  it("a Slack token-file error does not hide an error of the profile the config names", () => {
    const missing = join(home({}), "absent");
    const slackOn = withProfile("house")
      .replace(/^(\[slack\][\s\S]*?^)enabled = false/m, "$1enabled = true")
      .replace(/^channel = ""/m, 'channel = "C0CHANNEL"')
      .replace(/^bot_token_file = .*$/m, `bot_token_file = "${missing}/slack_bot_token"`)
      .replace(/^app_token_file = .*$/m, `app_token_file = "${missing}/slack_app_token"`)
      .replace(/^\[slack\.users\]$/m, '[slack.users]\nU0OWNER = "owner-login"')
      .replace(/^slack_id = ""/m, 'slack_id = "U0OWNER"');
    const r = checkConfigHome({ home: home({ "config.toml": slackOn }), root });
    expect(r.ok).toBe(false);
    expect(r.errors.map((e) => e.message)).toEqual([
      expect.stringMatching(/bot token file .* is missing or empty/),
      expect.stringContaining('profile "house" not found'),
    ]);
  });
});

// The check answers for one config home, and for the file the daemon would
// read when no home is named. Nothing in this process's own environment
// stands in for the home it checks.
describe("qcr config check — which config and which profiles", () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of ["QCR_CONFIG", "QCR_CONFIG_HOME", "QCR_INSTALL", "XDG_CONFIG_HOME"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  // MUTATION: build checkConfigHome's profile lookup over `...process.env`
  // again — the ambient home's profile passes the staged one and this fails.
  it("an explicit config home never passes on a profile only the ambient install holds", () => {
    process.env["QCR_CONFIG_HOME"] = home({
      "profiles/house/profile.toml": 'extends = "default"\n',
    });
    const staged = home({ "config.toml": withProfile("house") });
    const r = checkConfigHome({ home: staged, root });
    expect(r.ok).toBe(false);
    expect(r.errors.map((e) => e.message)).toEqual([
      expect.stringContaining('profile "house" not found'),
    ]);
  });

  // `$QCR_CONFIG` names the daemon's file outright (packages/pi-plugin/src/homes.ts
  // locateConfig): the default check reads that file, and the profiles beside
  // it, as the daemon does — never the config home's own config.toml.
  // MUTATION: check `<locateConfig().home>/config.toml` by default in cli.ts
  // (the old `defaultHome`) — the good file there passes and this fails.
  it("with no --config-home, checks the file $QCR_CONFIG names", async () => {
    const installHome = home({ "config.toml": GOOD });
    const elsewhere = home({
      "config.toml": GOOD,
      "live.toml": GOOD.replace(/^preset = ".*"$/m, 'preset = "bogus"'),
      "profiles/house/profile.toml": 'extends = "default"\n',
    });
    process.env["QCR_CONFIG_HOME"] = installHome;
    process.env["QCR_CONFIG"] = join(elsewhere, "live.toml");
    const logs: string[] = [];
    const orig = console.log;
    console.log = (l: unknown) => void logs.push(String(l));
    const prev = process.exitCode;
    try {
      await main(["config", "check", "--json"]);
      expect(process.exitCode).toBe(1);
      const res = JSON.parse(logs[0]!) as { config_file: string; errors: { where: string }[] };
      expect(res.config_file).toBe(join(elsewhere, "live.toml"));
      expect(res.errors.map((e) => e.where)).toEqual([join(elsewhere, "live.toml")]);
      // a profile beside that file is found, as the daemon finds it
      writeFileSync(join(elsewhere, "live.toml"), withProfile("house"));
      logs.length = 0;
      await main(["config", "check", "--json"]);
      expect(process.exitCode, logs.join("\n")).toBe(0);
    } finally {
      console.log = orig;
      process.exitCode = prev;
    }
  });
});

// The boot does not stop at each profile loader: it applies the resolved
// family overlays (applyProfileOverlays), which refuse two one-family
// reviews at once. The check runs that same combination, profile or none.
// MUTATION: delete the family-overlay check in checkConfigHome — both cases fail.
describe("qcr config check — the family overlays the boot applies", () => {
  const securityOnly = (body: string): string =>
    body.replace(/^(\[security\][\s\S]*?^)only = false/m, "$1only = true");
  const bothOnly = (body: string): string =>
    securityOnly(body).replace(/^(\[state_machines\][\s\S]*?^)only = false/m, "$1only = true");

  it("refuses [security] only and [state_machines] only both true in config.toml, no profile", () => {
    const cfg = bothOnly(GOOD);
    expect(cfg).not.toBe(securityOnly(GOOD));
    const r = checkConfigHome({ home: home({ "config.toml": cfg }), root });
    expect(r.ok).toBe(false);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]!.where).toContain("config.toml");
    expect(r.errors[0]!.message).toMatch(
      /\[security\] only and \[state_machines\] only are both true/,
    );
  });

  it("refuses the pair when one comes from config.toml and the other from the profile chain", () => {
    const cfg = securityOnly(withProfile("house"));
    expect(cfg).not.toBe(withProfile("house"));
    const r = checkConfigHome({
      home: home({
        "config.toml": cfg,
        "profiles/house/profile.toml": 'extends = "default"\n[state_machines]\nonly = true\n',
      }),
      root,
    });
    expect(r.ok).toBe(false);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]!.where).toBe("profile house (family overlays)");
    expect(r.errors[0]!.message).toMatch(
      /\[security\] only and \[state_machines\] only are both true/,
    );
  });

  it("one family alone still checks clean", () => {
    expect(checkConfigHome({ home: home({ "config.toml": securityOnly(GOOD) }), root }).ok).toBe(
      true,
    );
  });
});
