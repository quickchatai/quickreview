// A session's tools, served to its CLI over MCP.
//
// Every CLI can start a tool server as a child of its own and talk to it over stdio.
// The tools have to run in this process, though, where the lens board, the permits
// and the guards are. So the child is a one-line shim that joins its stdio to a unix
// socket of ours, and the server is here.
//
// It speaks the part of MCP a tool needs, as JSON lines, and is written for a client
// that may vanish at any moment: a connection that closes aborts its calls, each call
// that was told as started is told as ended exactly once, and a call that comes when
// no turn is running is answered and not run.
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ToolResult } from "@quickchatai/pi-quickreview/src/engine/pisdk.js";

export interface ToolCall {
  /** The CLI's own id for the call when it sends one, else one of ours. */
  readonly id: string;
  readonly name: string;
  readonly args: unknown;
}

export interface ServedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  /** It changes nothing, so a CLI may run several at once. */
  readonly readOnly: boolean;
  run(
    call: { id: string; args: unknown },
    signal: AbortSignal,
    update: (partial: unknown) => void,
  ): Promise<ToolResult>;
}

export interface ToolServer {
  /** How the CLI starts the server's near end: this Node, by its absolute path. */
  readonly launch: {
    command: string;
    args: readonly string[];
    env: Readonly<Record<string, string>>;
  };
  /** A new process is about to start: close what the last one left open, and take calls. */
  expect(): void;
  /** Has that process asked for the tool list? */
  listed(): boolean;
  /** Abort every call in flight and take no more. Resolves when each has settled, or
   * after 5 s: a call that is still running then has been told as ended, and its own
   * late result is dropped. */
  abortCalls(): Promise<void>;
  close(): Promise<void>;
}

/** How long an aborted call may take to settle. */
const SETTLE_MS = 5_000;
/** A client that asked for progress hears some this often, or it may give the call up. */
const PROGRESS_MS = 15_000;

/**
 * What the CLI starts. stdin's end closes the socket and ends it. If the socket
 * closes while stdin is open, our side is gone (or has given this process up), and
 * the CLI must not go on spending with nobody listening: it gets one SIGINT. The
 * shim is careful whom it signals. It reads its parent's pid once, at its start, and
 * signals only if that is still its parent and is not the system's first process; and
 * it first gives stdin a moment to end, which it does when the parent has died too.
 * For that it goes on reading: a stdin nobody reads never says that it ended.
 */
const SHIM = [
  "const parent = process.ppid, { stdin, stdout } = process;",
  'const socket = require("node:net").connect(process.env.QCR_TOOLS_SOCKET);',
  "const quit = () => process.exit(0);",
  'stdin.on("end", quit).on("error", quit);',
  'stdout.on("error", quit);',
  'socket.on("error", () => {}).on("close", () => {',
  "  stdin.unpipe(socket).resume();",
  "  setTimeout(() => {",
  '    if (parent > 1 && process.ppid === parent) try { process.kill(parent, "SIGINT"); } catch {}',
  "    quit();",
  "  }, 100);",
  "});",
  "stdin.pipe(socket);",
  "socket.pipe(stdout);",
].join("\n");

interface Running {
  readonly from: Socket;
  readonly rpcId: string;
  readonly stop: AbortController;
  /** Settles once the call has been told as ended. */
  readonly over: Promise<void>;
  /** End it now, whatever it still does. */
  giveUp(): void;
}

type Json = Record<string, unknown>;

/** Why a call was aborted, when the CLI itself took it back: it wants no answer. */
const CANCELLED = Symbol("cancelled");
class UnknownMethod extends Error {}

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const objectOf = (v: unknown): Json => (isObject(v) ? v : {});
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const failed = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** A result as MCP has it. Its details stay here: they are for our own readers. */
const shown = (r: ToolResult): Json => ({
  content: r.content.map((part) =>
    part.type === "text"
      ? { type: "text", text: part.text ?? "" }
      : { type: part.type, data: part.data, mimeType: part.mimeType },
  ),
  isError: r.isError,
});

