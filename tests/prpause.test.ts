// `qcr pause-pr` / `qcr resume-pr` (src/tui/prpause.ts): the operator's per-PR
// pause, written AS ROOT into the sealed commands/operator/ with the payload on
// stdin, and read back from the daemon's own result file. A pause the daemon
// bounded like a session's (the directory unsealed) is a failure, never success:
// the cutover wizard's stage 9 lifts the drain only over pauses that stand until
// resumed.
import { describe, expect, it } from "vitest";
import type { TuiConfig } from "../src/config.js";
import type { RemoteResult, SshRunner } from "../src/tui/remote.js";
import { PrLeverSender, prLeverPayload, renderPrLever } from "../src/tui/prpause.js";

const tui = {
  ssh_host: "my-vm",
  container: "quickreview-sandbox",
  sudo_docker: true,
  remote_sandbox_root: "/opt/quickreview/sandbox",
  remote_state_dir: "/opt/quickreview/state",
  msg_timeout_s: 30,
} as unknown as TuiConfig;

function runner(results: string[]): {
  ssh: SshRunner;
  calls: Array<{ argv: string[]; stdin?: string }>;
} {
  const calls: Array<{ argv: string[]; stdin?: string }> = [];
  const ssh: SshRunner = async (_host, argv, opts) => {
    calls.push({ argv, ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}) });
    const probe = argv.some((a) => a.includes("result.json"));
    return {
      ok: true,
      stdout: probe ? (results.shift() ?? "pending") : "",
      stderr: "",
      code: 0,
    } satisfies RemoteResult;
  };
  return { ssh, calls };
}

const sender = (ssh: SshRunner) =>
  new PrLeverSender(
    tui,
    ssh,
    () => new Date("2026-10-21T10:00:00Z"),
    async () => {},
  );

