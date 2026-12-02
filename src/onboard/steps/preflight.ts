// Preflight — the first real onboarding step: the machine facts the
// rest of the wizard stands on. Node 22.19 or newer (the supported Node; an older
// one is noted, never refused), Docker and
// Docker Compose present (the laptop route's runtime), the released image
// reachable (the stack is pulled, never built), and
// the current uid captured — later steps write it to the project `.env` as
// QCR_UID so the containers run as the user who owns the secrets.
//
// Inside the release image there is no Docker and never will be: the
// wizard then notes it and goes on, and bring-up prints the host's commands.
//
// Deterministic by construction: every fact comes through the adapters
// (host facts injected, binaries probed via the ProcessRunner seam), so tests
// drive both paths with fakes and no test touches a real Docker.
import { CHOICE_KEYS } from "../choices.js";
import type { CheckResult, OnboardingStep, StepContext, StepReport } from "../engine.js";
import { releaseImage, releaseVersion, rootOf } from "./compose.js";
import { topologyRecorded } from "./topology.js";

export const PREFLIGHT_STEP_ID = "preflight";
/** The supported Node, the floor of an npm install. Both packages'
 * `engines.node` and CI's test matrix say the same (tests/node-floor.test.ts
 * holds them equal); the images carry their own, newer Node. An older Node is
 * not refused: the check passes and says it is unsupported. */
export const MIN_NODE = { major: 22, minor: 19 } as const;
/** The floor as people read it and `engines` spells it: "22.19". */
export const MIN_NODE_LABEL = `${MIN_NODE.major}.${MIN_NODE.minor}`;
/** The choice key later steps read the captured uid from (QCR_UID input). */
export const UID_CHOICE_KEY = CHOICE_KEYS.uid;

/** Why uid 0 is refused as QCR_UID: compose starts the containers as that uid,
 * and a daemon started as root drops to its own run uid (QCR_RUN_UID, 1000 by
 * default; docker/entrypoint.sh), which cannot read the 0600 secrets root owns
 * nor write the volumes handed to root. */
export const ROOT_UID_DETAIL =
  "uid 0 (root) cannot be the containers' user: a daemon started as root drops to its own run uid (1000 by default), " +
  "which cannot read the 0600 secrets root owns or write the volumes handed to root. " +
  "Fix: run the wizard as the ordinary user who owns the secrets directory, starting with the preflight step";

