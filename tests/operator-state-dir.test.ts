// Where the operator verbs keep the state database. An app installed by a
// package manager keeps it in the state home, never inside the package (a
// root-owned global prefix refuses the write; an update replaces the package
// directory); a checkout and the release image keep `<root>/state`, where
// their daemon writes it. A filesystem refusal is read into one line naming
// the path (the bin's use of it: tests/qcrbin-fs-denied.test.ts).
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cmdInstall } from "../src/cli.js";
import { fsDeniedLine } from "../src/fsdenied.js";
import {
  DaemonStateRefusal,
  operatorReportsDir,
  operatorStateDir,
  placeDaemonState,
  stateHome,
} from "../src/homes.js";

const tmp = mkdtempSync(join(tmpdir(), "qcr-opstate-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const env = { HOME: join(tmp, "home"), XDG_STATE_HOME: join(tmp, "xdg-state") };

// The operator verbs' reports (`qcr compare`, `qcr regression`): beside the
// code in a checkout; under the operator state dir wherever the app root is
// read-only at run time (the release image) or must not be written (an
// installed package).
describe("operatorReportsDir", () => {
  // MUTATION: return join(root, "reports") for every kind — the image and the install fail.
  it("is a checkout's reports/, else reports/ under the operator state dir", () => {
    const checkout = join(tmp, "checkout");
    expect(operatorReportsDir(checkout, join(checkout, "state"), env)).toBe(
      join(checkout, "reports"),
    );
    expect(operatorReportsDir("/opt/qcr", operatorStateDir("/opt/qcr", env), env)).toBe(
      join("/opt/qcr", "state", "reports"),
    );
    const global = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
    expect(operatorReportsDir(global, operatorStateDir(global, env), env)).toBe(
      join(stateHome(env), "reports"),
    );
  });
});

describe("operatorStateDir", () => {
  // MUTATION: return `join(root, "state")` for every kind — the global and
  // local installs below fail.
  it("is the state home for a global or local package-manager install", () => {
    const global = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
    const local = join(tmp, "proj", "node_modules", "@quickchatai", "quickreview");
    expect(operatorStateDir(global, env)).toBe(stateHome(env));
    expect(operatorStateDir(local, env)).toBe(stateHome(env));
    expect(stateHome(env).startsWith(join(tmp, "xdg-state"))).toBe(true);
  });

  it("follows QCR_STATE_HOME, as `qcr install where` does", () => {
    const global = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
    const set = { ...env, QCR_STATE_HOME: join(tmp, "elsewhere") };
    expect(operatorStateDir(global, set)).toBe(join(tmp, "elsewhere"));
  });

  // MUTATION: return `stateHome(env)` for every kind — the checkout and the
  // image below fail.
  it("is `<root>/state` for a checkout and for the image", () => {
    const checkout = join(tmp, "checkout");
    expect(operatorStateDir(checkout, env)).toBe(join(checkout, "state"));
    expect(operatorStateDir("/opt/qcr", env)).toBe(join("/opt/qcr", "state"));
    // the image's entrypoint marker wins over a node_modules path
    const nm = join(tmp, "x", "node_modules", "@quickchatai", "quickreview");
    expect(operatorStateDir(nm, { ...env, QCR_IMAGE_TOOL_UID: "1001" })).toBe(join(nm, "state"));
  });

  it("`qcr install where` names the state database the operator verbs open", () => {
    const global = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
    const out: string[] = [];
    expect(cmdInstall(["where"], { root: global, env, log: (l) => out.push(l) })).toBe(0);
    expect(out.join("\n")).toContain(`state db    ${join(stateHome(env), "state.db")}`);
    out.length = 0;
    const checkout = join(tmp, "checkout");
    cmdInstall(["where"], { root: checkout, env, log: (l) => out.push(l) });
    expect(out.join("\n")).toContain(`state db    ${join(checkout, "state", "state.db")}`);
  });

  // MUTATION: put `return join(sandboxRoot(), "state");` back in cli.ts's
  // stateDir — this fails.
  it("is the one place the CLI's state directory comes from", () => {
    const src = readFileSync(resolve(import.meta.dirname, "..", "src", "cli.ts"), "utf8");
    expect(src).toMatch(
      /function stateDir\(\): string \{\s*return operatorStateDir\(sandboxRoot\(\)\);/,
    );
    expect(src).not.toMatch(/join\(sandboxRoot\(\), "state"/);
  });
});

// The daemon's state lives where the operator verbs, the TUI and compare read
// it: `operatorStateDir`, the one rule. A checkout and the image keep
// `<root>/state`; a package-manager install keeps it in the state home, and
// `<root>/state` (where the sessions write `state/…` relative to their cwd,
// the app root, and the daemon's modules address it) is made a link to it.
describe("placeDaemonState", () => {
  /** A package-manager install's app root under a scratch prefix, made. */
  const installed = (name: string): string => {
    const root = join(tmp, name, "lib", "node_modules", "@quickchatai", "quickreview");
    mkdirSync(root, { recursive: true });
    return root;
  };
  const envOf = (name: string) => ({ ...env, QCR_STATE_HOME: join(tmp, name, "state-home") });

  // MUTATION: return join(root, "state") from placeDaemonState for every kind
  // — the daemon's state.db lands inside the package, not where the
  // operator verbs open it, and this fails.
  it("a package-manager install: the daemon's state is the operator state dir, reached from <root>/state too", () => {
    const root = installed("pm1");
    const e = envOf("pm1");
    const dir = placeDaemonState(root, e);
    expect(dir).toBe(operatorStateDir(root, e));
    expect(dir).toBe(join(tmp, "pm1", "state-home"));
    expect(lstatSync(join(root, "state")).isSymbolicLink()).toBe(true);
    // What the daemon writes under <root>/state is what the readers open.
    writeFileSync(join(root, "state", "status.json"), "{}");
    expect(readFileSync(join(dir, "status.json"), "utf8")).toBe("{}");
    // Booting again (the link already there) places it the same way.
    expect(placeDaemonState(root, e)).toBe(dir);
  });

  // MUTATION: link <root>/state for every kind in placeDaemonState — the
  // checkout's own state/ is replaced by a link, and this fails.
  it("a checkout and the image keep <root>/state, as it was", () => {
    const checkout = join(tmp, "co1");
    mkdirSync(checkout, { recursive: true });
    expect(placeDaemonState(checkout, env)).toBe(join(checkout, "state"));
    expect(existsSync(join(checkout, "state"))).toBe(false);
    const nm = installed("img1");
    expect(placeDaemonState(nm, { ...env, QCR_IMAGE_TOOL_UID: "1001" })).toBe(join(nm, "state"));
    expect(existsSync(join(nm, "state"))).toBe(false);
  });

  // MUTATION: replace a real <root>/state with the link in placeDaemonState —
  // state a daemon wrote inside the package is set aside unread, and this fails.
  it("refuses a <root>/state that holds state written inside the package, and moves nothing", () => {
    const root = installed("pm2");
    mkdirSync(join(root, "state"));
    writeFileSync(join(root, "state", "state.db"), "old");
    expect(() => placeDaemonState(root, envOf("pm2"))).toThrow(DaemonStateRefusal);
    expect(() => placeDaemonState(root, envOf("pm2"))).toThrow(/is a directory inside the package/);
    expect(readFileSync(join(root, "state", "state.db"), "utf8")).toBe("old");
  });

  it("refuses a <root>/state that links anywhere but the state home", () => {
    const root = installed("pm3");
    mkdirSync(join(tmp, "pm3", "elsewhere"), { recursive: true });
    symlinkSync(join(tmp, "pm3", "elsewhere"), join(root, "state"), "dir");
    expect(() => placeDaemonState(root, envOf("pm3"))).toThrow(/links to .*elsewhere/);
  });

  it.skipIf(process.getuid?.() === 0)(
    "refuses, in one line, a package dir the daemon may not write",
    () => {
      const root = installed("pm4");
      chmodSync(root, 0o500);
      try {
        let err: unknown;
        try {
          placeDaemonState(root, envOf("pm4"));
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(DaemonStateRefusal);
        expect((err as Error).message).toContain(join(root, "state"));
        expect((err as Error).message.split("\n")).toHaveLength(1);
      } finally {
        chmodSync(root, 0o700);
      }
    },
  );
});

describe("fsDeniedLine", () => {
  const refusal = (code: string, path?: string, syscall = "mkdir") =>
    Object.assign(new Error(`${code}: refused, ${syscall} '${path}'`), { code, path, syscall });

  it("is one line naming the path for EACCES, EPERM and EROFS", () => {
    const p = "/usr/lib/node_modules/@quickchatai/quickreview/state";
    for (const code of ["EACCES", "EPERM", "EROFS"]) {
      const line = fsDeniedLine("today", refusal(code, p));
      expect(line).not.toBeNull();
      expect(line).toContain(`qcr today: ${p}:`);
      expect(line).toContain(code);
      expect(line!.split("\n")).toHaveLength(1);
    }
    expect(fsDeniedLine("today", refusal("EROFS", p))).toContain("read-only file system");
  });

  it("is null for any other error, and for a refusal with no path", () => {
    expect(fsDeniedLine("today", refusal("ENOENT", "/x"))).toBeNull();
    expect(fsDeniedLine("today", refusal("EACCES"))).toBeNull();
    expect(fsDeniedLine("today", new Error("boom"))).toBeNull();
    expect(fsDeniedLine("today", "EACCES")).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)("reads the real error a read-only directory raises", () => {
    const ro = join(tmp, "ro");
    mkdirSync(ro);
    chmodSync(ro, 0o500);
    try {
      let err: unknown = null;
      try {
        mkdirSync(join(ro, "state"), { recursive: true });
      } catch (e) {
        err = e;
      }
      expect(fsDeniedLine("spend", err)).toContain(
        `qcr spend: ${join(ro, "state")}: permission denied`,
      );
    } finally {
      chmodSync(ro, 0o700);
    }
  });
});
