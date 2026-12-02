// The memory forward, held open for ONE onboarding step call.
//
// The memory engine listens only on its own container's loopback (the compose
// sidecar here, or on the server); this machine reaches it through the memory
// forward, the same relay the TUI runs in-process (src/tui/memforward.ts over
// scripts/companion-memory-forward.mjs): a local `docker exec` on the compose
// route, ssh to the recorded alias on the server route. The wizard runs
// before any TUI, so without this the memory steps' phase B (minting the user
// keys, the confinement matrix) found nothing listening and sent the operator
// to a second terminal — and a wizard driven in order never got memory
// working.
//
// A forward that is already listening (`qcr tui`, the systemd unit) is
// adopted and left alone (the memory step sends no root key through it); one
// this opens is closed when the step ends, so the wizard leaves nothing
// running behind it. The real adapter assembly (extensions/onboarding.ts)
// hands this to the steps; a test's adapters never do, so no test binds a
// port.
import { MemoryForward, type MemForwardDeps } from "../tui/memforward.js";
import { dockerSocketPath, probeSocketAccess } from "../tui/route.js";

export interface StepForwardRequest {
  /** Where the step reaches memory (the forward's loopback listener). */
  baseUrl: string;
  /** The app root holding scripts/. */
  repoRoot: string;
  /** The memory sidecar's container. */
  container: string;
  /** `[tui] sudo_docker`. On this machine's compose route it is dropped when
   * this user can open the Docker socket; over ssh it is the server's own. */
  sudoDocker: boolean;
  /** `[openviking] port`, when the config names one: where the engine listens
   * inside its container. Absent = the forward script's default. */
  remotePort?: number;
  /** The server route's ssh alias: the forward relays over ssh to that host.
   * Absent: the compose route, a local `docker exec`. */
  sshHost?: string;
  log?: (line: string) => void;
}

export interface StepForward {
  /** true when this call started the forward (and stop() closes it). */
  started: boolean;
  detail: string;
  stop(): void;
}

export interface StepForwardSeams {
  /** Can this user open the Docker socket without sudo? Default: one
   * access(2) on it, the TUI's own question (src/tui/route.ts). */
  socketAccess?: () => boolean | undefined;
  /** The forward's health probe and script loader (MemForwardDeps). */
  probe?: MemForwardDeps["probe"];
  load?: MemForwardDeps["load"];
}

/** Open (or adopt) the memory forward; null when none could be made to
 * answer, with nothing left bound. */
export async function openStepMemoryForward(
  req: StepForwardRequest,
  env: NodeJS.ProcessEnv = process.env,
  seams: StepForwardSeams = {},
): Promise<StepForward | null> {
  const socketAccess = seams.socketAccess ?? (() => probeSocketAccess(dockerSocketPath(env)));
  const forward = new MemoryForward({
    baseUrl: req.baseUrl,
    repoRoot: req.repoRoot,
    env,
    local: req.sshHost === undefined,
    // On this machine, sudo is dropped when this user can open the Docker
    // socket without it, as the TUI does: the relay runs with no terminal for
    // a sudo password. Over ssh this machine's socket says nothing about the
    // server's: the route's own `[tui] sudo_docker` stands.
    sudoDocker:
      req.sshHost === undefined ? req.sudoDocker && socketAccess() !== true : req.sudoDocker,
    ...(req.sshHost !== undefined ? { sshHost: req.sshHost } : {}),
    container: req.container,
    ...(req.remotePort !== undefined ? { remotePort: req.remotePort } : {}),
    ...(req.log ? { log: req.log } : {}),
    ...(seams.probe ? { probe: seams.probe } : {}),
    ...(seams.load ? { load: seams.load } : {}),
  });
  const status = await forward.ensure();
  if (status.state === "owned")
    return {
      started: true,
      detail: `opened a memory forward to ${req.container} for this step; it closes when the step ends, and \`qcr tui\` runs its own`,
      stop: () => forward.stop(),
    };
  if (status.state === "adopted") return { started: false, detail: status.detail, stop: () => {} };
  forward.stop();
  return null;
}
