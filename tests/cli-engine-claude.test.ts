// Claude Code's adapter: the conformance suite on a fake that prints its recorded
// lines, and what is particular to it, against the recorded lines themselves
// (tests/fixtures/cli-engine/claude-*.jsonl).
//
// The lines come from real turns on the cheapest model. The ones a used-up plan, a
// billed call and a failing server give come from the real program too, talking to a
// stand-in for the API on the same machine. Every id, path, name and time in them was
// replaced.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { providerErrorKind } from "@quickchatai/pi-quickreview/src/modelerrors.js";
import { claude } from "../src/engine/cli/adapters/claude.js";
import type {
  CliEvent,
  CliExit,
  CliLogin,
  CliTurn,
  Env,
  RunOnce,
} from "../src/engine/cli/contract.js";
import { failureText } from "../src/engine/cli/session.js";
import { cliConformance } from "./helpers/cli-conformance.js";
import { claudeFake } from "./helpers/fake-cli/claude.js";

cliConformance("Claude Code", { adapter: claude, fake: claudeFake });

type Line = Record<string, unknown> & { type: string };
type End = Extract<CliEvent, { type: "end" }>;

const recorded = (name: string): string[] =>
  readFileSync(join(import.meta.dirname, "fixtures", "cli-engine", `claude-${name}.jsonl`), "utf8")
    .trim()
    .split("\n");

const lines = (name: string): Line[] => recorded(name).map((l) => JSON.parse(l) as Line);

function read(from: string | readonly Line[]): CliEvent[] {
  const reader = claude.reader();
  const all = typeof from === "string" ? recorded(from) : from.map((l) => JSON.stringify(l));
  return all.flatMap((line) => reader(line));
}
const endOf = (from: string | readonly Line[]): End => read(from).at(-1) as End;
const messages = (from: string | readonly Line[]) => read(from).filter((e) => e.type === "message");

// ---- starting a turn ----------------------------------------------------------------

describe("a turn of Claude Code", () => {
  const turn = (over: Partial<CliTurn> = {}): CliTurn => ({
    dir: "/s/cli/1",
    work: "/s/cli/1/work",
    model: "claude-example-1",
    effort: "high",
    systemPrompt: "You review code.\n",
    message: "Review this.",
    session: { id: "u-1", resume: false },
    server: {
      name: "qcr",
      command: "/node",
      args: ["-e", "shim"],
      env: { SOCKET: "/t/s" },
      tools: ["read"],
      callTimeoutMs: 4_200_000,
    },
    capUsd: 2.5,
    ...over,
  });
  /** What every start begins with, up to the note on where the tools work. */
  const ALONE = [
    ...["-p", "--restricted", "--setting-sources", ""],
    ...["--system-prompt-file", "/s/cli/1/system.md", "--tools", ""],
    ...["--mcp-config", "/s/cli/1/mcp.json", "--strict-mcp-config"],
    ...["--allowedTools", "mcp__qcr", "--permission-mode", "dontAsk"],
    ...["--permission-prompts", "none", "--output-format", "stream-json"],
    ...["--verbose", "--include-partial-messages", "--append-system-prompt"],
  ];
  const argsAfterNote = (t: CliTurn): readonly string[] => {
    const { args } = claude.start(t);
    expect(args.slice(0, ALONE.length)).toEqual(ALONE);
    expect(args[ALONE.length]).toContain("<cwd>");
    expect(args[ALONE.length]).toContain("what they call `read` is your `mcp__qcr__read`");
    return args.slice(ALONE.length + 1);
  };

  it("has exactly these arguments, for each kind of turn", () => {
    expect(argsAfterNote(turn())).toEqual([
      ...["--model", "claude-example-1", "--effort", "high"],
      ...["--max-budget-usd", "2.5000", "--session-id", "u-1"],
    ]);
    expect(argsAfterNote(turn({ session: { id: "u-1", resume: true }, capUsd: null }))).toEqual([
      ...["--model", "claude-example-1", "--effort", "high", "--resume", "u-1"],
    ]);
    expect(argsAfterNote(turn({ session: null, model: null, effort: null, capUsd: null }))).toEqual(
      ["--no-session-persistence"],
    );
  });

  it("never names a limit above what it was given, nor one of nothing", () => {
    const most = (capUsd: number): string => argsAfterNote(turn({ capUsd }))[5]!;
    expect(most(0.12345)).toBe("0.1234");
    expect(most(0.1)).toBe("0.1000");
    expect(most(15)).toBe("15.0000");
    expect(most(0.00001)).toBe("0.0001");
  });

  it("puts its files beside the folder it runs in and the message on stdin", () => {
    const start = claude.start(turn());
    expect(start.stdin).toBe("Review this.");
    expect(Object.keys(start.files!).sort()).toEqual(["mcp.json", "system.md"]);
    expect(start.files!["system.md"]).toBe("You review code.\n");
    expect(JSON.parse(start.files!["mcp.json"]!)).toEqual({
      mcpServers: {
        qcr: {
          type: "stdio",
          command: "/node",
          args: ["-e", "shim"],
          env: { SOCKET: "/t/s" },
          timeout: 4_200_000,
          alwaysLoad: true,
        },
      },
    });
    expect(start.args.join(" ")).not.toContain("Review this.");
  });

  it("makes text of a message that begins as a command, and leaves every other alone", () => {
    const stdin = (message: string): string => claude.start(turn({ message })).stdin!;
    expect(stdin("/compact now")).toBe("\n/compact now");
    for (const message of [" /compact", "see /compact", "!ls", "#note", "@file", ""])
      expect(stdin(message)).toBe(message);
  });

  it("switches off what would reach the model, or stay behind, by its environment", () => {
    expect(claude.start(turn()).env).toEqual({
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_ARTIFACT: "1",
      CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
      CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO: "1",
      MCP_CONNECT_TIMEOUT_MS: "30000",
      XDG_CACHE_HOME: "/s/cli/1/cache",
      CLAUDE_CODE_TMPDIR: "/s/cli/1/tmp",
    });
  });
});

