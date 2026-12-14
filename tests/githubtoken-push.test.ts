// The server's half of the token push (src/githubtoken.ts `pushScript`): the
// shell the refresh runs as root on the server, over ssh, with the token on
// its stdin. It is run here for real with `sh`, against a scratch run spec
// and a scratch sandbox root, as this user (no sudo): what it replaces, what
// it refuses, and that it never prints the token.
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GITHUB_TOKEN_FILE, RUNSPEC_PATH, pushScript } from "../src/githubtoken.js";

const TOKEN = "ghu_freshTokenFromTheBroker0123456789";
const OLD = "ghu_lapsedTokenTheDeployShipped000000";

let root: string;
let conf: string;
let secrets: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "qcr-push-"));
  secrets = join(root, "secrets");
  mkdirSync(secrets, { mode: 0o700 });
  conf = join(root, "update.conf");
  writeFileSync(conf, `RUNSPEC_VERSION=3\nSANDBOX_ROOT=${root}\nCONTAINER_UID=1001\n`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const deployed = (): string => join(secrets, GITHUB_TOKEN_FILE);
function ship(input: string, runspec = conf) {
  const r = spawnSync("sh", ["-c", pushScript(runspec)], { input, encoding: "utf8" });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

describe("the server's half of the token push", () => {
  it("reads the run spec provision installs", () => {
    expect(RUNSPEC_PATH).toBe("/etc/qcr/update.conf");
    expect(pushScript()).toContain(RUNSPEC_PATH);
  });

  // MUTATION: drop the `chmod --reference` in pushScript — the new file is
  // left at the umask's mode instead of the deploy's: this fails.
  it("replaces the deployed file with stdin's token, keeping its mode, and leaves nothing beside it", () => {
    writeFileSync(deployed(), OLD, { mode: 0o400 });
    const r = ship(TOKEN);
    expect(r).toMatchObject({ code: 0, out: "replaced" });
    expect(readFileSync(deployed(), "utf8")).toBe(TOKEN);
    expect(statSync(deployed()).mode & 0o777).toBe(0o400);
    expect(readdirSync(secrets)).toEqual([GITHUB_TOKEN_FILE]);
    // The same token again changes nothing.
    expect(ship(TOKEN)).toMatchObject({ code: 0, out: "unchanged" });
    expect(readdirSync(secrets)).toEqual([GITHUB_TOKEN_FILE]);
  });

  // MUTATION: drop the "is not there" refusal in pushScript — the push dies
  // on chown's error, never saying that provision ships the first copy:
  // this fails.
  it("refuses a server the deploy never shipped a token file to, and writes nothing", () => {
    const r = ship(TOKEN);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/provision/);
    expect(readdirSync(secrets)).toEqual([]);
  });

  // MUTATION: drop the line count check in pushScript — "token\njunk" passes
  // the per-line grep and is written: this fails.
  it("refuses stdin that is not exactly one token, and leaves the file as it was", () => {
    writeFileSync(deployed(), OLD, { mode: 0o400 });
    for (const bad of [
      "",
      "short",
      `${TOKEN}\n`,
      `${TOKEN}\njunk`,
      `${TOKEN} x`,
      "x".repeat(400),
    ]) {
      const r = ship(bad);
      expect(r.code, JSON.stringify(bad)).not.toBe(0);
      expect(r.err).toMatch(/not one token/);
      expect(readFileSync(deployed(), "utf8")).toBe(OLD);
      expect(readdirSync(secrets)).toEqual([GITHUB_TOKEN_FILE]);
    }
  });

  it("refuses a run spec with no usable SANDBOX_ROOT", () => {
    writeFileSync(deployed(), OLD, { mode: 0o400 });
    for (const text of [
      "RUNSPEC_VERSION=3\n",
      "SANDBOX_ROOT=relative/path\n",
      `SANDBOX_ROOT=${root} x\n`,
    ]) {
      writeFileSync(conf, text);
      const r = ship(TOKEN);
      expect(r.code, text).not.toBe(0);
      expect(r.err).toMatch(/SANDBOX_ROOT/);
    }
    expect(ship(TOKEN, join(root, "absent.conf")).code).not.toBe(0);
    expect(readFileSync(deployed(), "utf8")).toBe(OLD);
  });

  it("never prints the token, whatever it answers", () => {
    writeFileSync(deployed(), OLD, { mode: 0o400 });
    const outputs = [ship(TOKEN), ship(TOKEN), ship(`${TOKEN}\njunk`)];
    rmSync(deployed());
    outputs.push(ship(TOKEN));
    for (const o of outputs) expect(`${o.out}\n${o.err}`).not.toContain(TOKEN);
  });
});
