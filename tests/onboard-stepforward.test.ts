// The memory forward a wizard step holds open on the compose route
// (src/onboard/stepforward.ts): the flags it hands the one forward script.
//
// Everything faked: the forward's health probe and the script module are
// injected, so nothing binds a port, spawns docker or asks sudo, and whether
// this user can open the Docker socket is the test's answer.
import { describe, expect, it } from "vitest";
import { openStepMemoryForward } from "../src/onboard/stepforward.js";
import type { ForwarderHandle, ForwardModule } from "../src/tui/memforward.js";

/** The argv the forward handed the script, for one socket answer (and, on
 * the server route, the ssh alias). */
async function argvFor(
  socketAccess: boolean | undefined,
  sshHost?: string,
): Promise<string[] | undefined> {
  let argv: string[] | undefined;
  const handle: ForwarderHandle = { listen: () => Promise.resolve(1), close: () => {} };
  const mod: ForwardModule = {
    parseArgs: (a) => {
      argv = a;
      return { cfg: { binds: ["127.0.0.1"], port: 1933, sshHost: "", container: "" } };
    },
    createForwarder: () => handle,
  };
  // The first probe asks whether a forward already answers (none does); the
  // next one, through the forward just bound, gets an answer.
  let probes = 0;
  const forward = await openStepMemoryForward(
    {
      baseUrl: "http://127.0.0.1:1933",
      repoRoot: "/app",
      container: "quickreview-memory-1",
      sudoDocker: true,
      ...(sshHost !== undefined ? { sshHost } : {}),
    },
    {},
    {
      socketAccess: () => socketAccess,
      probe: () => Promise.resolve(probes++ > 0),
      load: () => Promise.resolve(mod),
    },
  );
  expect(forward?.started).toBe(true);
  forward?.stop();
  return argv;
}

describe("the step's memory forward and sudo", () => {
  // MUTATION: sudoDocker: req.sudoDocker in openStepMemoryForward — this fails.
  it("drops sudo when this user can open the Docker socket without it", async () => {
    expect(await argvFor(true)).toEqual([
      "run",
      "--local",
      "--no-sudo",
      "--container",
      "quickreview-memory-1",
    ]);
  });

  it("keeps [tui] sudo_docker when the socket refuses this user, or there is none to ask", async () => {
    for (const access of [false, undefined])
      expect(await argvFor(access)).toEqual([
        "run",
        "--local",
        "--container",
        "quickreview-memory-1",
      ]);
  });
});

describe("the step's memory forward on the server route", () => {
  // MUTATION: local: true in openStepMemoryForward — the forward relays into
  // a container on this machine, and this fails.
  it("relays over ssh to the recorded alias, never into a container on this machine", async () => {
    expect(await argvFor(true, "review-box")).toEqual([
      "run",
      "--ssh-host",
      "review-box",
      "--container",
      "quickreview-memory-1",
    ]);
  });
});
