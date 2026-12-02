// The companion without Docker: chosen only when Docker does not answer, run
// on the host with the very extensions the container's pi loads (the guards
// among them), and said to be unsandboxed. Nothing here spawns docker, tmux
// or pi: every runner is a recording fake.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lensRunConfigFromEnv } from "@quickchatai/pi-quickreview/extensions/lens.js";
import type { PiHost } from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import { describe, expect, it } from "vitest";
import { COMPANION_DEFAULTS, resolveCompanionPaths, type CompanionConfig } from "../src/config.js";
import {
  CompanionLifecycle,
  companionSessionDir,
  CONTAINER,
  LENS,
  MEMORY,
  type CompanionFs,
  type DockerResult,
  type DockerRunner,
} from "../src/tui/companion.js";
import {
  chooseCompanionKind,
  NATIVE_TMUX_LABEL,
  NativeCompanion,
  nativeAgentDir,
  nativePathMap,
  nativeRunner,
  nativeTmuxLabel,
  probeDocker,
  SelectingCompanion,
  toHostPaths,
  toHostPathsInScript,
  UNSANDBOXED_WARNING,
} from "../src/tui/nativecompanion.js";
import { companionNativeDir } from "../src/install.js";
import { CompanionSidebar, paintSidebar, type SidebarView } from "../src/tui/sidebar.js";
import { stripAnsi } from "../src/tui/paint.js";

const APP = "/host/app";
const AGENT = "/host/home/.pi/agent";
const CONFIG_HOME = "/host/home/.config/qcr/default";
const NATIVE = "/host/home/.local/state/qcr-operator/default/companion-native";

const CFG: CompanionConfig = resolveCompanionPaths(
  {
    ...COMPANION_DEFAULTS,
    repo_dir: "/host/checkout",
    tracker_dir: "/host/tracker",
    tracker_docs_dir: "/host/tracker-docs",
    reviewed_repo_dir: "/host/reviewed",
    feed_dir: "/host/feed",
    alerts_dir: "/host/alerts",
    evidence_dir: "/host/evidence",
    ssh_dir: "/host/.ssh",
  },
  APP,
);

const OK: DockerResult = { ok: true, stdout: "", stderr: "", code: 0 };
const FAIL: DockerResult = { ok: false, stdout: "", stderr: "nope", code: 1 };

const NO_FS: CompanionFs = { exists: () => false, read: () => undefined, mode: () => undefined };
const noDocker: DockerRunner = async () => FAIL;

function containerLc(): CompanionLifecycle {
  return new CompanionLifecycle(CFG, noDocker, { HOME: "/host/home" }, () => {}, NO_FS);
}

/** A `run(bin, argv)` fake: records every call, answers from `answer`. */
function fakeRun(answer: (bin: string, argv: string[]) => DockerResult = () => OK) {
  const calls: Array<[string, string[]]> = [];
  const run = async (bin: string, argv: string[]): Promise<DockerResult> => {
    calls.push([bin, argv]);
    return answer(bin, argv);
  };
  return { run, calls };
}

const PROMPT = readFileSync(join(process.cwd(), "prompts", "companion.md"), "utf8");

function native(
  answer?: (bin: string, argv: string[]) => DockerResult,
  over: { stateDir?: string } = {},
) {
  const lc = containerLc();
  const { run, calls } = fakeRun(answer);
  const made: string[][] = [];
  const written = new Map<string, string>();
  const nc = new NativeCompanion(lc, {
    readText: (p) => {
      if (p !== `${APP}/prompts/companion.md`) throw new Error(`ENOENT ${p}`);
      return PROMPT;
    },
    writeText: (p, text) => void written.set(p, text),
    appRoot: APP,
    agentDir: AGENT,
    configHome: CONFIG_HOME,
    stateDir: over.stateDir ?? NATIVE,
    piBin: () => "/host/app/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    run,
    ensureDirs: (ps) => made.push(ps),
    exists: (p) => p === `${APP}/docker/vm/tmux.conf`,
  });
  return { lc, nc, calls, made, written };
}

/** Every `--extension <path>` value in an argv. */
function extensions(argv: string[]): string[] {
  const out: string[] = [];
  argv.forEach((a, i) => {
    if (a === "--extension") out.push(argv[i + 1]!);
  });
  return out;
}

