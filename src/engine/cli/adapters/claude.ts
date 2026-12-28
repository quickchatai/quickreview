// Claude Code as an engine: how one turn is started, what its event lines mean, how
// its login is asked about, and how what it kept is deleted. Everything that is true
// of Claude Code alone stands in this file.
//
// A turn is one `claude -p` process with the message on stdin and events, one JSON
// object a line, on stdout. Nothing of the person's setup reaches it: no settings,
// plugins, hooks, CLAUDE.md or tool servers. It has no tools but the ones we serve.
import { isAbsolute, join } from "node:path";
import type { ProviderErrorKind } from "@quickchatai/pi-quickreview/src/modelerrors.js";
import type {
  CliAdapter,
  CliCall,
  CliEvent,
  CliExit,
  CliFailure,
  CliLogin,
  CliStart,
  CliTokens,
  CliTurn,
  Env,
  RunOnce,
} from "../contract.js";

const NAME = "Claude Code";

// ---- starting it -----------------------------------------------------------------

/** What Claude Code puts before the name of a tool of our server. */
const OURS = "mcp__qcr__";

/** The files of a start, beside the folder it runs in and never in it: there Claude
 * Code would look for a project's own. */
const SYSTEM_FILE = "system.md";
const SERVERS_FILE = "mcp.json";

/** No settings file is read: not the person's, not a project's. A company's managed
 * settings still apply. */
const NO_SETTINGS = ["--restricted", "--setting-sources", ""];

/** Every start's own part: its tools off, ours allowed, no question to anybody, and
 * events as they come. Not `--safe-mode`, which leaves out our server too, and not
 * `--bare`, which never uses a subscription's login. */
const alone = (dir: string): string[] => [
  "-p",
  ...NO_SETTINGS,
  "--system-prompt-file",
  join(dir, SYSTEM_FILE),
  "--tools",
  "",
  "--mcp-config",
  join(dir, SERVERS_FILE),
  "--strict-mcp-config",
  "--allowedTools",
  "mcp__qcr",
  "--permission-mode",
  "dontAsk",
  "--permission-prompts",
  "none",
  "--output-format",
  "stream-json",
  "--verbose",
  "--include-partial-messages",
];

/** Claude Code tells the model of a working directory: the empty folder it runs in.
 * Without a word about it the model now and then looks for the code there. A variable
 * takes that message out (`start`), but 2.1.295 does not know it, and it is in no
 * documentation, so it may go again. Hence this, which is true with the message and
 * without it. */
const WHERE_TOOLS_WORK =
  "Your tools work in the folder <cwd> names, and a relative path starts there. " +
  "Where a primary working directory is named beside it, that one is an empty folder of Claude Code's own.";

/** The instructions are the same on every engine and name our tools as we do. */
const HOW_TOOLS_ARE_CALLED =
  `The instructions name your tools without the \`${OURS}\` in front: ` +
  `what they call \`read\` is your \`${OURS}read\`, and so for each of them.`;

/** `--max-budget-usd` as plain digits, never more than was given. */
const dollars = (usd: number): string =>
  (Math.max(1, Math.floor(usd * 10_000 + 1e-6)) / 10_000).toFixed(4);

