// The bot's debug round counts its lens passes against the daemon's permit
// broker (fingerprint 5e82bd4f6b6867d950cf), as a worker's passes do; the
// one-shot route, which has no daemon, keeps its local semaphore.
// MUTATION: return undefined from debugPermitPort whatever the env — red.
import { describe, expect, it } from "vitest";
import { debugPermitPort } from "../extensions/debug-round.js";
import { PERMITS_ACQUIRE_OP, PERMITS_RELEASE_OP } from "../src/ipc/permits.js";

const IPC_ENV = { QCR_IPC_SOCKET: "/run/qcr.sock", QCR_IPC_CAP_FD: "3" };

function fakeBroker() {
  const calls: Array<{ op: string; body: unknown }> = [];
  let connects = 0;
  const connect = async () => {
    connects++;
    return {
      request: (op: string, body: unknown) => {
        calls.push({ op, body });
        return Promise.resolve({});
      },
    };
  };
  return { calls, connect, connects: () => connects };
}

describe("debugPermitPort", () => {
  it("asks the daemon's broker for each pass, over one connection", async () => {
    const b = fakeBroker();
    const port = debugPermitPort(IPC_ENV, () => {}, b.connect as never);
    expect(port).toBeDefined();
    const permit = await port!.acquire("lens-1", 1);
    await port!.acquire("lens-2", 1);
    permit.release();
    expect(b.connects()).toBe(1);
    expect(b.calls.map((c) => c.op)).toEqual([
      PERMITS_ACQUIRE_OP,
      PERMITS_ACQUIRE_OP,
      PERMITS_RELEASE_OP,
    ]);
  });

  it("connects on the first pass, not at activation", () => {
    const b = fakeBroker();
    debugPermitPort(IPC_ENV, () => {}, b.connect as never);
    expect(b.connects()).toBe(0);
  });

  it("leaves a round with no daemon on its local semaphore", () => {
    expect(debugPermitPort({}, () => {})).toBeUndefined();
  });

  it("fails the pass when the broker cannot be reached, never runs it uncounted", async () => {
    const port = debugPermitPort(
      IPC_ENV,
      () => {},
      () => Promise.reject(new Error("refused")),
    );
    await expect(port!.acquire("lens-1", 1)).rejects.toThrow("refused");
  });
});