describe("the choice", () => {
  it("Docker answering is the container; anything else is native", async () => {
    expect(await chooseCompanionKind(async () => true)).toBe("docker");
    expect(await chooseCompanionKind(async () => false)).toBe("native");
    expect(
      await chooseCompanionKind(async () => {
        throw new Error("spawn docker ENOENT");
      }),
    ).toBe("native");
  });

  it("asks `docker info` and wants a server version back", async () => {
    const seen: string[][] = [];
    const answering: DockerRunner = async (argv) => {
      seen.push(argv);
      return { ...OK, stdout: "27.3.1\n" };
    };
    expect(await probeDocker(answering)).toBe(true);
    expect(seen).toEqual([["info", "--format", "{{.ServerVersion}}"]]);
    expect(await probeDocker(async () => OK)).toBe(false);
    expect(await probeDocker(noDocker)).toBe(false);
  });

  it("chooses once, at the bring-up; the runner and the lifecycle follow the choice", async () => {
    const lc = containerLc();
    let probes = 0;
    let told = 0;
    const dockerCalls: string[][] = [];
    const docker: DockerRunner = async (argv) => {
      dockerCalls.push(argv);
      return OK;
    };
    const { nc, calls } = native();
    const sel = new SelectingCompanion(lc, docker, {
      dockerUp: async () => {
        probes++;
        return false;
      },
      makeNative: () => nc,
      onNative: () => told++,
    });
    // Before the choice, nothing is asked and the seam is the container's.
    expect(sel.kind).toBeUndefined();
    await sel.runner(["exec", CFG.container_name, "tmux", "has-session", "-t", CFG.session]);
    expect(dockerCalls).toHaveLength(1);
    expect(probes).toBe(0);
    await Promise.all([sel.select(), sel.select()]);
    expect(sel.kind).toBe("native");
    expect(probes).toBe(1);
    expect(told).toBe(1);
    // After it, the same seam reaches the host's tmux, never docker.
    await sel.runner(["exec", CFG.container_name, "tmux", "has-session", "-t", CFG.session]);
    expect(dockerCalls).toHaveLength(1);
    expect(calls.at(-1)).toEqual([
      "tmux",
      ["-L", NATIVE_TMUX_LABEL, "has-session", "-t", CFG.session],
    ]);
  });

  // What the TUI writes for the companion names the paths it can open: the
  // host's once native is chosen, the container's otherwise. MUTATION: make
  // SelectingCompanion.hostText return the text as it is — red.
  it("hostText: host paths once native is chosen, the text as it is for the container", async () => {
    const said = "improve the TUI in `/workspace`; the archive is /home/qcr/.pi/archive/companion";
    const nat = new SelectingCompanion(containerLc(), noDocker, {
      dockerUp: async () => false,
      makeNative: () => native().nc,
    });
    expect(nat.hostText(said)).toBe(said); // nothing chosen yet
    await nat.select();
    expect(nat.hostText(said)).toBe(
      `improve the TUI in \`/host/checkout\`; the archive is ${NATIVE}/archive/companion`,
    );
    const box = new SelectingCompanion(containerLc(), noDocker, {
      dockerUp: async () => true,
      makeNative: () => native().nc,
    });
    await box.select();
    expect(box.hostText(said)).toBe(said);
  });

  it("with Docker up it is the container companion, exactly as before", async () => {
    const lc = containerLc();
    let made = 0;
    const sel = new SelectingCompanion(lc, noDocker, {
      dockerUp: async () => true,
      makeNative: () => {
        made++;
        return native().nc;
      },
    });
    expect(await sel.select()).toBe("docker");
    expect(made).toBe(0);
    expect(sel.hostInjectDir()).toBe(lc.hostInjectDir());
  });
});