function start(turn: CliTurn): CliStart {
  const server = {
    type: "stdio",
    command: turn.server.command,
    args: turn.server.args,
    env: turn.server.env,
    timeout: turn.server.callTimeoutMs,
    // Its tools are in the list from the first message on, never behind a search.
    alwaysLoad: true,
  };
  return {
    args: [
      ...alone(turn.dir),
      "--append-system-prompt",
      `${WHERE_TOOLS_WORK}\n${HOW_TOOLS_ARE_CALLED}`,
      ...(turn.model !== null ? ["--model", turn.model] : []),
      ...(turn.effort !== null ? ["--effort", turn.effort] : []),
      ...(turn.capUsd !== null ? ["--max-budget-usd", dollars(turn.capUsd)] : []),
      ...(turn.session === null
        ? ["--no-session-persistence"]
        : [turn.session.resume ? "--resume" : "--session-id", turn.session.id]),
    ],
    env: {
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_ARTIFACT: "1",
      // Without this an `@path` in the message is replaced by that file's content.
      CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
      // Its message about the machine: a working directory that is not the tools', the
      // system, the shell, and advice for tools the model does not have here.
      CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO: "1",
      // It waits 5 s for our server before it fixes the tool list, and a busy machine
      // can need longer.
      MCP_CONNECT_TIMEOUT_MS: "30000",
      // It keeps a log of every tool server in its cache, and in its temporary folder a
      // folder named after this one and the session. `purge` leaves both there. In the
      // session's folder they go when it does.
      XDG_CACHE_HOME: join(turn.dir, "cache"),
      CLAUDE_CODE_TMPDIR: join(turn.dir, "tmp"),
    },
    files: {
      [SYSTEM_FILE]: turn.systemPrompt,
      [SERVERS_FILE]: JSON.stringify({ mcpServers: { [turn.server.name]: server } }),
    },
    // A message that begins with `/` is a command to Claude Code, which it answers
    // itself. After an empty line it is text.
    stdin: turn.message.startsWith("/") ? `\n${turn.message}` : turn.message,
  };
}

// ---- the environment -------------------------------------------------------------

/** Where a cloud keeps a login: its folder in the home, and the variables that name
 * another place. */
interface Kept {
  readonly folder: string;
  readonly named: readonly string[];
}
const AWS: Kept = {
  folder: ".aws",
  named: [
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_CONFIG_FILE",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
  ],
};
const GOOGLE: Kept = {
  folder: join(".config", "gcloud"),
  named: ["GOOGLE_APPLICATION_CREDENTIALS", "CLOUDSDK_CONFIG"],
};
const AZURE: Kept = {
  folder: ".azure",
  named: ["AZURE_CONFIG_DIR", "AZURE_FEDERATED_TOKEN_FILE", "AZURE_CLIENT_CERTIFICATE_PATH"],
};

/** A cloud that can stand behind Claude Code. */
interface Cloud {
  /** The end of the switch that turns it on, `CLAUDE_CODE_USE_<id>`. */
  readonly id: string;
  readonly name: string;
  /** The variables it needs then. Without its switch a cloud's credentials stay out. */
  readonly pass: readonly string[];
  readonly login: Kept;
}
const CLOUDS: readonly Cloud[] = [
  {
    id: "BEDROCK",
    name: "Amazon Bedrock",
    pass: ["ANTHROPIC_BEDROCK_*", "AWS_*", "CLAUDE_CODE_SKIP_BEDROCK_AUTH"],
    login: AWS,
  },
  {
    // Bedrock's second endpoint.
    id: "MANTLE",
    name: "Amazon Bedrock",
    pass: ["ANTHROPIC_BEDROCK_*", "AWS_*", "CLAUDE_CODE_SKIP_MANTLE_AUTH"],
    login: AWS,
  },
  {
    id: "ANTHROPIC_AWS",
    name: "Claude Platform on AWS",
    pass: ["ANTHROPIC_AWS_*", "AWS_*", "CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH"],
    login: AWS,
  },
  {
    id: "VERTEX",
    name: "Google Cloud",
    pass: [
      "ANTHROPIC_VERTEX_*",
      "VERTEX_REGION_*",
      "CLOUD_ML_REGION",
      "GOOGLE_*",
      "CLAUDE_CODE_SKIP_VERTEX_AUTH",
    ],
    login: GOOGLE,
  },
  {
    id: "ANTHROPIC_GOOGLE_CLOUD",
    name: "Claude Models on Google Cloud",
    pass: ["ANTHROPIC_GOOGLE_CLOUD_*", "GOOGLE_*", "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH"],
    login: GOOGLE,
  },
  {
    id: "FOUNDRY",
    name: "Microsoft Foundry",
    pass: ["ANTHROPIC_FOUNDRY_*", "AZURE_*", "CLAUDE_CODE_SKIP_FOUNDRY_AUTH"],
    login: AZURE,
  },
];

