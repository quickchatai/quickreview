// The model's bash in the daemon's two panes, end to end: a bot debug round
// (src/debugroundpi.ts) and a takeover (src/takeoverpi.ts), each run by its own
// entry with the REAL `pi` CLI in a pty over a local OpenAI-compatible endpoint
// (no model, nothing leaves loopback).
//
// Each pane reads the install's model env from the secrets dir its spec names and
// starts pi on it, where pi's credential lookup reads the key: the endpoint sees
// the key on every request. The model then runs one bash command that prints what
// it can see, and the PR's session JSONL keeps what the command printed. The
// command sees the reviewer's allowlist of pi's env (the bot's main session's,
// packages/pi-plugin/src/engine/bashenv.ts BOT_BASH_ENV_ALLOW): the routing, the
// memory identity and the basics, and never the key.
//
// The extensions pi loads by path import the review core from its dist/, so the
// smoke runs after `npm run build`, as the debug-pi smoke does. Skipped without
// `script` or off linux.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { sessionCommandMarker } from "@quickchatai/pi-quickreview/src/session-command.js";
import type { DebugRoundSpec } from "../src/debuground.js";
import { runDebugRoundPane } from "../src/debugroundpi.js";
import { TAKEOVER_TOOLS, type TakeoverSpec } from "../src/takeover.js";
import { runTakeover } from "../src/takeoverpi.js";
import {
  FAKE_MODEL,
  startFakeOpenAI,
  writeFakeProvider,
  type FakeOpenAI,
} from "./helpers/fake-openai.js";

const ROOT = resolve(import.meta.dirname, "..");
const PI_BIN = join(ROOT, "node_modules", ".bin", "pi");
const hasScript = spawnSync("script", ["--version"], { encoding: "utf8" }).status === 0;
const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

const tmp = mkdtempSync(join(tmpdir(), "pane-bash-env-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** The key the install keeps in its secrets dir, under a name the provider reads. */
const KEY = "sk-model-env-key-not-for-a-pane-bash";
const KEY_NAME = "SMOKE_PROVIDER_KEY";

/** What the model's command prints: the key, a routing name, the memory
 * identity and whether PATH is set. */
const PROBE = `echo "key=[$${KEY_NAME}] pr=[$QCR_PR] ov=[$OPENVIKING_PEER_ID] path=[\${PATH:+set}]"`;
/** What it prints under the reviewer's allowlist. */
const SEEN = "key=[] pr=[7] ov=[pr-7] path=[set]";

/** The install's secrets dir with the key in its model env. */
function secretsDir(dir: string): string {
  const secrets = join(dir, "secrets");
  mkdirSync(join(secrets, "model-env"), { recursive: true });
  writeFileSync(join(secrets, "model-env", KEY_NAME), `${KEY}\n`, { mode: 0o600 });
  return secrets;
}

/** The text of every JSONL under `dir`. */
function sessionsText(dir: string): string {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => readFileSync(join(dir, f), "utf8"))
      .join("\n");
  } catch {
    return "";
  }
}

