import { describe, expect, it } from "vitest";
import { TUI_DEFAULTS } from "../src/config.js";
import { ArchiveOpSender } from "../src/tui/archiveops.js";
import { CommandDrainSender } from "../src/tui/deploy-drain.js";
import { PrLeverSender } from "../src/tui/prpause.js";
import { LessonSwitchSender } from "../src/tui/lessonswitch.js";
import { GithubIssueSink } from "../src/tui/issuesink.js";
import { realSshRunner, type SshRunner } from "../src/tui/remote.js";
import { FakeMemory } from "./helpers/tui-rig.js";

const now = () => new Date("2026-08-13T12:00:00Z");
const sleep = async () => {};
function replies(receipt: object): SshRunner {
  const values = ["", '{"ok":', JSON.stringify(receipt)];
  return async () => ({ ok: true, stdout: values.shift() ?? "pending", stderr: "", code: 0 });
}
describe("partially published command receipts", () => {
  it("retries an archive receipt until the valid verdict arrives", async () => {
    const s = new ArchiveOpSender(TUI_DEFAULTS, replies({ ok: true }), now, sleep);
    expect((await s.send({ command: "archive-run" })).ok).toBe(true);
  });
  it("retries a drain receipt until the valid verdict arrives", async () => {
    const s = new CommandDrainSender(
      TUI_DEFAULTS,
      replies({ ok: true, draining: false }),
      now,
      sleep,
    );
    expect((await s.set(false)).ok).toBe(true);
  });
  it.each(["null", "[]", "7"])("retries a drain receipt that decodes to %s", async (junk) => {
    // layout probe, command write, then two receipt reads
    const values = ["", "", junk, JSON.stringify({ ok: true, draining: false })];
    const ssh: SshRunner = async () => ({
      ok: true,
      stdout: values.shift() ?? "pending",
      stderr: "",
      code: 0,
    });
    const s = new CommandDrainSender(TUI_DEFAULTS, ssh, now, sleep);
    expect((await s.set(false)).ok).toBe(true);
  });
  it("retries a lesson receipt until the valid verdict arrives", async () => {
    const s = new LessonSwitchSender(TUI_DEFAULTS, replies({ ok: true }), now, sleep);
    expect((await s.send({ command: "lessons-off" })).ok).toBe(true);
  });
  it("retries an issue receipt before filing/stamping the verdict", async () => {
    const memory = new FakeMemory();
    const s = new GithubIssueSink(
      TUI_DEFAULTS,
      replies({ ok: true, issue: 42 }),
      memory,
      now,
      sleep,
    );
    const result = await s.file([(await memory.read())[2]!], now().toISOString());
    expect(result).toMatchObject({ filed: [expect.objectContaining({ id: "#42" })] });
  });
  describe("a receipt that decodes to non-object JSON is re-read", () => {
    // Only the result.json probe sees the junk first, then the real receipt.
    function junkFirst(junk: string, receipt: object): SshRunner {
      const values = [junk, JSON.stringify(receipt)];
      return async (_host, argv) => ({
        ok: true,
        stdout: argv.some((a) => a.includes("result.json")) ? (values.shift() ?? "pending") : "",
        stderr: "",
        code: 0,
      });
    }
    it.each(["null", "[]", "7"])("lesson switch: %s", async (junk) => {
      const s = new LessonSwitchSender(TUI_DEFAULTS, junkFirst(junk, { ok: true }), now, sleep);
      expect((await s.send({ command: "lessons-off" })).ok).toBe(true);
    });
    it.each(["null", "[]", "7"])("pr lever: %s", async (junk) => {
      const s = new PrLeverSender(TUI_DEFAULTS, junkFirst(junk, { ok: true }), now, sleep);
      expect((await s.send({ command: "pause-pr", pr: 7, reason: "r" } as const)).ok).toBe(true);
    });
    it.each(["null", "[]", "7"])("issue sink: %s", async (junk) => {
      const memory = new FakeMemory();
      const s = new GithubIssueSink(
        TUI_DEFAULTS,
        junkFirst(junk, { ok: true, issue: 42 }),
        memory,
        now,
        sleep,
      );
      const result = await s.file([(await memory.read())[2]!], now().toISOString());
      expect(result).toMatchObject({ filed: [expect.objectContaining({ id: "#42" })] });
    });
  });
});