/** Anthropic's own profiles and federation: a login that is not Claude Code's, which it
 * puts before the one `/login` made. */
const PROFILE = [
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_CONFIG_DIR",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_WORKSPACE_ID",
  "ANTHROPIC_SERVICE_ACCOUNT_ID",
  "ANTHROPIC_IDENTITY_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_SCOPE",
];

const isSet = (env: Env, name: string): boolean => (env[name] ?? "").trim() !== "";
const isOn = (env: Env, name: string): boolean =>
  isSet(env, name) && !/^(?:0|false|no|off)$/i.test((env[name] ?? "").trim());
const switchOf = (cloud: Cloud): string => `CLAUDE_CODE_USE_${cloud.id}`;

/** Every variable that decides which login their own `claude` takes, and how it gets
 * through to it: a review that ran on another login could send a company's code to a
 * private account. */
function passEnv(env: Env): readonly string[] {
  return [
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_OAUTH_TOKEN",
    ...PROFILE,
    // In a `-p` run the key is always used when it is there, so the person is told.
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    // The certificate a company's gateway asks for, and its key.
    "CLAUDE_CODE_CLIENT_CERT",
    "CLAUDE_CODE_CLIENT_KEY",
    "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
    // What a person switched off in their shell stays off.
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    "DISABLE_ERROR_REPORTING",
    "DISABLE_TELEMETRY",
    "DO_NOT_TRACK",
    ...CLOUDS.flatMap((cloud) => {
      const on = switchOf(cloud);
      return isOn(env, on) ? [on, ...cloud.pass] : [on];
    }),
  ];
}

/** Its own folder and file, the folder of Anthropic's profiles, the login of a cloud that
 * is on, and wherever a variable puts one of them instead. */
function credentialPaths(env: Env, home: string): string[] {
  // `/dev/null` is how a person says "none", and the reviewer's commands write there.
  const named = (names: readonly string[]): string[] =>
    names
      .map((name) => env[name]?.trim() ?? "")
      .filter((path) => isAbsolute(path) && !/^\/dev\/null(?:\/|$)/.test(path));
  return [
    ...new Set([
      ...named([
        "CLAUDE_CONFIG_DIR",
        "CLAUDE_CODE_CLIENT_KEY",
        "ANTHROPIC_CONFIG_DIR",
        "ANTHROPIC_IDENTITY_TOKEN_FILE",
      ]),
      ...named(["XDG_CONFIG_HOME"]).map((config) => join(config, "anthropic")),
      join(home, ".claude"),
      join(home, ".claude.json"),
      join(home, ".config", "anthropic"),
      ...CLOUDS.filter((cloud) => isOn(env, switchOf(cloud))).flatMap(({ login }) => [
        join(home, login.folder),
        ...named(login.named),
      ]),
    ]),
  ];
}

// ---- reading JSON nobody promised us ----------------------------------------------

type Json = Readonly<Record<string, unknown>>;

const object = (v: unknown): Json =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {};
const list = (v: unknown): readonly unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const number = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

function parsed(line: string): Json {
  try {
    return object(JSON.parse(line));
  } catch {
    return {};
  }
}

// ---- the login --------------------------------------------------------------------

/** The plans Claude Code's own pages call flat: there a run's dollar figure "isn't
 * your bill". Team and Enterprise plans can be billed by use. */
const FLAT_PLANS: ReadonlySet<string> = new Set(["pro", "max", "ultra"]);

/** What can stand between Claude Code and Anthropic, or in place of the login it
 * reports. `claude auth status` names the plan all the same. */
const ROUTED_BY = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_FEDERATION_RULE_ID",
];

/** The three fields we read of `claude auth status`. The rest of its answer holds an
 * e-mail address and an organisation: it is dropped here and never passed on. */
interface Status {
  readonly in: boolean;
  readonly provider: string;
  readonly plan: string;
}

function statusOf(stdout: string): Status | null {
  const { loggedIn, apiProvider, subscriptionType } = parsed(stdout);
  if (typeof loggedIn !== "boolean") return null;
  return { in: loggedIn, provider: text(apiProvider), plan: text(subscriptionType).toLowerCase() };
}