describe.skipIf(!hasScript || process.platform !== "linux")(
  "smoke: the model's bash in a pane, the real pi CLI in a pty, on a local endpoint",
  () => {
    let server: FakeOpenAI;
    beforeAll(async () => {
      server = await startFakeOpenAI();
    });
    afterAll(async () => {
      await server.close();
    });

    /** The pty: `script` gives pi a terminal; the test plays the person, who
     * leaves (^D on an empty editor) once `ready` holds. `extra` is what the person
     * says first, as pi's first message. */
    const inPty =
      (screen: { text: string }, ready: () => boolean, extra: string[] = []) =>
      (cmd: { bin: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }) =>
        new Promise<number>((done, fail) => {
          const line = `stty cols 140 rows 50; exec ${[cmd.bin, ...cmd.args, ...extra].map(q).join(" ")}`;
          const child = spawn("script", ["-qefc", line, "/dev/null"], {
            cwd: cmd.cwd,
            env: cmd.env,
            stdio: ["pipe", "pipe", "pipe"],
          });
          child.stdout.on("data", (b: Buffer) => (screen.text += b.toString()));
          child.stderr.on("data", (b: Buffer) => (screen.text += b.toString()));
          child.stdin.on("error", (err: NodeJS.ErrnoException) => {
            if (err.code !== "EPIPE") fail(err);
          });
          const t0 = Date.now();
          const poll = setInterval(() => {
            if (ready() || Date.now() - t0 > 45_000) {
              clearInterval(poll);
              child.stdin.write("\x04");
              setTimeout(() => child.kill("SIGKILL"), 10_000);
            }
          }, 250);
          child.on("close", (c) => {
            clearInterval(poll);
            done(c ?? 1);
          });
        });

    /** The script: one bash call that prints the probe, then the closing answer. */
    const scriptProbe = (closing: string): number => {
      server.script([
        { toolCalls: [{ id: "call-env", name: "bash", args: { command: PROBE } }] },
        { text: closing },
      ]);
      return server.requests.length;
    };

    // MUTATION: drop PANE_BASH_ALLOWLIST from takeoverEnv (src/takeoverpi.ts),
    // which debugRoundEnv builds on: the debug extension keeps pi's own bash
    // env, the command prints the key, and this fails.
    it("a debug round's pi authenticates with the key, and the model's bash never sees it", async () => {
      const dir = mkdtempSync(join(tmp, "debug-"));
      const agent = join(dir, "agent");
      writeFakeProvider(agent, server.baseUrl, { apiKey: `$${KEY_NAME}` });
      mkdirSync(join(agent, "agents"), { recursive: true });
      const work = join(dir, "work");
      mkdirSync(work);
      const order = "ROUND ORDER: review PR 7.\n";
      const payload = join(dir, "payload.md");
      writeFileSync(payload, order);
      const sha = createHash("sha256").update(order).digest("hex");
      const system = join(dir, "system.md");
      writeFileSync(system, "You are the reviewer.\n");
      const sessions = join(dir, "sessions");
      const spec: DebugRoundSpec = {
        v: 1,
        pr: 7,
        session: "debug-pr-7",
        command_id: "cmd-1",
        round_no: null,
        // the production tree, whose env shims the pane's pi loads
        root: ROOT,
        cwd: work,
        agent_dir: agent,
        borrow_dir: join(dir, "run", "debug-pr-7.agent"),
        idle_ms: 60_000,
        session_dir: sessions,
        model: FAKE_MODEL,
        system_prompt_file: system,
        extensions: ["bash-guard", "debug-round"].map((e) =>
          join(ROOT, "extensions", "cli", `${e}.ts`),
        ),
        payload_path: payload,
        payload_sha256: sha,
        marker: sessionCommandMarker("cmd-1", sha),
        planned_wave: false,
        passes_dir: join(dir, "passes"),
        lens_dir: join(dir, "lens"),
        env: {
          QCR_SANDBOX_ROOT: work,
          QCR_PR: "7",
          QCR_SECRETS_DIR: secretsDir(dir),
          OPENVIKING_PEER_ID: "pr-7",
          PI_OFFLINE: "1",
          PI_TELEMETRY: "0",
        },
      };
      const specFile = join(dir, "spec.json");
      writeFileSync(specFile, JSON.stringify(spec), { mode: 0o600 });
      expect(readFileSync(specFile, "utf8")).not.toContain(KEY);
      const heard = scriptProbe("round done");
      const screen = { text: "" };
      const lines: string[] = [];
      const code = await runDebugRoundPane(specFile, {
        piBin: PI_BIN,
        env: { PATH: process.env["PATH"], HOME: join(dir, "home"), TERM: "xterm-256color" },
        log: (l) => lines.push(l),
        run: inPty(screen, () => sessionsText(sessions).includes("round done")),
      });
      expect(lines).toEqual([]);
      expect(screen.text).not.toMatch(/Extension error|Failed to load extension/i);
      expect(code).toBe(0);
      // pi's credential lookup read the key from its env, for every request
      const asked = server.requests.slice(heard);
      expect(asked).toHaveLength(2);
      for (const r of asked) expect(r.headers["authorization"]).toBe(`Bearer ${KEY}`);
      // the command ran on the reviewer's allowlist: no key
      const text = sessionsText(sessions);
      expect(text).toContain(SEEN);
      expect(text).not.toContain(KEY);
    }, 120_000);

    // MUTATION: drop the pane-bash shim from takeoverArgv (src/takeoverpi.ts):
    // pi's own bash hands the command pi's whole env, the command prints the key,
    // and this fails. MUTATION: drop PANE_BASH_ALLOWLIST from takeoverEnv: the
    // shim falls back to a round's list, the memory identity the reviewer's bash
    // has is gone (ov=[]), and this fails.
    it("a takeover's pi authenticates with the key, and the model's bash never sees it", async () => {
      const dir = mkdtempSync(join(tmp, "takeover-"));
      const agent = join(dir, "agent");
      writeFakeProvider(agent, server.baseUrl, { apiKey: `$${KEY_NAME}` });
      const work = join(dir, "work");
      mkdirSync(work);
      // The PR's session as the bot's last round left it.
      const sessions = join(dir, "sessions");
      mkdirSync(sessions);
      const bot = SessionManager.create(work, sessions);
      bot.appendMessage({
        role: "user",
        content: [{ type: "text", text: "ROUND ORDER: review PR 7" }],
        timestamp: 1,
      });
      bot.appendMessage(fauxAssistantMessage("Round 1: nothing to report."));
      const file = bot.getSessionFile()!;
      const spec: TakeoverSpec = {
        v: 1,
        pr: 7,
        session: "takeover-pr-7",
        root: ROOT,
        cwd: work,
        agent_dir: agent,
        borrow_dir: join(dir, "run", "takeover-pr-7.agent"),
        session_file: file,
        model: FAKE_MODEL,
        extensions: [join(ROOT, "extensions", "cli", "bash-guard.ts")],
        env: {
          QCR_SANDBOX_ROOT: work,
          QCR_TAKEOVER: "1",
          QCR_PR: "7",
          QCR_SECRETS_DIR: secretsDir(dir),
          OPENVIKING_PEER_ID: "pr-7",
          PI_OFFLINE: "1",
          PI_TELEMETRY: "0",
        },
        idle_ms: 60_000,
        tools: TAKEOVER_TOOLS,
      };
      const specFile = join(dir, "spec.json");
      writeFileSync(specFile, JSON.stringify(spec), { mode: 0o600 });
      const heard = scriptProbe("takeover done");
      const screen = { text: "" };
      const lines: string[] = [];
      const code = await runTakeover(specFile, {
        piBin: PI_BIN,
        env: { PATH: process.env["PATH"], HOME: join(dir, "home"), TERM: "xterm-256color" },
        log: (l) => lines.push(l),
        // the operator's first words, as pi's first message
        run: inPty(screen, () => sessionsText(sessions).includes("takeover done"), [
          "What does your shell see?",
        ]),
      });
      expect(lines).toEqual([]);
      expect(screen.text).not.toMatch(/Extension error|Failed to load extension/i);
      expect(code).toBe(0);
      const asked = server.requests.slice(heard);
      expect(asked).toHaveLength(2);
      for (const r of asked) expect(r.headers["authorization"]).toBe(`Bearer ${KEY}`);
      const text = sessionsText(sessions);
      expect(text).toContain(SEEN);
      expect(text).not.toContain(KEY);
    }, 120_000);
  },
);