// ---- the environment and the login's places --------------------------------------------

describe("what Claude Code gets of the environment", () => {
  it("is its own login's variables, and a cloud's only when that cloud is on", () => {
    const always = claude.passEnv({});
    expect(always).toContain("ANTHROPIC_API_KEY");
    expect(always).toContain("CLAUDE_CONFIG_DIR");
    // A person's own opt-out holds in a run of ours too.
    expect(always).toContain("DISABLE_TELEMETRY");
    // It would stop the transcript a second turn needs.
    expect(always).not.toContain("CLAUDE_CODE_SKIP_PROMPT_HISTORY");
    for (const name of ["AWS_*", "GOOGLE_*", "AZURE_*", "ANTHROPIC_MODEL", "CLAUDECODE"])
      expect(always).not.toContain(name);
    for (const off of ["", "0", "false"])
      expect(claude.passEnv({ CLAUDE_CODE_USE_BEDROCK: off })).toEqual(always);
    const on = (env: Env): string[] => claude.passEnv(env).filter((name) => !always.includes(name));
    expect(on({ CLAUDE_CODE_USE_BEDROCK: "1" })).toEqual([
      "ANTHROPIC_BEDROCK_*",
      "AWS_*",
      "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
    ]);
    expect(on({ CLAUDE_CODE_USE_VERTEX: "true" })).toContain("GOOGLE_*");
    expect(on({ CLAUDE_CODE_USE_FOUNDRY: "1" })).toContain("AZURE_*");
  });

  // MUTATION: in claude.ts, leave one name out of PROFILE, or one row out of CLOUDS.
  it("holds whatever makes their own `claude` take another login, so that a review takes the same", () => {
    const always = claude.passEnv({});
    for (const name of [
      "ANTHROPIC_PROFILE",
      "ANTHROPIC_CONFIG_DIR",
      "ANTHROPIC_FEDERATION_RULE_ID",
      "ANTHROPIC_ORGANIZATION_ID",
      "ANTHROPIC_WORKSPACE_ID",
      "ANTHROPIC_SERVICE_ACCOUNT_ID",
      "ANTHROPIC_IDENTITY_TOKEN",
      "ANTHROPIC_IDENTITY_TOKEN_FILE",
      "ANTHROPIC_SCOPE",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_MANTLE",
      "CLAUDE_CODE_USE_ANTHROPIC_AWS",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
      "CLAUDE_CODE_USE_FOUNDRY",
      // Without these a gateway that asks for a certificate takes nobody in.
      "CLAUDE_CODE_CLIENT_CERT",
      "CLAUDE_CODE_CLIENT_KEY",
      "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
    ])
      expect(always).toContain(name);
  });

  it("its login is fenced wherever it may be", () => {
    const usual = ["/h/.claude", "/h/.claude.json", "/h/.config/anthropic"];
    expect(claude.credentialPaths({}, "/h")).toEqual(usual);
    expect(
      claude.credentialPaths(
        { CLAUDE_CONFIG_DIR: "/w/claude", ANTHROPIC_CONFIG_DIR: "/w/a" },
        "/h",
      ),
    ).toEqual(["/w/claude", "/w/a", ...usual]);
    expect(claude.credentialPaths({ CLAUDE_CONFIG_DIR: "not/absolute" }, "/h")).toEqual(usual);
    // The profiles move with the folder every program's settings are in.
    expect(claude.credentialPaths({ XDG_CONFIG_HOME: "/w/config" }, "/h")).toEqual([
      "/w/config/anthropic",
      ...usual,
    ]);
    expect(claude.credentialPaths({ XDG_CONFIG_HOME: "/h/.config" }, "/h").sort()).toEqual(
      [...usual].sort(),
    );
    for (const file of ["ANTHROPIC_IDENTITY_TOKEN_FILE", "CLAUDE_CODE_CLIENT_KEY"])
      expect(claude.credentialPaths({ [file]: "/run/key" }, "/h")).toEqual(["/run/key", ...usual]);
  });

  // MUTATION: in claude.ts `credentialPaths`, leave the clouds out.
  it.each([
    ["BEDROCK", "/h/.aws", "AWS_SHARED_CREDENTIALS_FILE"],
    ["BEDROCK", "/h/.aws", "AWS_CONFIG_FILE"],
    ["MANTLE", "/h/.aws", "AWS_WEB_IDENTITY_TOKEN_FILE"],
    ["ANTHROPIC_AWS", "/h/.aws", "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE"],
    ["VERTEX", "/h/.config/gcloud", "GOOGLE_APPLICATION_CREDENTIALS"],
    ["ANTHROPIC_GOOGLE_CLOUD", "/h/.config/gcloud", "CLOUDSDK_CONFIG"],
    ["FOUNDRY", "/h/.azure", "AZURE_CONFIG_DIR"],
    ["FOUNDRY", "/h/.azure", "AZURE_FEDERATED_TOKEN_FILE"],
    ["FOUNDRY", "/h/.azure", "AZURE_CLIENT_CERTIFICATE_PATH"],
  ])("a cloud's login is fenced while %s is on: %s, and what %s names", (id, folder, name) => {
    const places = (on: string): string[] =>
      claude.credentialPaths({ [`CLAUDE_CODE_USE_${id}`]: on, [name]: "/w/theirs" }, "/h");
    expect(places("1")).toEqual(expect.arrayContaining([folder, "/w/theirs"]));
    expect(places("0")).toEqual(claude.credentialPaths({}, "/h"));
  });

  it("a variable that says there is no login does not close /dev/null to the reviewer", () => {
    const env = { CLAUDE_CODE_USE_BEDROCK: "1", AWS_CONFIG_FILE: "/dev/null" };
    expect(claude.credentialPaths(env, "/h")).not.toContain("/dev/null");
  });
});