/** "v22.1.0" | "22.1.0" → { major: 22, minor: 1 }; null when unparseable. */
export function parseNodeVersion(version: string): { major: number; minor: number } | null {
  const m = /^v?(\d+)\.(\d+)\./.exec(version.trim());
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

/** Whether a `process.version` is at or above the floor; false when unparseable. */
export function meetsNodeFloor(version: string): boolean {
  const v = parseNodeVersion(version);
  if (v === null) return false;
  return v.major > MIN_NODE.major || (v.major === MIN_NODE.major && v.minor >= MIN_NODE.minor);
}

async function toolingChecks(ctx: StepContext): Promise<CheckResult[]> {
  const { host, runner } = ctx.adapters;
  const checks: CheckResult[] = [];
  // Once the SSH-only VM route is recorded, this machine never runs the stack:
  // a missing docker or compose is noted, not a blocker. (Before a topology is
  // chosen the laptop route is assumed.)
  const vmRoute = topologyRecorded(ctx.choices) === "vm";
  const needsLocalDocker = (c: CheckResult): CheckResult =>
    vmRoute && !c.ok
      ? {
          ...c,
          ok: true,
          detail: `${c.detail} — not needed on the VM route (the stack runs on the server)`,
        }
      : c;

  checks.push(
    meetsNodeFloor(host.nodeVersion)
      ? {
          name: "node",
          ok: true,
          detail: `Node ${host.nodeVersion} (${MIN_NODE_LABEL} or newer is supported)`,
        }
      : {
          name: "node",
          ok: true,
          detail: `Node ${host.nodeVersion} is older than the supported Node ${MIN_NODE_LABEL}; it is not refused, but it is not supported either`,
        },
  );

  // Inside the release image there is no docker CLI: not a failure of this
  // machine, and the step after this one says what to run on the host instead.
  const noDockerHere = (what: string): CheckResult => ({
    name: what,
    ok: true,
    detail:
      `${what} is not runnable here, and this wizard is running inside a container, which never has it — ` +
      "the bring-up step prints the exact commands to run on your host (where Docker must be installed)",
  });

  const docker = await runner.run("docker", ["--version"]);
  if (docker.code !== 0 && host.inContainer) {
    checks.push(noDockerHere("docker"), noDockerHere("compose"));
    return checks;
  }
  checks.push(
    needsLocalDocker(
      docker.code === 0
        ? {
            name: "docker",
            ok: true,
            detail: docker.stdout.trim().split("\n")[0] ?? "docker present",
          }
        : {
            name: "docker",
            ok: false,
            detail: `docker not runnable (exit ${docker.code}): ${(docker.stderr || docker.stdout).trim() || "is Docker installed and on PATH?"}`,
          },
    ),
  );

  const compose = await runner.run("docker", ["compose", "version"]);
  checks.push(
    needsLocalDocker(
      compose.code === 0
        ? {
            name: "compose",
            ok: true,
            detail: compose.stdout.trim().split("\n")[0] ?? "docker compose present",
          }
        : {
            name: "compose",
            ok: false,
            detail: `docker compose not runnable (exit ${compose.code}): ${(compose.stderr || compose.stdout).trim() || "the Compose v2 plugin is required (docker compose, not docker-compose)"}`,
          },
    ),
  );

  // The stack is pulled, not built: ask the registry for the manifest now, so
  // an unreachable image is a preflight line with its fix, not a failed pull far into the wizard. Not a failure of this
  // step, because preflight runs before the topology is chosen and the server
  // route pulls on the server, not here: bring-up's pull is the hard gate, and
  // carries the same fix.
  if (docker.code === 0 && compose.code === 0) {
    const version = releaseVersion(rootOf(ctx.adapters));
    if (version === "") {
      checks.push({
        name: "images",
        ok: true,
        detail:
          "no release version to probe the image for: QCR_VERSION is not in the project .env and this wizard has no package version. " +
          "Fix: set QCR_VERSION in .env to the release you run (there is no floating `latest` tag); bring-up needs it",
      });
      return checks;
    }
    const image = releaseImage(version);
    const manifest = await runner.run("docker", ["manifest", "inspect", image]);
    checks.push(
      manifest.code === 0
        ? { name: "images", ok: true, detail: `${image} is reachable on ghcr.io` }
        : {
            name: "images",
            ok: true,
            detail:
              `cannot reach ${image} (exit ${manifest.code}): ${(manifest.stderr || manifest.stdout).trim().slice(0, 300) || "no output"}. ` +
              "The released images are public, so the usual cause is a release tag that does not exist (QCR_VERSION in the project .env). " +
              "Pulling from a private mirror instead needs a login: `gh auth refresh -s read:packages`, then " +
              "`gh auth token | docker login ghcr.io -u <your github login> --password-stdin`. " +
              "Only the laptop route pulls it from this machine (the server route pulls it on the server, at its deploy), so this does not stop the wizard here",
          },
    );
  }

  return checks;
}

export function preflightStep(): OnboardingStep {
  return {
    id: PREFLIGHT_STEP_ID,
    title: "Preflight: Node, Docker, Compose, images, uid",
    explain:
      `Checks that this machine can run QuickReview at all: Node ${MIN_NODE_LABEL} or newer (older is noted, not refused), Docker, the Compose plugin, and whether ` +
      "the released image can be pulled (an unreachable image is noted here, with the fix, and enforced by bring-up). " +
      "It also captures your user id so the containers run as you and can read the secrets you own.",
    order: 10,
    async run(ctx): Promise<StepReport> {
      const checks = await toolingChecks(ctx);
      const uid = ctx.adapters.host.uid;
      if (uid === null) {
        checks.push({
          name: "uid",
          ok: false,
          detail:
            "could not determine the current user id (no uid on this platform — WSL2 is the supported route on Windows)",
        });
      } else if (uid === 0) {
        checks.push({ name: "uid", ok: false, detail: ROOT_UID_DETAIL });
      } else {
        checks.push({
          name: "uid",
          ok: true,
          detail: `uid ${uid} captured — later steps write it to .env as QCR_UID`,
        });
      }
      const ok = checks.every((c) => c.ok);
      if (ok && uid !== null) {
        ctx.recordChoice(CHOICE_KEYS.uid, uid);
        return { ok, checks, data: { uid } };
      }
      return { ok, checks };
    },
    async verify(ctx): Promise<StepReport> {
      const checks = await toolingChecks(ctx);
      const recorded = ctx.data.uid;
      const current = ctx.adapters.host.uid;
      if (typeof recorded !== "number") {
        checks.push({ name: "uid", ok: false, detail: "no uid recorded — run the preflight step" });
      } else if (current === null) {
        checks.push({
          name: "uid",
          ok: false,
          detail: "could not determine the current user id — re-run preflight on a supported host",
        });
      } else if (current !== recorded) {
        checks.push({
          name: "uid",
          ok: false,
          detail: `recorded uid ${recorded} no longer matches the current user (${current}) — re-run preflight before bringing the stack up`,
        });
      } else if (recorded === 0) {
        checks.push({ name: "uid", ok: false, detail: ROOT_UID_DETAIL });
      } else {
        checks.push({ name: "uid", ok: true, detail: `uid ${recorded} recorded` });
      }
      return { ok: checks.every((c) => c.ok), checks };
    },
  };
}