function signedOut(env: Env): CliLogin {
  const nested = isSet(env, "CLAUDECODE")
    ? ", nor one in CLAUDE_CODE_OAUTH_TOKEN, which Claude Code keeps from the commands it runs"
    : "";
  return {
    in: false,
    how:
      "open `claude` in a terminal and run /login. " +
      `A key or token that stands only in Claude Code's own settings is not used here${nested}`,
  };
}

/** On what a run would go, in words that follow the version, and whether that is a flat
 * plan (true), billed (false) or not to be known (null). */
function payment(
  status: Status,
  keySource: string,
  env: Env,
): { subscription: boolean | null; how: string } {
  if (status.provider !== "firstParty") {
    // It writes the switch's word in one: `anthropicAws` for ANTHROPIC_AWS.
    const word = status.provider.toLowerCase();
    const cloud = CLOUDS.find((c) => c.id.replaceAll("_", "").toLowerCase() === word);
    return { subscription: false, how: `on ${cloud?.name ?? "a cloud provider's account"}` };
  }
  if (keySource === "ANTHROPIC_API_KEY")
    return { subscription: false, how: "on your API key (ANTHROPIC_API_KEY)" };
  if (keySource !== "none")
    return { subscription: false, how: "on an API key Claude Code holds for you" };
  const routed = ROUTED_BY.filter((name) => isSet(env, name));
  const through = routed.length > 0 ? `, through ${routed.join(" and ")}` : "";
  if (FLAT_PLANS.has(status.plan))
    return {
      subscription: routed.length === 0 ? true : null,
      how: `signed in with your Claude subscription${through}`,
    };
  const plan = /^[a-z][a-z ]{0,30}$/.test(status.plan) ? `a Claude ${status.plan} plan` : "";
  if (plan !== "") return { subscription: null, how: `signed in with ${plan}${through}` };
  const token = isSet(env, "CLAUDE_CODE_OAUTH_TOKEN") ? " with CLAUDE_CODE_OAUTH_TOKEN" : "";
  return { subscription: null, how: `signed in to Claude${through || token}` };
}

/** Two calls without a model: its own login check, and `/context`, which it answers
 * itself, on a run's own flags. The second names the model a run would get and the key
 * it would use, and fails where this version does not take those flags. */
async function login(
  run: RunOnce,
  { env, model }: { env: Env; model: string | null },
): Promise<CliLogin> {
  // The settings stay out here too, so that the answer is about the login a run has.
  const status = statusOf((await run([...NO_SETTINGS, "auth", "status"])).stdout);
  if (status?.in === false) return signedOut(env);
  const probe = await run(
    [...alone(run.dir), ...(model !== null ? ["--model", model] : []), "--no-session-persistence"],
    {
      stdin: "/context",
      files: { [SYSTEM_FILE]: "You review code.", [SERVERS_FILE]: '{"mcpServers":{}}' },
    },
  );
  const init = probe.stdout
    .split("\n")
    .map(parsed)
    .find((l) => l["type"] === "system" && l["subtype"] === "init");
  const runs = text(init?.["model"]) || null;
  if (runs === null || status === null)
    return {
      in: "unknown",
      model: runs,
      why:
        status === null
          ? "`claude auth status` gave no answer that can be read"
          : `it did not start with a review's settings (${lastLine(probe.stderr) ?? "it gave no reason"})`,
    };
  return { in: true, model: runs, ...payment(status, text(init?.["apiKeySource"]), env) };
}

// ---- its events -------------------------------------------------------------------

/** Claude Code's words for what went wrong. A word that is not here is `other`. */
const KINDS: ReadonlyMap<string, ProviderErrorKind> = new Map([
  ["authentication_failed", "auth"],
  ["oauth_org_not_allowed", "auth"],
  ["account_on_hold", "auth"],
  ["cloud_credential_error", "auth"],
  ["billing_error", "usage_limit"],
  ["rate_limit", "rate_limited"],
  ["overloaded", "overloaded"],
  ["server_error", "overloaded"],
  ["model_not_found", "model_refused"],
]);