// ---- its lines --------------------------------------------------------------------------

describe("Claude Code's lines", () => {
  const SESSION = "11111111-1111-4111-8111-111111111111";

  it("a turn with a tool call", () => {
    expect(read("tool-turn")).toEqual([
      {
        type: "session",
        id: SESSION,
        model: "claude-example-1",
        tools: [
          { tool: "read", ours: true },
          { tool: "slow", ours: true },
        ],
      },
      { type: "delta", kind: "text", text: "Re" },
      { type: "delta", kind: "text", text: "ading a.txt now." },
      {
        type: "message",
        text: "Reading a.txt now.",
        calls: [{ id: "toolu_1", tool: "read", ours: true, args: { path: "a.txt" } }],
        // The output count is the finished message's, not the guess at its start.
        tokens: { input: 2, output: 66, cacheRead: 0, cacheWrite: 1031 },
      },
      { type: "delta", kind: "text", text: "B" },
      { type: "delta", kind: "text", text: "ANANA" },
      {
        type: "message",
        text: "BANANA",
        calls: [],
        tokens: { input: 2, output: 6, cacheRead: 1031, cacheWrite: 78 },
      },
      {
        type: "end",
        ok: true,
        text: "BANANA",
        tokens: { input: 4, output: 72, cacheRead: 1031, cacheWrite: 1109 },
        costUsd: 0.00026851,
        totals: "session",
      },
    ]);
  });

  it("two calls in one message are one message, sent once", () => {
    const [asked, ...rest] = messages("two-calls");
    expect(asked).toMatchObject({
      calls: [
        { id: "toolu_1", tool: "read", args: { path: "a.txt" } },
        { id: "toolu_2", tool: "read", args: { path: "b.txt" } },
      ],
    });
    expect(rest).toHaveLength(1);
  });

  // MUTATION: in claude.ts, close the message at `message_stop` whatever is missing.
  it("a message is the same whether its whole parts come before its end or after it", () => {
    const all = lines("two-calls");
    const late: Line[] = [];
    let held: Line[] = [];
    for (const l of all) {
      if (l.type === "assistant") held.push(l);
      else late.push(l);
      if ((l["event"] as Line | undefined)?.type === "message_stop") {
        late.push(...held);
        held = [];
      }
    }
    expect(late).not.toEqual(all);
    expect(read(late)).toEqual(read(all));
  });

  it("without a stream a message ends where the next one begins, and names no tokens", () => {
    const plain = lines("tool-turn").filter((l) => l.type !== "stream_event");
    expect(messages(plain)).toEqual(
      // Nobody says then what one message used. The end says it for all of them.
      messages("tool-turn").map((m) => ({ ...m, tokens: null })),
    );
    expect(endOf(plain).tokens).toEqual({
      input: 4,
      output: 72,
      cacheRead: 1031,
      cacheWrite: 1109,
    });
  });

  it("thinking is told apart from the answer, and is no part of it", () => {
    const [init, status, start, , piece] = lines("tool-turn");
    const thought = structuredClone(piece!);
    (thought["event"] as Record<string, unknown>)["delta"] = {
      type: "thinking_delta",
      thinking: "hm",
    };
    expect(read([init!, status!, start!, thought]).at(-1)).toEqual({
      type: "delta",
      kind: "thinking",
      text: "hm",
    });
  });

  it("a tool that is not ours is named as it is, in the list and in a call", () => {
    const changed = recorded("tool-turn").map(
      (l) => JSON.parse(l.replaceAll("mcp__qcr__read", "Bash")) as Line,
    );
    expect(read(changed)[0]).toMatchObject({ tools: [{ tool: "Bash", ours: false }, {}] });
    expect(messages(changed)[0]).toMatchObject({ calls: [{ tool: "Bash", ours: false }] });
    // A tool that runs at the API and never comes to us is a call all the same.
    const atTheApi = recorded("tool-turn").map(
      (l) =>
        JSON.parse(
          l
            .replaceAll('"tool_use","id"', '"server_tool_use","id"')
            .replaceAll("mcp__qcr__read", "web_search"),
        ) as Line,
    );
    expect(messages(atTheApi)[0]).toMatchObject({ calls: [{ tool: "web_search", ours: false }] });
  });

  it("the figures after a resume are the whole session's, and are said to be", () => {
    const end = endOf("resumed-turn");
    expect(end).toMatchObject({ ok: true, costUsd: 0.0002864, totals: "session" });
    expect(end.tokens).toEqual({ input: 8, output: 78, cacheRead: 2140, cacheWrite: 1126 });
    expect(end.costUsd!).toBeGreaterThan(endOf("tool-turn").costUsd!);
  });

  it("a turn the money ran out on says so, with what it cost", () => {
    expect(endOf("budget")).toMatchObject({ ok: false, capped: true, costUsd: 0.00004351 });
    expect(messages("budget")).toHaveLength(1);
  });

  it("an interrupted turn still says what it cost, cut in a call or in its text", () => {
    for (const name of ["interrupted-call", "interrupted-text"]) {
      const end = endOf(name);
      expect(end).toMatchObject({
        ok: false,
        failure: { kind: "other", text: "the turn was stopped" },
      });
      expect(end.costUsd).toBeGreaterThan(0);
    }
    expect(messages("interrupted-text")[0]).toMatchObject({
      text: expect.stringMatching(/^one, two, three/),
    });
  });

  // MUTATION: in claude.ts `failureOf`, leave `num_turns` out.
  it("an answer it gave without the model is no answer, though it calls it a success", () => {
    expect(lines("context").at(-1)).toMatchObject({ subtype: "success", is_error: false });
    expect(messages("context")).toEqual([]);
    expect(endOf("context")).toMatchObject({
      ok: false,
      failure: { kind: "other", text: "Claude Code answered by itself, without the model" },
      tokens: null,
      costUsd: 0,
    });
  });

  it("a cost it could not price, or did not count, is unknown and not a number", () => {
    const [last, ...rest] = lines("tool-turn").reverse();
    const with_ = (more: object): Line[] => [...rest].reverse().concat({ ...last!, ...more });
    const [name, used] = Object.entries(last!["modelUsage"] as Record<string, object>)[0]!;
    expect(
      endOf(with_({ modelUsage: { [name]: used, other: { ...used, costBasis: "unknown" } } }))
        .costUsd,
    ).toBeNull();
    // The model answered, so nothing is not what it cost.
    expect(endOf(with_({ total_cost_usd: 0, modelUsage: {} })).costUsd).toBeNull();
    expect(endOf(with_({ total_cost_usd: undefined })).costUsd).toBeNull();
    // It never answered here, so nothing is right.
    expect(endOf("unknown-model").costUsd).toBe(0);
  });

  it("a compaction and a retry are events of their own", () => {
    expect(read([{ type: "system", subtype: "compact_boundary" }])).toEqual([
      { type: "compaction" },
    ]);
    expect(read("overloaded").filter((e) => e.type === "retry")).toEqual([
      { type: "retry", attempt: 1, failure: { kind: "overloaded", text: "overloaded (HTTP 529)" } },
    ]);
    expect(read("rate-limited").find((e) => e.type === "retry")).toMatchObject({
      failure: { kind: "rate_limited" },
    });
    expect(read("no-connection").find((e) => e.type === "retry")).toMatchObject({
      failure: { kind: "transport" },
    });
  });

  it("anything else it prints is no event", () => {
    const reader = claude.reader();
    for (const line of ["", "not json", "[]", "null", "7", '{"type":"new"}', '{"type":"system"}'])
      expect(reader(line)).toEqual([]);
  });
});

