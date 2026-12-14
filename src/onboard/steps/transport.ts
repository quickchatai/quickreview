// The stack transport — THE ONE DECISION POINT for "where does this system
// actually run?".
//
// Bring-up, layered verification, the proof round and the go-live flip run
// either against `docker compose` on this machine or against a VM/server over
// ssh. They are written once, not twice with `ssh` in front of every command:
// exactly one function decides — `stackTransportFor(ctx)` — and every step
// asks IT for the four things it actually needs from the host: are the
// containers up, run this argv in the daemon, does health answer, restart so
// the daemon re-reads its config. The TUI follows the same discipline
// (`runnerFor(cfg)` in src/tui/remote.ts: one interface, two implementations,
// one place that picks). The steps keep their logic, their check names, their
// fix text and their tests; what changes underneath them is the transport.
//
// Two implementations, and they are NOT symmetrical, because the two topologies
// genuinely are not:
//
//   * compose — `docker compose …` here. Health is a plain fetch to the
//     published loopback port; a restart recreates the daemon
//     (`docker compose up -d --no-deps --force-recreate daemon`), so it mounts
//     the config home the project `.env` names now.
//     This transport delegates to the helpers in compose.ts rather than
//     re-deriving them.
//   * ssh — `ssh <alias> sudo docker …` there, with BatchMode on every hop (see
//     ssh.ts: a prompt is a hang, and a hang is the failure mode of this whole
//     route). Health is curl ON the box against its loopback publish, because
//     the daemon's port is deliberately not exposed off the VM. And a "restart"
//     is `scripts/deploy.sh release <version>` — on that route the config the
//     daemon reads is the one the release ships, so re-running the recorded
//     release IS the restart, with every one of its preflights intact. Never a hand-rolled
//     `ssh … docker restart` that would leave the box running a config nobody
//     shipped.
import { TUI_DEFAULTS } from "../../config.js";
import type { CheckResult, OnboardAdapters, ProcessResult, StepContext } from "../engine.js";
import {
  CONTAINER_COMMANDS_DIR,
  CONTAINER_STATE_DIR,
  DAEMON_SERVICE,
  MEMORY_SERVICE,
  composeArgs,
  composePs,
  composeTail,
  containerStateCheck,
  daemonExecArgs,
  daemonRootExecArgs,
  healthUrl,
  memoryOn,
  isUp,
  nodeStreamRunner,
  readConfigText,
  restartDaemon,
  rootOf,
  serviceRow,
  type StreamRunner,
} from "./compose.js";
import {
  effectiveInventoryPath,
  deployArgv,
  deployCommandLine,
  recordedReleaseVersion,
  releaseVersionOf,
} from "./deploysh.js";
import { operatorCommandWriteScriptAt } from "../../operatorwrite.js";
import { INGRESS_OPTIONS, readTomlKey, type IngressOption } from "./ingress.js";
import { VM_INVENTORY_STEP_ID, inventoryTargetMismatch, vmDeployNames } from "./inventory.js";
import { sshArgv, sshCommandLine } from "./ssh.js";
import { sshAliasOf, topologyOf } from "./topology.js";

export const DEFAULT_HEALTH_TIMEOUT_MS = 10_000;

export type TransportKind = "compose" | "ssh";

/** What a probe of the daemon's container found; `unknown` is a probe that failed. */
export type DaemonState =
  | { readonly state: "running" | "stopped" }
  | { readonly state: "unknown"; readonly detail: string };

/**
 * Everything the bring-up tail needs from the host the system runs on. Total
 * by construction: nothing here throws, and an unreachable host is a red check
 * with its own fix, never an exception.
 */
export interface StackTransport {
  readonly kind: TransportKind;
  /** One clause naming where these commands run, for a check detail. */
  readonly where: string;
  /** Layer 1 of verification: is the daemon (and the chosen ingress) up? */
  containerChecks(ingress: IngressOption | null): Promise<CheckResult[]>;
  /** Is the daemon up enough to talk to? A probe that failed reads false. */
  running(): Promise<boolean>;
  /**
   * The same probe, with a failed one kept apart from a daemon that is not
   * running: `unknown` carries why the host could not be asked.
   */
  daemonState(): Promise<DaemonState>;
  /** The same probe for the container `execMemory` runs in. The memory engine
   * runs apart from the daemon, so it can be up while the daemon is stopped. */
  memoryState(): Promise<DaemonState>;
  /** Run an argv INSIDE the daemon container. */
  exec(argv: readonly string[]): Promise<ProcessResult>;
  /** The same, as uid 0: the one way to write the root-sealed operator
   * command directory (`commands/operator/`), as `qcr drain` and the TUI's
   * levers do. Used for the operator's own commands only. */
  execAsRoot(argv: readonly string[]): Promise<ProcessResult>;
  /** Run an argv INSIDE the container that owns the memory engine: the memory
   * sidecar on the compose stack; on the server route the one
   * `[tui] memory_container` names apart from the daemon's, else the sidecar
   * the deploy runs — the container the stack check probes. */
  execMemory(argv: readonly string[]): Promise<ProcessResult>;
  /** Layer 2 of verification: does the daemon answer `GET /health`? */
  health(): Promise<CheckResult>;
  /** Make the daemon re-read config.toml. */
  restart(log: (line: string) => void, running: boolean): Promise<CheckResult>;
  /** Bring what fronts the daemon to the chosen ingress shape: on compose the
   * chosen tunnel sidecar up and every other one stopped; on the server the
   * named tunnel's host service checked, which only a provision installs. */
  applyIngress(ingress: IngressOption, log: (line: string) => void): Promise<CheckResult[]>;
  /** The command the OPERATOR types to read the daemon's log. */
  logsCommand(tail: number): string;
  /** The command the OPERATOR types to run something in the daemon container. */
  execCommand(rest: string): string;
  /** The command the OPERATOR types to run the daemon's own CLI. */
  cliCommand(rest: string): string;
}

