// The onboarding wizard's process runner — `execFileRunner` in
// src/onboard/engine.ts, the one both real runners are made by
// (extensions/onboarding.ts `realAdapters`, src/home/switchon.ts
// `stepRunner`) — and what the shared command-write rule
// (src/commandoutcome.ts) makes of its answer.
//
// A fake execFile answers with the error shapes node gives (measured on
// Node 26): the runner's timeout is `code: null, killed: true`; a spawn error
// is an errno string (`ENOENT`); a signal from elsewhere is `code: null` with
// `signal`; an output overrun is `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`. Nothing
// is spawned.
import { describe, expect, it } from "vitest";
import { commandWriteFailure } from "../src/commandoutcome.js";
import { execFileRunner, type ExecFileFn, type ProcessResult } from "../src/onboard/engine.js";

type Callback = Parameters<ExecFileFn>[3];
type ExecError = NonNullable<Parameters<Callback>[0]>;

/** An error as node builds it — `code` and `signal` are null at runtime where
 * @types/node says undefined, so the fields are the runtime's, not the type's. */
function execError(
  message: string,
  fields: {
    code: string | number | null;
    killed?: boolean;
    signal?: string | null;
    syscall?: string;
  },
): ExecError {
  return Object.assign(new Error(message), fields) as unknown as ExecError;
}

function fakeExec(answer: { err: ExecError | null; stdout?: string; stderr?: string }): {
  fn: ExecFileFn;
  seen: { cmd: string; args: readonly string[]; options: Parameters<ExecFileFn>[2] }[];
} {
  const seen: { cmd: string; args: readonly string[]; options: Parameters<ExecFileFn>[2] }[] = [];
  const fn: ExecFileFn = (cmd, args, options, callback) => {
    seen.push({ cmd, args, options });
    callback(answer.err, answer.stdout ?? "", answer.stderr ?? "");
  };
  return { fn, seen };
}

async function runOnce(
  answer: { err: ExecError | null; stdout?: string; stderr?: string },
  opts: { timeoutMs: number; maxBuffer?: number } = { timeoutMs: 60_000 },
): Promise<ProcessResult> {
  return execFileRunner(fakeExec(answer).fn, opts).run("ssh", ["box", "--", "true"]);
}

const TIMEOUT = execError("Command failed: ssh box -- true", {
  code: null,
  killed: true,
  signal: "SIGTERM",
});

describe("a process that gave no exit code of its own", () => {
  // MUTATION: drop `timedOut: true` from the deadline branch of execFileResult — this fails.
  it("killed at the runner's deadline keeps code 1, says timedOut, and names the timeout last", async () => {
    expect(await runOnce({ err: TIMEOUT })).toStrictEqual({
      code: 1,
      stdout: "",
      stderr: "ssh: timed out after 60000ms",
      timedOut: true,
    });
    // What the process printed before it was stopped is kept, above the cause.
    const partial = await runOnce({ err: TIMEOUT, stdout: "half", stderr: "Warning: x" });
    expect(partial).toMatchObject({
      code: 1,
      stdout: "half",
      stderr: "Warning: x\nssh: timed out after 60000ms",
      timedOut: true,
    });
  });

  // MUTATION: drop `noExitCode: true` from the other branch of execFileResult — this fails.
  it.each([
    [
      "a spawn error",
      execError("spawn ssh ENOENT", { code: "ENOENT", syscall: "spawn ssh" }),
      "spawn ssh ENOENT",
    ],
    [
      "a signal from elsewhere",
      execError("Command failed: ssh box -- true", {
        code: null,
        killed: false,
        signal: "SIGKILL",
      }),
      "ssh: stopped by SIGKILL",
    ],
    [
      "an output overrun",
      execError("stdout maxBuffer length exceeded", { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }),
      "stdout maxBuffer length exceeded",
    ],
  ] as const)(
    "%s keeps code 1 and says noExitCode, with the cause last",
    async (_what, e, cause) => {
      expect(await runOnce({ err: e })).toStrictEqual({
        code: 1,
        stdout: "",
        stderr: cause,
        noExitCode: true,
      });
    },
  );
});

describe("a process that exited", () => {
  it("keeps its own code and stderr, with no flag", async () => {
    const failed = execError("Command failed: ssh box -- true", {
      code: 3,
      killed: false,
      signal: null,
    });
    expect(await runOnce({ err: failed, stderr: "boom\n" })).toStrictEqual({
      code: 3,
      stdout: "",
      stderr: "boom\n",
    });
    // A failure that printed nothing still says something.
    expect(await runOnce({ err: failed })).toStrictEqual({
      code: 3,
      stdout: "",
      stderr: "Command failed: ssh box -- true",
    });
    expect(await runOnce({ err: null, stdout: "ok\n" })).toStrictEqual({
      code: 0,
      stdout: "ok\n",
      stderr: "",
    });
  });

  it("is run with the runner's deadline and output cap", async () => {
    const fake = fakeExec({ err: null });
    await execFileRunner(fake.fn, { timeoutMs: 60_000, maxBuffer: 16 << 20 }).run("docker", ["ps"]);
    await execFileRunner(fake.fn, { timeoutMs: 60_000 }).run("docker", ["ps"]);
    expect(fake.seen).toEqual([
      { cmd: "docker", args: ["ps"], options: { timeout: 60_000, maxBuffer: 16 << 20 } },
      { cmd: "docker", args: ["ps"], options: { timeout: 60_000 } },
    ]);
  });
});

// The runner keeps `code: 1` for a process that gave none, so the shared
// command-write rule reads the flags: such a write can have published the
// command file before it was stopped, so it proves nothing either way.
describe("the command-write rule reads the runner's flags", () => {
  // MUTATION: drop the `timedOut` / `noExitCode` checks from commandWriteFailure — this fails.
  it("a write the runner timed out, or one with no exit code of its own, is not definite", async () => {
    const timedOut = await runOnce({ err: TIMEOUT });
    expect(commandWriteFailure({ ...timedOut, ok: timedOut.code === 0 })).toEqual({
      definite: false,
      reason: "ssh: timed out after 60000ms",
    });
    const spawn = await runOnce({
      err: execError("spawn ssh ENOENT", { code: "ENOENT", syscall: "spawn ssh" }),
    });
    expect(commandWriteFailure({ ...spawn, ok: spawn.code === 0 })).toEqual({
      definite: false,
      reason: "spawn ssh ENOENT",
    });
  });

  it("the write script's own exit stays definite; ssh's 255 and a null code do not", () => {
    expect(commandWriteFailure({ ok: false, code: 1, stderr: "permission denied\n" })).toEqual({
      definite: true,
      reason: "permission denied",
    });
    expect(commandWriteFailure({ ok: false, code: 255, stderr: "" })?.definite).toBe(false);
    expect(commandWriteFailure({ ok: false, code: null, stderr: "" })).toEqual({
      definite: false,
      reason: "exit ?",
    });
    expect(commandWriteFailure({ ok: true, code: 0, stderr: "" })).toBeUndefined();
  });
});