describe("what Claude Code says went wrong", () => {
  it.each([
    ["unknown-model", "model_refused", "issue with the selected model (no-such-model)"],
    ["signed-out", "auth", "Not logged in"],
    ["refused-key", "auth", "Invalid API key"],
    ["limit-reached", "usage_limit", "You've hit your limit"],
    ["rate-limited", "rate_limited", "not your usage limit"],
    ["overloaded", "overloaded", "529 Overloaded"],
    ["no-connection", "transport", "Connection refused"],
    ["no-credit", "usage_limit", "Credit balance is too low"],
    ["cut-answers", "other", "output token maximum"],
    ["refused-resume", "other", "No conversation found with session ID"],
  ] as const)("%s is read as %s, in its own words", (name, kind, words) => {
    const end = endOf(name);
    expect(end.ok).toBe(false);
    expect(end.failure!.kind).toBe(kind);
    expect(end.failure!.text).toContain(words);
    // Its own words must not turn the kind for those who read only the text.
    expect(providerErrorKind(failureText(end.failure!))).toBe(kind);
  });

  it.each([
    ["authentication_failed", "auth"],
    ["oauth_org_not_allowed", "auth"],
    ["account_on_hold", "auth"],
    ["cloud_credential_error", "auth"],
    ["billing_error", "usage_limit"],
    ["rate_limit", "rate_limited"],
    ["overloaded", "overloaded"],
    ["server_error", "overloaded"],
    ["model_not_found", "model_refused"],
    ["invalid_request", "other"],
    ["max_output_tokens", "other"],
    ["unknown", "other"],
    ["a_word_of_next_year", "other"],
  ] as const)("the word %s is %s", (word, kind) => {
    const changed = lines("overloaded").map((l) =>
      l.type === "assistant" ? { ...l, error: word } : l,
    );
    expect(endOf(changed).failure!.kind).toBe(kind);
  });

  it("an error of a message that is out is still heard, and one that passed is forgotten", () => {
    const all = lines("tool-turn");
    const last = all.findLast((l) => l.type === "assistant")!;
    const failed = { ...all.at(-1)!, is_error: true, api_error_status: 429 };
    const late = [...all.slice(0, -1), { ...last, error: "rate_limit" }, failed];
    expect(endOf(late).failure!.kind).toBe("rate_limited");
    const first = all.find((l) => l.type === "assistant")!;
    const over = all.map((l) => (l === first ? { ...l, error: "rate_limit" } : l));
    expect(endOf([...over.slice(0, -1), failed]).failure!.kind).toBe("other");
  });

  it("a process that ended with no closing line is read from stderr when that says a login is missing", () => {
    const exit = (stderr: string): CliExit => ({ code: 1, signal: null, stderr });
    expect(claude.failure(exit("Not logged in \u00b7 Please run /login\n"))).toEqual({
      kind: "auth",
      text: "Not logged in \u00b7 Please run /login",
    });
    // The rest is worded by shared code, which has the exit code too.
    expect(claude.failure(exit("error: unknown option '--x'\n"))).toBeNull();
    expect(claude.failure(exit(""))).toBeNull();
  });
});