function send(socket: Socket, message: Json): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

/** `text` cut to `max` characters, at the end of a line if one is near enough. */
function cutAtLine(text: string, max: number): string {
  const line = text.lastIndexOf("\n", max);
  if (line > max / 2) return text.slice(0, line);
  // Never between the two halves of one character.
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

/** `result`, or, when its text is longer than `max`, as much of it as fits and where
 * the whole text is. */
function bounded(result: ToolResult, max: number, dir: string): ToolResult {
  const texts = result.content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []));
  const text = texts.join("\n");
  if (text.length <= max) return result;
  let where = "The rest could not be kept.";
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${randomUUID()}.txt`);
    writeFileSync(file, text, { mode: 0o600, flag: "wx" });
    where = `The whole text is in ${file}`;
  } catch {
    // Said in the notice: the model must not take a part for the whole.
  }
  const notice = `\n\n[Cut: this result has ${text.length} characters. ${where}]`;
  return {
    ...result,
    content: [
      { type: "text", text: cutAtLine(text, Math.max(0, max - notice.length)) + notice },
      ...result.content.filter((part) => part.type !== "text"),
    ],
  };
}

/**
 * Serve `tools` on a socket in `socketDir`: a private folder with a short path, since
 * a socket's may have about 100 characters. `onStart`, `onUpdate` and `onEnd` tell
 * each call with one and the same `ToolCall`; `onEnd` comes before the CLI has the
 * result. A result over `resultChars` is cut, with the whole text in a file in
 * `overflowDir`.
 */
export async function serveTools(o: {
  socketDir: string;
  tools: readonly ServedTool[];
  meta?: Readonly<Record<string, unknown>>;
  callIdKey?: string;
  resultChars: number;
  overflowDir: string;
  onStart(call: ToolCall): void;
  onUpdate(call: ToolCall, partial: unknown): void;
  onEnd(call: ToolCall, result: ToolResult): void;
}): Promise<ToolServer> {
  const tools = new Map(o.tools.map((t) => [t.name, t]));
  /** Open connections, oldest first. The newest is the CLI's: it may start the server
   * more than once. An older one is left open and gets no more calls, for closing it
   * would make its shim stop the CLI. */
  const open: Socket[] = [];
  const running = new Set<Running>();
  let taking = false;
  let wasListed = false;

  /** Run one call to its end. `cancelled`: the CLI took it back and waits for nothing. */
  const call = async (
    from: Socket,
    rpcId: string,
    params: Json,
  ): Promise<ToolResult | "cancelled"> => {
    const meta = objectOf(params["_meta"]);
    const theirs = o.callIdKey === undefined ? undefined : meta[o.callIdKey];
    const told: ToolCall = {
      id: typeof theirs === "string" && theirs !== "" ? theirs : randomUUID(),
      name: String(params["name"]),
      args: params["arguments"] ?? {},
    };
    const token = meta["progressToken"];
    let steps = 0;
    const progress = (): void => {
      if (token === undefined) return;
      send(from, {
        method: "notifications/progress",
        params: { progressToken: token, progress: ++steps },
      });
    };
    const beat = setInterval(progress, PROGRESS_MS);
    const stop = new AbortController();
    const result = await new Promise<ToolResult>((resolve) => {
      let settle = (): void => {};
      let ended = false;
      const end = (r: ToolResult): void => {
        if (ended) return;
        ended = true;
        clearInterval(beat);
        running.delete(entry);
        const given = bounded(r, o.resultChars, o.overflowDir);
        o.onEnd(told, given);
        settle();
        resolve(given);
      };
      const entry: Running = {
        from,
        rpcId,
        stop,
        over: new Promise((done) => (settle = done)),
        giveUp: () => end(failed("Operation aborted")),
      };
      running.add(entry);
      o.onStart(told);
      const tool = tools.get(told.name);
      if (tool === undefined) return end(failed(`no such tool: ${told.name}`));
      const update = (partial: unknown): void => {
        if (ended) return;
        o.onUpdate(told, partial);
        progress();
      };
      void (async () => {
        try {
          end(await tool.run({ id: told.id, args: told.args }, stop.signal, update));
        } catch (e) {
          end(failed(messageOf(e)));
        }
      })();
    });
    return stop.signal.reason === CANCELLED ? "cancelled" : result;
  };

  /** The answer to a request; undefined: none is wanted. */
  const answer = async (
    from: Socket,
    method: string,
    rpcId: string,
    params: Json,
  ): Promise<Json | undefined> => {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: params["protocolVersion"] ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "qcr", version: "1" },
        };
      case "ping":
        return {};
      case "tools/list":
        wasListed = true;
        return {
          tools: o.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
            annotations: { readOnlyHint: t.readOnly },
            ...(o.meta !== undefined ? { _meta: o.meta } : {}),
          })),
        };
      case "tools/call": {
        if (!taking || from !== open.at(-1))
          return shown(failed("Not run: no calls are taken here now"));
        for (const r of running)
          if (r.from === from && r.rpcId === rpcId)
            return shown(failed("Not run: the call with this id is still running"));
        const result = await call(from, rpcId, params);
        return result === "cancelled" ? undefined : shown(result);
      }
      default:
        throw new UnknownMethod(`no such method: ${method}`);
    }
  };

  const receive = (from: Socket, line: string): void => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return send(from, { id: null, error: { code: -32700, message: "not JSON" } });
    }
    if (!isObject(message) || typeof message["method"] !== "string") return;
    const { method, id } = message;
    const params = objectOf(message["params"]);
    if (id === undefined || id === null) {
      if (method === "notifications/cancelled") {
        const which = JSON.stringify(params["requestId"]);
        for (const r of running) if (r.from === from && r.rpcId === which) r.stop.abort(CANCELLED);
      }
      return;
    }
    answer(from, method, JSON.stringify(id), params).then(
      (result) => {
        if (result !== undefined) send(from, { id, result });
      },
      (e: unknown) =>
        send(from, {
          id,
          error: { code: e instanceof UnknownMethod ? -32601 : -32603, message: messageOf(e) },
        }),
    );
  };

  const abortFrom = (socket: Socket): void => {
    for (const r of running) if (r.from === socket) r.stop.abort();
  };

  const server = createServer((socket) => {
    for (const older of open) abortFrom(older);
    open.push(socket);
    const decoder = new StringDecoder("utf8");
    let rest = "";
    socket.on("data", (chunk: Buffer) => {
      const lines = (rest + decoder.write(chunk)).split("\n");
      rest = lines.pop()!;
      for (const line of lines) if (line.trim() !== "") receive(socket, line);
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      open.splice(open.indexOf(socket), 1);
      abortFrom(socket);
    });
  });
  mkdirSync(o.socketDir, { recursive: true, mode: 0o700 });
  const path = join(o.socketDir, `${randomUUID().slice(0, 8)}.sock`);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  chmodSync(path, 0o600);
  server.on("error", () => {});
  // A session somebody forgot to dispose must not keep the process alive.
  server.unref();

  const abortCalls = async (): Promise<void> => {
    taking = false;
    const calls = [...running];
    for (const r of calls) r.stop.abort();
    if (calls.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, SETTLE_MS)));
    await Promise.race([Promise.all(calls.map((r) => r.over)), limit]);
    clearTimeout(timer);
    for (const r of calls) r.giveUp();
  };
  const hangUp = (): void => {
    for (const socket of open) socket.destroy();
  };
  let closed: Promise<void> | undefined;
  return {
    launch: {
      command: process.execPath,
      args: ["-e", SHIM],
      env: { QCR_TOOLS_SOCKET: path },
    },
    expect() {
      hangUp();
      wasListed = false;
      taking = true;
    },
    listed: () => wasListed,
    abortCalls,
    close() {
      closed ??= (async () => {
        await abortCalls();
        const gone = new Promise<void>((resolve) => server.close(() => resolve()));
        hangUp();
        await gone;
      })();
      return closed;
    },
  };
}
