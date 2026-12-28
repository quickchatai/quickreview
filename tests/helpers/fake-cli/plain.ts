// Two adapters for a CLI that does not exist (plain.mjs speaks for it), each as poor
// as the contract allows in another way, so that every gap a CLI may declare and
// every answer a login check may give is run by some test. They live here and never in
// the product's list.
import { join } from "node:path";
import type { ProviderErrorKind } from "@quickchatai/pi-quickreview/src/modelerrors.js";
import type {
  CliAdapter,
  CliCall,
  CliEvent,
  CliStart,
  CliTokens,
  CliTurn,
} from "../../../src/engine/cli/contract.js";
import type { CliFake } from "../cli-conformance.js";

const KINDS: Readonly<Record<string, ProviderErrorKind>> = {
  plan_used_up: "usage_limit",
  slow_down: "rate_limited",
  bad_login: "auth",
  no_such_model: "model_refused",
  busy: "overloaded",
  line_dropped: "transport",
};

interface Line {
  hello?: { session: string; model?: string; tools?: string[] };
  typing?: string;
  text?: string;
  tokens?: CliTokens;
  tool?: { name: string; input: unknown };
  again?: number;
  code?: string;
  squeezed?: true;
  plan?: "reached" | "billed";
  until?: number;
  done?: {
    ok: boolean;
    text: string;
    code?: string;
    stopped?: "money";
    by?: string;
    of: "turn" | "session";
    tokens: CliTokens;
    usd?: number;
  };
}

const toolOf = (name: string): Pick<CliCall, "tool" | "ours"> =>
  name.startsWith("qcr/") ? { tool: name.slice(4), ours: true } : { tool: name, ours: false };

const failure = (code: string | undefined, text: string) => ({
  kind: KINDS[code ?? ""] ?? ("other" as const),
  text,
});

function eventsOf(raw: string): CliEvent[] {
  // It prints other things too; only its own lines are read.
  if (!raw.startsWith("{")) return [];
  const l = JSON.parse(raw) as Line;
  if (l.hello)
    return [
      {
        type: "session",
        id: l.hello.session,
        ...(l.hello.model !== undefined ? { model: l.hello.model } : {}),
        ...(l.hello.tools ? { tools: l.hello.tools.map(toolOf) } : {}),
      },
    ];
  if (l.typing !== undefined) return [{ type: "delta", kind: "text", text: l.typing }];
  if (l.tool) {
    const call: CliCall = { id: null, ...toolOf(l.tool.name), args: l.tool.input };
    return [{ type: "message", text: "", calls: [call], tokens: null }];
  }
  if (l.text !== undefined)
    return [{ type: "message", text: l.text, calls: [], tokens: l.tokens ?? null }];
  if (l.again !== undefined)
    return [{ type: "retry", attempt: l.again, failure: failure(l.code, "trying again") }];
  if (l.squeezed) return [{ type: "compaction" }];
  if (l.plan)
    return [
      {
        type: "limit",
        state: l.plan,
        ...(l.until !== undefined ? { resetsAt: l.until } : {}),
        text: l.plan === "reached" ? "your plan is used up" : "your plan now bills for this",
      },
    ];
  if (!l.done) return [];
  const { ok, text, code, stopped, by, of, tokens, usd } = l.done;
  return [
    {
      type: "end",
      ok: ok && by === undefined,
      text,
      ...(ok ? {} : { failure: failure(code, by ? `it answered by itself: ${text}` : text) }),
      ...(stopped ? { capped: true } : {}),
      tokens,
      costUsd: usd ?? null,
      totals: of,
    },
  ];
}

function start(t: CliTurn): CliStart {
  const named = t.model !== null;
  return {
    args: [
      "run",
      "--literal",
      ...["--prompt", join(t.dir, "prompt.txt")],
      ...(t.systemPrompt !== "" ? ["--instructions", join(t.dir, "instructions.txt")] : []),
      ...(named ? ["--model", t.model!] : []),
      ...(t.effort !== null ? ["--effort", t.effort] : []),
      ...(t.capUsd !== null ? ["--most", String(t.capUsd)] : []),
      ...(t.session === null
        ? ["--no-history"]
        : t.session.resume
          ? ["--continue", t.session.id]
          : []),
    ],
    files: {
      "prompt.txt": t.message,
      ...(t.systemPrompt !== ""
        ? { "instructions.txt": `${t.systemPrompt}\n\nYour tools work in the folder <cwd> names.` }
        : {}),
      "work/tools.json": JSON.stringify({
        qcr: { start: [t.server.command, ...t.server.args], env: t.server.env },
      }),
    },
  };
}

const both = {
  name: "Plain",
  command: "plain",
  versions: ">=1.0.0",
  leftTools: [{ tool: "clock", heldBy: "it tells the time" }],
  efforts: [],
  toolResultChars: 20_000,
  start,
  reader: () => eventsOf,
  failure: (exit) =>
    /not signed in/.test(exit.stderr) ? { kind: "auth", text: exit.stderr.trim() } : null,
} satisfies Partial<CliAdapter>;

/** No dollars, no model name, no effort, no way to forget. */
export const plain: CliAdapter = {
  ...both,
  id: "plain",
  lacks: {
    cost: "Plain does not tell what a turn costs, so there is no price and no dollar limit.",
    model: "Plain does not say which model it runs.",
    effort: "Plain runs every model at its own level.",
    forget: "Plain keeps a transcript of each review; `plain history` lists them.",
  },
  reaches: ["your own instructions file in Plain's folder"],
  passEnv: () => ["PLAIN_HOME"],
  credentialPaths: (env, home) => [env["PLAIN_HOME"] ?? join(home, ".plain")],
  login: async (run, { model }) =>
    (await run(["whoami"])).code === 0
      ? { in: true, subscription: null, model, how: "signed in with Plain" }
      : { in: false, how: "run `plain login`" },
};

/** Takes no instructions, cannot say whether it is signed in, and wants a model named. */
export const plainNamed: CliAdapter = {
  ...both,
  id: "plainnamed",
  lacks: {
    "system-prompt": "Plain keeps its own instructions; ours go on top of the first message.",
    "login-check": "Plain cannot say whether it is signed in: `plain whoami` asks you.",
  },
  reaches: [],
  efforts: ["low", "high"],
  passEnv: (env) => ["PLAIN_HOME", ...(env["PLAIN_CLOUD"] ? ["PLAIN_CLOUD", "CLOUD_*"] : [])],
  credentialPaths: (env, home) => [env["PLAIN_HOME"] ?? join(home, ".plain")],
  login: (_run, { model }) =>
    Promise.resolve(
      model === null
        ? { in: "model-needed", how: "name one with --model" }
        : { in: "unknown", model, why: "Plain has no login check" },
    ),
  async forget(run, work) {
    const { code } = await run(["history", "clear", work]);
    return code === 0 ? null : `plain history clear ${work}`;
  },
};

export const plainFake: CliFake = {
  module: "plain.mjs",
  command: "plain",
  model: null,
  figures: ["session", "turn"],
  listsTools: false,
  pricesInterrupted: false,
  loginFiles: [".plain/token"],
  silentOn: ["retry", "compaction", "reset"],
};

export const plainNamedFake: CliFake = {
  ...plainFake,
  build: "named",
  model: "house-large",
  listsTools: true,
  pricesInterrupted: true,
  silentOn: ["billed"],
  // The one of the two that tells what a turn cost.
  waitsOut: true,
};