describe("the plan's limits", () => {
  const limitsOf = (info: object): CliEvent[] =>
    read([{ type: "rate_limit_event", rate_limit_info: info }]);

  it("a used-up window ends it, with its reset time in milliseconds", () => {
    expect(read("limit-reached").find((e) => e.type === "limit")).toEqual({
      type: "limit",
      state: "reached",
      resetsAt: 1_800_000_000_000,
      text: "your usage limit is reached",
    });
    expect(limitsOf({ status: "rejected", errorCode: "credits_required" })).toMatchObject([
      { state: "reached" },
    ]);
  });

  // MUTATION: in claude.ts `limit`, look at `status` before `isUsingOverage`.
  it("a call that credits pay for is billed, though the plan's window is refused beside it", () => {
    const line = lines("limit-billed").find((l) => l.type === "rate_limit_event")!;
    expect(line["rate_limit_info"]).toMatchObject({ status: "rejected", isUsingOverage: true });
    expect(read("limit-billed").filter((e) => e.type === "limit")).toMatchObject([
      { state: "billed" },
    ]);
    expect(endOf("limit-billed").ok).toBe(true);
  });

  // MUTATION: in claude.ts `limit`, take every "rejected" for a used-up plan.
  it("a server that asks for a pause has not used the plan up", () => {
    const line = lines("rate-limited").find((l) => l.type === "rate_limit_event")!;
    expect(line["rate_limit_info"]).toMatchObject({ status: "rejected" });
    expect(read("rate-limited").filter((e) => e.type === "limit")).toEqual([]);
  });

  it("a window that is open, or nearly used up, is nothing to tell", () => {
    expect(read("tool-turn").some((e) => e.type === "limit")).toBe(false);
    expect(limitsOf({ status: "allowed_warning", resetsAt: 1, isUsingOverage: false })).toEqual([]);
  });
});

