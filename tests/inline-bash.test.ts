// extensions/inline-bash.ts — `!{command}` expansion in prompts typed into the
// companion's pi. Driven through its `input` handler with a fake pi whose
// `exec` answers from a table, so no shell runs.
import { describe, expect, it } from "vitest";
import type {
  ExecResult,
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  InputEventResult,
  InputSource,
} from "@earendil-works/pi-coding-agent";
import inlineBash from "../extensions/inline-bash.js";

type InputHandler = (
  event: InputEvent,
  ctx: ExtensionContext,
) => Promise<InputEventResult | void> | InputEventResult | void;

type Answer = Partial<ExecResult> | Error;

interface Rig {
  send(text: string, source?: InputSource): Promise<InputEventResult | void>;
  /** Every command handed to `bash -c`, in order. */
  ran: string[];
  /** Every UI notification. */
  notes: string[];
}

function rig(answer: (command: string) => Answer = () => ({ stdout: "out" })): Rig {
  let handler: InputHandler | undefined;
  const ran: string[] = [];
  const notes: string[] = [];
  const pi = {
    on: (name: string, h: InputHandler) => {
      if (name === "input") handler = h;
    },
    exec: async (_cmd: string, args: string[]): Promise<ExecResult> => {
      const command = args[1] ?? "";
      ran.push(command);
      const r = answer(command);
      if (r instanceof Error) throw r;
      return { stdout: "", stderr: "", code: 0, killed: false, truncated: false, ...r };
    },
  };
  inlineBash(pi as unknown as ExtensionAPI);
  const ctx = {
    hasUI: true,
    ui: { notify: (message: string) => notes.push(message) },
  } as unknown as ExtensionContext;
  return {
    ran,
    notes,
    send: async (text, source = "interactive") => {
      if (!handler) throw new Error("inline-bash registered no input handler");
      return handler({ type: "input", text, source }, ctx);
    },
  };
}

function expanded(result: InputEventResult | void): string {
  if (!result || result.action !== "transform") throw new Error("the input was not transformed");
  return result.text;
}

describe("inline-bash: what is expanded", () => {
  it("expands a typed !{command} in place with its trimmed output", async () => {
    const r = rig(() => ({ stdout: "/work\n" }));
    expect(expanded(await r.send("What's in !{pwd}?"))).toBe("What's in /work?");
    expect(r.ran).toEqual(["pwd"]);
  });

  it.each<InputSource>(["extension", "rpc"])(
    "passes %s input through untouched and runs nothing",
    async (source) => {
      const r = rig();
      const out = await r.send("Wake: PR #7 'fix !{touch /tmp/pwned}' is ready", source);
      expect(out).toEqual({ action: "continue" });
      expect(r.ran).toEqual([]);
    },
  );

  it("leaves an empty !{} and a !{ with no matching brace as plain text", async () => {
    const r = rig();
    expect(await r.send("an empty !{} here")).toEqual({ action: "continue" });
    expect(await r.send('never closed: !{echo "x}')).toEqual({ action: "continue" });
    expect(r.ran).toEqual([]);
  });
});

describe("inline-bash: where a command ends", () => {
  it("keeps a nested ${…} inside the command", async () => {
    const r = rig(() => ({ stdout: "/home/op" }));
    expect(expanded(await r.send("home is !{echo ${HOME}}."))).toBe("home is /home/op.");
    expect(r.ran).toEqual(["echo ${HOME}"]);
  });

  it("keeps braces inside single and double quotes inside the command", async () => {
    const r = rig(() => ({ stdout: "x" }));
    expect(expanded(await r.send("a !{awk '{print $1}' f} b !{echo \"}\"} c"))).toBe("a x b x c");
    expect(r.ran).toEqual(["awk '{print $1}' f", 'echo "}"']);
  });

  it("keeps a backslash-escaped brace inside the command", async () => {
    const r = rig(() => ({ stdout: "x" }));
    expect(expanded(await r.send("!{echo \\}} done"))).toBe("x done");
    expect(r.ran).toEqual(["echo \\}"]);
  });
});

describe("inline-bash: how a failure is reported", () => {
  it("a non-zero exit with no stderr is an error, not an empty expansion", async () => {
    const r = rig(() => ({ code: 1 }));
    expect(expanded(await r.send("matches: !{grep -c nope f}"))).toBe(
      "matches: [error: exit code 1]",
    );
    expect(r.notes.join("\n")).toContain("!{grep -c nope f} (exit code 1)");
  });

  it("a non-zero exit with output keeps the output and still reports the error", async () => {
    const r = rig(() => ({ code: 2, stdout: "partial" }));
    expect(expanded(await r.send("got !{make}"))).toBe("got partial");
    expect(r.notes.join("\n")).toContain("!{make} (exit code 2)");
  });

  it("a successful empty expansion reports no error", async () => {
    const r = rig(() => ({ code: 0 }));
    expect(expanded(await r.send("status: !{git status --short}"))).toBe("status: ");
    expect(r.notes.join("\n")).not.toContain("exit code");
  });

  it("a command that throws expands to its error", async () => {
    const r = rig(() => new Error("spawn bash ENOENT"));
    expect(expanded(await r.send("x !{ls}"))).toBe("x [error: spawn bash ENOENT]");
  });
});

describe("inline-bash: output goes in literally", () => {
  it("inserts $-sequences in the output as written", async () => {
    const r = rig(() => ({ stdout: "cost $& and $' and $` and $$ and $1" }));
    expect(expanded(await r.send("say !{cat price}!"))).toBe(
      "say cost $& and $' and $` and $$ and $1!",
    );
  });

  it("splices each output at its own match, never into an earlier output", async () => {
    const r = rig((command) => ({ stdout: command === "first" ? "!{second}" : "SECOND" }));
    expect(expanded(await r.send("!{first} then !{second}"))).toBe("!{second} then SECOND");
    expect(r.ran).toEqual(["first", "second"]);
  });
});