describe("qcr pause-pr / resume-pr (the operator's per-PR pause)", () => {
  it("writes AS ROOT into commands/operator/, the payload on stdin, and reports the daemon's answer", async () => {
    const { ssh, calls } = runner([
      "pending",
      JSON.stringify({
        ok: true,
        paused: 12,
        outcome: "new",
        issuer: "operator",
        expires_at: null,
      }),
    ]);
    const cmd = { command: "pause-pr", pr: 12, reason: "cutover" } as const;
    const out = await sender(ssh).send(cmd);
    expect(out).toEqual({ ok: true, issuer: "operator", outcome: "new" });
    const write = calls[0]!;
    expect(write.argv.slice(0, 7)).toEqual([
      "sudo",
      "docker",
      "exec",
      "-i",
      "-u",
      "0",
      "quickreview-sandbox",
    ]);
    expect(write.argv.join(" ")).toContain("commands/operator");
    expect(write.argv.join(" ")).not.toContain("cutover");
    // no expiry: an operator pause stands until resumed
    expect(JSON.parse(write.stdin!)).toEqual({ command: "pause-pr", pr: 12, reason: "cutover" });
    expect(calls.slice(1).every((c) => c.argv.some((a) => a.includes("result.json")))).toBe(true);
    expect(renderPrLever(cmd, out)).toEqual({
      lines: ["✓ #12 paused by the operator until resumed (qcr resume-pr 12)"],
      code: 0,
    });
    expect(renderPrLever(cmd, { ...out, outcome: "unchanged" }).lines[0]).toContain(
      "already paused",
    );
  });

  it("a pause the daemon bounded like a session's is a failure", async () => {
    const { ssh } = runner([
      JSON.stringify({
        ok: true,
        paused: 12,
        outcome: "new",
        issuer: "session",
        expires_at: "2026-10-21T14:00:00Z",
      }),
    ]);
    const cmd = { command: "pause-pr", pr: 12, reason: "r" } as const;
    const out = await sender(ssh).send(cmd);
    const r = renderPrLever(cmd, out);
    expect(r.code).toBe(1);
    expect(r.lines[0]).toContain("NOT as the operator's");
    expect(r.lines[0]).toContain("2026-10-21T14:00:00Z");
  });

  it("a refusal and a timeout are failures; resume reports the daemon's word", async () => {
    const refused = await sender(
      runner([JSON.stringify({ ok: false, reason: "unknown PR #9" })]).ssh,
    ).send({
      command: "resume-pr",
      pr: 9,
    });
    expect(refused).toEqual({ ok: false, reason: "unknown PR #9" });
    expect(renderPrLever({ command: "resume-pr", pr: 9 }, refused)).toEqual({
      lines: ["✖ resume-pr #9 refused: unknown PR #9"],
      code: 1,
    });
    const resumed = await sender(runner([JSON.stringify({ ok: true, resumed: 9 })]).ssh).send({
      command: "resume-pr",
      pr: 9,
    });
    expect(renderPrLever({ command: "resume-pr", pr: 9 }, resumed)).toEqual({
      lines: ["✓ #9 resumed"],
      code: 0,
    });

    let t = 0;
    const slow = new PrLeverSender(
      tui,
      runner([]).ssh,
      () => new Date(Date.parse("2026-10-21T10:00:00Z") + (t += 10_000)),
      async () => {},
    );
    const silent = await slow.send({ command: "resume-pr", pr: 9 });
    expect(silent).toEqual({
      ok: false,
      unknown: true,
      reason: "no result before timeout (daemon down?)",
    });
    // A file the daemon has not answered may still be served: not "refused".
    expect(renderPrLever({ command: "resume-pr", pr: 9 }, silent)).toEqual({
      lines: [
        "? resume-pr #9 outcome unknown: no result before timeout (daemon down?)",
        "  the command may have run, or may still — check `qcr why 9` before sending it again",
      ],
      code: 1,
    });
  });

  // The archive verbs' sibling (src/tui/archiveops.ts): a transport failure
  // (ssh 255, a timeout: no exit code) can land after the remote rename
  // published the file. MUTATION: return on every `!write.ok` — red.
  it("a write whose transport failed still reads the receipt; the script's own refusal is definite", async () => {
    for (const code of [255, null]) {
      const calls: string[][] = [];
      const ssh: SshRunner = async (_host, argv) => {
        calls.push(argv);
        return argv.some((a) => a.includes("result.json"))
          ? {
              ok: true,
              stdout: JSON.stringify({ ok: true, issuer: "operator" }),
              stderr: "",
              code: 0,
            }
          : { ok: false, stdout: "", stderr: "Connection reset by peer", code };
      };
      expect(await sender(ssh).send({ command: "resume-pr", pr: 9 }), `exit ${code}`).toEqual({
        ok: true,
        issuer: "operator",
      });
      expect(calls.length).toBeGreaterThan(1);
    }
    const calls: string[][] = [];
    const refusing: SshRunner = async (_host, argv) => {
      calls.push(argv);
      return { ok: false, stdout: "", stderr: "no commands dir", code: 1 };
    };
    const out = await sender(refusing).send({ command: "resume-pr", pr: 9 });
    expect(out).toEqual({ ok: false, reason: "command write failed (no commands dir)" });
    expect(calls.filter((a) => a.some((w) => w.includes("result.json")))).toEqual([]);
  });

  // MUTATION: drop the `queue` read in PrLeverSender — this fails.
  it("review-now carries the daemon's word on whether a round was queued, nothing else", async () => {
    const answer = (queue: unknown) =>
      sender(
        runner([
          JSON.stringify({ ok: true, issuer: "operator", pr: 17, state: "reviewing", queue }),
        ]).ssh,
      ).send({ command: "review-now", pr: 17 });
    const covered = await answer("covered");
    expect(covered).toEqual({ ok: true, issuer: "operator", queue: "covered" });
    expect(renderPrLever({ command: "review-now", pr: 17 }, covered).lines[0]).toContain(
      "no new round queued",
    );
    expect(await answer("after-round")).toMatchObject({ queue: "after-round" });
    // The result file sits in a session-writable dir: an unknown word is no word.
    expect(await answer("queued\u001b[2J")).toEqual({ ok: true, issuer: "operator" });
  });

  it("builds only payloads the daemon's own validator admits from the operator channel", () => {
    expect(() => prLeverPayload({ command: "pause-pr", pr: 0, reason: "r" })).toThrow();
    expect(() => prLeverPayload({ command: "pause-pr", pr: 3, reason: "" })).toThrow();
    expect(JSON.parse(prLeverPayload({ command: "resume-pr", pr: 3 }))).toEqual({
      command: "resume-pr",
      pr: 3,
    });
  });
});
