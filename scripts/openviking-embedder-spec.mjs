// The local embedder's launch contract, in ONE place: the argv it is started
// with and the files it needs. The boot's provisioning step
// (scripts/openviking-provision.mjs) and the daemon's supervisor
// (src/openviking/embedder.ts, which loads this file) both use it, so the two
// can never spell the service differently.
//
// Build-free ESM on purpose: the container entrypoint runs it before any build.

/**
 * @typedef {{ python: string, script: string, model: string, file: string, sha256: string, port: number, threads: number }} EmbedderSpec
 */

/** The service's argv after the interpreter — loopback, always. */
export function embedderArgv(spec) {
  return [
    spec.script,
    "--model-path",
    spec.file,
    "--model-name",
    spec.model,
    "--sha256",
    spec.sha256,
    "--host",
    "127.0.0.1",
    "--port",
    String(spec.port),
    "--threads",
    String(spec.threads),
  ];
}

/** The files the service cannot start without, in the order they are checked. */
export function embedderRequiredFiles(spec) {
  return [
    ["interpreter", spec.python],
    ["service script", spec.script],
    ["model file", spec.file],
  ];
}

/** The hint appended to a missing file's message, or "" when there is none. */
export function embedderMissingHint(what) {
  return what === "model file"
    ? " — the memory image carries it and this one predates it: run a release whose memory image carries it (server: scripts/deploy.sh release <version>; laptop: QCR_VERSION in the project .env, then docker compose pull --ignore-buildable && docker compose up -d)"
    : "";
}
