// The voice of Claude Code, for the fake in play.mjs. Its lines are recorded ones
// (tests/fixtures/cli-engine/claude-*.jsonl) with the script's words and figures put
// in, so the adapter is tested on the lines the real one prints.
//
// It has Claude Code's habits, the ones an adapter must reckon with:
//   - `@path` in the message is replaced by the file, unless an environment variable
//     says not to; a message that begins with `/` is a command, which it answers itself,
//     with success and no turn of the model;
//   - it has tools of its own, and the person's servers, unless told to have none;
//   - it starts a tool call while the message that asks for it is still being written;
//   - its closing figures are the whole session's, also after a resume;
//   - interrupted, it closes the message it was cut in, counts it by estimate, says what
//     the turn cost, and can go on from there; terminated, it says nothing;
//   - it says "rejected" of the plan's window also while credits pay for the work;
//   - it leaves a folder in its temporary folder, named after the one it runs in, which it
//     never clears.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { play } from "./play.mjs";

const FIXTURES = join(import.meta.dirname, "..", "..", "fixtures", "cli-engine");

/** One recorded line: the first of `file` that `is` picks. */
function recorded(file, is) {
  const lines = readFileSync(join(FIXTURES, `claude-${file}.jsonl`), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const line = lines.find(is);
  if (line === undefined) throw new Error(`no such line in claude-${file}.jsonl`);
  return line;
}
const event = (type, more = () => true) =>
  recorded("tool-turn", (l) => l.type === "stream_event" && l.event.type === type && more(l.event));
const result = (l) => l.type === "result";

/** The error words of a failed request, by the kind they are read as. */
const ERRORS = {
  rate_limited: { error: "rate_limit", api_error_status: 429 },
  overloaded: { error: "overloaded", api_error_status: 529 },
  transport: { error: "server_error", api_error_status: null },
  auth: { error: "authentication_failed", api_error_status: 401 },
  model_refused: { error: "model_not_found", api_error_status: 404 },
  usage_limit: { error: "rate_limit", api_error_status: 429 },
  other: { error: "invalid_request", api_error_status: 400 },
};

/** Every flag used here that the real one has, and whether a value follows it. */
const FLAGS = {
  "-p": false,
  "--restricted": false,
  "--strict-mcp-config": false,
  "--verbose": false,
  "--include-partial-messages": false,
  "--no-session-persistence": false,
  "--system-prompt-file": true,
  "--append-system-prompt": true,
  "--tools": true,
  "--mcp-config": true,
  "--setting-sources": true,
  "--allowedTools": true,
  "--permission-mode": true,
  "--permission-prompts": true,
  "--output-format": true,
  "--model": true,
  "--effort": true,
  "--max-budget-usd": true,
  "--session-id": true,
  "--resume": true,
};

/** The command line as { flags, words }, or an end like the real one's. */
function parsed(argv) {
  const flags = {};
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("-")) words.push(arg);
    else if (!(arg in FLAGS)) {
      process.stderr.write(`error: unknown option '${arg}'\n`);
      process.exit(1);
    } else flags[arg] = FLAGS[arg] ? argv[++i] : true;
  }
  return { flags, words };
}