export interface TransportOptions {
  /** Long-running commands (the deploy that stands in for a restart). */
  stream?: StreamRunner;
  /** Health probe budget. */
  healthTimeoutMs?: number;
}

/** The running daemon's own `dry_run` — the value it read at boot, from the
 * status.json it writes — or why it could not be read. config.toml is what
 * the NEXT start reads; this is what the gate does now. */
export async function runningDryRun(
  transport: StackTransport,
): Promise<{ dryRun: boolean } | { unknown: string }> {
  const r = await transport.exec(["cat", `${CONTAINER_STATE_DIR}/status.json`]);
  if (r.code !== 0)
    return { unknown: (r.stderr || r.stdout).trim().slice(0, 200) || `exit ${r.code}` };
  try {
    const parsed = JSON.parse(r.stdout) as { dry_run?: unknown };
    if (typeof parsed.dry_run === "boolean") return { dryRun: parsed.dry_run };
  } catch {
    // falls through: not a status snapshot
  }
  return { unknown: "status.json carries no dry_run" };
}

/**
 * THE decision point. Every step in the bring-up tail calls this and nothing
 * else; adding a third topology one day means adding one implementation and
 * one branch HERE, not touching four steps.
 */
export function stackTransportFor(ctx: StepContext, opts: TransportOptions = {}): StackTransport {
  return topologyOf(ctx.choices) === "vm" ? sshTransport(ctx, opts) : composeTransport(ctx, opts);
}

// ---- this computer -----------------------------------------------------------

