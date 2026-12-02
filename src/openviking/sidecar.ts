// The memory sidecar's process tree: what the daemon supervises in-container
// under `[openviking] endpoint = "local"`, run by the memory image instead
// (docker/memory/).
//
// ONE IMPLEMENTATION, THREE CALLERS. The server, the local embedder and the
// re-embed driver are the same classes the daemon builds in src/wire.ts, with
// the same start gate, restart ladder and health loop. The sidecar differs in
// three settings only: the config is forced to `local` (this process IS the
// endpoint the daemon's `remote` points at), the server binds the container
// network's interfaces (`QCR_OPENVIKING_BIND_HOST`, default 0.0.0.0) while
// its own probes stay on loopback, and the re-embed driver runs here because
// the store and its journal live on this container's volume. The daemon reads
// that driver's block from the file the sidecar publishes in the directory
// the two share (`REEMBED_STATUS_FILE`, beside the provisioning report).
//
// The boot steps that need no live server (ov.conf render, the embedder
// migration's `prepare`, user provisioning) run in docker/memory/entrypoint.sh
// before this starts, exactly as they do in the daemon's entrypoint. Nothing
// here ever wipes a store.
import { join } from "node:path";
import type { OpenVikingConfig } from "../config.js";
import { EMBEDDER_GATE_MAX_WAIT_MS, LocalEmbedderSupervisor } from "./embedder.js";
import { ReembedDriver, writeReembedStatus, type ReembedDriverDeps } from "./reembed.js";
import { OpenVikingSupervisor, type Schedule, type SupervisorDeps } from "./supervisor.js";
import type { OpenVikingStatus } from "./types.js";

/** What the daemon's `remote` config names, seen from the sidecar's own side:
 * a local endpoint, probed on loopback. */
export function sidecarConfig(cfg: OpenVikingConfig): OpenVikingConfig {
  return { ...cfg, endpoint: "local", host: "127.0.0.1" };
}

export interface SidecarDeps {
  cfg: OpenVikingConfig;
  /** The app root — where `scripts/` lives. */
  repoRoot: string;
  /** The secrets mount holding the reviewer USER key the re-embed carries. */
  secretsDir: string;
  /** Address the server binds. */
  bindHost: string;
  log: (msg: string, extra?: unknown) => void;
  /** Test seams, forwarded to the supervisors. */
  spawn?: SupervisorDeps["spawn"];
  fetchFn?: SupervisorDeps["fetchFn"];
  exists?: SupervisorDeps["exists"];
  schedule?: SupervisorDeps["schedule"];
  readOvConf?: () => string | null;
  reembedLoad?: ReembedDriverDeps["load"];
  reembedFetch?: ReembedDriverDeps["fetchFn"];
  /** Where to publish the re-embed block for the daemon (`REEMBED_STATUS_FILE`
   * in the directory the two share). Absent: nothing is published. */
  reembedStatusPath?: string;
}

const defaultSchedule: Schedule = (fn, ms) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

export interface Sidecar {
  status(): OpenVikingStatus;
  stop(): Promise<void>;
}

export function startSidecar(deps: SidecarDeps): Sidecar {
  const cfg = sidecarConfig(deps.cfg);
  // The supervisors' timers are unref'd: in the daemon the process lives for
  // other reasons. This process lives for them alone, so one ref'd interval
  // holds it open until stop() — through the embedder gate, a restart backoff
  // or a missing binary, when no child is running to keep it alive.
  const hold = setInterval(() => undefined, 1 << 30);
  const seams = {
    ...(deps.spawn ? { spawn: deps.spawn } : {}),
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    ...(deps.exists ? { exists: deps.exists } : {}),
    ...(deps.schedule ? { schedule: deps.schedule } : {}),
  };
  const embedder = new LocalEmbedderSupervisor({
    cfg,
    repoRoot: deps.repoRoot,
    log: deps.log,
    ...seams,
    ...(deps.readOvConf ? { readOvConf: deps.readOvConf } : {}),
  });
  embedder.start();
  const where = `:${cfg.port} on ${deps.bindHost}`;
  const server = new OpenVikingSupervisor({
    cfg,
    log: deps.log,
    bindHost: deps.bindHost,
    // Said when the server first answers /ready, and again after each
    // restart: before then nothing serves (the first start waits for the
    // embedder).
    onReady: () => deps.log(`openviking: memory sidecar serving ${where}`),
    startGate: {
      open: () => embedder.gateOpen(),
      maxWaitMs: EMBEDDER_GATE_MAX_WAIT_MS,
      what: "the local embedder",
    },
    ...seams,
  });
  server.start();
  deps.log(
    `openviking: memory sidecar started — it serves ${where} for endpoint = remote daemons once the server is ready`,
  );
  const reembed = new ReembedDriver({
    cfg,
    repoRoot: deps.repoRoot,
    keyPath: join(deps.secretsDir, cfg.reviewer_key_file),
    ready: () => server.status().ready,
    log: deps.log,
    ...(deps.schedule ? { schedule: deps.schedule } : {}),
    ...(deps.reembedLoad ? { load: deps.reembedLoad } : {}),
    ...(deps.reembedFetch ? { fetchFn: deps.reembedFetch } : {}),
  });
  reembed.start();
  // The re-embed block, published at once and then at the health cadence,
  // written only when it changed. A failed write is logged once until one
  // succeeds; it never stops the sidecar.
  const statusPath = deps.reembedStatusPath;
  const schedule = deps.schedule ?? defaultSchedule;
  let published: string | null = null;
  let publishFailing = false;
  let cancelPublish: (() => void) | null = null;
  let stopped = false;
  const publish = (): void => {
    if (!statusPath) return;
    try {
      const status = reembed.status();
      const text = JSON.stringify(status);
      if (text === published) return;
      writeReembedStatus(statusPath, status);
      published = text;
      publishFailing = false;
    } catch (err) {
      if (!publishFailing)
        deps.log(`openviking: could not publish the re-embed status to ${statusPath}`, err);
      publishFailing = true;
    }
  };
  const armPublish = (): void => {
    if (stopped) return;
    cancelPublish = schedule(() => {
      publish();
      armPublish();
    }, cfg.health_interval_s * 1000);
  };
  if (statusPath) {
    publish();
    armPublish();
  }
  return {
    status: () => ({
      ...server.status(),
      reembed: reembed.status(),
      embedder: embedder.status(),
    }),
    async stop() {
      try {
        stopped = true;
        cancelPublish?.();
        cancelPublish = null;
        reembed.stop();
        await server.stop();
        await embedder.stop();
      } finally {
        clearInterval(hold);
      }
    },
  };
}
