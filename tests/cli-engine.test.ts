// The shared CLI engine, on two CLIs that do not exist (fake-cli/plain.ts): each lacks
// what the contract lets a CLI lack, so every branch of the shared code is run here,
// whatever the CLIs in the product can do. Then its tool server by itself, spoken to
// directly, and the shim a CLI starts to reach it.
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  serveTools,
  type ServedTool,
  type ToolCall,
  type ToolServer,
} from "../src/engine/cli/toolserver.js";
import { cliConformance } from "./helpers/cli-conformance.js";
import { plain, plainFake, plainNamed, plainNamedFake } from "./helpers/fake-cli/plain.js";
import { waitFor } from "./helpers/wait-for.js";

cliConformance("plain", { adapter: plain, fake: plainFake });
cliConformance("plain with a model named", { adapter: plainNamed, fake: plainNamedFake });

const TIMEOUT = 60_000;

let dir: string;
let server: ToolServer | undefined;
let clients: Socket[];
let told: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "s-"));
  clients = [];
  told = [];
});
afterEach(async () => {
  vi.useRealTimers();
  for (const c of clients) c.destroy();
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** A call the test ends itself. */
interface Open {
  args: unknown;
  signal: AbortSignal;
  update: (partial: unknown) => void;
  end: (text: string) => void;
}

const text = (s: string) => ({ content: [{ type: "text", text: s }], isError: false });

async function serve(over: Partial<Parameters<typeof serveTools>[0]> = {}): Promise<{
  server: ToolServer;
  calls: Open[];
}> {
  const calls: Open[] = [];
  const held: ServedTool = {
    name: "held",
    description: "waits",
    inputSchema: { type: "object" },
    readOnly: true,
    run: ({ args }, signal, update) =>
      new Promise((resolve) => calls.push({ args, signal, update, end: (s) => resolve(text(s)) })),
  };
  const say = (what: string) => (call: ToolCall) => void told.push(`${what} ${call.name}`);
  const made = await serveTools({
    socketDir: join(dir, "sockets"),
    tools: [held],
    resultChars: 1_000,
    overflowDir: join(dir, "results"),
    onStart: say("start"),
    onUpdate: say("update"),
    onEnd: (call, result) => void told.push(`end ${call.name} ${result.content[0]?.text ?? ""}`),
    ...over,
  });
  server = made;
  made.expect();
  return { server: made, calls };
}

interface Client {
  socket: Socket;
  heard: Record<string, unknown>[];
  write(raw: string): void;
  ask(id: unknown, method: string, params?: unknown): void;
  answer(id: unknown): Promise<Record<string, unknown>>;
}
async function client(to: ToolServer): Promise<Client> {
  const socket = connect(to.launch.env["QCR_TOOLS_SOCKET"]!);
  clients.push(socket);
  socket.on("error", () => {});
  const heard: Record<string, unknown>[] = [];
  let rest = "";
  socket.on("data", (chunk) => {
    const lines = (rest + String(chunk)).split("\n");
    rest = lines.pop()!;
    heard.push(...lines.map((l) => JSON.parse(l) as Record<string, unknown>));
  });
  await new Promise((resolve) => socket.once("connect", resolve));
  const of = (id: unknown) => heard.find((m) => m["id"] === id);
  return {
    socket,
    heard,
    write: (raw) => void socket.write(raw),
    ask: (id, method, params) =>
      void socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`),
    async answer(id) {
      await waitFor(() => of(id) !== undefined, `an answer to ${String(id)}`);
      return of(id)!;
    },
  };
}
const held = (args: unknown = {}, meta?: unknown) => ({
  name: "held",
  arguments: args,
  ...(meta !== undefined ? { _meta: meta } : {}),
});

describe("the tool server", { timeout: TIMEOUT }, () => {
  it("is for this user alone, and gone when closed", async () => {
    const { server } = await serve();
    const path = server.launch.env["QCR_TOOLS_SOCKET"]!;
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    await Promise.all([server.close(), server.close()]);
    expect(existsSync(path)).toBe(false);
  });

  it("takes messages however they are cut, and ids of any kind", async () => {
    const { server, calls } = await serve();
    const c = await client(server);
    c.write('{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"20');
    await new Promise((r) => setTimeout(r, 30));
    c.write(
      '99-01-01"}}\n\n{"jsonrpc":"2.0","id":"s","method":"ping"}\n{"jsonrpc":"2.0","method":"noti',
    );
    c.write('fications/initialized"}\n');
    expect(await c.answer(0)).toMatchObject({ result: { protocolVersion: "2099-01-01" } });
    expect(await c.answer("s")).toMatchObject({ result: {} });
    const whole = Buffer.from(
      `${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: held({ s: "é😀" }) })}\n`,
    );
    // In the middle of a character of two bytes, and then of one of four.
    let from = 0;
    for (const upTo of [whole.indexOf("é") + 1, whole.indexOf("😀") + 2, whole.length]) {
      c.socket.write(whole.subarray(from, upTo));
      from = upTo;
      await new Promise((r) => setTimeout(r, 30));
    }
    await waitFor(() => calls.length === 1, "the call");
    expect(calls[0]!.args).toEqual({ s: "é😀" });
    calls[0]!.end("ok");
    expect(await c.answer(7)).toMatchObject({
      result: { content: [{ text: "ok" }], isError: false },
    });
    // The notification had no answer.
    expect(c.heard).toHaveLength(3);
  });

  it("answers what is not JSON and what it does not know, and goes on", async () => {
    const { server } = await serve();
    const c = await client(server);
    c.write("not json\n[1,2]\n17\n");
    c.ask("server-discover-probe-1", "server/discover");
    c.ask(2, "tools/list");
    expect(await c.answer("server-discover-probe-1")).toMatchObject({ error: { code: -32601 } });
    expect(server.listed()).toBe(true);
    expect(await c.answer(2)).toMatchObject({
      result: { tools: [{ name: "held", annotations: { readOnlyHint: true } }] },
    });
    expect(c.heard[0]).toMatchObject({ id: null, error: { code: -32700 } });
    server.expect();
    expect(server.listed()).toBe(false);
  });

  it("runs calls side by side and answers each as it ends", async () => {
    const { server, calls } = await serve();
    const c = await client(server);
    c.ask(1, "tools/call", held({ n: 1 }));
    c.ask(2, "tools/call", held({ n: 2 }));
    await waitFor(() => calls.length === 2, "both calls");
    calls[1]!.end("second");
    expect(await c.answer(2)).toMatchObject({ result: { content: [{ text: "second" }] } });
    calls[0]!.end("first");
    expect(await c.answer(1)).toMatchObject({ result: { content: [{ text: "first" }] } });
  });

  it("a cancelled call is aborted, alone, and gets no answer", async () => {
    const { server, calls } = await serve();
    const c = await client(server);
    c.ask("1", "tools/call", held());
    c.ask(1, "tools/call", held());
    await waitFor(() => calls.length === 2, "both calls");
    c.ask(undefined, "notifications/cancelled", { requestId: 1 });
    await waitFor(() => calls.some((x) => x.signal.aborted), "the abort");
    expect(calls.map((x) => x.signal.aborted)).toEqual([false, true]);
    for (const x of calls) x.end("ended");
    expect(await c.answer("1")).toMatchObject({ result: { isError: false } });
    c.ask(3, "ping");
    await c.answer(3);
    expect(c.heard.some((m) => m["id"] === 1)).toBe(false);
    expect(told.filter((t) => t.startsWith("end"))).toHaveLength(2);
  });

  it("a client that asked for progress hears it, on each update and in between", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { server, calls } = await serve();
    const c = await client(server);
    c.ask(1, "tools/call", held({}, { progressToken: "p" }));
    c.ask(2, "tools/call", held());
    await waitFor(() => calls.length === 2, "the calls");
    for (const x of calls) x.update("some");
    vi.advanceTimersByTime(31_000);
    calls[0]!.end("ok");
    await c.answer(1);
    vi.advanceTimersByTime(31_000);
    calls[0]!.update("late");
    calls[1]!.end("ok");
    await c.answer(2);
    expect(c.heard.filter((m) => m["method"] === "notifications/progress")).toEqual(
      [1, 2, 3].map((progress) => ({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken: "p", progress },
      })),
    );
    expect(told.filter((t) => t.startsWith("update"))).toHaveLength(2);
  });

  it("runs no call outside a turn, and none twice at once under one id", async () => {
    const { server, calls } = await serve();
    const c = await client(server);
    c.ask(1, "tools/call", held());
    await waitFor(() => calls.length === 1, "the call");
    c.ask(1, "tools/call", held());
    expect(await c.answer(1)).toMatchObject({ result: { isError: true } });
    expect(calls).toHaveLength(1);
    const settled = server.abortCalls();
    c.ask(2, "tools/call", held());
    expect(await c.answer(2)).toMatchObject({ result: { isError: true } });
    calls[0]!.end("ok");
    await settled;
    expect(calls).toHaveLength(1);
    expect(told).toEqual(["start held", "end held ok"]);
  });

  it("a connection that closes takes its calls with it, and a newer one takes over", async () => {
    const { server, calls } = await serve();
    const one = await client(server);
    one.ask(1, "tools/call", held());
    await waitFor(() => calls.length === 1, "the first call");
    const two = await client(server);
    await waitFor(() => calls[0]!.signal.aborted, "the first call to be aborted");
    calls[0]!.end("over");
    one.ask(2, "tools/call", held());
    expect(await one.answer(2)).toMatchObject({ result: { isError: true } });
    two.ask(1, "tools/call", held());
    await waitFor(() => calls.length === 2, "the second call");
    // The older one was not hung up on: its shim would have stopped the CLI.
    expect(one.socket.closed).toBe(false);
    two.socket.destroy();
    await waitFor(() => calls[1]!.signal.aborted, "the second call to be aborted");
    calls[1]!.end("over");
    one.ask(3, "tools/call", held());
    await waitFor(() => calls.length === 3, "a call on the one that is left");
    calls[2]!.end("ok");
    server.expect();
    await waitFor(() => one.socket.closed, "the last process's connection to be closed");
  });

  it("a call that will not end is given up, and its late result dropped", async () => {
    const { server, calls } = await serve();
    const c = await client(server);
    c.ask(1, "tools/call", held());
    await waitFor(() => calls.length === 1, "the call");
    const began = Date.now();
    await server.abortCalls();
    expect(Date.now() - began).toBeGreaterThan(4_000);
    calls[0]!.end("late");
    calls[0]!.update("later");
    await new Promise((r) => setTimeout(r, 20));
    expect(told).toEqual(["start held", "end held Operation aborted"]);
  });

  it("cuts a long result at a line, or else between characters, and keeps the rest", async () => {
    const image = { type: "image", data: "aa", mimeType: "image/png" };
    const long = {
      lines: [{ type: "text", text: "line\n".repeat(300) }, image],
      // Each is two units long, so the cut falls inside one of them in one of the two.
      even: [{ type: "text", text: "😀".repeat(700) }],
      odd: [{ type: "text", text: `x${"😀".repeat(700)}` }],
      parts: [
        { type: "text", text: "a".repeat(600) },
        { type: "text", text: "b".repeat(600) },
      ],
      fits: [{ type: "text", text: "a".repeat(1_000) }],
    };
    const { server } = await serve({
      tools: Object.entries(long).map(([name, content]) => ({
        name,
        description: "",
        inputSchema: {},
        readOnly: false,
        run: () => Promise.resolve({ content, isError: false }),
      })),
    });
    const c = await client(server);
    const get = async (name: string) => {
      c.ask(name, "tools/call", { name });
      const { result } = (await c.answer(name)) as { result: { content: typeof long.lines } };
      return result.content as { type: string; text: string }[];
    };
    const [cut, picture] = await get("lines");
    expect(picture).toEqual(image);
    expect(cut!.text.length).toBeLessThanOrEqual(1_000);
    expect(cut!.text).toMatch(/^(line\n)+line\n\n\[Cut: this result has 1500 characters\./);
    for (const name of ["even", "odd"]) {
      const [smileys] = await get(name);
      expect(smileys!.text.length).toBeLessThanOrEqual(1_000);
      // Every character is whole: a half would come back from UTF-8 as another one.
      expect(Buffer.from(smileys!.text).toString()).toBe(smileys!.text);
    }
    const [joined] = await get("parts");
    expect(readFileSync(/in (\S+)\]$/.exec(joined!.text)![1]!, "utf8")).toBe(
      `${"a".repeat(600)}\n${"b".repeat(600)}`,
    );
    expect(await get("fits")).toEqual(long.fits);
    for (const f of readdirSync(join(dir, "results")))
      expect(statSync(join(dir, "results", f)).mode & 0o777).toBe(0o600);
  });

  it("says so when the rest of a long result cannot be kept", async () => {
    // Below a file no folder can be made. (Not below /proc: some Node versions never end there.)
    writeFileSync(join(dir, "a-file"), "");
    const { server, calls } = await serve({ overflowDir: join(dir, "a-file", "results") });
    const c = await client(server);
    c.ask(1, "tools/call", held());
    await waitFor(() => calls.length === 1, "the call");
    calls[0]!.end("x".repeat(2_000));
    expect(JSON.stringify(await c.answer(1))).toContain("The rest could not be kept.");
  });
});

describe("the shim", { timeout: TIMEOUT }, () => {
  /** Run the shim under a parent it takes for `ppids[0]` at its start and `ppids[1]`
   * later, with its signals written down instead of sent, and its waits `slower`. */
  function shim(server: ToolServer, ppids: readonly [number, number], slower = 1) {
    const log = join(dir, "signals");
    const prelude = [
      `const ppids = ${JSON.stringify(ppids)}; let asked = 0;`,
      'Object.defineProperty(process, "ppid", { get: () => ppids[Math.min(asked++, 1)] });',
      `const later = setTimeout; globalThis.setTimeout = (f, ms) => later(f, ms * ${slower});`,
      `process.kill = (pid, s) => require("node:fs").appendFileSync(${JSON.stringify(log)}, pid + " " + s + "\\n");`,
    ].join("\n");
    const { command, args, env } = server.launch;
    const child = spawn(command, ["-e", `${prelude}\n${args[1]}`], {
      env: { ...env },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const out: string[] = [];
    child.stdout.on("data", (d) => out.push(String(d)));
    const gone = new Promise<number | null>((resolve) => child.once("exit", resolve));
    return {
      child,
      out,
      gone,
      signals: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
      async connected() {
        child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
        await waitFor(() => out.join("").includes('"id":1'), "the shim to connect");
      },
    };
  }

  // MUTATION: leave the second look at the parent out, or `parent > 1`, or signal nobody.
  it.each([
    ["its parent, still there", [500, 500], "500 SIGINT\n"],
    ["a parent that has changed", [500, 700], ""],
    ["one that is the first process now", [500, 1], ""],
    ["one that was so from the start", [1, 1], ""],
  ] as const)("signals %s, once, when our side is gone", async (_who, ppids, signals) => {
    const { server } = await serve();
    const s = shim(server, ppids);
    await s.connected();
    await server.close();
    expect(await s.gone).toBe(0);
    expect(s.signals()).toBe(signals);
  });

  // MUTATION: signal at once when the socket closes, or read stdin no more from then on.
  it("goes quietly when its stdin ends, and when that ends with our side", async () => {
    const { server } = await serve();
    const s = shim(server, [500, 500]);
    await s.connected();
    s.child.stdin.end();
    expect(await s.gone).toBe(0);
    const both = shim(server, [500, 500], 20);
    await both.connected();
    await server.close();
    await new Promise((r) => setTimeout(r, 100));
    both.child.stdin.end();
    expect(await both.gone).toBe(0);
    expect(both.signals()).toBe("");
  });

  it("stops a real parent that it cannot reach us for", async () => {
    const { server } = await serve();
    const { launch } = server;
    await server.close();
    const parent = spawn(
      process.execPath,
      [
        "-e",
        [
          "const { spawn } = require('node:child_process');",
          "let n = 0;",
          "process.on('SIGINT', () => n++);",
          "const { command, args, env } = JSON.parse(process.env.LAUNCH);",
          "const c = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'inherit'] });",
          "c.on('exit', (code) => setTimeout(() => { console.log(n, code); process.exit(); }, 200));",
        ].join("\n"),
      ],
      { env: { LAUNCH: JSON.stringify(launch) }, stdio: ["ignore", "pipe", "inherit"] },
    );
    let said = "";
    parent.stdout.on("data", (d) => (said += String(d)));
    await new Promise((resolve) => parent.once("close", resolve));
    expect(said).toBe("1 0\n");
  });
});