function composeTransport(ctx: StepContext, opts: TransportOptions): StackTransport {
  const root = rootOf(ctx.adapters);
  const stream = opts.stream ?? nodeStreamRunner;
  const healthTimeoutMs = opts.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const serviceState = async (service: string): Promise<DaemonState> => {
    const ps = await composePs(ctx.adapters.runner, root);
    if (!ps.ok) return { state: "unknown", detail: ps.detail };
    return { state: isUp(serviceRow(ps.rows, service)) ? "running" : "stopped" };
  };
  const daemonState = (): Promise<DaemonState> => serviceState(DAEMON_SERVICE);

  return {
    kind: "compose",
    where: "on this machine, through docker compose",

    async containerChecks(ingress) {
      const config = readConfigText(ctx.adapters);
      return containerStateCheck(await composePs(ctx.adapters.runner, root), ingress, {
        memory: config === null || memoryOn(config),
      });
    },

    async running() {
      return (await daemonState()).state === "running";
    },

    daemonState,

    memoryState: () => serviceState(MEMORY_SERVICE),

    async exec(argv) {
      return ctx.adapters.runner.run("docker", daemonExecArgs(root, argv));
    },

    async execAsRoot(argv) {
      return ctx.adapters.runner.run("docker", daemonRootExecArgs(root, argv));
    },

    async execMemory(argv) {
      return ctx.adapters.runner.run(
        "docker",
        composeArgs(root, ["exec", "-T", MEMORY_SERVICE, ...argv]),
      );
    },

    async health() {
      const url = healthUrl(root);
      return probeHealthOverHttp(ctx.adapters, url, healthTimeoutMs, {
        badStatus:
          "Fix: `docker compose logs --tail 200 daemon`. A daemon that started but cannot serve is nearly always a config.toml " +
          "the loader rejected; the log line says which key",
        notPayload:
          "Fix: something else is listening on that port. Change QCR_WEBHOOK_PORT in .env and run the bring-up step again",
        unreachable:
          "Fix: check the port is published (`docker compose ps`) and that QCR_WEBHOOK_PORT/QCR_WEBHOOK_BIND in .env match what " +
          "you are probing; then `docker compose logs --tail 200 daemon`",
      });
    },

    async restart(log, running) {
      return restartDaemon(stream, root, log, running, ctx.adapters.paths.configPath);
    },

    async applyIngress(ingress, log) {
      const ps = await composePs(ctx.adapters.runner, root);
      if (!ps.ok) {
        return [
          {
            name: "ingress-sidecar",
            ok: false,
            detail: `could not ask Docker which tunnel sidecar runs (${ps.detail}) — the config is on disk; make Docker reachable and run the ingress step again`,
          },
        ];
      }
      const checks: CheckResult[] = [];
      // `.env` no longer names another shape's profile, so `up` leaves its
      // sidecar running: stop it by name, under its own profile.
      for (const row of ps.rows) {
        if (!row.service.startsWith("tunnel-") || row.service === ingress.service || !isUp(row))
          continue;
        const profile = INGRESS_OPTIONS.find((o) => o.service === row.service)?.profile ?? "";
        const stop = composeTail(profile, ["stop", row.service]);
        log(`stopping ${row.service}: the ${ingress.id} shape does not use it`);
        const r = await ctx.adapters.runner.run("docker", composeArgs(root, stop));
        checks.push(
          r.code === 0
            ? {
                name: "ingress-sidecar",
                ok: true,
                detail: `${row.service} stopped — the ${ingress.id} shape does not use it`,
              }
            : {
                name: "ingress-sidecar",
                ok: false,
                detail:
                  `\`docker compose ${stop.join(" ")}\` exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(0, 300) || "no output"} — ` +
                  "it still fronts the daemon; stop it by hand, or run the ingress step again",
              },
        );
      }
      // A stack that is down starts the chosen sidecar with its bring-up.
      if (ingress.service === null || !isUp(serviceRow(ps.rows, DAEMON_SERVICE))) return checks;
      const up = composeTail(ingress.profile, ["up", "-d", "--no-deps", ingress.service]);
      log(`starting ${ingress.service} for the ${ingress.id} shape`);
      const r = await stream.run("docker", composeArgs(root, up), (line) => log(line));
      checks.push(
        r.code === 0
          ? {
              name: "ingress-sidecar",
              ok: true,
              detail: `${ingress.service} is up with the ${ingress.id} shape's settings`,
            }
          : {
              name: "ingress-sidecar",
              ok: false,
              detail:
                `\`docker compose ${up.join(" ")}\` exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(0, 300) || "no output"} — ` +
                `the config is on disk but ${ingress.service} is not running; \`docker compose logs ${ingress.service}\` says why, then run the ingress step again`,
            },
      );
      return checks;
    },

    logsCommand: (tail) => `docker compose logs --tail ${tail} daemon`,
    execCommand: (rest) => `docker compose exec ${DAEMON_SERVICE} ${rest}`,
    cliCommand: (rest) => `docker compose exec ${DAEMON_SERVICE} node dist/src/cli.js ${rest}`,
  };
}

// ---- a VM or server over ssh -------------------------------------------------

/** Where the VM's daemon container lives, read from config.toml's [tui] block
 * (the same values the operator TUI uses) with the shipped defaults. */
export interface RemoteFacts {
  alias: string;
  container: string;
  /** The container the memory engine runs in: `[tui] memory_container`, else `container`. */
  memoryContainer: string;
  sudo: boolean;
  /** The loopback port the server's run spec publishes the daemon on: the
   * inventory's `webhook_port`, else group_vars' (never config.toml's own
   * `[server] port`, which is the port inside the container). */
  port: number;
}

export function remoteFactsFor(
  adapters: OnboardAdapters,
  choices: Readonly<Record<string, unknown>>,
): RemoteFacts {
  const text = readConfigText(adapters);
  const container = (text ? readTomlKey(text, "tui", "container") : null)?.trim();
  const sudo = (text ? readTomlKey(text, "tui", "sudo_docker") : null)?.trim();
  const daemonContainer = container && container !== "" ? container : TUI_DEFAULTS.container;
  const memory = (text ? readTomlKey(text, "tui", "memory_container") : null)?.trim();
  return {
    alias: sshAliasOf(choices),
    container: daemonContainer,
    memoryContainer: memory && memory !== "" ? memory : daemonContainer,
    // The playbook's Docker socket is root-owned; sudo is the shipped default
    // and only an explicit `false` turns it off.
    sudo: sudo === undefined || sudo === "" ? TUI_DEFAULTS.sudo_docker : sudo !== "false",
    port: vmDeployNames(rootOf(adapters)).webhookPort,
  };
}

/** The container the memory engine runs in on the server: the one
 * `[tui] memory_container` names apart from the daemon's container, else the
 * sidecar scripts/deploy.sh always deploys on the VM (`memory_container_name`),
 * never the daemon's own name. The server transport and the memory step's
 * forward read it alike. */