// ---- the login ------------------------------------------------------------------------

describe("Claude Code's login", () => {
  interface Asked {
    args: readonly string[];
    o: Parameters<RunOnce>[1];
  }
  const EMAIL = "person@example.com";
  const status = (more: object): string =>
    JSON.stringify({
      loggedIn: true,
      authMethod: "claude.ai",
      apiProvider: "firstParty",
      email: EMAIL,
      orgId: "org-id",
      orgName: "Org Name",
      ...more,
    });
  /** The login check on what `auth status` and the probe print. */
  async function ask(o: {
    status: string;
    key?: string;
    env?: Env;
    model?: string;
    probe?: { stdout: string; stderr?: string };
  }): Promise<{ login: CliLogin; asked: Asked[] }> {
    const asked: Asked[] = [];
    const probe = lines("context").map((l) =>
      JSON.stringify(l["subtype"] === "init" ? { ...l, apiKeySource: o.key ?? "none" } : l),
    );
    const run = Object.assign(
      (args: readonly string[], given?: Parameters<RunOnce>[1]) => {
        asked.push({ args, o: given });
        const said = args.includes("auth")
          ? { stdout: o.status }
          : (o.probe ?? { stdout: probe.join("\n") });
        return Promise.resolve({ code: 0, signal: null, stderr: "", ...said });
      },
      { dir: "/once" },
    );
    const login = await claude.login(run, { env: o.env ?? {}, model: o.model ?? null });
    return { login, asked };
  }

  it.each(["pro", "max", "ultra", "Max"])("a %s plan is flat", async (plan) => {
    const { login } = await ask({ status: status({ subscriptionType: plan }) });
    expect(login).toEqual({
      in: true,
      subscription: true,
      model: "claude-example-1",
      how: "signed in with your Claude subscription",
    });
  });

  // MUTATION: in claude.ts, take any plan word for a flat plan.
  it.each([
    ["team", "signed in with a Claude team plan"],
    ["enterprise", "signed in with a Claude enterprise plan"],
    ["starter", "signed in with a Claude starter plan"],
    ["x<b>y", "signed in to Claude"],
  ])("a %s plan may be billed, and is not called flat", async (plan, how) => {
    const { login } = await ask({ status: status({ subscriptionType: plan }) });
    expect(login).toMatchObject({ in: true, subscription: null, how });
  });

  // Of a profile that cannot be used `auth status` still names the subscription, though
  // Claude Code will not use that then.
  // MUTATION: in claude.ts, leave one of the names out of ROUTED_BY.
  it.each([
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_PROFILE",
    "ANTHROPIC_FEDERATION_RULE_ID",
  ])("a flat plan with %s set may be somebody else's bill", async (name) => {
    const { login } = await ask({
      status: status({ subscriptionType: "max" }),
      env: { [name]: "something" },
    });
    expect(login).toMatchObject({ in: true, subscription: null });
    expect((login as { how: string }).how).toContain(name);
    expect(JSON.stringify(login)).not.toContain("something");
    const empty = await ask({
      status: status({ subscriptionType: "max" }),
      env: { [name]: " " },
    });
    expect(empty.login).toMatchObject({ subscription: true });
  });

  it("a profile's login is told by the variable that chose it", async () => {
    const { login } = await ask({
      status: status({ authMethod: "oauth_token" }),
      env: { ANTHROPIC_PROFILE: "work" },
    });
    expect(login).toMatchObject({
      in: true,
      subscription: null,
      how: "signed in to Claude, through ANTHROPIC_PROFILE",
    });
  });

  it.each([
    [{ key: "ANTHROPIC_API_KEY" }, {}, "on your API key (ANTHROPIC_API_KEY)"],
    // A plan's name beside a key says nothing: the key pays.
    [
      { key: "ANTHROPIC_API_KEY" },
      { subscriptionType: "max" },
      "on your API key (ANTHROPIC_API_KEY)",
    ],
    [{ key: "/login managed key" }, {}, "on an API key Claude Code holds for you"],
    [{ key: "" }, { subscriptionType: "max" }, "on an API key Claude Code holds for you"],
    [{}, { apiProvider: "bedrock" }, "on Amazon Bedrock"],
    [{}, { apiProvider: "vertex" }, "on Google Cloud"],
    [{}, { apiProvider: "foundry" }, "on Microsoft Foundry"],
    [{}, { apiProvider: "mantle" }, "on Amazon Bedrock"],
    [{}, { apiProvider: "anthropicAws" }, "on Claude Platform on AWS"],
    [{}, { apiProvider: "anthropicGoogleCloud" }, "on Claude Models on Google Cloud"],
    [{}, { apiProvider: "next", subscriptionType: "max" }, "on a cloud provider's account"],
  ])("a key or a cloud is billed: %j %j", async (given, more, how) => {
    const { login } = await ask({ status: status(more), ...given });
    expect(login).toMatchObject({ in: true, subscription: false, how });
  });

  it("a token of its own does not say which plan it is on", async () => {
    const { login } = await ask({
      status: status({ authMethod: "oauth_token" }),
      env: { CLAUDE_CODE_OAUTH_TOKEN: "t" },
    });
    expect(login).toMatchObject({
      in: true,
      subscription: null,
      how: "signed in to Claude with CLAUDE_CODE_OAUTH_TOKEN",
    });
  });

  it("signed out is told with the way in, and no model is asked for", async () => {
    const out = status({ loggedIn: false, authMethod: "none" });
    const { login, asked } = await ask({ status: out });
    expect(login).toMatchObject({ in: false, how: expect.stringContaining("run /login") });
    expect((login as { how: string }).how).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(asked).toHaveLength(1);
    const nested = await ask({ status: out, env: { CLAUDECODE: "1" } });
    expect((nested.login as { how: string }).how).toContain("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("asks with a run's own settings, for the model the person named, and calls no model", async () => {
    const { asked } = await ask({ status: status({ subscriptionType: "max" }), model: "opus" });
    expect(asked[0]!.args).toEqual(["--restricted", "--setting-sources", "", "auth", "status"]);
    const { args, o } = asked[1]!;
    // The very flags of a turn, so that a version that refuses one is found out here.
    const flags = claude.start({
      dir: "/once",
      work: "/once/work",
      model: "opus",
      effort: null,
      systemPrompt: "",
      message: "",
      session: null,
      server: { name: "qcr", command: "", args: [], env: {}, tools: [], callTimeoutMs: 1 },
      capUsd: null,
    }).args;
    const note = flags.indexOf("--append-system-prompt");
    expect(args).toEqual([...flags.slice(0, note), ...flags.slice(note + 2)]);
    expect(o).toMatchObject({ stdin: "/context", files: { "mcp.json": '{"mcpServers":{}}' } });
  });

  it("one that cannot be read, or that will not start, is not known", async () => {
    const odd = await ask({ status: "Something else" });
    expect(odd.login).toMatchObject({ in: "unknown", model: "claude-example-1" });
    const broken = await ask({
      status: status({ subscriptionType: "max" }),
      probe: { stdout: "", stderr: "error: unknown option '--restricted'\n" },
    });
    expect(broken.login).toMatchObject({
      in: "unknown",
      model: null,
      why: expect.stringContaining("unknown option '--restricted'"),
    });
  });

  it("never passes on whose account it is", async () => {
    for (const more of [
      { subscriptionType: "max" },
      { loggedIn: false },
      { apiProvider: "bedrock" },
    ]) {
      const { login } = await ask({ status: status(more) });
      for (const theirs of [EMAIL, "org-id", "Org Name"])
        expect(JSON.stringify(login)).not.toContain(theirs);
    }
  });
});

// ---- clearing up ------------------------------------------------------------------------

describe("clearing what Claude Code kept", () => {
  const asked: (readonly string[])[] = [];
  const forget = (said: Partial<CliExit & { stdout: string }>, work = "/s/cli/1/work") => {
    const run = (args: readonly string[]) => {
      asked.push(args);
      return Promise.resolve({ code: 1, signal: null, stderr: "", stdout: "", ...said });
    };
    return claude.forget!(Object.assign(run, { dir: "/once" }), work);
  };

  it("names one folder, and nothing is left when it was deleted or never there", async () => {
    expect(await forget({ code: 0, stdout: "Purged 4 items." })).toBeNull();
    // MUTATION: leave NO_SETTINGS out of `forget` (adapters/claude.ts).
    expect(asked.at(-1)).toEqual([
      "--restricted",
      "--setting-sources",
      "",
      "purge",
      "--yes",
      "/s/cli/1/work",
    ]);
    // The word changed between the oldest version we take and today's.
    for (const word of ["data", "state"])
      expect(
        await forget({ stderr: `No Claude Code project ${word} found for /s/cli/1/work.` }),
      ).toBeNull();
  });

  it("gives the command to run by hand when it was not", async () => {
    expect(await forget({ stderr: "Could not delete 1 item" })).toBe(
      "claude purge --yes '/s/cli/1/work'",
    );
    expect(await forget({ code: null, signal: "SIGKILL" }, "/it's/work")).toBe(
      "claude purge --yes '/it'\\''s/work'",
    );
  });
});