describe("the native spawn loads the container's guards", () => {
  // MUTATION: drop or reorder an extension in NativeCompanion.piArgv — this fails.
  it("every extension the container's pi loads, in the same order, from the app root", () => {
    const { lc, nc } = native();
    const container = extensions(lc.piArgv());
    const host = extensions(nc.piArgv());
    expect(host).toEqual(container.map((p) => p.replace(CONTAINER.app, APP)));
    expect(host).toContain(`${APP}/extensions/cli/companion-guard.ts`);
    expect(host).toContain(`${APP}/extensions/inline-bash.ts`);
    expect(host).toContain(LENS.extension.replace(CONTAINER.app, APP));
    expect(host).toContain(MEMORY.extension.replace(CONTAINER.app, APP));
    expect(host).toContain(`${APP}/extensions/cli/inject-bridge.ts`);
    expect(host).toContain(`${APP}/extensions/cli/tui-view.ts`);
  });

  it("runs the pinned pi, its own system prompt, and its own session dir", () => {
    const { nc } = native();
    const argv = nc.piArgv();
    expect(argv[0]).toBe(
      "/host/app/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    );
    expect(argv[argv.indexOf("--system-prompt") + 1]).toBe(`${NATIVE}/companion.md`);
    expect(argv[argv.indexOf("--session-dir") + 1]).toBe(`${NATIVE}/sessions/${CFG.session}`);
    // The container's resume rule, inherited: the conversation is reopened.
    expect(argv[argv.indexOf("--session-dir") + 2]).toBe("--continue");
    expect(argv).toContain("--approve");
  });

  it("the guard's root is the checkout, and every routing var names a host path", () => {
    const { nc } = native();
    const env = nc.piEnvPrefix();
    expect(env[0]).toBe("env");
    expect(env).toContain(`QCR_ROOT=${CFG.repo_dir}`);
    expect(env).toContain(`QCR_INJECT_DIR=${CFG.repo_dir}/inject/${CFG.session}`);
    expect(env).toContain(`QCR_FEED_DIR=${CFG.feed_dir}`);
    expect(env).toContain(`QCR_ALERTS_DIR=${CFG.alerts_dir}`);
    expect(env).toContain(`QCR_TRACKER_DIR=${CFG.tracker_dir}`);
    expect(env).toContain(`QCR_REVIEWED_REPO=${CFG.reviewed_repo_dir}`);
    expect(env).toContain(`PI_CODING_AGENT_DIR=${AGENT}`);
    expect(env).toContain(`QCR_CONFIG_HOME=${CONFIG_HOME}`);
  });

  it("no container path survives into the spawn", () => {
    const { nc } = native();
    const argv = nc.spawnArgv().slice(2).join("\n");
    for (const p of [
      CONTAINER.app,
      CONTAINER.piHome,
      CONTAINER.workspace,
      CONTAINER.feed,
      CONTAINER.alerts,
      CONTAINER.tracker,
      CONTAINER.reviewedRepo,
      CONTAINER.configHome,
      CONTAINER.stateHome,
      CONTAINER.githubRead,
    ])
      expect(argv).not.toMatch(new RegExp(`(^|[\\s='"])${p}(/|\\s|$)`, "m"));
  });

  it("spawns pi in its own tmux server, in the checkout, with the image's tmux config", async () => {
    const { nc, calls } = native((bin, argv) =>
      bin === "tmux" && argv.includes("has-session") ? FAIL : OK,
    );
    expect(await nc.spawnPi()).toBe(true);
    const [bin, argv] = calls.find(([, a]) => a.includes("new-session"))!;
    expect(bin).toBe("tmux");
    expect(argv.slice(0, 4)).toEqual(["-L", NATIVE_TMUX_LABEL, "-f", `${APP}/docker/vm/tmux.conf`]);
    expect(argv).toEqual(
      expect.arrayContaining(["new-session", "-d", "-s", CFG.session, "-c", CFG.repo_dir]),
    );
    expect(extensions(argv)).toContain(`${APP}/extensions/cli/companion-guard.ts`);
  });

  // The container keeps its conversation on its own pihome volume; the host
  // has one pi agent dir per login, shared by every install. The rollover
  // carries "the newest .jsonl" forward, so a shared dir hands one install
  // another's conversation. MUTATION: map the container's sessions or archive
  // dir under the agent dir again in nativePathMap — this fails.
  it("keeps each install's conversation and archive apart, whatever login they share", async () => {
    const a = native(undefined, { stateDir: "/host/state/a" });
    const b = native(undefined, { stateDir: "/host/state/b" });
    const dirOf = (nc: NativeCompanion): string => {
      const argv = nc.piArgv();
      return argv[argv.indexOf("--session-dir") + 1]!;
    };
    expect(dirOf(a.nc)).toBe(`/host/state/a/sessions/${CFG.session}`);
    expect(dirOf(b.nc)).toBe(`/host/state/b/sessions/${CFG.session}`);
    // The rollover's own scripts list and archive there too.
    const script = `d='${companionSessionDir(CFG.session)}'; mkdir -p '${CONTAINER.piHome}/archive/${CFG.session}/d'`;
    await a.nc.runner(["exec", CFG.container_name, "sh", "-c", script]);
    expect(a.calls.at(-1)![1][1]).toBe(
      `d='/host/state/a/sessions/${CFG.session}'; mkdir -p '/host/state/a/archive/${CFG.session}/d'`,
    );
    // pi's login, settings and models are still the user's own.
    expect(a.nc.piEnvPrefix()).toContain(`PI_CODING_AGENT_DIR=${AGENT}`);
  });

  // The image's prompt sends the companion to /feed, /workspace, /qcr-state…:
  // mount points that do not exist on the host. MUTATION: point
  // --system-prompt at the app's prompts/companion.md again, or write the
  // prompt without rewriting its paths — this fails.
  it("is told the host's paths, in the prompt it is spawned with", async () => {
    const { nc, written } = native((bin, argv) =>
      bin === "tmux" && argv.includes("has-session") ? FAIL : OK,
    );
    expect(await nc.spawnPi()).toBe(true);
    const prompt = written.get(`${NATIVE}/companion.md`);
    expect(prompt, "the prompt is written before pi is spawned on it").toBeDefined();
    const [note, body] = [
      prompt!.slice(0, prompt!.indexOf("# Companion")),
      prompt!.slice(prompt!.indexOf("# Companion")),
    ];
    expect(body).toContain(`\`${CFG.feed_dir}/snapshot.json\``);
    expect(body).toContain(`\`${CFG.repo_dir}/CONTEXT.md\``);
    expect(body).toContain(`\`${CFG.reviewed_repo_dir}\``);
    for (const p of [
      CONTAINER.feed,
      CONTAINER.workspace,
      CONTAINER.stateHome,
      CONTAINER.reviewedRepo,
    ])
      expect(body, p).not.toMatch(new RegExp(`\`${p}[\`/]`));
    // What it reads elsewhere (a skill, an agent definition, the day-open)
    // still names container paths: the note before the prompt maps them.
    expect(note).toMatch(/not in the companion container/);
    expect(note).toContain(`\`${CONTAINER.workspace}\` → \`${CFG.repo_dir}\``);
    expect(note).toContain(`\`${CONTAINER.app}\` → \`${APP}\``);
  });

  // The native pi's agent dir is the user's own, shared by every install on
  // the machine: a lens pass with no round ledger would append its cost rows
  // there, each install's into the one file. MUTATION: drop
  // QCR_LENS_LEDGER_FILE from NativeCompanion.piEnvPrefix (or stop reading it
  // in lensRunConfigFromEnv) — the ledger lands in the agent dir and this fails.
  it("its lens ledger is this install's own, never the user's shared agent dir; sessions stay put", () => {
    const fresh = mkdtempSync(join(tmpdir(), "qcr-native-agentdir-"));
    try {
      const configOf = (stateDir: string) => {
        const nc = new NativeCompanion(containerLc(), {
          appRoot: process.cwd(),
          agentDir: fresh,
          configHome: CONFIG_HOME,
          stateDir,
        });
        const env = Object.fromEntries(
          nc
            .piEnvPrefix()
            .slice(1)
            .map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]),
        );
        expect(env["QCR_LEDGER_FILE"]).toBeUndefined(); // no round: the companion's own passes
        return lensRunConfigFromEnv(env, {} as PiHost, CFG.repo_dir);
      };
      const a = configOf("/host/state/a/companion-native");
      const b = configOf("/host/state/b/companion-native");
      expect(a.ledgerPath).toBe("/host/state/a/companion-native/lens-ledger.jsonl");
      expect(b.ledgerPath).toBe("/host/state/b/companion-native/lens-ledger.jsonl");
      expect(a.ledgerPath.startsWith(fresh)).toBe(false);
      // only the ledger moves: an interactive pi with no round keeps no lens session
      expect(a.sessionsDir).toBeUndefined();
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  // The container's entrypoint links <agent dir>/agents at the image's agent
  // set; the native pi runs over the user's own agent dir, where nothing
  // links it, so its lens tool would find no agent at all. MUTATION: drop
  // QCR_LENS_AGENTS_DIR from NativeCompanion.piEnvPrefix (or stop reading it
  // in lensRunConfigFromEnv) — the registry comes back empty and this fails.
  it("its lens tool finds the shipped agent set over a fresh user agent dir", () => {
    const fresh = mkdtempSync(join(tmpdir(), "qcr-native-agentdir-"));
    try {
      const nc = new NativeCompanion(containerLc(), {
        appRoot: process.cwd(),
        agentDir: fresh,
        configHome: CONFIG_HOME,
        stateDir: NATIVE,
      });
      const env = Object.fromEntries(
        nc
          .piEnvPrefix()
          .slice(1)
          .map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]),
      );
      expect(env["PI_CODING_AGENT_DIR"]).toBe(fresh); // the login stays the user's
      const cfg = lensRunConfigFromEnv(env, {} as PiHost, CFG.repo_dir);
      expect(cfg.registry.names()).toEqual(["evidence", "explore", "pass-survey", "study"]);
      expect(existsSync(join(fresh, "agents"))).toBe(false); // nothing written into it
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  // The same gap for skills: the container's entrypoint registers the
  // checkout's skill dirs in the pi home's settings; the user's own settings
  // name none, so the native pi gets them on its command line, the ones that
  // exist. MUTATION: drop the --skill flags from NativeCompanion.piArgv — this fails.
  it("loads the checkout's skill dirs the container's settings register, when they exist", () => {
    const lc = containerLc();
    const present = new Set([`${CFG.repo_dir}/skills/companion`]);
    const nc = new NativeCompanion(lc, {
      appRoot: APP,
      agentDir: AGENT,
      configHome: CONFIG_HOME,
      stateDir: NATIVE,
      piBin: () => "/pi",
      exists: (p) => present.has(p),
    });
    const skills = nc.piArgv().flatMap((a, i, all) => (all[i - 1] === "--skill" ? [a] : []));
    expect(skills).toEqual([`${CFG.repo_dir}/skills/companion`]);
    present.add(`${CFG.repo_dir}/.claude/skills`);
    expect(nc.piArgv().filter((a) => a === "--skill")).toHaveLength(2);
  });

  it("adopts a live session instead of spawning a twin", async () => {
    const { nc, calls } = native();
    expect(await nc.spawnPi()).toBe(false);
    expect(calls.some(([, a]) => a.includes("new-session"))).toBe(false);
  });

  it("ensureUp says it is unsandboxed, needs tmux, and makes the host dirs", async () => {
    const lines: string[] = [];
    const { nc, made } = native();
    expect(await nc.ensureUp((l) => lines.push(l))).toBe("native");
    expect(lines[0]).toBe(UNSANDBOXED_WARNING);
    expect(made.flat()).toEqual(
      expect.arrayContaining([CFG.feed_dir, CFG.alerts_dir, `${NATIVE}/sessions/${CFG.session}`]),
    );
    const noTmux = native((bin) => (bin === "tmux" ? FAIL : OK));
    await expect(noTmux.nc.ensureUp()).rejects.toThrow(/install tmux/);
  });

  it("quit ends the session, as docker stop does", async () => {
    const { nc, calls } = native();
    await nc.gracefulStop();
    expect(calls).toEqual([["tmux", ["-L", NATIVE_TMUX_LABEL, "kill-session", "-t", CFG.session]]]);
  });

  // The container companion's rule (CompanionLifecycle.leaveClients): a
  // second TUI on the same native session keeps it. MUTATION: kill the
  // session unconditionally — red.
  it("quitting one of two native TUIs leaves the session to the other", async () => {
    const files = new Map<string, string>();
    const fs: CompanionFs = {
      ...NO_FS,
      list: (dir) =>
        [...files.keys()]
          .filter((p) => p.startsWith(`${dir}/`))
          .map((p) => p.slice(dir.length + 1)),
      write: (p, text) => void files.set(p, text),
      remove: (p) => void files.delete(p),
    };
    const alive = new Set([101, 102]);
    const twin = (pid: number) => {
      const lc = new CompanionLifecycle(CFG, noDocker, { HOME: "/host/home" }, () => {}, fs);
      lc.pid = pid;
      lc.isAlive = (p) => alive.has(p);
      const { run, calls } = fakeRun();
      const nc = new NativeCompanion(lc, {
        appRoot: APP,
        agentDir: AGENT,
        configHome: CONFIG_HOME,
        stateDir: NATIVE,
        readText: () => PROMPT,
        writeText: () => {},
        run,
        ensureDirs: () => {},
        exists: () => false,
      });
      return { nc, calls };
    };
    const a = twin(101);
    const b = twin(102);
    await a.nc.ensureUp();
    await b.nc.ensureUp();
    await a.nc.gracefulStop();
    alive.delete(101);
    expect(a.calls.some(([, argv]) => argv.includes("kill-session"))).toBe(false);
    await b.nc.gracefulStop();
    expect(b.calls.some(([, argv]) => argv.includes("kill-session"))).toBe(true);
  });
});

describe("the native runner", () => {
  const map: Array<[string, string]> = [
    [`${CONTAINER.piHome}/agent`, AGENT],
    [CONTAINER.piHome, "/host/home/.pi"],
    [CONTAINER.workspace, "/host/checkout"],
  ];

  it("rewrites the rollover's scripts, never what the operator types", async () => {
    const { run, calls } = fakeRun();
    const r = nativeRunner(CFG.container_name, map, { run });
    await r([
      "exec",
      CFG.container_name,
      "sh",
      "-c",
      `d='${CONTAINER.piHome}/agent/sessions/companion'; mkdir -p '${CONTAINER.piHome}/archive/x'`,
    ]);
    expect(calls[0]).toEqual([
      "sh",
      ["-c", `d='${AGENT}/sessions/companion'; mkdir -p '/host/home/.pi/archive/x'`],
    ]);
    await r([
      "exec",
      CFG.container_name,
      "tmux",
      "send-keys",
      "-t",
      "companion",
      "-l",
      "cat /workspace/x",
    ]);
    expect(calls[1]![1]).toContain("cat /workspace/x");
  });

  // Two installs with their own container names may both name their session
  // `companion`; one tmux server per label would make the second adopt, type
  // into and kill the first one's pi. MUTATION: return NATIVE_TMUX_LABEL from
  // nativeTmuxLabel whatever the name — this fails.
  it("gives each configured container name a tmux server of its own", async () => {
    const { run, calls } = fakeRun();
    for (const name of ["qcr-companion", "qcr-companion-work", "acme"])
      await nativeRunner(name, map, { run })([
        "exec",
        name,
        "tmux",
        "has-session",
        "-t",
        "companion",
      ]);
    expect(calls.map(([, a]) => a[1])).toEqual([
      NATIVE_TMUX_LABEL, // the default name keeps the server an earlier start left
      "qcr-companion-qcr-companion-work",
      "qcr-companion-acme",
    ]);
    // Never the user's default server, and never a path: one name, one label.
    expect(nativeTmuxLabel("default")).not.toBe("default");
    expect(nativeTmuxLabel("a/b")).not.toContain("/");
    expect(nativeTmuxLabel("a/b")).not.toBe(nativeTmuxLabel("a_b"));
    expect(nativeTmuxLabel("a%2fb")).not.toBe(nativeTmuxLabel("a/b"));
  });

  it("refuses anything that wants a container", async () => {
    const { run, calls } = fakeRun();
    const r = nativeRunner(CFG.container_name, map, { run });
    expect((await r(["inspect", CFG.container_name])).ok).toBe(false);
    expect((await r(["exec", CFG.container_name, "cat", "/etc/passwd"])).ok).toBe(false);
    expect(calls).toEqual([]);
  });

  // A host path goes into a script quoted for where its container path stood.
  // MUTATION: drop the quoting from toHostPathsInScript — this fails.
  it("quotes a host path for the shell context it lands in", () => {
    const odd: Array<[string, string]> = [[CONTAINER.workspace, `/h/o'b "x" $y`]];
    expect(toHostPathsInScript(`cat '/workspace/a'`, odd)).toBe(`cat '/h/o'\\''b "x" $y/a'`);
    expect(toHostPathsInScript(`cat "/workspace/a"`, odd)).toBe(`cat "/h/o'b \\"x\\" \\$y/a"`);
    expect(toHostPathsInScript(`cat /workspace/a`, odd)).toBe(`cat '/h/o'\\''b "x" $y'/a`);
    // An apostrophe earlier in the script still leaves the quoting known.
    expect(toHostPathsInScript(`echo 'it'\\''s'; d='/workspace'`, odd)).toBe(
      `echo 'it'\\''s'; d='/h/o'\\''b "x" $y'`,
    );
    // A plain host path stays exactly as it was written.
    expect(toHostPathsInScript(`d='/workspace/x' /workspace`, map)).toBe(
      `d='/host/checkout/x' /host/checkout`,
    );
  });

  it("rewrites a container path only where it stands as a path", () => {
    expect(toHostPaths("QCR_ROOT=/workspace", map)).toBe("QCR_ROOT=/host/checkout");
    expect(toHostPaths("/workspace/inject/companion", map)).toBe("/host/checkout/inject/companion");
    expect(toHostPaths("/workspaces/other", map)).toBe("/workspaces/other");
    expect(toHostPaths("openai-codex/workspace", map)).toBe("openai-codex/workspace");
    expect(toHostPaths(`${CONTAINER.piHome}/agent/x`, map)).toBe(`${AGENT}/x`);
  });

  it("maps no ssh or tmux-socket mount: on the host, ssh is the host's own", () => {
    const lc = containerLc();
    const dests = nativePathMap(lc, {
      appRoot: APP,
      agentDir: AGENT,
      configHome: CONFIG_HOME,
      stateDir: NATIVE,
    }).map(([d]) => d);
    expect(dests.some((d) => d.includes(".ssh") || d.startsWith("/run/"))).toBe(false);
    expect(dests).toContain(CONTAINER.app);
  });

  it("keeps the conversation in the install's own dir: one per install, none under the login", () => {
    const a = companionNativeDir({ HOME: "/h", QCR_INSTALL: "work" });
    expect(a).toBe("/h/.local/state/qcr-operator/work/companion-native");
    expect(companionNativeDir({ HOME: "/h", QCR_INSTALL: "home" })).not.toBe(a);
  });

  it("uses the user's own pi agent dir, or the one PI_CODING_AGENT_DIR names", () => {
    expect(nativeAgentDir({ HOME: "/h" })).toBe("/h/.pi/agent");
    expect(nativeAgentDir({ HOME: "/h", PI_CODING_AGENT_DIR: "/x/agent" })).toBe("/x/agent");
  });
});

describe("the column says so", () => {
  const VIEW = (header: Partial<SidebarView["header"]>): SidebarView => ({
    header: { up: true, piUp: true, day: "2026-10-23", lastWake: "—", memory: "ok", ...header },
    lines: ["x"],
    focused: false,
    available: true,
    offset: 0,
    alerts: [],
  });

  it("an unsandboxed companion and memory off for want of Docker, in the header", () => {
    const text = stripAnsi(
      paintSidebar(
        VIEW({ unsandboxed: true, memory: "off", memoryNote: "memory off (no Docker)" }),
        80,
        20,
      ).join("\n"),
    );
    expect(text).toContain("companion unsandboxed");
    expect(text).toContain("memory off (no Docker)");
  });

  it("the sidebar carries the flags it was told, and only those", () => {
    const sb = new CompanionSidebar(
      { container_name: CFG.container_name, session: CFG.session },
      noDocker,
      { available: () => true },
    );
    expect(sb.view().header.unsandboxed).toBeUndefined();
    sb.setHeader({ unsandboxed: true, memory: "off", memoryNote: "memory off (no Docker)" });
    expect(sb.view().header).toMatchObject({
      unsandboxed: true,
      memory: "off",
      memoryNote: "memory off (no Docker)",
    });
  });
});

describe("the TUI wires it", () => {
  const index = readFileSync(join(process.cwd(), "src", "tui", "index.ts"), "utf8");

  it("chooses in the bring-up, keeps the containerised TUI on its wrapper-run container", () => {
    expect(index).toMatch(
      /const selecting = socketMode\s*\? undefined\s*: new SelectingCompanion\(/,
    );
    expect(index).toMatch(/const companionDocker = selecting\s*\? selecting\.runner/);
    expect(index).toMatch(/selecting \?\?\s*laptopLifecycle\(/);
    // The column says it: the header flag and a notice, when native is chosen.
    expect(index).toMatch(
      /onNative: \(\) => \{\s*app\.sidebar\?\.setHeader\(\{ unsandboxed: true \}\);/,
    );
  });

  // MUTATION: drop the `hostText` option from the CompanionRollover in
  // src/tui/index.ts — the native rollover delivers container paths, red.
  it("hands the rollover the companion's own path spelling", () => {
    expect(index).toMatch(
      /new CompanionRollover\([^]*?hostText: \(text\) => companion\.hostText\?\.\(text\) \?\? text,[^]*?\}\);/,
    );
  });

  it("a local engine with no Docker is memory off, said in the column", () => {
    expect(index).toMatch(
      /offReason: async \(\) => \(\(await dockerUp\(\)\) \? undefined : MEMORY_OFF_NO_DOCKER\)/,
    );
    expect(index).toMatch(/memoryNote: noDocker \? MEMORY_OFF_NO_DOCKER : undefined/);
  });
});
