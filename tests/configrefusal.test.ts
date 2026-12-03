// A config refusal at an entry that bypasses the `qcr` bin's front door (the
// daemon's wire.js, the image's cli.js): one line on stderr and exit 1, never
// a stack; anything else propagates unchanged. tests/cli-bin.test.ts runs the
// two built entries on a bad config.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ConfigError } from "@quickchatai/pi-quickreview/src/configerror.js";
import { isConfigRefusal, runRefusingConfig } from "../src/configrefusal.js";
import { MissingConfigError } from "../src/missingconfig.js";
import { DaemonStateRefusal } from "../src/homes.js";
import { parseConfig, withProfileOverlays } from "../src/config.js";

const ROOT = resolve(import.meta.dirname, "..");

function io() {
  const said: string[] = [];
  const exits: number[] = [];
  return {
    said,
    exits,
    io: { say: (l: string) => void said.push(l), exit: (c: number) => void exits.push(c) },
  };
}

describe("runRefusingConfig", () => {
  // MUTATION: drop the ConfigError arm from isConfigRefusal — this fails.
  it("turns a config that does not load into `<prefix>: <message>` and exit 1", async () => {
    const t = io();
    await runRefusingConfig(
      "[quickreviewd]",
      () =>
        Promise.reject(
          new ConfigError("/c.toml", '/c.toml [models] validate_tier: unknown tier "ultra"'),
        ),
      t.io,
    );
    expect(t.said).toEqual([
      '[quickreviewd]: /c.toml [models] validate_tier: unknown tier "ultra"',
    ]);
    expect(t.exits).toEqual([1]);
  });

  it("and a missing live config the same way", async () => {
    const t = io();
    await runRefusingConfig(
      "qcr status",
      () => Promise.reject(new MissingConfigError("no config at /x")),
      t.io,
    );
    expect(t.said).toEqual(["qcr status: no config at /x"]);
    expect(t.exits).toEqual([1]);
  });

  // MUTATION: drop the DaemonStateRefusal arm from isConfigRefusal — the
  // daemon's entry dies with a stack on an install that cannot hold its
  // state, and this fails.
  it("and an install whose daemon state cannot be placed the same way", async () => {
    const t = io();
    await runRefusingConfig(
      "[quickreviewd]",
      () => Promise.reject(new DaemonStateRefusal("/pkg/state is a directory inside the package")),
      t.io,
    );
    expect(t.said).toEqual(["[quickreviewd]: /pkg/state is a directory inside the package"]);
    expect(t.exits).toEqual([1]);
  });

  it("lets any other error propagate, and says nothing", async () => {
    const t = io();
    await expect(
      runRefusingConfig("qcr", () => Promise.reject(new Error("something else")), t.io),
    ).rejects.toThrow("something else");
    expect(t.said).toEqual([]);
    expect(t.exits).toEqual([]);
  });

  it("is silent when main succeeds", async () => {
    const t = io();
    await runRefusingConfig("qcr", () => Promise.resolve(), t.io);
    expect(t.said).toEqual([]);
    expect(t.exits).toEqual([]);
    expect(isConfigRefusal(new Error("x"))).toBe(false);
  });
});

// The daemon's boot applies the profile's overlays to the config it loaded
// (wire.ts buildParts), and so does the regression replay (cli.ts). A refusal
// there — two one-family reviews at once — refuses that config: the entry
// prints it as one line, as `qcr config check` reports it, never a stack.
describe("withProfileOverlays", () => {
  const EXAMPLE = readFileSync(join(ROOT, "config.example.toml"), "utf8");
  const both = EXAMPLE.replace(/^(\[security\][\s\S]*?^)only = false/m, "$1only = true").replace(
    /^(\[state_machines\][\s\S]*?^)only = false/m,
    "$1only = true",
  );

  // MUTATION: return applyProfileOverlays(...) unwrapped in withProfileOverlays — this fails.
  it("turns a profile refusal of the loaded config into a config refusal naming the file", async () => {
    expect(both).not.toBe(EXAMPLE);
    const cfg = parseConfig(both);
    const t = io();
    await runRefusingConfig(
      "[quickreviewd]",
      async () => void withProfileOverlays(ROOT, cfg, { file: "/c.toml", lookup: {} }),
      t.io,
    );
    expect(t.said).toEqual([
      '[quickreviewd]: /c.toml: [review] profile "": [security] only and [state_machines] only are both true — a review can keep one family alone, never two; set one of them false',
    ]);
    expect(t.exits).toEqual([1]);
  });

  it("returns the overlaid config when the profile has nothing to refuse", () => {
    const cfg = parseConfig(EXAMPLE);
    expect(withProfileOverlays(ROOT, cfg, { file: "/c.toml", lookup: {} }).review).toEqual(
      cfg.review,
    );
  });
});
