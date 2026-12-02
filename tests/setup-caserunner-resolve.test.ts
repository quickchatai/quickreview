// The pi case runner's promise is an outcome, never a rejection — including
// when the pi CLI cannot be resolved (piCliPath throws when pi is not
// installed or declares no `bin`).
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/picli.js", async (orig) => ({
  ...(await orig<typeof import("../src/picli.js")>()),
  piCliPath: () => {
    throw new Error("pi is not installed");
  },
}));

const { COMPANION_AGENTS_DIR } = await import("../extensions/setup.js");
const { piCaseRunner } = await import("../src/setup/caserunner.js");

describe("piCaseRunner when the pi CLI cannot be resolved", () => {
  // MUTATION: drop the try/catch around `piInvocation()` in piCaseRunner
  // (src/setup/caserunner.ts) — run() rejects with "pi is not installed", and
  // this fails.
  it("answers a failed outcome naming the cause, never a rejection", async () => {
    const outcome = await piCaseRunner({
      agentsDir: COMPANION_AGENTS_DIR,
      cwd: process.cwd(),
      spawn: () => {
        throw new Error("must not spawn");
      },
    }).run(
      { id: "c", unit: "u", agent: "pass-survey", files: [], prompt: "p" },
      new AbortController().signal,
    );
    expect(outcome).toMatchObject({ ok: false, cost_usd: 0 });
    expect(outcome.ok === false && outcome.reason).toMatch(
      /pi CLI could not be resolved.*not installed/,
    );
  });
});
