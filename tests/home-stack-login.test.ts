// The home's two stack switches (src/home/adapters.ts realHomeAdapters):
// auto-review and memory each walk switch-on's steps over the same stack, and
// the login-share step is not walked again once it is done. So the switch
// that walks it first must share the home's login: the memory switch as much
// as auto-review's. The ports are built by the real assembly; only their
// options are read here (a pass-through spy), and the login-share step they
// carry is run on a scratch stack. No docker, no network.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { SetupChecklist } from "@quickchatai/pi-quickreview/src/setupchecklist.js";
import { realHomeAdapters } from "../src/home/adapters.js";
import { composeAutoReview } from "../src/home/autoreview.js";
import { composeMemory } from "../src/home/memory.js";
import { switchOnRegistry, type SwitchOnStepOptions } from "../src/home/switchon.js";
import type { ReviewsPort } from "../src/home/ports.js";
import type { OnboardAdapters } from "../src/onboard/engine.js";
import { LOGIN_SHARE_STEP_ID, PI_LOGIN_DIR_ENV } from "../src/onboard/steps/loginshare.js";

vi.mock("../src/home/memory.js", async (importOriginal) => {
  const m = await importOriginal<typeof import("../src/home/memory.js")>();
  return { ...m, composeMemory: vi.fn(m.composeMemory) };
});
vi.mock("../src/home/autoreview.js", async (importOriginal) => {
  const m = await importOriginal<typeof import("../src/home/autoreview.js")>();
  return { ...m, composeAutoReview: vi.fn(m.composeAutoReview) };
});

const tmp = mkdtempSync(join(tmpdir(), "home-stack-login-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** The login-share step of the registry a switch is built over, run on a
 * scratch stack that was never brought up: the .env it leaves. */
async function sharedBy(options: SwitchOnStepOptions): Promise<string> {
  const root = mkdtempSync(join(tmp, "stack-"));
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "config.toml"), "dry_run = true\n");
  writeFileSync(join(root, "docker-compose.yml"), `# mounts \${${PI_LOGIN_DIR_ENV}}\n`);
  const adapters: OnboardAdapters = {
    fetch: (() => Promise.reject(new Error("no network"))) as unknown as typeof fetch,
    runner: { run: async () => ({ code: 1, stdout: "", stderr: "no docker in this test" }) },
    clock: () => new Date("2026-10-26T12:00:00Z"),
    host: { nodeVersion: "v26.1.0", uid: 1000 },
    paths: { stateDir: join(root, "state"), configPath: join(root, "config.toml") },
  };
  const checklist = new SetupChecklist(switchOnRegistry(options), adapters, { file: null });
  const r = await checklist.runStep(LOGIN_SHARE_STEP_ID);
  expect(r.ok, r.failures.join("; ")).toBe(true);
  try {
    return readFileSync(join(root, ".env"), "utf8");
  } catch {
    return "";
  }
}

describe("the home's stack switches and the login", () => {
  // MUTATION: drop `loginDir: o.agentDir` from the stack options in
  // realHomeAdapters (src/home/adapters.ts) and hand it to auto-review alone
  // — memory switched on first records the login share done with nothing
  // shared, and this fails.
  it("memory switched on first shares the home's login, as auto-review does", async () => {
    const agentDir = join(tmp, "pi-agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "auth.json"), "{}\n", { mode: 0o600 });
    realHomeAdapters({
      agentDir,
      configPath: () => join(tmp, "config.toml"),
      reviews: {} as ReviewsPort,
      root: join(tmp, "app"),
    });
    const memory = vi.mocked(composeMemory).mock.calls.at(-1)?.[0];
    const autoReview = vi.mocked(composeAutoReview).mock.calls.at(-1)?.[0];
    expect(memory?.loginDir).toBe(agentDir);
    expect(autoReview?.loginDir).toBe(agentDir);
    expect(await sharedBy(memory!)).toContain(`${PI_LOGIN_DIR_ENV}=${agentDir}\n`);
  });
});