export function vmMemoryContainer(
  root: string,
  facts: Pick<RemoteFacts, "container" | "memoryContainer">,
): string {
  return facts.memoryContainer !== facts.container
    ? facts.memoryContainer
    : vmDeployNames(root).memoryContainer;
}

/** The container names a `docker ps --format '{{.Names}}…'` listing shows,
 * one per row. Docker's `name=` filter matches substrings, so a caller picks
 * its container out of these by EXACT name — never by prefix. */
function psRows(stdout: string): Array<{ name: string; rest: string }> {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .map((l) => {
      const cut = l.search(/\s/);
      return cut < 0 ? { name: l, rest: "" } : { name: l.slice(0, cut), rest: l.slice(cut).trim() };
    });
}

function sshTransport(ctx: StepContext, opts: TransportOptions): StackTransport {
  const root = rootOf(ctx.adapters);
  const facts = remoteFactsFor(ctx.adapters, ctx.choices);
  // Shipping a changed config is a release of the version already deployed
  // (the config home rides every release).
  const version = recordedReleaseVersion(ctx.choices);
  const shipLine = (): string =>
    version === null
      ? "scripts/deploy.sh release <version>"
      : deployCommandLine("release", { version });
  const stream = opts.stream ?? nodeStreamRunner;
  const healthTimeoutS = Math.max(
    1,
    Math.ceil((opts.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS) / 1000),
  );
  const dockerPrefix = facts.sudo ? ["sudo", "docker"] : ["docker"];
  // The container the memory engine runs in, for the stack check and for
  // execMemory alike (`vmMemoryContainer`).
  const sidecarContainer = vmMemoryContainer(root, facts);
  const remote = (argv: readonly string[]): Promise<ProcessResult> =>
    ctx.adapters.runner.run("ssh", sshArgv(facts.alias, argv));
  const healthEndpoint = `http://127.0.0.1:${facts.port}/health`;
  const containerState = async (container: string): Promise<DaemonState> => {
    // No alias recorded: the server route was never deployed to.
    if (facts.alias === "") return { state: "stopped" };
    const ps = await remote([
      ...dockerPrefix,
      "ps",
      "--filter",
      `name=${container}`,
      "--format",
      "{{.Names}}",
    ]);
    if (ps.code !== 0) {
      return {
        state: "unknown",
        detail: (ps.stderr || ps.stdout).trim().slice(0, 200) || `exit ${ps.code}`,
      };
    }
    return {
      state: psRows(ps.stdout).some((r) => r.name === container) ? "running" : "stopped",
    };
  };
  const daemonState = (): Promise<DaemonState> => containerState(facts.container);
  const logsCommand = (tail: number): string =>
    sshCommandLine(facts.alias || "<vm>", [
      ...dockerPrefix,
      "logs",
      "--tail",
      String(tail),
      facts.container,
    ]);
  const execCommand = (rest: string): string =>
    `${sshCommandLine(facts.alias || "<vm>", [...dockerPrefix, "exec", facts.container])} ${rest}`;
  const cliCommand = (rest: string): string => execCommand(`node dist/src/cli.js ${rest}`);

  const cloudflared = async () => {
    const unit = await remote(["systemctl", "is-active", "cloudflared"]);
    const status = (unit.stdout || unit.stderr).trim();
    return { ...unit, status, active: unit.code === 0 && status.startsWith("active") };
  };

  function noAlias(name: string): CheckResult {
    return {
      name,
      ok: false,
      detail:
        'no ssh alias is recorded for the server route — run the topology step with choice: "vm" and ssh_host: "<alias>"',
    };
  }

  return {
    kind: "ssh",
    where: `on ${facts.alias || "the review host"}, over ssh`,

    async containerChecks(ingress) {
      if (facts.alias === "") return [noAlias("containers")];
      const ps = await remote([
        ...dockerPrefix,
        "ps",
        "--all",
        "--filter",
        `name=${facts.container}`,
        "--format",
        "{{.Names}} {{.State}}",
      ]);
      if (ps.code !== 0) {
        return [
          {
            name: "containers",
            ok: false,
            detail:
              `could not ask Docker on ${facts.alias} what is running (${(ps.stderr || ps.stdout).trim().slice(0, 240) || `exit ${ps.code}`}) — ` +
              `Fix: \`${sshCommandLine(facts.alias, [...dockerPrefix, "ps"])}\` by hand. If Docker is not installed there yet, ` +
              "run the deploy step: the playbook installs it",
          },
        ];
      }
      const state = psRows(ps.stdout).find((r) => r.name === facts.container)?.rest ?? "";
      const checks: CheckResult[] = [
        state !== "" && /running|up/i.test(state)
          ? {
              name: "containers",
              ok: true,
              detail: `the ${facts.container} container on ${facts.alias} is ${state}`,
            }
          : {
              name: "containers",
              ok: false,
              detail:
                `the ${facts.container} container on ${facts.alias} is ${state || "not there at all"} — ` +
                `Fix: \`${logsCommand(200)}\` says why it stopped; re-running the deploy step recreates it`,
            },
      ];
      // The memory sidecar is part of the stack: the daemon's health answers
      // without it, so a stopped sidecar is checked here.
      {
        const mem = await remote([
          ...dockerPrefix,
          "ps",
          "--all",
          "--filter",
          `name=${sidecarContainer}`,
          "--format",
          "{{.Names}} {{.State}}",
        ]);
        const memState =
          mem.code === 0
            ? (psRows(mem.stdout).find((r) => r.name === sidecarContainer)?.rest ?? "")
            : null;
        checks.push(
          memState !== null && /running|up/i.test(memState)
            ? {
                name: "memory-sidecar",
                ok: true,
                detail: `the ${sidecarContainer} memory sidecar on ${facts.alias} is ${memState}`,
              }
            : {
                name: "memory-sidecar",
                ok: false,
                detail:
                  `the ${sidecarContainer} memory sidecar (OpenViking, the review memory) on ${facts.alias} is ` +
                  `${memState === null ? "unreadable (docker ps failed)" : memState || "not there at all"} — ` +
                  `Fix: \`${sshCommandLine(facts.alias, [...dockerPrefix, "logs", "--tail", "200", sidecarContainer])}\` says why it stopped; ` +
                  "re-running the deploy step recreates it",
              },
        );
      }
      // The VM route's ingress is cloudflared as a HOST service (the playbook
      // installs it), never a compose sidecar — so this is the only ingress
      // shape there is anything to check for here.
      if (ingress?.id === "named") {
        const unit = await cloudflared();
        const status = (unit.stdout || unit.stderr).trim() || `exit ${unit.code}`;
        checks.push(
          unit.active
            ? {
                name: "ingress-sidecar",
                ok: true,
                detail: `the cloudflared service on ${facts.alias} is ${status}`,
              }
            : {
                name: "ingress-sidecar",
                ok: false,
                detail:
                  `cloudflared on ${facts.alias} is ${status} — that is the named tunnel fronting your webhook hostname. ` +
                  `Fix: \`${sshCommandLine(facts.alias, ["sudo", "systemctl", "restart", "cloudflared"])}\`, then ` +
                  `\`${sshCommandLine(facts.alias, ["journalctl", "-u", "cloudflared", "-n", "50"])}\` if it will not stay up`,
              },
        );
      } else if (ingress?.id === "polling") {
        // Polling promises nothing exposed, but a downgrade from the named
        // tunnel never stops cloudflared: the playbook skips every cloudflared
        // task once it is disabled and has no stop task. So say what is live.
        // A warning, never a failure and never a stop: on a shared box the
        // service may be someone else's tunnel, which this wizard must not
        // touch (the playbook's foreign-cloudflared caution).
        const unit = await cloudflared();
        const status = unit.status;
        checks.push(
          unit.active
            ? {
                name: "ingress-sidecar",
                ok: true,
                detail:
                  `WARNING: you chose polling, but cloudflared on ${facts.alias} is ${status}. If it is the tunnel an earlier ` +
                  "named-ingress deploy installed, it still forwards that hostname to this daemon, so the daemon is NOT " +
                  "unexposed — the deploy does not stop it. Stop it with " +
                  `\`${sshCommandLine(facts.alias, ["sudo", "systemctl", "disable", "--now", "cloudflared"])}\`. ` +
                  "If it serves someone else's tunnel on a shared box, leave it alone.",
              }
            : /^(inactive|failed|unknown)/.test(status)
              ? {
                  name: "ingress-sidecar",
                  ok: true,
                  detail: `no cloudflared service is active on ${facts.alias} (${status}) — polling, nothing exposed`,
                }
              : {
                  name: "ingress-sidecar",
                  ok: true,
                  detail:
                    `could not tell whether cloudflared runs on ${facts.alias} (${status || `exit ${unit.code}`}) — ` +
                    `check by hand: \`${sshCommandLine(facts.alias, ["systemctl", "is-active", "cloudflared"])}\``,
                },
        );
      }
      return checks;
    },

    async running() {
      return (await daemonState()).state === "running";
    },

    daemonState,

    memoryState: () => containerState(sidecarContainer),

    async exec(argv) {
      if (facts.alias === "")
        return { code: 1, stdout: "", stderr: "no ssh alias recorded for the server route" };
      return remote([...dockerPrefix, "exec", facts.container, ...argv]);
    },

    async execAsRoot(argv) {
      if (facts.alias === "")
        return { code: 1, stdout: "", stderr: "no ssh alias recorded for the server route" };
      return remote([...dockerPrefix, "exec", "-u", "0", facts.container, ...argv]);
    },

    async execMemory(argv) {
      if (facts.alias === "")
        return { code: 1, stdout: "", stderr: "no ssh alias recorded for the server route" };
      return remote([...dockerPrefix, "exec", sidecarContainer, ...argv]);
    },

    async health() {
      if (facts.alias === "") return noAlias("health");
      // curl ON the box: the daemon's port is published to the VM's loopback
      // only (that is the design — cloudflared fronts it), so probing it from
      // here would be probing the wrong machine.
      const r = await remote([
        "curl",
        "-sS",
        "-m",
        String(healthTimeoutS),
        "-o",
        "-",
        "-w",
        "\\n%{http_code}",
        healthEndpoint,
      ]);
      const lines = r.stdout.trim().split("\n");
      const status = Number(lines.at(-1) ?? "0");
      const body = lines.slice(0, -1).join("\n");
      if (r.code !== 0 || !Number.isFinite(status) || status === 0) {
        return {
          name: "health",
          ok: false,
          detail:
            `nothing answered ${healthEndpoint} on ${facts.alias} (${(r.stderr || r.stdout).trim().slice(0, 200) || `exit ${r.code}`}) — ` +
            `Fix: \`${logsCommand(200)}\`. If curl is missing on that box, \`${sshCommandLine(facts.alias, ["sudo", "apt", "install", "-y", "curl"])}\``,
        };
      }
      const answer = healthAnswer(status, body);
      if (answer === "bad-status") {
        return {
          name: "health",
          ok: false,
          detail:
            `${healthEndpoint} on ${facts.alias} answered HTTP ${status} — Fix: \`${logsCommand(200)}\`. A daemon that ` +
            "started but cannot serve is nearly always a config.toml the loader rejected; the log line says which key",
        };
      }
      return answer === "ok"
        ? {
            name: "health",
            ok: true,
            detail: `${healthEndpoint} on ${facts.alias} answers {"ok":true} — the daemon is up, has loaded its config and is serving`,
          }
        : {
            name: "health",
            ok: false,
            detail:
              `${healthEndpoint} on ${facts.alias} answered 200 but not the health payload (${body.slice(0, 120)}) — Fix: something ` +
              "else on that machine is listening on that port; free it and run the deploy step again",
          };
    },

    async restart(log, running) {
      if (!running) {
        // A server that was never deployed to gets this config with its first
        // deploy. A STOPPED container that was deployed is different: it
        // holds the config last shipped, and starting it brings that back —
        // so the change is still owed, not delivered.
        const nothingDeployed: CheckResult = {
          name: "daemon-restart",
          ok: true,
          detail:
            "nothing is deployed on the server yet, so there is nothing to restart — the deploy step ships this config when you run it",
        };
        if (facts.alias === "") return nothingDeployed;
        const ps = await remote([
          ...dockerPrefix,
          "ps",
          "--all",
          "--filter",
          `name=${facts.container}`,
          "--format",
          "{{.Names}}",
        ]);
        if (ps.code !== 0) {
          return {
            name: "daemon-restart",
            ok: false,
            detail:
              `could not ask Docker on ${facts.alias} whether ${facts.container} exists (${(ps.stderr || ps.stdout).trim().slice(0, 200) || `exit ${ps.code}`}) — ` +
              `the changed config is NOT known to be on the server. Fix: \`${shipLine()}\` ships it`,
          };
        }
        if (!psRows(ps.stdout).some((r) => r.name === facts.container)) {
          // No such container is only "nothing deployed" while no release is
          // recorded for this host. With one recorded, the server runs a
          // container under another name ([tui] container left from the
          // compose route, say), and the config has not reached it.
          if (version === null) return nothingDeployed;
          return {
            name: "daemon-restart",
            ok: false,
            detail:
              `no ${facts.container} container exists on ${facts.alias}, yet release ${version} is recorded as deployed ` +
              "there — [tui] container names a container the deploy did not create, so the changed config is NOT known " +
              `to be on the server. Fix: run the ${VM_INVENTORY_STEP_ID} step (it sets [tui] container to the deploy's name), then \`${shipLine()}\``,
          };
        }
        return {
          name: "daemon-restart",
          ok: false,
          detail:
            `the ${facts.container} container on ${facts.alias} exists but is not running — it holds the config last shipped, ` +
            `not this one, and starting it as it is would bring the old value back. Fix: \`${shipLine()}\` ` +
            "ships the change and recreates the container",
        };
      }
      // The deploy ships to whatever the inventory names, or to an inherited
      // $QC_VM_HOST; everything above checked facts.alias. Refuse rather than
      // ship to a host never looked at.
      const mismatch = inventoryTargetMismatch(root, facts.alias, effectiveInventoryPath(root));
      if (mismatch !== null) {
        return {
          name: "daemon-restart",
          ok: false,
          detail: `not shipping: ${mismatch}. The file on disk here is already correct; it reaches the server with the next deploy`,
        };
      }
      if (version === null) {
        return {
          name: "daemon-restart",
          ok: false,
          detail:
            "not shipping: no release version is recorded for this server, and a release is the only deploy. " +
            "The file on disk here is already correct; run the deploy step with a version (it records it), or " +
            "`scripts/deploy.sh release <version>` yourself",
        };
      }
      // The recorded release is the last one the wizard saw succeed. One the
      // updater put in place after it (the TUI's deploy tab, a hand-run
      // deploy.sh, or a wizard release whose updater succeeded and whose later
      // check failed) is what runs, and re-releasing the recorded version
      // would roll the server back to it. An unreadable report ships on:
      // deploy.sh's own release refuses a server whose updater it cannot read.
      const status = await remote(UPDATE_STATUS_ARGV);
      const landed = status.code === 0 ? landedReleaseOf(status.stdout) : null;
      if (landed !== null && landed !== version) {
        return {
          name: "daemon-restart",
          ok: false,
          detail:
            `not shipping: the updater on ${facts.alias} last put release ${landed} in place, but the release recorded ` +
            `here is ${version} — re-releasing ${version} to ship the config would roll the server back. The file on disk ` +
            `here is already correct. Fix: run the deploy step with version ${landed} (it records it and ships this config), ` +
            `or \`${deployCommandLine("release", { version: landed })}\` yourself`,
        };
      }
      log(
        `shipping the changed config to ${facts.alias} with \`${shipLine()}\` — on the server route the deploy IS the restart`,
      );
      // deploy.sh refuses a board that is not drained: establish the drain
      // here (the new daemon's first healthy reconcile lifts it) rather than
      // leaving go-live delivery to fail on the first run.
      const drained = await drainBoard(
        (argv) => remote([...dockerPrefix, "exec", "-u", "0", facts.container, ...argv]),
        ctx.adapters.clock(),
      );
      if (!drained.ok) {
        return {
          name: "daemon-restart",
          ok: false,
          detail:
            `could not drain the bot before shipping (${drained.reason}) — the file on disk here is already correct; ` +
            `run \`qcr drain on\`, wait for running_rounds 0, then \`${shipLine()}\``,
        };
      }
      const r = await stream.run("bash", deployArgv(root, "release", { version }), (line) =>
        log(line),
      );
      return r.code === 0
        ? {
            name: "daemon-restart",
            ok: true,
            detail: `\`${shipLine()}\` shipped the config to ${facts.alias} and recreated the container — it is running with the value on disk`,
          }
        : {
            name: "daemon-restart",
            ok: false,
            detail:
              `\`${shipLine()}\` exited ${r.code}: ${(r.stderr || r.stdout).trim().split("\n").slice(-6).join(" ").slice(0, 400) || "no output"} — ` +
              "the file on disk here is already correct; run that command yourself to ship it (it refuses on a dirty tree or a " +
              "pin mismatch, and those refusals are the point)",
          };
    },

    async applyIngress(ingress) {
      // Only the named tunnel runs on the server (as cloudflared); a server
      // with no daemon running gets the tunnel with its deploy.
      if (ingress.id !== "named") return [];
      // A probe that could not answer is unknown, and nothing is decided on
      // it: no fix, no owed delivery, no further probe.
      const unknown = (why: string): CheckResult => ({
        name: "tunnel-service",
        ok: true,
        unknown: true,
        detail:
          `unknown: ${why}, so whether the named tunnel fronts the daemon on ${facts.alias} is not known. ` +
          "Nothing was changed on the server; the verify step reads it once the server answers",
      });
      const daemon = await daemonState();
      if (daemon.state === "unknown")
        return [
          unknown(
            `could not ask Docker on ${facts.alias} whether the daemon runs (${daemon.detail})`,
          ),
        ];
      if (daemon.state !== "running") return [];
      const unit = await cloudflared();
      const status = unit.status || `exit ${unit.code}`;
      // systemd's own answers for a unit that is not running; anything else
      // (ssh failing, no systemctl) says nothing about the service.
      if (!unit.active && !/^(inactive|failed|unknown)\b/.test(unit.status))
        return [unknown(`could not read the cloudflared service on ${facts.alias} (${status})`)];
      return [
        unit.active
          ? {
              name: "tunnel-service",
              ok: true,
              detail: `cloudflared on ${facts.alias} is ${status} — the named tunnel fronts your webhook hostname`,
            }
          : {
              name: "tunnel-service",
              ok: false,
              detail:
                `cloudflared on ${facts.alias} is ${status}, and the named tunnel is that host service. A release does not ` +
                `install or enable it; only a provision does. Fix: run the ${VM_INVENTORY_STEP_ID} step (it sets ` +
                'cloudflared_enabled=true), then the vm_deploy step with mode: "provision". If it is installed but stopped: ' +
                `\`${sshCommandLine(facts.alias, ["sudo", "systemctl", "restart", "cloudflared"])}\``,
            },
      ];
    },

    logsCommand,
    execCommand,
    cliCommand,
  };
}

