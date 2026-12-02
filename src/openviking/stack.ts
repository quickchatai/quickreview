// The OpenViking start recipe both hosts share: the daemon (src/wire.ts) and
// the memory sidecar (src/openviking/sidecar.ts). The local embedder starts
// first, the server's first start waits for it to serve (bounded by
// EMBEDDER_GATE_MAX_WAIT_MS), neither is awaited. Each host adds only what is
// its own (bind host, readiness and liveness hooks, test seams).
import type { OpenVikingConfig } from "../config.js";
import {
  EMBEDDER_GATE_MAX_WAIT_MS,
  LocalEmbedderSupervisor,
  type LocalEmbedderDeps,
} from "./embedder.js";
import { OpenVikingSupervisor, type SupervisorDeps } from "./supervisor.js";

export interface OpenVikingPairOptions {
  cfg: OpenVikingConfig;
  repoRoot: string;
  log: (msg: string, extra?: unknown) => void;
  /** Extra constructor fields for the embedder (test seams). */
  embedder?: Partial<LocalEmbedderDeps>;
  /** Extra constructor fields for the server (bind host, hooks, test seams). */
  server?: Partial<SupervisorDeps>;
}

export function startOpenVikingPair(opts: OpenVikingPairOptions): {
  embedder: LocalEmbedderSupervisor;
  server: OpenVikingSupervisor;
} {
  const embedder = new LocalEmbedderSupervisor({
    cfg: opts.cfg,
    repoRoot: opts.repoRoot,
    log: opts.log,
    ...opts.embedder,
  });
  embedder.start();
  const server = new OpenVikingSupervisor({
    cfg: opts.cfg,
    log: opts.log,
    startGate: {
      open: () => embedder.gateOpen(),
      maxWaitMs: EMBEDDER_GATE_MAX_WAIT_MS,
      what: "the local embedder",
    },
    ...opts.server,
  });
  server.start();
  return { embedder, server };
}
