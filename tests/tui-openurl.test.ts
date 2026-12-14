import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { TUI_DEFAULTS } from "../src/config.js";
import { App } from "../src/tui/app.js";
import { browserOpenerFor, openUrlDetached } from "../src/tui/openurl.js";

describe("openUrlDetached", () => {
  it("reports a launcher that cannot be spawned instead of crashing the TUI", async () => {
    // An unhandled ChildProcess 'error' (ENOENT: no xdg-open) becomes an
    // uncaughtException, and the TUI's handler exits — `g` on a PR, or a
    // URL from the memory/feedback tabs, would take the whole board down.
    const reported = await new Promise<string>((resolve) => {
      openUrlDetached("https://example.invalid/", resolve, "qcr-no-such-launcher-xyz");
    });
    expect(reported).toContain("qcr-no-such-launcher-xyz");
    expect(reported).toContain("ENOENT");
  });

  it("reports a launcher that starts and exits non-zero (no handler for the URL)", async () => {
    const reported = await new Promise<string>((resolve) => {
      openUrlDetached("https://example.invalid/", resolve, "false");
    });
    expect(reported).toContain("exited with code 1");
  });
});

// The wrapper's `qcr tui` runs in the release image: a launcher spawned there
// opens nothing on the operator's desktop, so the TUI must not claim it did.
// MUTATION: make browserOpenerFor launch whatever the install kind — the
// image cases go red (the launcher is called, and "opened" stands).
describe("browserOpenerFor — where the TUI runs decides", () => {
  const URL = "https://github.com/acme/app/pull/2";

  it("in the release image it launches nothing, and says the URL and why", () => {
    const launched: string[] = [];
    const said: string[] = [];
    const open = browserOpenerFor(
      "/opt/qcr",
      {},
      (l) => said.push(l),
      (u) => launched.push(u),
    );
    expect(open(URL)).toBe(false);
    expect(launched).toEqual([]);
    expect(said).toEqual([
      `open ${URL} in your browser — this TUI runs in a container, which cannot reach it`,
    ]);
    // The image's own env says so too, wherever the package sits.
    expect(browserOpenerFor("/srv/app", { QCR_IMAGE_TOOL_UID: "65534" }, () => {})(URL)).toBe(
      false,
    );
  });

  it("on the operator's own machine it hands the URL to the launcher", () => {
    const launched: string[] = [];
    const open = browserOpenerFor(
      "/home/o/review-sandbox",
      {},
      () => {},
      (u) => launched.push(u),
    );
    expect(open(URL)).toBe(true);
    expect(launched).toEqual([URL]);
  });

  it("a URL the opener did not open is never announced as opened", async () => {
    const out = new EventEmitter() as unknown as NodeJS.WriteStream;
    Object.assign(out, { columns: 120, rows: 30, write: () => true });
    const input = new EventEmitter() as unknown as NodeJS.ReadStream;
    Object.assign(input, { isTTY: false, resume: () => input, pause: () => input });
    const app = new App(
      TUI_DEFAULTS,
      async () => ({ ok: true, stdout: "", stderr: "", code: 0 }),
      out,
      input,
    );
    app.hooks.openUrl = browserOpenerFor("/opt/qcr", {}, (l) => app.notice(l));
    app.view.repo = "acme/app";
    app.view.snapshot = {
      written_at: "",
      dry_run: true,
      prs: [{ number: 2, state: "reviewing", title: "b", head_sha: "x", stale_recheck: 0 }],
      running_rounds: 0,
      total_spend_usd: 0,
      heartbeat: "",
    } as never;
    const running = app.run();
    (input as unknown as EventEmitter).emit("data", Buffer.from("g"));
    expect(app.view.noticeLine).toBe(
      `open ${URL} in your browser — this TUI runs in a container, which cannot reach it`,
    );
    app.quit();
    await running;
  });
});