/** The updater's own report on the server (`scripts/deploy.sh` and the TUI's
 * deploy tab read the same). Read-only. */
const UPDATE_STATUS_ARGV = ["sudo", "qcr-update", "status", "--json"];

/**
 * The release the updater's last run left running, from its
 * `status --json` report: `last_run.version` when that run recreated the
 * container (`ok`, or `failed-forward`, which is fixed forward rather than
 * rolled back). null otherwise — a run that was refused or rescued left the
 * version before it running, and the report does not name that one.
 */
export function landedReleaseOf(statusJson: string): string | null {
  let report: unknown;
  try {
    report = JSON.parse(statusJson);
  } catch {
    return null;
  }
  const last = (report as { last_run?: unknown } | null)?.last_run;
  if (typeof last !== "object" || last === null) return null;
  const { version, result } = last as Record<string, unknown>;
  return result === "ok" || result === "failed-forward" ? releaseVersionOf(version) : null;
}

// ---- shared -----------------------------------------------------------------

/** Is this a 200 body the daemon's own `/health` answers — `{"ok": true}`?
 * The one acceptance rule both transports apply after reading the body. */
export function healthPayloadOk(body: string): boolean {
  try {
    return (JSON.parse(body) as { ok?: unknown } | null)?.ok === true;
  } catch {
    return false;
  }
}

