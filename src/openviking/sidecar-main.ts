// Entry point of the memory image (docker/memory/): `node dist/src/openviking/
// sidecar-main.js`, started by docker/memory/entrypoint.sh once the boot
// steps have run. Reads the same config.toml the daemon reads ($QCR_CONFIG)
// and serves until SIGTERM.
import { dirname, join } from "node:path";
import { loadConfig } from "../config.js";
import { REEMBED_STATUS_FILE } from "./reembed.js";
import { startSidecar } from "./sidecar.js";

const log = (msg: string, extra?: unknown): void => {
  if (extra === undefined) console.log(msg);
  else console.log(`${msg} ${extra instanceof Error ? extra.message : JSON.stringify(extra)}`);
};

const cfg = loadConfig().openviking;
if (process.env.QCR_OPENVIKING_BOOT_DISABLED === "1") {
  // The entrypoint's state migration did not complete: the same refusal the
  // daemon applies (src/wire.ts) — never serve a half-migrated store.
  log(
    "openviking: state migration is incomplete; the sidecar idles, original files were retained — correct storage and restart",
  );
  setInterval(() => undefined, 1 << 30);
} else if (!cfg.enabled) {
  log("openviking: memory is disabled in config.toml — the sidecar idles");
  setInterval(() => undefined, 1 << 30);
} else {
  const bindHost = process.env.QCR_OPENVIKING_BIND_HOST ?? "0.0.0.0";
  // The directory the entrypoint writes the provisioning report to is the one
  // the daemon reads: the re-embed block is published there too.
  const report = process.env.QCR_OPENVIKING_PROVISION_REPORT;
  // startSidecar says when it starts, and again when the server serves.
  const sidecar = startSidecar({
    cfg,
    repoRoot: process.env.QCR_APP_ROOT ?? "/opt/qcr",
    secretsDir: process.env.QCR_SECRETS ?? "/opt/quickreview/secrets",
    bindHost,
    log,
    ...(report ? { reembedStatusPath: join(dirname(report), REEMBED_STATUS_FILE) } : {}),
  });
  let stopping = false;
  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    log(`openviking: ${signal} — stopping the sidecar`);
    void sidecar.stop().finally(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
