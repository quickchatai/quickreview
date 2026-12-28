// What every fake CLI has in common: it is started as the real one is, speaks real
// MCP to the server it is given, plays a script in place of a model, and writes down
// all it saw. How it reads its command line and how it prints is its voice (plain.mjs
// is one); a voice copies a CLI's format and habits, this file copies none.
//
// A script (install.ts has its types) is what the model and the machine do in one
// start: say something, call tools, fail, hang, spend. The journal has one file per
// start, written again at each step, so that a killed fake has told what it saw.
//
// A voice is an object:
//   read(argv, io)      what this start is asked for: { kind: "version" | "login" |
//                       "forget" (with `work`) | "turn" (below) | "other" }.
//                       io = { env, cwd, stdin(), file(path) }
//     a turn: { message, systemPrompt, model, effort, session: { id, resume } | null,
//               server: { command, args, env } | null, capUsd, readsMessage }
//               `readsMessage`: the CLI looks for mentions and commands in it
//   version(v), login(state), forgot(found)     what the other starts print, and exit with
//   turn(ask, out)      speaks for one turn; `out(line)` prints. Members, all optional
//                       but the first four:
//     signedOut()                           → the exit code; prints what the CLI prints
//     started({ id, model, tools, offers }) the session began
//     message({ text, calls, tokens }, midway)   one model message; await midway() where
//                                           the CLI starts the calls (before the message
//                                           is complete, when it does that)
//     ended({ ok, text, kind, capped, byItself, tokens, usd, of })   → the exit code
//     delta(text), retry({ attempt, kind }), compacted(), limit({ state, resetsAt })
//     interrupted(figures)                  on SIGINT; prints or not → the exit code
//   names                 the CLI names its sessions itself
//   first                 methods it sends before `initialize`
//   meta(callId)          the `_meta` of a tool call
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

