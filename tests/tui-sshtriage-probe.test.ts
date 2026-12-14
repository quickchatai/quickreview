// The real probe runner, against a real (absent) program: no ssh, no network.
// A probe that cannot even start prints nothing of its own, so the runner's
// own error is the only evidence the triage can show the operator.
import { describe, expect, it } from "vitest";
import {
  agentHoldsIdentity,
  classifyConnection,
  parseAgentList,
  realProbeRunner,
} from "../src/tui/sshtriage.js";

describe("parseAgentList — what `ssh-add -l` says about the agent", () => {
  const listed = (status: number, stdout: string, stderr = "") =>
    parseAgentList({ status, stdout, stderr, timedOut: false });

  // MUTATION: filter every line that merely contains "has no identities" in
  // sshIdentityLines again — the key is dropped and this fails.
  it("keeps a key whose comment says 'has no identities'", () => {
    const line = "256 SHA256:k deploy key, has no identities elsewhere (ED25519)";
    expect(listed(0, `${line}\n`)).toEqual({ reachable: true, identities: [line] });
    expect(listed(1, "The agent has no identities.\n")).toEqual({
      reachable: true,
      identities: [],
    });
    expect(listed(2, "", "Could not open a connection to your authentication agent.\n")).toEqual({
      reachable: false,
      identities: [],
    });
  });

  // An agent that answers and refuses to list its keys is there, and what it
  // holds is unknown: never "no agent" (whose remedy starts another one this
  // TUI cannot reach), never "holds no identities".
  // MUTATION: put `agent refused` back in sshAgentUnavailable, or read the
  // refusal's empty stdout as an empty list — this fails.
  it("an agent that refuses to list its keys is reachable, its keys unknown", () => {
    const agent = listed(1, "", "error fetching identities: agent refused operation\n");
    expect(agent).toEqual({ reachable: true, identities: null });
    const probes = {
      host: "my-vm",
      masterAlive: false,
      controlSocketExists: false,
      identityFiles: ["/home/x/.ssh/id_ed25519"],
      identity: "/home/x/.ssh/id_ed25519",
      identityFingerprint: "SHA256:k",
      agent,
      connect: { ok: false, stderr: "my-vm: Permission denied (publickey).", timedOut: false },
    };
    expect(agentHoldsIdentity(probes)).toBe("unknown");
    const d = classifyConnection(probes);
    expect(d.cause).not.toMatch(/no ssh agent is reachable|holds no identities/);
    expect(d.cause).toMatch(/would not list/);
    expect(d.remedy).not.toMatch(/ssh-agent/);
    expect(d.then).toBeUndefined();
  });
});

describe("realProbeRunner", () => {
  it("a program that cannot be run says why in stderr — not an empty failure", async () => {
    const r = await realProbeRunner("/nonexistent/qcr-no-such-probe", ["-G", "my-vm"], 5_000);
    expect(r.timedOut).toBe(false);
    expect(r.status).toBeNull();
    expect(r.stderr).toMatch(/ENOENT/);
    // …and the triage line carries it as its evidence.
    const d = classifyConnection({
      host: "my-vm",
      masterAlive: false,
      controlSocketExists: false,
      identityFiles: [],
      agent: { reachable: true, identities: ["256 SHA256:x key (ED25519)"] },
      connect: { ok: false, stderr: r.stderr, timedOut: r.timedOut },
    });
    expect(d.cause).toMatch(/ENOENT/);
  });

  it("a program that runs and fails keeps its own stderr", async () => {
    const r = await realProbeRunner("sh", ["-c", "echo refused >&2; exit 3"], 5_000);
    expect(r).toMatchObject({ status: 3, stderr: "refused\n", timedOut: false });
  });
});