/** Send `drain on` through the root-sealed operator command directory (the
 * way `qcr drain` does) and wait for the daemon's receipt. A busy board is
 * not failed here: deploy.sh's own busy refusal says so with its own wording. */
async function drainBoard(
  execAsRoot: (argv: readonly string[]) => Promise<ProcessResult>,
  now: Date,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const name = `${now.toISOString().replace(/[:.]/g, "-")}-onboard-drain.json`;
  const payload = JSON.stringify({ command: "drain", on: true });
  const write = await execAsRoot([
    "sh",
    "-c",
    `printf '%s\\n' '${payload}' | ( ${operatorCommandWriteScriptAt(CONTAINER_COMMANDS_DIR, name)} )`,
  ]);
  if (write.code !== 0)
    return {
      ok: false,
      reason: (write.stderr || write.stdout).trim().slice(0, 200) || `exit ${write.code}`,
    };
  const file = `${CONTAINER_COMMANDS_DIR}/results/${name.replace(/\.json$/, "")}.result.json`;
  for (let i = 0; i < 15; i += 1) {
    await new Promise<void>((r) => setTimeout(r, 2_000));
    const got = await execAsRoot([
      "sh",
      "-c",
      `if [ -f '${file}' ]; then cat '${file}'; else echo pending; fi`,
    ]);
    const body = got.stdout.trim();
    if (got.code !== 0 || body === "" || body === "pending") continue;
    try {
      const v = JSON.parse(body) as { ok?: unknown; reason?: unknown; draining?: unknown };
      if (v.ok !== true)
        return {
          ok: false,
          reason: typeof v.reason === "string" ? v.reason : "the daemon refused",
        };
      if (v.draining === true) return { ok: true };
    } catch {
      continue;
    }
  }
  return { ok: false, reason: "no receipt from the daemon" };
}

