// inject-bridge: an asynchronous fs.watch failure. The watcher is an
// EventEmitter; an `error` event nobody listens for is thrown from the emit
// site and ends the companion's process, so the bridge must answer it by
// failing loudly (state file `failed`), the way a registration failure does.
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const fake = vi.hoisted(() => ({
  watcher: undefined as undefined | (EventEmitter & { close(): void }),
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    watch: () => {
      const w = Object.assign(new EventEmitter(), { close: vi.fn() });
      fake.watcher = w;
      return w;
    },
  };
});

import activate from "../extensions/cli/inject-bridge.js";
import { readSessionBridgeState } from "../src/session-bridge.js";

let dir: string;
let handlers: Map<string, Array<(...args: unknown[]) => unknown>>;
const saved: Record<string, string | undefined> = {};
const KEYS = [
  "QCR_INJECT_DIR",
  "QCR_SESSION_NAME",
  "QCR_STATE_DB",
  "QCR_SANDBOX_ROOT",
  "QCR_SESSION_BRIDGE_GENERATION",
  "QCR_SESSION_BRIDGE_STATE_FILE",
];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qcr-bridge-watch-"));
  handlers = new Map();
  for (const k of KEYS) saved[k] = process.env[k];
  process.env.QCR_INJECT_DIR = dir;
  process.env.QCR_SESSION_NAME = "pr-1";
  process.env.QCR_SESSION_BRIDGE_GENERATION = "generation-1";
  process.env.QCR_SESSION_BRIDGE_STATE_FILE = join(dir, "bridge-state.json");
  delete process.env.QCR_STATE_DB;
  delete process.env.QCR_SANDBOX_ROOT;
});

afterEach(() => {
  for (const h of handlers.get("session_shutdown") ?? []) h({}, undefined);
  vi.restoreAllMocks();
  for (const k of KEYS)
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  rmSync(dir, { recursive: true, force: true });
});

describe("inject-bridge: watcher errors", () => {
  // MUTATION: drop the watcher.on("error") handler in start() — the emitted
  // error has no listener, EventEmitter throws it, and this fails.
  it("an asynchronous watcher error fails the bridge loudly instead of escaping unhandled", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const pi = {
      on(event: string, handler: (...args: unknown[]) => unknown) {
        handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      },
      sendUserMessage() {},
    } as unknown as ExtensionAPI;
    activate(pi);
    for (const h of handlers.get("session_start") ?? []) h({}, undefined);
    expect(fake.watcher).toBeDefined();
    expect(() =>
      fake.watcher!.emit("error", new Error("ENOENT: watched dir removed")),
    ).not.toThrow();
    expect(readSessionBridgeState(process.env.QCR_SESSION_BRIDGE_STATE_FILE!)).toMatchObject({
      stage: "failed",
      failed_stage: "watch_error",
    });
  });
});