// A failed command write is two different facts. The write script's own
// refusal (an exit code other than ssh's 255) is definite: nothing landed. A
// transport failure (ssh 255, a timeout or spawn error with no exit code) can
// come after the remote rename published the file, so the daemon may have
// accepted the command: the receipt is still read, and a missing one is said
// as an unknown outcome, never as a refusal.
describe("an unconfirmed command write still reads the daemon's receipt", () => {
  type Ask = () => Promise<{ ok: boolean; reason?: string }>;
  function vm(write: { ok: boolean; code: number | null; stderr: string }, receipt?: object) {
    const probes: string[][] = [];
    const ssh: SshRunner = async (_host, argv, opts) => {
      if (opts?.stdin !== undefined) return { stdout: "", ...write };
      if (argv.some((a) => a.includes(".result.json"))) {
        probes.push(argv);
        return {
          ok: true,
          stdout: receipt === undefined ? "pending" : JSON.stringify(receipt),
          stderr: "",
          code: 0,
        };
      }
      return { ok: true, stdout: "", stderr: "", code: 0 }; // the layout probe
    };
    return { ssh, probes };
  }
  let clock = 0;
  const ticking = () => new Date(Date.parse("2026-08-13T12:00:00Z") + (clock += 5_000));
  const memory = new FakeMemory();
  const senders: Array<[string, (ssh: SshRunner) => Ask, object]> = [
    [
      "deploy drain",
      (ssh) => () => new CommandDrainSender(TUI_DEFAULTS, ssh, ticking, sleep).set(true),
      { ok: true, draining: true, running_rounds: 2, issuer: "operator" },
    ],
    [
      "lesson switch",
      (ssh) => () =>
        new LessonSwitchSender(TUI_DEFAULTS, ssh, ticking, sleep).send({ command: "lessons-off" }),
      { ok: true },
    ],
    [
      "pr lever",
      (ssh) => () =>
        new PrLeverSender(TUI_DEFAULTS, ssh, ticking, sleep).send({
          command: "pause-pr",
          pr: 7,
          reason: "r",
        } as const),
      { ok: true },
    ],
    [
      "issue sink",
      (ssh) => async () => {
        const s = new GithubIssueSink(TUI_DEFAULTS, ssh, memory, ticking, sleep);
        const out = await s.file([(await memory.read())[2]!], now().toISOString());
        return out.filed.length === 1 ? { ok: true } : { ok: false, reason: out.refused };
      },
      { ok: true, issue: 42 },
    ],
  ];

  // MUTATION: return "command write failed" for every `!write.ok` again — this fails.
  it.each(senders)(
    "%s: an accepted command behind a dropped ssh is reported accepted",
    async (_n, ask, receipt) => {
      for (const code of [255, null]) {
        const { ssh, probes } = vm(
          { ok: false, code, stderr: "Connection to vm closed by remote host." },
          receipt,
        );
        expect((await ask(ssh)()).ok, String(code)).toBe(true);
        expect(probes.length).toBeGreaterThan(0);
      }
    },
  );

  it.each(senders)(
    "%s: no receipt after an unconfirmed write is an unknown outcome",
    async (_n, ask) => {
      const { ssh } = vm({ ok: false, code: 255, stderr: "Connection reset" });
      const out = await ask(ssh)();
      expect(out.ok).toBe(false);
      expect(out.reason).toMatch(/outcome unknown/);
      expect(out.reason).toContain("Connection reset");
    },
  );

  // The runner refused before running anything (an empty ssh host): nothing
  // was sent, so the refusal is definite and names the missing setting.
  // MUTATION: drop `notRun` from commandWriteFailure — this fails.
  it.each(senders)(
    "%s: an empty ssh host is a definite refusal — nothing was sent, no receipt is read",
    async (_n, ask) => {
      const probes: string[][] = [];
      const ssh: SshRunner = (_host, argv, opts) => {
        if (argv.some((a) => a.includes(".result.json"))) probes.push(argv);
        return realSshRunner("", argv, opts);
      };
      const out = await ask(ssh)();
      expect(out.ok).toBe(false);
      expect(out.reason).toContain("ssh_host is empty");
      expect(out.reason).not.toMatch(/outcome unknown/);
      expect(probes).toEqual([]);
    },
  );

  it.each(senders)(
    "%s: the write script's own refusal is definite — no receipt is read",
    async (_n, ask, receipt) => {
      const { ssh, probes } = vm(
        { ok: false, code: 1, stderr: "operator dir is a symlink" },
        receipt,
      );
      const out = await ask(ssh)();
      expect(out.ok).toBe(false);
      expect(out.reason).toContain("command write failed (operator dir is a symlink)");
      expect(probes).toEqual([]);
    },
  );
});