/** The one acceptance rule for a health answer, both transports: HTTP 200
 * AND the health payload. */
export function healthAnswer(status: number, body: string): "ok" | "bad-status" | "not-payload" {
  if (status !== 200) return "bad-status";
  return healthPayloadOk(body) ? "ok" : "not-payload";
}

/** The compose route's health probe: a plain fetch at the published port. */
async function probeHealthOverHttp(
  adapters: OnboardAdapters,
  url: string,
  timeoutMs: number,
  fixes: { badStatus: string; notPayload: string; unreachable: string },
): Promise<CheckResult> {
  try {
    const res = await adapters.fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    const answer = healthAnswer(res.status, text);
    if (answer === "bad-status") {
      return {
        name: "health",
        ok: false,
        detail: `${url} answered HTTP ${res.status} — ${fixes.badStatus}`,
      };
    }
    return answer === "ok"
      ? {
          name: "health",
          ok: true,
          detail: `${url} answers {"ok":true} — the daemon is up, has loaded its config and is serving`,
        }
      : {
          name: "health",
          ok: false,
          detail: `${url} answered 200 but not the health payload (${text.slice(0, 120)}) — ${fixes.notPayload}`,
        };
  } catch (err) {
    return {
      name: "health",
      ok: false,
      detail: `nothing answered ${url} (${String(err)}) — ${fixes.unreachable}`,
    };
  }
}
