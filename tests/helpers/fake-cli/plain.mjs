// The voice of a CLI that is none: `plain`, made to be as unlike a well-equipped one
// as the adapter contract allows. It names its own sessions, reads its message from a
// file, finds its tool server in a file in the folder it runs in, tells of a tool call
// on a line of its own and without an id, and prints only to stderr when it is not
// signed in. In its message it reads `@file`, `/command` and `!command`, unless told
// `--literal`.
//
// Two builds of it:
//   (none)     no dollars, no model name, no effort, no way to forget a session; its
//              token figures are the whole session's; one tool it cannot switch off;
//              no word of a retry, of a shortened context, or of when a plan resets
//   "named"    takes no instructions and cannot say whether it is signed in; runs only
//              with a model named; lists its tools, tells dollars by turn, still says
//              what it spent when it is interrupted, and clears its history when asked;
//              prints its words before it runs the calls; no word when a plan bills
import { join } from "node:path";
import { play } from "./play.mjs";

const line = (o) => JSON.stringify(o);

/** What it calls a failure of each kind. */
const CODES = {
  usage_limit: "plan_used_up",
  rate_limited: "slow_down",
  auth: "bad_login",
  model_refused: "no_such_model",
  overloaded: "busy",
  transport: "line_dropped",
  other: "odd",
};

function voiceOf(named) {
  return {
    names: true,
    figures: named ? "turn" : "session",
    read(argv, io) {
      const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
      if (argv[0] === "--version") return { kind: "version" };
      if (argv[0] === "whoami" && !named) return { kind: "login" };
      if (argv[0] === "history" && argv[1] === "clear" && named)
        return { kind: "forget", work: argv[2] };
      if (argv[0] !== "run") return { kind: "other" };
      const tools = JSON.parse(io.file(join(io.cwd, "tools.json"))).qcr;
      return {
        kind: "turn",
        message: io.file(flag("--prompt")),
        systemPrompt: named ? null : io.file(flag("--instructions")),
        model: flag("--model"),
        effort: flag("--effort"),
        session: argv.includes("--no-history")
          ? null
          : { id: flag("--continue"), resume: argv.includes("--continue") },
        server: { command: tools.start[0], args: tools.start.slice(1), env: tools.env },
        capUsd: flag("--most") === null ? null : Number(flag("--most")),
        readsMessage: !argv.includes("--literal"),
      };
    },
    version: (v, out) => void out(`plain ${v}`),
    login(state, out) {
      if (!state.in) {
        process.stderr.write("plain: you are not signed in\n");
        return 4;
      }
      out(`signed in${state.plan ? ` (${state.plan})` : ""}`);
      return 0;
    },
    forgot({ works }) {
      if (works) return 0;
      process.stderr.write("plain: the history is locked\n");
      return 1;
    },
    turn: (ask, out) => ({
      signedOut() {
        process.stderr.write("plain: you are not signed in\n");
        return 4;
      },
      started({ id, model, tools, offers }) {
        const all = [...tools.map((t) => `qcr/${t}`), ...offers, "clock"];
        out(line({ hello: { session: id, ...(named ? { model, tools: all } : {}) } }));
      },
      async message({ text, calls, tokens }, midway) {
        const words = () => {
          if (text !== "") out(line({ text, ...(named ? { tokens } : {}) }));
        };
        if (named) words();
        // Each call once it has begun.
        await midway();
        for (const c of calls)
          out(line({ tool: { name: c.stray ? c.tool : `qcr/${c.tool}`, input: c.args ?? {} } }));
        if (!named) words();
      },
      delta: (text) => out(line({ typing: text })),
      ...(named
        ? {
            retry: ({ attempt, kind }) => out(line({ again: attempt, code: CODES[kind] })),
            compacted: () => out(line({ squeezed: true })),
            limit({ state, resetsAt }) {
              if (state === "reached") out(line({ plan: state, until: resetsAt }));
            },
          }
        : { limit: ({ state }) => out(line({ plan: state })) }),
      ended({ ok, text, kind, capped, byItself, tokens, usd, of }) {
        out(
          line({
            done: {
              ok,
              text,
              ...(kind ? { code: CODES[kind] } : {}),
              ...(capped ? { stopped: "money" } : {}),
              ...(byItself ? { by: "plain" } : {}),
              of,
              tokens,
              ...(named ? { usd } : {}),
            },
          }),
        );
        return ok ? 0 : 1;
      },
      interrupted({ tokens, usd, of }) {
        if (named) out(line({ done: { ok: false, text: "interrupted", of, tokens, usd } }));
        return 130;
      },
    }),
  };
}

export const main = (home, build) => play(home, voiceOf(build === "named"));
