// One source for each policy the login refresher shares: the login volume's
// file mode, the default refresh margin, pi's refresh window, and the shape a
// refresh must return.
// MUTATION: put 0o660 back as a literal in lock.ts, or 90 in main.ts, or give
// RefreshFn the old `Omit<OAuthEntry, "type">` return — each fails here.
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PI_REFRESH_MARGIN_MS } from "@quickchatai/pi-quickreview/src/engine/auth.js";
import { parseLoginRefresh, LOGIN_REFRESH_DEFAULTS } from "../src/config.js";
import { LOGIN_FILE_MODE as ATOMIC_MODE } from "../src/loginrefresh/atomic.js";
import { LOGIN_FILE_MODE, acquireLoginLock } from "../src/loginrefresh/lock.js";
import { LOGIN_STATUS_FILE } from "../src/loginrefresh/owner.js";
import {
  PI_REFRESH_WINDOW_MS,
  STATUS_FILE,
  type RefreshFn,
} from "../src/loginrefresh/refresher.js";
import { DEFAULT_LOGIN_MARGIN_MIN } from "../src/loginrefresh/types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("login refresher single-source policy", () => {
  it("the lock file takes the login volume's mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-lock-"));
    dirs.push(dir);
    const path = join(dir, "loginrefresh.lock");
    const lock = await acquireLoginLock(path);
    try {
      expect(statSync(path).mode & 0o777).toBe(LOGIN_FILE_MODE);
    } finally {
      await lock.release();
    }
  });

  it("the lock and the atomic writer name one mode", () => {
    expect(LOGIN_FILE_MODE).toBe(ATOMIC_MODE);
  });

  it("the default margin is one number for config and the standalone refresher", () => {
    expect(LOGIN_REFRESH_DEFAULTS.margin_min).toBe(DEFAULT_LOGIN_MARGIN_MIN);
    expect(parseLoginRefresh).toBeTypeOf("function");
    const main = readFileSync(new URL("../src/loginrefresh/main.ts", import.meta.url), "utf8");
    expect(main).toContain("DEFAULT_LOGIN_MARGIN_MIN");
    expect(main).not.toMatch(/\b90\b/);
  });

  it("the refresh window is the borrower admission's window", () => {
    expect(PI_REFRESH_WINDOW_MS).toBe(PI_REFRESH_MARGIN_MS);
  });

  it("a RefreshFn must return the credential's required fields", () => {
    // @ts-expect-error a refresh result without `access` is not a credential
    const bad: RefreshFn = async () => ({ refresh: "r", expires: 1 });
    const ok: RefreshFn = async () => ({ access: "a", refresh: "r", expires: 1 });
    expect([bad, ok]).toHaveLength(2);
  });
  it("the supervisor names the status file through the shared constant, not a literal", () => {
    // MUTATION: put "loginrefresh.status.json" back as a literal in supervisor.ts - this fails.
    expect(LOGIN_STATUS_FILE).toBe(STATUS_FILE);
    const sup = readFileSync(new URL("../src/loginrefresh/supervisor.ts", import.meta.url), "utf8");
    expect(sup).toContain("LOGIN_STATUS_FILE");
    expect(sup.replace(/^\s*\/\/.*$/gm, "")).not.toContain("loginrefresh.status.json");
  });
});
