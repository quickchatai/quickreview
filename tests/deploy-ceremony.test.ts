// The deploy ceremony's recovery journal belongs to ONE daemon. Two TUIs on
// one checkout can poll two daemons (two installs, two VMs, or a [tui]
// target changed between runs); each keeps its own journal, and neither may
// read, act on or delete the other's — a journal that disappears is a
// daemon left drained with no continuation.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TUI_DEFAULTS } from "../src/config.js";
import {
  ceremonyJournalPath,
  deployTargetId,
  FileDeployCeremonyStore,
  LEGACY_CEREMONY_FILE,
  type DeployCeremonyRecord,
} from "../src/tui/deploy-ceremony.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const stateDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "qcr-ceremony-"));
  dirs.push(d);
  return d;
};

const record = (phase: DeployCeremonyRecord["phase"]): DeployCeremonyRecord => ({
  version: 1,
  phase,
  target_version: "1.7.1",
  drain_observed: true,
  updated_at: "2026-12-01T10:00:00.000Z",
});

const VM_A = deployTargetId({ ...TUI_DEFAULTS, target: "ssh", ssh_host: "vm-a" });
const VM_B = deployTargetId({ ...TUI_DEFAULTS, target: "ssh", ssh_host: "vm-b" });

describe("the deploy ceremony journal is the target daemon's own", () => {
  // MUTATION: key the journal path on nothing but the state dir — this fails.
  it("a TUI polling another daemon neither reads, clears nor overwrites it", () => {
    const dir = stateDir();
    const a = new FileDeployCeremonyStore(dir, VM_A);
    const b = new FileDeployCeremonyStore(dir, VM_B);
    a.write(record("waiting-rounds"));
    expect(b.read()).toBeUndefined();
    b.clear();
    expect(a.read()?.phase).toBe("waiting-rounds");
    b.write(record("syncing"));
    expect(a.read()?.phase).toBe("waiting-rounds");
    expect(b.read()?.phase).toBe("syncing");
    a.clear();
    expect(a.read()).toBeUndefined();
    expect(b.read()?.phase).toBe("syncing");
  });

  it("names the daemon by its route and container", () => {
    const local = deployTargetId({ ...TUI_DEFAULTS, target: "local", ssh_host: "vm-a" });
    expect(new Set([VM_A, VM_B, local]).size).toBe(3);
    expect(
      deployTargetId({ ...TUI_DEFAULTS, target: "ssh", ssh_host: "vm-a", container: "x" }),
    ).not.toBe(VM_A);
    // The local route never reads ssh_host: the same container is the same daemon.
    expect(deployTargetId({ ...TUI_DEFAULTS, target: "local", ssh_host: "vm-b" })).toBe(local);
  });

  it("a journal that names another daemon is never acted on, even at this daemon's path", () => {
    const dir = stateDir();
    writeFileSync(
      ceremonyJournalPath(dir, VM_A),
      JSON.stringify({ ...record("engaging-drain"), target: VM_B }),
    );
    expect(new FileDeployCeremonyStore(dir, VM_A).read()).toBeUndefined();
  });

  it("the journal an older TUI wrote (one per checkout) is taken over by the first daemon that has none", () => {
    // A hot reload onto this build mid-ceremony must not lose the drain it owns.
    const dir = stateDir();
    writeFileSync(join(dir, LEGACY_CEREMONY_FILE), JSON.stringify(record("waiting-rounds")));
    const a = new FileDeployCeremonyStore(dir, VM_A);
    expect(a.read()?.phase).toBe("waiting-rounds");
    expect(existsSync(join(dir, LEGACY_CEREMONY_FILE))).toBe(false);
    const own = JSON.parse(readFileSync(ceremonyJournalPath(dir, VM_A), "utf8")) as {
      target?: string;
    };
    expect(own.target).toBe(VM_A);
    // Taken over once: another daemon's TUI finds nothing of its own.
    expect(new FileDeployCeremonyStore(dir, VM_B).read()).toBeUndefined();
    expect(a.read()?.phase).toBe("waiting-rounds");
  });

  it("an older journal is left alone while this daemon has one of its own", () => {
    const dir = stateDir();
    const a = new FileDeployCeremonyStore(dir, VM_A);
    a.write(record("syncing"));
    writeFileSync(join(dir, LEGACY_CEREMONY_FILE), JSON.stringify(record("waiting-rounds")));
    expect(a.read()?.phase).toBe("syncing");
    expect(readdirSync(dir)).toContain(LEGACY_CEREMONY_FILE);
  });

  it("runTui keys the journal on the daemon it polls", () => {
    const src = readFileSync(new URL("../src/tui/index.ts", import.meta.url), "utf8");
    // The journal sits in the TUI's own state dir (tuiStatePaths), keyed on the
    // daemon this TUI polls.
    expect(src).toMatch(/const tuiState = tuiStatePaths\(/);
    expect(src).toMatch(/new FileDeployCeremonyStore\(tuiState\.stateDir, deployTargetId\(cfg\)\)/);
  });
});
