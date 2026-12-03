import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { debugRoundAttachLines, takeoverAttachLines } from "../src/cli.js";
import { debugSession } from "../src/debuground.js";
import { takeoverSession } from "../src/takeover.js";

describe("attach hints take their tmux session names from the managers", () => {
  it("prints the names the managers create", () => {
    expect(debugRoundAttachLines(7, "box").join("\n")).toContain(
      `tmux attach -t ${debugSession(7)}`,
    );
    expect(takeoverAttachLines(7, "box").join("\n")).toContain(
      `tmux attach -t ${takeoverSession(7)}`,
    );
  });

  // MUTATION: put the literal `debug-pr-${pr}` back into src/cli.ts — this fails.
  it("does not respell the session-name shapes in src/cli.ts", () => {
    const src = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/debug-pr-\$\{/);
    expect(src).not.toMatch(/takeover-pr-\$\{/);
  });
});
