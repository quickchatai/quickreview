// extensions/setup.ts — the survey's case runner is handed the model the
// companion's own session is on, as the scan's and the replay's are. The
// runner module is wrapped so each runner the belt builds is seen with the
// options it was given; nothing spawns, and the homes are temp dirs.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { COMPANION_AGENTS_DIR, createSetup } from "../extensions/setup.js";

type RunnerOpts = { agentsDir: string; route?: () => { spec: string } | undefined };

const built = vi.hoisted(() => [] as RunnerOpts[]);

vi.mock("../src/setup/caserunner.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/setup/caserunner.js")>();
  return {
    ...real,
    piCaseRunner: (opts: Parameters<typeof real.piCaseRunner>[0]) => {
      built.push(opts);
      return real.piCaseRunner(opts);
    },
  };
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qcr-survey-route-"));
  built.length = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the survey's case runner", () => {
  // MUTATION: drop `route` from the piCaseRunner call in buildEngine — this fails.
  it("is handed the model the companion's session selected, and nothing before one is said", async () => {
    const handlers = new Map<string, (event: unknown, ctx?: unknown) => void>();
    const pi = {
      on: (name: string, f: (event: unknown, ctx?: unknown) => void) => handlers.set(name, f),
      registerTool: () => {},
    } as unknown as ExtensionAPI;
    await createSetup({
      env: {
        QCR_REVIEWED_REPO: join(dir, "repo"),
        QCR_STATE_HOME: join(dir, "state"),
        QCR_CONFIG_HOME: join(dir, "config"),
      } as NodeJS.ProcessEnv,
      cwd: dir,
    })(pi);
    const survey = built.find((o) => o.agentsDir === COMPANION_AGENTS_DIR);
    expect(survey, "the survey's runner").toBeDefined();
    expect(survey!.route?.()).toBeUndefined();
    handlers.get("model_select")!({ model: { provider: "north", id: "large-3" } });
    expect(survey!.route?.()).toEqual({ spec: "north/large-3", provider: "north" });
    handlers.get("model_select")!({ model: { provider: "south", id: "pro-5" } });
    expect(survey!.route?.()).toEqual({ spec: "south/pro-5", provider: "south" });
  });
});