const kindOf = (word: string): ProviderErrorKind => KINDS.get(word) ?? "other";

/** The model name Claude Code writes on a message of its own making: an error, or the
 * answer to a command. */
const NOT_THE_MODEL = "<synthetic>";

/** A model message while its parts come in. They come twice: piece by piece as stream
 * events, and each part whole on a line of its own, which holds a call's arguments. */
interface Open {
  readonly id: string;
  /** From the whole parts, and from the stream. */
  text: string;
  streamed: string;
  readonly calls: CliCall[];
  /** Calls the stream has begun. */
  begun: number;
  tokens: CliTokens | null;
  /** The stream has ended the message. */
  over: boolean;
}

const isCall = (part: Json): boolean => text(part["type"]).endsWith("tool_use");

const toolOf = (name: string): Pick<CliCall, "tool" | "ours"> =>
  name.startsWith(OURS)
    ? { tool: name.slice(OURS.length), ours: true }
    : { tool: name, ours: false };

/** `usage` over what is known already: a later line may name only what changed. */
function tokensOf(usage: Json, known: CliTokens | null): CliTokens {
  const at = (name: string, before: number | undefined): number =>
    number(usage[name]) ?? before ?? 0;
  return {
    input: at("input_tokens", known?.input),
    output: at("output_tokens", known?.output),
    cacheRead: at("cache_read_input_tokens", known?.cacheRead),
    cacheWrite: at("cache_creation_input_tokens", known?.cacheWrite),
  };
}

class Reader {
  private open: Open | null = null;
  /** The message handed on last. Lines of it may still come. */
  private sent: string | null = null;
  /** The model has begun to answer. */
  private heard = false;
  /** The plan's window was refused as used up. */
  private usedUp = false;
  /** The last error Claude Code put on a message. */
  private error: { word: string; text: string } | null = null;

  read(line: string): readonly CliEvent[] {
    const l = parsed(line);
    switch (l["type"]) {
      case "system":
        return this.system(l);
      case "stream_event":
        return this.stream(object(l["event"]));
      case "assistant":
        return this.assistant(l);
      case "rate_limit_event":
        return this.limit(object(l["rate_limit_info"]));
      case "result":
        return [...this.close(), this.end(l)];
      default:
        return [];
    }
  }

  private system(l: Json): readonly CliEvent[] {
    switch (l["subtype"]) {
      case "init":
        return [
          {
            type: "session",
            id: text(l["session_id"]),
            ...(text(l["model"]) !== "" ? { model: text(l["model"]) } : {}),
            tools: list(l["tools"]).map((name) => toolOf(String(name))),
          },
        ];
      case "api_retry": {
        const status = number(l["error_status"]);
        const word = text(l["error"]) || "unknown";
        return [
          {
            type: "retry",
            attempt: number(l["attempt"]) ?? 1,
            failure:
              status === null
                ? { kind: "transport", text: "no answer from the API" }
                : { kind: kindOf(word), text: `${word} (HTTP ${status})` },
          },
        ];
      }
      case "compact_boundary":
        return [{ type: "compaction" }];
      default:
        return [];
    }
  }

  /** The parts of a model message as they are written. */
  private stream(e: Json): readonly CliEvent[] {
    switch (e["type"]) {
      case "message_start": {
        const message = object(e["message"]);
        const before = this.close();
        this.begin(text(message["id"])).tokens = tokensOf(object(message["usage"]), null);
        return before;
      }
      case "content_block_start":
        if (this.open !== null && isCall(object(e["content_block"]))) this.open.begun++;
        return [];
      case "content_block_delta": {
        const delta = object(e["delta"]);
        if (delta["type"] === "text_delta" && text(delta["text"]) !== "") {
          if (this.open !== null) this.open.streamed += text(delta["text"]);
          return [{ type: "delta", kind: "text", text: text(delta["text"]) }];
        }
        if (delta["type"] === "thinking_delta" && text(delta["thinking"]) !== "")
          return [{ type: "delta", kind: "thinking", text: text(delta["thinking"]) }];
        return [];
      }
      case "message_delta":
        // The first count of a message's output is a guess; this is the real one.
        if (this.open?.tokens) this.open.tokens = tokensOf(object(e["usage"]), this.open.tokens);
        return [];
      case "message_stop":
        if (this.open !== null) this.open.over = true;
        return this.closeIfWhole();
      default:
        return [];
    }
  }

