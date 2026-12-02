// nodeExec (packages/pi-plugin/src/execfn.ts) over a fake `spawn`: no process
// is started. Pins the two stream hazards of a child's pipes: a multi-byte
// character split across chunks, and a stdin write error with no listener.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  pid = 4242;
  kill = vi.fn();
}

let child: FakeChild;
vi.mock("node:child_process", () => ({ spawn: () => child }));

import { nodeExec } from "@quickchatai/pi-quickreview/src/execfn.js";

beforeEach(() => {
  child = new FakeChild();
});

describe("nodeExec output decoding", () => {
  /**
   * MUTATION: build stdout with `String(d)` per chunk (drop the stream's
   * encoding) — this fails: the split character decodes to two U+FFFD.
   */
  it("keeps a multi-byte character that a pipe chunk boundary splits", async () => {
    const bytes = Buffer.from("a€b", "utf8"); // € is three bytes
    const run = nodeExec("x", []);
    child.stdout.write(bytes.subarray(0, 2));
    await new Promise((r) => setImmediate(r));
    child.stdout.write(bytes.subarray(2));
    child.stderr.write(Buffer.from("é", "utf8").subarray(0, 1));
    await new Promise((r) => setImmediate(r));
    child.stderr.write(Buffer.from("é", "utf8").subarray(1));
    await new Promise((r) => setImmediate(r));
    child.emit("close", 0);
    await expect(run).resolves.toEqual({ code: 0, stdout: "a€b", stderr: "é" });
  });
});

describe("nodeExec stdin", () => {
  /**
   * MUTATION: drop the stdin error listener — this fails: the emitted error
   * is unhandled and throws out of the emitter.
   */
  it("a stdin write error (the child closed its input) does not escape the promise", async () => {
    const run = nodeExec("x", [], { input: "payload" });
    expect(() => child.stdin.emit("error", new Error("EPIPE"))).not.toThrow();
    child.emit("close", 1);
    await expect(run).resolves.toMatchObject({ code: 1 });
  });
});
