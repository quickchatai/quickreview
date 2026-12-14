# Memory sidecar image

OpenViking, its venv, llama-cpp-python and the pinned GGUF in a container of
their own. The daemon keeps `[openviking] endpoint = "local"` (supervising the
same pair in-container) until the VM flips; this image is what
`endpoint = "remote"` points at, and what `qcr memory on` runs on a laptop.

```sh
docker build -f docker/memory/Dockerfile -t qcr-memory .   # from the repo root
```

## What it does at boot

`entrypoint.sh` renders, migrates and provisions the memory store, then
execs `src/openviking/sidecar-main.ts`:

1. renders `ov.conf` (`scripts/openviking-ov-conf.mjs`; `tests/memory-image.test.ts` runs it);
2. `openviking-reembed.mjs prepare`: a store built under another embedder has
   its vector collection moved ASIDE (never deleted) and is journalled for
   re-embedding;
3. `openviking-provision.mjs`: creates missing users, never rotates a key;
4. supervises the server and the local embedder (the daemon's own classes, so
   the start gate, restart ladder and logs are the same) and drives the
   re-embed once `/ready` passes.

The GGUF is in the image, so the sidecar boots offline under the local embedder.

## On the VM

`deploy/ansible/playbook.yml` runs it as a second container, `quickreview-memory`,
beside `quickreview-sandbox` when `openviking_endpoint: "remote"` (group_vars,
mirrored by `[openviking] endpoint`; `scripts/deploy.sh` refuses them apart and
plans/verifies both containers). The playbook builds this image from the
shipped tree with BuildKit, puts both containers on the `quickreview-memory`
network, and gives the sidecar its own store directory
(`/opt/quickreview/memory-state`): copied once from the daemon's, verified by
checksum, never wiped, with the daemon's directory left as the rollback's store.
`[openviking] endpoint = "local"` (both places) is the rollback.

## Wiring it to a daemon (by hand)

The daemon's config.toml and the sidecar's are the same file (mount the config
home read-only into both). On the daemon side:

```toml
[openviking]
endpoint = "remote"
host = "quickreview-memory"   # the sidecar's name on the container network
```

Mount into the sidecar: the config home (read-only), the secrets dir
(read-only, holding `openviking_root_key` and `openviking_reviewer_key`), and
the OpenViking state at `/opt/quickreview/state/openviking` (a COPY of the
daemon's store, never the daemon's own directory while a daemon may still
write it; the image's user is uid 1001 like the daemon's). Never publish port
1933 to a host.

The re-embed journal and `ov.conf` live in that state directory. The boot
provisioning report, `provision.json`, goes to `/opt/quickreview/report`
(`QCR_OPENVIKING_PROVISION_REPORT` names another file): mount one directory
there and read-only at the daemon's `/opt/qcr/state/openviking`, where the
daemon reads it at boot, as `docker-compose.yml` and `deploy/qcr-update.sh`
do. The daemon no longer runs the re-embed driver under `remote`; the sidecar
does, and publishes the driver's block beside the report
(`reembed-status.json`), which the daemon's heartbeat carries as
`openviking.reembed`.