/** A file's text, or null when it is not there: whoever else runs may have just removed it. */
const textOf = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
};
const read = (path, or) => {
  const text = textOf(path);
  return text === null ? or : JSON.parse(text);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TOKENS = { input: 100, output: 10, cacheRead: 50, cacheWrite: 5 };
const plus = (a, b) => Object.fromEntries(Object.keys(TOKENS).map((k) => [k, a[k] + b[k]]));

/** The next number, by who makes its folder first: starts at the same moment differ. */
function claim(dir) {
  mkdirSync(dir, { recursive: true });
  for (let n = readdirSync(dir).length; ; n++)
    try {
      mkdirSync(join(dir, String(n)));
      return n;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
}

/** The script for this start: the first unused one that fits the message, and when all
 * are used the last one that fits, again. */
function scriptFor(home, message) {
  const all = read(join(home, "scripts.json"), []);
  const fits = all.map((s, i) => [s, i]).filter(([s]) => !s.when || message.includes(s.when));
  for (const [script, i] of fits)
    try {
      mkdirSync(join(home, `used-${i}`));
      return script;
    } catch {
      // another start has it
    }
  return fits.at(-1)?.[0] ?? { steps: [{ say: "done" }] };
}

/** An MCP client over the stdio of a server started as the CLI was told to. */
function connect({ command, args, env }, ownEnv) {
  const child = spawn(command, args, {
    env: { ...ownEnv, ...env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const waiting = new Map();
  let id = 0;
  let rest = "";
  child.stdout.on("data", (chunk) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    for (const line of lines) {
      const m = JSON.parse(line);
      waiting.get(m.id)?.(m);
      waiting.delete(m.id);
    }
  });
  child.stdin.on("error", () => {});
  const send = (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  return {
    pid: child.pid,
    ask: (method, params = {}) =>
      new Promise((resolve) => {
        waiting.set(id, resolve);
        send({ id: id++, method, params });
      }),
    tell: (method, params = {}) => send({ method, params }),
    close: () => child.stdin.end(),
  };
}

/** What a CLI that reads its message does to it: `@path` becomes the file's text, and
 * a message that begins with `/` (a command of its own) or `!` (one for the shell) is
 * dealt with there and never reaches the model. */
function asRead(message, cwd) {
  if (/^[/!]/.test(message)) return { command: message.split("\n")[0] };
  const text = message.replace(/(^|\s)@(\S+)/g, (all, before, path) => {
    const file = resolve(cwd, path);
    return existsSync(file) ? `${before}${readFileSync(file, "utf8")}` : all;
  });
  return { text };
}

export async function play(home, voice) {
  const argv = process.argv.slice(2);
  const out = (line) => process.stdout.write(`${line}\n`);
  /** End once what was printed is out. */
  const leave = (code) =>
    new Promise(() => process.stdout.write("", () => process.exit(code ?? 0)));
  const stdin = () => {
    try {
      return readFileSync(0, "utf8");
    } catch {
      return "";
    }
  };
  const ask = voice.read(argv, {
    env: process.env,
    cwd: process.cwd(),
    stdin,
    file: (path) => readFileSync(path, "utf8"),
  });
  const state = read(join(home, "state.json"), {});
  const n = claim(join(home, "starts"));
  const seen = {
    kind: ask.kind,
    pid: process.pid,
    argv,
    env: { ...process.env },
    cwd: process.cwd(),
    signals: [],
    results: [],
    // Is this folder on the caller's record already, as it must be before a start?
    recorded:
      state.records !== undefined &&
      existsSync(state.records) &&
      readdirSync(state.records).some((f) =>
        textOf(join(state.records, f))?.includes(JSON.stringify(process.cwd())),
      ),
  };
  /** Written elsewhere and moved into place: the test reads these files as we run. */
  const write = (path, data) => {
    const draft = join(home, `draft-${process.pid}`);
    writeFileSync(draft, JSON.stringify(data));
    renameSync(draft, path);
  };
  const note = (more) => {
    Object.assign(seen, more);
    write(join(home, "starts", String(n), "seen.json"), seen);
  };
  note();

  const sessions = join(home, "sessions");
  mkdirSync(sessions, { recursive: true });
  switch (ask.kind) {
    case "version":
      return leave(voice.version(state.version ?? "1.0.0", out));
    case "login":
      return leave(voice.login({ in: true, ...state.login }, out));
    case "forget": {
      note({ work: ask.work });
      while (read(join(home, "state.json"), {}).forgetsSlowly) {
        if (!seen.hangs) note({ hangs: true });
        await sleep(20);
      }
      note({ hangs: false });
      const mine = readdirSync(sessions).filter(
        (f) => read(join(sessions, f), {}).work === ask.work,
      );
      if (state.forgets !== false) for (const f of mine) rmSync(join(sessions, f));
      return leave(voice.forgot({ found: mine.length > 0, works: state.forgets !== false }, out));
    }
    case "turn":
      break;
    default:
      process.stderr.write(`no such command: ${argv.join(" ")}\n`);
      return leave(2);
  }

  const speaks = voice.turn(ask, out);
  if (state.login?.in === false) return leave(speaks.signedOut());
  const script = scriptFor(home, ask.message);
  const deaf = script.steps.some((s) => s.hang === "deaf");

  // The CLI's own session: found by its id, or begun.
  const file = (id) => join(sessions, `${id}.json`);
  const old = ask.session?.resume ? read(file(ask.session.id), null) : null;
  if (ask.session?.resume && old === null) {
    process.stderr.write(`no session ${ask.session.id}\n`);
    return leave(1);
  }
  const id = old?.id ?? (voice.names || !ask.session ? randomUUID() : ask.session.id);
  const kept = old ?? { id, work: process.cwd(), heard: [], tokens: { ...TOKENS }, usd: 0 };
  if (old === null) for (const k of Object.keys(TOKENS)) kept.tokens[k] = 0;
  const turn = { tokens: Object.fromEntries(Object.keys(TOKENS).map((k) => [k, 0])), usd: 0 };
  const keep = () => {
    if (ask.session) write(file(id), kept);
  };
  const figures = () => {
    const of = script.figures ?? voice.figures;
    const from = of === "session" ? kept : turn;
    return { of, tokens: from.tokens, usd: from.usd };
  };
  const spend = (usd, tokens = TOKENS) => {
    for (const sum of [kept, turn]) {
      sum.usd = Math.round((sum.usd + usd) * 1e6) / 1e6;
      sum.tokens = plus(sum.tokens, tokens);
    }
    note({ spent: turn.usd });
    keep();
  };

  let last = "";
  const hang = () => {
    note({ hangs: true });
    return new Promise(() => setInterval(() => {}, 1_000));
  };
  const end = async (how) => {
    const code = speaks.ended({ ok: true, text: last, ...figures(), ...how });
    if (script.stays) await hang();
    return leave(code);
  };
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ])
    process.on(signal, () => {
      note({ signals: [...seen.signals, signal] });
      if (deaf) return;
      // Only the first is met with a word; a process told to go says nothing.
      void leave(signal === "SIGINT" ? (speaks.interrupted?.(figures()) ?? code) : code);
    });

  // As the model reads it.
  const message = ask.readsMessage ? asRead(ask.message, process.cwd()) : { text: ask.message };
  note({
    message: message.text ?? null,
    systemPrompt: ask.systemPrompt,
    model: ask.model,
    effort: ask.effort,
    session: ask.session,
    capUsd: ask.capUsd,
    id,
    heard: kept.heard,
  });
  kept.heard = [...kept.heard, message.text ?? ""];

  let mcp;
  let tools = [];
  if (ask.server && script.server !== false) {
    mcp = connect(ask.server, process.env);
    for (const method of voice.first ?? []) await mcp.ask(method);
    await mcp.ask("initialize", { protocolVersion: "2025-11-25", capabilities: {} });
    mcp.tell("notifications/initialized");
    tools = (await mcp.ask("tools/list")).result.tools;
    note({ served: tools, serverPid: mcp.pid });
  }
  speaks.started?.({
    id,
    model: ask.model ?? state.model ?? "house",
    tools: tools.map((t) => t.name),
    offers: script.offers ?? [],
  });
  if (message.command !== undefined)
    return end({ ok: false, byItself: true, text: `unknown command ${message.command}` });

  /** One call of our tools, with its result written down. */
  const call = async ({ tool, args = {} }, callId) => {
    const answer = await mcp.ask("tools/call", {
      name: tool,
      arguments: args,
      _meta: { progressToken: callId, ...voice.meta?.(callId) },
    });
    const { result, error } = answer;
    note({
      results: [
        ...seen.results,
        {
          tool,
          args,
          isError: result?.isError ?? true,
          text: (result?.content ?? [])
            .map((c) => c.text ?? `[${c.type}]`)
            .join("\n")
            .concat(error ? `error ${error.code}` : ""),
        },
      ],
    });
  };

  let retried = 0;
  for (const step of script.steps) {
    if (step.wait) await sleep(step.wait);
    if (step.print !== undefined) out(step.print);
    if (step.delta !== undefined) speaks.delta?.(step.delta);
    if (step.retry) speaks.retry?.({ attempt: ++retried, kind: step.retry });
    if (step.compact) speaks.compacted?.();
    if (step.limit) speaks.limit?.({ state: step.limit, resetsAt: step.resetsAt });
    if (step.local !== undefined) return end({ ok: false, byItself: true, text: step.local });
    if (step.say !== undefined || step.call) {
      const calls = (step.call ?? []).map((c) => ({ ...c, id: `call-${randomUUID()}` }));
      const ours = calls.filter((c) => !c.stray);
      const running = [];
      const midway = async () => {
        // The first is done, and the second has begun, before the message is complete.
        for (const c of ours) {
          running.push(call(c, c.id));
          if (running.length === 1) await running[0];
        }
        await sleep(20);
      };
      if (step.cut) {
        // Stopped in the middle of a message that has asked for its calls already.
        speaks.delta?.(step.say ?? "");
        await midway();
        await Promise.all(running);
        return leave(step.cut);
      }
      const tokens = step.tokens ?? TOKENS;
      last = step.say ?? "";
      // From here on it can be continued: a CLI may print the words before it runs the calls.
      keep();
      await speaks.message({ text: last, calls, tokens }, midway);
      spend(step.usd ?? 0.01, tokens);
      await Promise.all(running);
    }
    if (step.spend !== undefined) {
      const usd = step.spend === "all" ? (ask.capUsd ?? 1) : step.spend;
      await speaks.message({ text: "spent", calls: [], tokens: TOKENS }, async () => {});
      last = "spent";
      spend(usd);
    }
    if (ask.capUsd !== null && ask.capUsd !== undefined && turn.usd >= ask.capUsd)
      return end({ ok: false, capped: true });
    if (step.fail) return end({ ok: false, kind: step.fail, text: step.text ?? "it failed" });
    if (step.hang) await hang();
    if (step.exit !== undefined) {
      process.stderr.write(step.stderr ?? "");
      return leave(step.exit);
    }
  }
  mcp?.close();
  return end({});
}
