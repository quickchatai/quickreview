// CliHost: a session host over a CLI. The engine asks it for sessions as it asks
// pi's host (core, src/engine/sessionhost.ts), and everything above that is one
// code for both.
//
// One host serves one run. What belongs to the run and not to one session is here:
// its folders and the fence around them, the limit its sessions are paid from, why
// it stopped, and clearing what the CLI kept of it. A host is disposed by its owner,
// and by a stop signal too (it registers itself for that), so that a run which is
// stopped leaves neither processes nor transcripts behind.
import { mkdirSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { onLastStep } from "@quickchatai/pi-quickreview/src/engine/livesessions.js";
import {
  hostFence,
  openSessionLog,
  type HostSessionSpec,
} from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import type { SessionHost } from "@quickchatai/pi-quickreview/src/engine/sessionhost.js";
import type { ToolFence } from "@quickchatai/pi-quickreview/src/engine/toolfence.js";
import type {
  ModelRoute,
  ProviderInventory,
  RouteResult,
} from "@quickchatai/pi-quickreview/src/modelroute.js";
import type { ThinkingLevel } from "@quickchatai/pi-quickreview/src/reviewconfig.js";
import type { CliAdapter, CliFailure, CliStart, Env } from "./contract.js";
import { cliEnv } from "./env.js";
import { commandWith, removeSocketDir, socketDirFor, varsOf, type Leftovers } from "./leftovers.js";
import { realPath } from "./path.js";
import { runOnceIn, startCli, type CliProcess } from "./process.js";
import { openPurse, type Purse } from "./purse.js";
import { CliSession, effortFor, systemPromptOf, type SessionKeeper } from "./session.js";
import { serveTools } from "./toolserver.js";
import { toolsFor } from "./tools.js";

export interface CliHostOptions {
  adapter: CliAdapter;
  /** From `findCommand`: absolute. */
  exe: string;
  route: ModelRoute;
  inventory: readonly ProviderInventory[];
  /** The person's environment, its PATH cleaned. */
  env: Env;
  home: string;
  /** Where pi's code expects an agent dir; fenced. */
  agentDir: string;
  /** The run's private folder, outside every checkout and this host's alone; the
   * caller removes it. Made in the state home's `tmp` and named `review-…` or `scan-…`:
   * what a killed run left is cleared from there and from nowhere else. */
  scratch: string;
  /** Every login folder: each adapter's, pi's, one the person moved; and the engines'
   * own, which holds their records. For the fence and the second shell guard. */
  loginPaths: readonly string[];
  /** Sessions may get a second turn (a review), or never do (a scan). */
  keep: boolean;
  /** Lenses that may run beside the lead session: the lens cap for a review, 0 for a scan. */
  lensSlots: number;
  /** What the plan begins to bill for: end the run, or go on. */
  billed: "stop" | "go";
  leftovers: Leftovers;
  /** Told once, with the sentence `stopped()` gives from then on. */
  onStop?: (reason: string) => void;
  /** Told once, when a plan began to bill and the run goes on: a sentence for the run's
   * result, since its preview could not know that it comes to that. It is logged as well. */
  onBilled?: (text: string) => void;
  log?: (line: string) => void;
}

/** How many clean-ups run at once: one beside a run, more when it only waits for them; and
 * how long it then goes on starting any. */
const CLEAN_UPS = { beside: 1, after: 3, forMs: 60_000 } as const;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class CliHost implements SessionHost {
  /** pi's catalog of models has nothing to say about a CLI's. */
  readonly modelRuntime = { getModel: (): undefined => undefined };
  /** What the file tools are kept out of. */
  readonly fence: ToolFence;

  private readonly cliDir: string;
  private readonly resultsDir: string;
  private readonly socketDir: string;
  /** What the run's own record names: the place of a session that never is. */
  private readonly noSession: string;
  private readonly keeper: SessionKeeper;
  private made = 0;
  /** Sessions being made, and those not yet over. */
  private readonly making = new Set<Promise<unknown>>();
  private readonly live = new Set<CliSession>();
  /** The sessions that hold a limit, and the last of them: a review's one lead, whose
   * purse its lenses draw from. */
  private readonly purses = new WeakMap<CliSession, Purse>();
  private lead: CliSession | undefined;
  /** Parts of the limit taken for passes that have no session yet: each gives its part back. */
  private readonly kept = new Set<() => void>();
  private why: string | null = null;
  private toldBilled = false;
  private readonly said = new Set<string>();
  private readonly toForget: string[] = [];
  /** Folders the CLI did not clear at the first try. Each gets another when the run is
   * over: a stop signals every process of the run, so it ends a clean-up that is under
   * way as well. */
  private readonly notYet = new Set<string>();
  private forgetting = 0;
  /** When a run that is over stops asking for more: its result is told, and who waits for
   * the end of the run waits for this. */
  private until = Number.POSITIVE_INFINITY;
  private idle = (): void => {};
  private gone: Promise<void> | undefined;
  private readonly release: () => void;

  constructor(private readonly o: CliHostOptions) {
    if (!isAbsolute(o.exe)) throw new Error(`the command must be an absolute path, got ${o.exe}`);
    mkdirSync(o.scratch, { recursive: true, mode: 0o700 });
    const scratch = realPath(o.scratch);
    this.cliDir = join(scratch, "cli");
    this.resultsDir = join(scratch, "results");
    this.socketDir = socketDirFor(scratch);
    // Each new, or this folder is another host's, or somebody waits at the socket's.
    for (const dir of [this.cliDir, this.resultsDir, this.socketDir])
      mkdirSync(dir, { mode: 0o700 });
    // From here on a process that dies leaves folders, though no session has begun: a
    // person may still be asked whether the review shall start.
    this.noSession = join(this.cliDir, "0", "work");
    o.leftovers.add(this.noSession, false);
    this.fence = hostFence({
      agentDir: o.agentDir,
      homeDir: o.home,
      fenceDirs: this.privateDirs(),
    });
    this.keeper = {
      adapter: o.adapter,
      keep: o.keep,
      billed: o.billed,
      nowBilled: (text) => this.nowBilled(text),
      stopped: () => this.stopped(),
      stop: (why) => this.stop(why),
      moneyOf: (session) => this.moneyOf(session),
      openPurse: (session, capUsd) => this.openPurse(session, capUsd),
      outOfMoney: () => this.lead?.endAtLimit(),
      willRun: (work) => this.o.leftovers.add(work, this.forgets()),
      start: (...start) => this.start(...start),
      released: (session) => this.released(session),
      log: (line) => this.log(line),
    };
    this.release = onLastStep(() => this.dispose());
  }

  route(): Promise<RouteResult> {
    return Promise.resolve({ ok: true, route: this.o.route });
  }
  inventory(): Promise<readonly ProviderInventory[]> {
    return Promise.resolve(this.o.inventory);
  }

  stopped(): string | null {
    return this.why;
  }

  /** The part is taken here and kept for the pass. Were it only looked at, every pass that
   * waits would begin on the same one, and all but the first would wait again in their time. */
  async lensReady(until: AbortSignal | undefined): Promise<() => void> {
    const purse = this.lead && this.purses.get(this.lead);
    const part = await purse?.takeWhenFree(until);
    if (purse === undefined || typeof part !== "number") return () => {};
    let held = true;
    const giveBack = (): void => {
      if (!held) return;
      held = false;
      this.kept.delete(giveBack);
      purse.settle("lens", part, 0);
    };
    this.kept.add(giveBack);
    return giveBack;
  }

  async makeSession(spec: HostSessionSpec): Promise<CliSession> {
    const session = this.open(spec);
    this.making.add(session);
    try {
      return await session;
    } finally {
      this.making.delete(session);
    }
  }

  private async open(spec: HostSessionSpec): Promise<CliSession> {
    const { adapter, route } = this.o;
    if (this.gone !== undefined) throw new Error("the host is disposed");
    if (this.why !== null) throw new Error(this.why);
    // Refused and never moved: another model here is another price, or another login.
    if (spec.model !== undefined && spec.model !== "" && spec.model !== route.spec)
      throw new Error(
        `this run is on ${route.spec}, and a session asked for ${
          typeof spec.model === "string" ? spec.model : `${spec.model.provider}/${spec.model.id}`
        }`,
      );
    if (spec.capUsd !== undefined && adapter.lacks.cost !== undefined)
      throw new Error(`no spend limit can be held: ${adapter.lacks.cost}`);
    const tools = await toolsFor(spec, {
      fence: this.fence,
      home: this.o.home,
      secretDirs: this.privateDirs(),
    });
    const dir = join(this.cliDir, String(++this.made));
    const work = join(dir, "work");
    mkdirSync(work, { recursive: true, mode: 0o700 });
    const session = new CliSession({
      keeper: this.keeper,
      log: openSessionLog(spec),
      dir,
      work,
      systemPrompt: systemPromptOf(spec),
      provider: route.provider,
      modelName: route.modelId,
      // Without a model named, a CLI that does not say which it runs is not asked for one.
      model: adapter.lacks.model !== undefined && route.pick !== "pinned" ? null : route.modelId,
      effort: this.effortOf(spec),
      tools: tools.map((t) => t.name),
    });
    session.serve(
      await serveTools({
        socketDir: this.socketDir,
        tools,
        ...(adapter.toolMeta !== undefined ? { meta: adapter.toolMeta } : {}),
        ...(adapter.callIdKey !== undefined ? { callIdKey: adapter.callIdKey } : {}),
        resultChars: adapter.toolResultChars,
        overflowDir: this.resultsDir,
        onStart: (call) => session.events?.callStarted(call),
        onUpdate: (call, partial) => session.events?.callUpdated(call, partial),
        onEnd: (call, result) => session.events?.callEnded(call, result),
      }),
    );
    if (spec.capUsd !== undefined) this.openPurse(session, spec.capUsd);
    else {
      const [giveBack] = this.kept;
      if (giveBack !== undefined) this.kept.delete(giveBack);
      session.giveBack = giveBack;
    }
    this.live.add(session);
    return session;
  }

  /** Stop every session, close what listens, and wait until the CLI keeps nothing of
   * the run (or has said that it cannot). Called twice, the second waits for the first. */
  dispose(): Promise<void> {
    this.gone ??= (async () => {
      this.toForget.push(...this.notYet);
      await Promise.allSettled([...this.making]);
      const sessions = [...this.live];
      for (const session of sessions) session.dispose();
      for (const session of sessions) await session.closed;
      this.until = performance.now() + CLEAN_UPS.forMs;
      await new Promise<void>((resolve) => {
        this.idle = resolve;
        this.forgetNext();
      });
      removeSocketDir(this.socketDir);
      try {
        // A record is all that leads to the folder, so the last one goes after it.
        rmSync(this.o.scratch, { recursive: true, force: true });
        this.drop(this.noSession);
      } catch (e) {
        this.log(`${this.o.scratch} is left to the next run: ${messageOf(e)}`);
      } finally {
        this.release();
      }
    })();
    return this.gone;
  }

  /** What no tool may open and no command may name: the login folders, and the run's
   * own folders that hold instructions and sockets. */
  private privateDirs(): readonly string[] {
    return [...this.o.loginPaths, this.cliDir, this.socketDir];
  }

  private effortOf(spec: HostSessionSpec): ThinkingLevel | null {
    const { name, efforts } = this.o.adapter;
    const effort = effortFor(spec.thinkingLevel, efforts);
    if (effort !== null && effort !== spec.thinkingLevel) {
      const line = `${name} has no level "${spec.thinkingLevel}": "${effort}" is asked for instead`;
      if (!this.said.has(line)) this.log(line);
      this.said.add(line);
    }
    return effort;
  }

  private start(
    start: CliStart,
    dir: string,
    work: string,
    onLine: (line: string) => void,
  ): CliProcess {
    const { adapter, env, exe } = this.o;
    return startCli({
      exe,
      argv0: adapter.command,
      start,
      dir,
      work,
      env: cliEnv(env, adapter.passEnv(env), start.env),
      onLine,
    });
  }

  // ---- the limit ------------------------------------------------------------------

  private openPurse(session: CliSession, capUsd: number): void {
    this.purses.set(session, openPurse({ capUsd, lensSlots: this.o.lensSlots }));
    this.lead = session;
  }

  private moneyOf(session: CliSession): ReturnType<SessionKeeper["moneyOf"]> {
    const own = this.purses.get(session);
    if (own !== undefined) return { purse: own, who: "lead" };
    const shared = this.lead === undefined ? undefined : this.purses.get(this.lead);
    return shared === undefined ? undefined : { purse: shared, who: "lens" };
  }

  // ---- the end of a run -----------------------------------------------------------

  private stop(why: CliFailure): void {
    if (this.why !== null) return;
    this.why = `${this.o.adapter.name}: ${why.text}`;
    for (const session of this.live) session.endWith(why);
    this.passOn(this.o.onStop, this.why);
  }

  /** Every session hears of it, and the person once. */
  private nowBilled(text: string): void {
    if (this.toldBilled) return;
    this.toldBilled = true;
    const until =
      this.lead === undefined ? "no dollar limit stops it" : "it stops at its dollar limit";
    const line = `${this.o.adapter.name}: ${text}. The run goes on, and ${until}`;
    this.log(line);
    this.passOn(this.o.onBilled, line);
  }

  /** Tell the run's owner. This may run while a CLI's output is read, where nobody would
   * catch what it throws. */
  private passOn(tell: ((text: string) => void) | undefined, text: string): void {
    try {
      tell?.(text);
    } catch (e) {
      this.log(`this could not be passed on (${messageOf(e)}): ${text}`);
    }
  }

  private log(line: string): void {
    try {
      this.o.log?.(line);
    } catch {
      // the owner's to say, and no reason to fail
    }
  }

  // ---- what the CLI keeps -----------------------------------------------------------

  /** Does the CLI keep something of a session, that it can be asked to delete? */
  private forgets(): boolean {
    return this.o.keep && this.o.adapter.forget !== undefined;
  }

  private released(session: CliSession): void {
    this.live.delete(session);
    if (session.ranIn === null) return;
    this.toForget.push(session.ranIn);
    this.forgetNext();
  }

  private forgetNext(): void {
    const most = this.gone === undefined ? CLEAN_UPS.beside : CLEAN_UPS.after;
    if (performance.now() >= this.until && this.toForget.length > 0) {
      const n = this.toForget.splice(0).length;
      this.log(
        `${this.o.adapter.name} is slow to delete what it kept: ${n} session(s) of this run are ` +
          "left to the next run on it, or to `qcr review status`",
      );
    }
    while (this.forgetting < most && this.toForget.length > 0) {
      this.forgetting++;
      void this.forget(this.toForget.shift()!).then(() => {
        this.forgetting--;
        this.forgetNext();
      });
    }
    if (this.forgetting === 0) this.idle();
  }

  /** Have the CLI delete what it kept of the sessions in `work`, if it kept anything, and
   * take them off the record. What fails twice stays on it, for the next run to try again,
   * and the person is told. Never rejects. */
  private async forget(work: string): Promise<void> {
    const { adapter, env, exe } = this.o;
    try {
      let left: string | null = null;
      if (this.forgets()) {
        const run = runOnceIn({
          exe,
          argv0: adapter.command,
          scratch: this.cliDir,
          env: cliEnv(env, adapter.passEnv(env)),
        });
        left = (await adapter.forget?.(run, work)) ?? null;
      }
      if (left === null) return this.drop(work);
      if (!this.notYet.has(work)) {
        this.notYet.add(work);
        if (this.gone !== undefined) this.toForget.push(work);
        return;
      }
      this.log(
        `${adapter.name} still keeps a session of this run. The next run on it tries again, ` +
          `and so does \`qcr review status\`. To delete it now: ` +
          commandWith(varsOf(adapter.keepsIn, env), env, left),
      );
    } catch (e) {
      this.log(`what is left of ${work} could not be cleared: ${messageOf(e)}`);
    }
  }

  private drop(work: string): void {
    try {
      this.o.leftovers.drop(work);
    } catch (e) {
      this.log(`the record of ${work} could not be removed: ${messageOf(e)}`);
    }
  }
}