  /** One part of a message, whole. Every part has a line of its own, all with the
   * message's id. */
  private assistant(l: Json): readonly CliEvent[] {
    const message = object(l["message"]);
    const parts = list(message["content"]).map(object);
    const id = text(message["id"]);
    let before: readonly CliEvent[] = [];
    // Its own messages are not the model's, and a line of a message that is out already
    // has nothing new but its error.
    if (message["model"] !== NOT_THE_MODEL && id !== this.sent) {
      if (this.open !== null && this.open.id !== id) before = this.close();
      const open = this.open ?? this.begin(id);
      for (const part of parts) {
        if (part["type"] === "text") open.text += text(part["text"]);
        // Of any kind, also one that would never pass through us, so that it is seen.
        else if (isCall(part))
          open.calls.push({
            id: text(part["id"]) || null,
            ...toolOf(text(part["name"]) || text(part["type"])),
            args: part["input"],
          });
      }
    }
    const word = text(l["error"]);
    if (word !== "") {
      const said = parts.map((p) => text(p["text"])).join("\n");
      this.error = { word, text: said.trim() };
    }
    return [...before, ...this.closeIfWhole()];
  }

  private begin(id: string): Open {
    this.heard = true;
    // The model answers again, so what went wrong before is over.
    this.error = null;
    this.open = {
      id,
      text: "",
      streamed: "",
      calls: [],
      begun: 0,
      tokens: null,
      over: false,
    };
    return this.open;
  }

  /** Hand on the open message once the stream has ended it and each of its calls has
   * come whole, in whichever order the two happen. */
  private closeIfWhole(): readonly CliEvent[] {
    const { open } = this;
    return open !== null && open.over && open.calls.length >= open.begun ? this.close() : [];
  }

  /** Hand on the open message as it is, if there is one. */
  private close(): readonly CliEvent[] {
    if (this.open === null) return [];
    const { id, text: whole, streamed, calls, tokens } = this.open;
    this.open = null;
    this.sent = id;
    return [{ type: "message", text: whole || streamed, calls, tokens }];
  }

  private limit(info: Json): readonly CliEvent[] {
    const seconds = number(info["resetsAt"]);
    const resetsAt = seconds === null ? {} : { resetsAt: seconds * 1000 };
    const needsCredits = info["errorCode"] === "credits_required";
    // Read first: while credits pay for the work, the plan's own window is "rejected"
    // on the same line.
    if (info["isUsingOverage"] === true && !needsCredits)
      return [
        {
          type: "limit",
          state: "billed",
          ...resetsAt,
          text: "your plan's included usage is used up, and Claude Code now spends paid usage credits",
        },
      ];
    // Every refused request is "rejected". One that names no time is a server that asks
    // for a pause, not a plan that is used up.
    if (!needsCredits && (info["status"] !== "rejected" || seconds === null)) return [];
    this.usedUp = true;
    return [{ type: "limit", state: "reached", ...resetsAt, text: "your usage limit is reached" }];
  }