function voiceOf(state, kept) {
  return {
    figures: "session",
    first: ["server/discover"],
    meta: (id) => ({ "claudecode/toolUseId": id }),
    read(argv, io) {
      if (argv[0] === "--version") return { kind: "version" };
      const { flags, words } = parsed(argv.filter((a) => a !== "--yes"));
      if (words[0] === "purge") return { kind: "forget", work: words[1] };
      if (words.join(" ") === "auth status") return { kind: "login" };
      if (flags["-p"] === undefined) return { kind: "other" };
      const temporary = join(io.env.CLAUDE_CODE_TMPDIR || tmpdir(), "claude-1000");
      mkdirSync(join(temporary, process.cwd().replaceAll("/", "-")), { recursive: true });
      const message = io.stdin();
      const { qcr } = JSON.parse(io.file(flags["--mcp-config"])).mcpServers;
      return {
        kind: "turn",
        message,
        systemPrompt: io.file(flags["--system-prompt-file"]),
        model: flags["--model"] ?? null,
        effort: flags["--effort"] ?? null,
        session: flags["--no-session-persistence"]
          ? null
          : {
              id: flags["--resume"] ?? flags["--session-id"],
              resume: flags["--resume"] !== undefined,
            },
        server: qcr ?? null,
        capUsd: flags["--max-budget-usd"] === undefined ? null : Number(flags["--max-budget-usd"]),
        // A command is read whatever that variable says.
        readsMessage: message.startsWith("/") || !io.env.CLAUDE_CODE_DISABLE_ATTACHMENTS,
        extra: [
          ...(flags["--tools"] === "" ? [] : ["Bash", "Read"]),
          ...(flags["--strict-mcp-config"] ? [] : ["mcp__person__search"]),
        ],
      };
    },
    version: (v, out) => void out(`${v} (Claude Code)`),
    login({ in: loggedIn, ...more }, out) {
      const { env } = process;
      const key = env.ANTHROPIC_API_KEY;
      const cloud = ["BEDROCK", "VERTEX", "FOUNDRY"].find((c) => env[`CLAUDE_CODE_USE_${c}`]);
      const token = env.ANTHROPIC_AUTH_TOKEN || env.CLAUDE_CODE_OAUTH_TOKEN;
      const other = key || cloud || token;
      out(
        JSON.stringify(
          {
            loggedIn: loggedIn || Boolean(other),
            authMethod: loggedIn ? "claude.ai" : "none",
            apiProvider: cloud?.toLowerCase() ?? "firstParty",
            email: "person@example.com",
            orgId: "00000000-0000-4000-8000-0000000000aa",
            orgName: "Example Organisation",
            // Named only for the login it runs on, and that one behind a gateway too.
            ...(loggedIn && !other ? { subscriptionType: "max", ...more } : {}),
          },
          null,
          2,
        ),
      );
      return loggedIn || other ? 0 : 1;
    },
    forgot({ found, works }, out) {
      if (found && works) {
        out("Purged 1 item.");
        return 0;
      }
      process.stderr.write(
        found
          ? "Could not delete 1 item: permission denied\n"
          : "No Claude Code project data found for this folder.\n",
      );
      return 1;
    },
    turn: (ask, out) => turn(ask, (line) => out(JSON.stringify(line)), state, kept),
  };
}