  private end(l: Json): CliEvent {
    const models = Object.values(object(l["modelUsage"])).map(object);
    const sum = (name: string): number => models.reduce((n, m) => n + (number(m[name]) ?? 0), 0);
    const total = number(l["total_cost_usd"]);
    const priced =
      total !== null &&
      models.every((m) => m["costBasis"] !== "unknown") &&
      // The model answered and the bill says nothing: that is not a price of zero.
      (total > 0 || !this.heard);
    const capped = l["subtype"] === "error_max_budget_usd";
    const failure = capped
      ? { kind: "other" as const, text: "the session's spend limit is reached" }
      : this.failureOf(l);
    return {
      type: "end",
      ok: failure === undefined,
      text: text(l["result"]),
      ...(failure !== undefined ? { failure } : {}),
      ...(capped ? { capped } : {}),
      tokens:
        models.length === 0
          ? null
          : {
              input: sum("inputTokens"),
              output: sum("outputTokens"),
              cacheRead: sum("cacheReadInputTokens"),
              cacheWrite: sum("cacheCreationInputTokens"),
            },
      costUsd: priced ? total : null,
      // After `--resume` both figures hold the session's earlier turns too.
      totals: "session",
    };
  }

  private failureOf(l: Json): CliFailure | undefined {
    const said = text(l["result"]).trim();
    if (l["subtype"] === "success" && l["is_error"] !== true)
      // No turn of the model: Claude Code took the message for a command.
      return (number(l["num_turns"]) ?? 0) > 0
        ? undefined
        : { kind: "other", text: `${NAME} answered by itself, without the model` };
    if (text(l["terminal_reason"]).startsWith("aborted"))
      return { kind: "other", text: "the turn was stopped" };
    const word = this.error?.word ?? "";
    const kind: ProviderErrorKind =
      word === "rate_limit" && this.usedUp
        ? "usage_limit"
        : // There is no word for a connection that failed. It is a server's error with
          // no HTTP status.
          word === "server_error" && number(l["api_error_status"]) === null
          ? "transport"
          : kindOf(word);
    return {
      kind,
      text:
        this.error?.text ||
        said ||
        list(l["errors"]).map(text).filter(Boolean).join("; ") ||
        `${NAME} ended the turn with an error`,
    };
  }
}

// ---- when it says nothing, and when it is done ------------------------------------

function lastLine(stderr: string): string | null {
  return stderr.trim().split("\n").at(-1)?.trim() || null;
}

/** A process that ended without a `result` line. Of what stderr says then, only a login
 * that is missing has a kind of its own; the rest is told as it stands. */
const failure = (exit: CliExit): CliFailure | null =>
  /not logged in|please run \/login|invalid api key/i.test(exit.stderr)
    ? { kind: "auth", text: lastLine(exit.stderr)! }
    : null;

/** Its answer when it holds nothing of a folder; the word changed between versions. */
const NOTHING_KEPT = /No Claude Code project (?:data|state) found/;

async function forget(run: RunOnce, work: string): Promise<string | null> {
  // Without settings, as every start is: which folder they come from may be a record's word.
  const said = await run([...NO_SETTINGS, "purge", "--yes", work]);
  if (said.code === 0 || NOTHING_KEPT.test(`${said.stdout}\n${said.stderr}`)) return null;
  return `claude purge --yes '${work.replaceAll("'", `'\\''`)}'`;
}

export const claude: CliAdapter = {
  id: "claude",
  name: NAME,
  command: "claude",
  // From this version on `--tools` and `--restricted` also hold for the built-in tools
  // that register after the start. The rest needs less: `purge` 2.1.288, a session's
  // totals kept over a resume 2.1.277, `--permission-prompts` 2.1.259, `--restricted`
  // 2.1.248.
  versions: ">=2.1.295",
  lacks: {},
  leftTools: [],
  reaches: [],
  efforts: ["low", "medium", "high", "xhigh", "max"],
  // The most a tool may ask for is 500,000 characters; a longer result goes to a file
  // the model cannot open. Ours are cut a little before that.
  toolMeta: { "anthropic/maxResultSizeChars": 500_000 },
  toolResultChars: 490_000,
  callIdKey: "claudecode/toolUseId",
  passEnv,
  credentialPaths,
  keepsIn: ["CLAUDE_CONFIG_DIR"],
  // Older versions left copies of the second one in the home. Its own pages suggest a
  // folder such as `~/.claude-work` for a second account.
  loginFiles: [".credentials.json", ".claude.json"],
  login,
  start,
  reader() {
    const reader = new Reader();
    return (line) => reader.read(line);
  },
  failure,
  forget,
};