function turn(ask, say, state, kept) {
  let session = ask.session?.id;
  let model = ask.model;
  let messages = 0;
  /** The message being written. */
  let open = null;
  const stream = (line, event) =>
    say({ ...line, session_id: session, event: { ...line.event, ...event } });
  const start = event("message_start");
  const begin = (tokens) => {
    if (open !== null) return;
    open = { id: `msg_${process.pid}_${++messages}`, blocks: 0 };
    stream(start, {
      message: { ...start.event.message, id: open.id, model, usage: usageOf(tokens, 1) },
    });
  };
  const usageOf = (t, output) => ({
    input_tokens: t.input,
    cache_creation_input_tokens: t.cacheWrite,
    cache_read_input_tokens: t.cacheRead,
    output_tokens: output,
  });
  const assistant = recorded("tool-turn", (l) => l.type === "assistant");
  const block = (content) =>
    say({
      ...assistant,
      session_id: session,
      message: { ...assistant.message, id: open.id, model, content: [content] },
    });
  const init = ({ id, model: runs, tools, offers }) => {
    session = id;
    model = runs;
    say({
      ...recorded("tool-turn", (l) => l.subtype === "init"),
      session_id: id,
      model: runs,
      apiKeySource: process.env.ANTHROPIC_API_KEY
        ? "ANTHROPIC_API_KEY"
        : (state.login?.apiKeySource ?? "none"),
      tools: [...tools.map((t) => `mcp__qcr__${t}`), ...ask.extra, ...offers],
    });
  };
  /** A message of its own making: an error, or its answer to a command. */
  const synthetic = (words, more) => {
    const line = recorded("unknown-model", (l) => l.type === "assistant");
    say({
      ...line,
      session_id: session,
      message: { ...line.message, content: [{ type: "text", text: words }] },
      ...more,
    });
  };
  const close = (line, { tokens, usd }, more) => {
    const used = tokens.input + tokens.output > 0;
    say({
      ...line,
      session_id: session,
      total_cost_usd: usd,
      modelUsage: used
        ? {
            [model]: {
              inputTokens: tokens.input,
              outputTokens: tokens.output,
              cacheReadInputTokens: tokens.cacheRead,
              cacheCreationInputTokens: tokens.cacheWrite,
              costUSD: usd,
              costBasis: "list",
            },
          }
        : {},
      ...more,
    });
  };
  const limits = recorded("limit-reached", (l) => l.type === "rate_limit_event");
  const limit = (info) => say({ ...limits, session_id: session, rate_limit_info: info });

  return {
    signedOut() {
      init({ id: session ?? "none", model: model ?? "house", tools: [], offers: [] });
      const line = recorded("signed-out", (l) => l.type === "assistant");
      say({ ...line, session_id: session });
      say({ ...recorded("signed-out", result), session_id: session });
      return 1;
    },
    started: init,
    delta(text) {
      begin({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      stream(event("content_block_delta"), { index: 0, delta: { type: "text_delta", text } });
    },
    async message({ text, calls, tokens }, midway) {
      const begun = open !== null;
      begin(tokens);
      if (text !== "") {
        if (!begun)
          stream(event("content_block_delta"), { index: 0, delta: { type: "text_delta", text } });
        block({ type: "text", text });
        stream(event("content_block_stop"), { index: open.blocks++ });
      }
      for (const c of calls) {
        const name = c.stray ? c.tool : `mcp__qcr__${c.tool}`;
        const content = { type: "tool_use", id: c.id, name, input: c.args ?? {} };
        stream(event("content_block_start"), {
          index: open.blocks,
          content_block: { ...content, input: {} },
        });
        block(content);
        stream(event("content_block_stop"), { index: open.blocks++ });
      }
      // The calls are running, and the message is not complete yet.
      await midway();
      stream(event("message_delta"), { usage: usageOf(tokens, tokens.output) });
      stream(event("message_stop"));
      open = null;
      say({
        ...recorded("tool-turn", (l) => l.type === "rate_limit_event"),
        session_id: session,
      });
    },
    retry({ attempt, kind }) {
      const { error, api_error_status } = ERRORS[kind];
      say({
        ...recorded("overloaded", (l) => l.subtype === "api_retry"),
        session_id: session,
        attempt,
        error,
        error_status: api_error_status,
      });
    },
    // The one line that was never recorded: the documented shape.
    compacted: () =>
      say({
        type: "system",
        subtype: "compact_boundary",
        session_id: session,
        compact_metadata: { trigger: "auto", pre_tokens: 100_000 },
      }),
    limit: ({ state: what, resetsAt }) =>
      limit({
        ...recorded(`limit-${what}`, (l) => l.type === "rate_limit_event").rate_limit_info,
        ...(resetsAt !== undefined ? { resetsAt: Math.floor(resetsAt / 1000) } : {}),
      }),
    ended({ ok, text, kind, capped, byItself, tokens, usd }) {
      const figures = { tokens, usd };
      if (ok) {
        close(recorded("tool-turn", result), figures, { result: text });
        return 0;
      }
      if (capped) {
        close(recorded("budget", result), figures);
        return 1;
      }
      if (byItself) {
        synthetic(text, { error: undefined });
        close(recorded("context", result), figures, { result: text });
        return 0;
      }
      if (kind === "usage_limit") limit(limits.rate_limit_info);
      const { error, api_error_status } = ERRORS[kind];
      synthetic(text, { error, api_error_status });
      close(recorded("unknown-model", result), figures, { result: text, api_error_status });
      return 1;
    },
    interrupted({ tokens, usd }) {
      const cut = open === null ? { output: 0, usd: 0 } : { output: 4, usd: 0.004 };
      const figures = {
        tokens: { ...tokens, output: tokens.output + cut.output },
        usd: usd + cut.usd,
      };
      if (open !== null) {
        stream(event("message_delta"), { usage: usageOf(tokens, cut.output) });
        stream(event("message_stop"));
        // The player adds up whole messages. The one that was cut counts as well.
        if (ask.session) kept({ id: session, heard: [ask.message], ...figures });
      }
      close(recorded("interrupted-call", result), figures);
      return 0;
    },
  };
}

export const main = (home) => {
  let state = {};
  try {
    state = JSON.parse(readFileSync(join(home, "state.json"), "utf8"));
  } catch {
    // as it is out of the box
  }
  /** Write a session down as the player does, over what that has: in its folder, by its id. */
  const kept = (own) => {
    const file = join(home, "sessions", `${own.id}.json`);
    const { heard = own.heard } = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    writeFileSync(file, JSON.stringify({ work: process.cwd(), ...own, heard }));
  };
  return play(home, voiceOf(state, kept));
};
