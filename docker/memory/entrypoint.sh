#!/usr/bin/env bash
# Memory sidecar entrypoint (docker/memory/Dockerfile).
#
# The memory image's boot, for a container whose only
# job is OpenViking: render ov.conf, run the embedder migration's `prepare`,
# provision the users, then exec the process supervisor. The knobs and their
# defaults are QCR_OPENVIKING_* (config.toml [openviking]); tests/memory-image.test.ts
# holds them to it, and the invariants below.
#
# Invariants:
#   * never an interactive wizard (no `openviking-server init`), never a vlm;
#   * the root key comes from the read-only secrets mount, never a literal;
#   * degrade, never block: a step that fails says so and the sidecar still
#     comes up (memory then degrades, exactly as in the daemon's container);
#   * NEVER WIPE A STORE. `prepare` moves a mismatched vector collection
#     ASIDE; the re-embed driver rebuilds it once the server is ready.
set -euo pipefail

APP="${QCR_APP_ROOT:-/opt/qcr}"
SECRETS="${QCR_SECRETS:-/opt/quickreview/secrets}"

# The same config.toml the daemon reads; mounted read-only at the config home.
export QCR_CONFIG="${QCR_CONFIG:-/opt/quickreview/config-home/${QCR_CONFIG_NAME:-config.toml}}"

OV_HOME="${QCR_OPENVIKING_HOME:-/opt/quickreview/state/openviking}"
OV_PORT="${QCR_OPENVIKING_PORT:-1933}"
# The server binds the container network's interfaces; the port is never
# published, and api_key mode confines every key.
OV_BIND_HOST="${QCR_OPENVIKING_BIND_HOST:-0.0.0.0}"
OV_WORKERS="${QCR_OPENVIKING_WORKERS:-1}"
OV_QUEUE_CONCURRENCY="${QCR_OPENVIKING_QUEUE_CONCURRENCY:-2}"
OV_AUTH_MODE="${QCR_OPENVIKING_AUTH_MODE:-api_key}"
OV_EMBEDDING_PROVIDER="${QCR_OPENVIKING_EMBEDDING_PROVIDER:-local}"
OV_EMBEDDING_MODEL="${QCR_OPENVIKING_EMBEDDING_MODEL:-bge-small-en-v1.5-f16}"
OV_EMBEDDING_DIMENSION="${QCR_OPENVIKING_EMBEDDING_DIMENSION:-384}"
OV_EMBEDDING_KEY_FILE="${QCR_OPENVIKING_EMBEDDING_KEY_FILE:-openai_embeddings_api_key}"
# The local embedder's pin: the image's own (Dockerfile ENV); the literals only
# cover an image that does not export them.
OV_LOCAL_EMBEDDER_MODEL="${QCR_OPENVIKING_LOCAL_EMBEDDER_MODEL:-bge-small-en-v1.5-f16}"
OV_LOCAL_EMBEDDER_DIMENSION="${QCR_OPENVIKING_LOCAL_EMBEDDER_DIMENSION:-384}"
OV_LOCAL_EMBEDDER_DIR="${QCR_OPENVIKING_LOCAL_EMBEDDER_DIR:-/opt/openviking/models}"
OV_LOCAL_EMBEDDER_SHA256="${QCR_OPENVIKING_LOCAL_EMBEDDER_SHA256:-f0b2fef971e8366438bfd2d9aefea1b0115919389448806d290237f638bae999}"
OV_LOCAL_EMBEDDER_PORT="${QCR_OPENVIKING_LOCAL_EMBEDDER_PORT:-1934}"
OV_LOCAL_EMBEDDER_THREADS="${QCR_OPENVIKING_LOCAL_EMBEDDER_THREADS:-1}"
OV_ROOT_KEY_FILE="${QCR_OPENVIKING_ROOT_KEY_FILE:-openviking_root_key}"
OV_REVIEWER_KEY_FILE="${QCR_OPENVIKING_REVIEWER_KEY_FILE:-openviking_reviewer_key}"
OV_PROVISION_USERS="${QCR_OPENVIKING_PROVISION_USERS:-reviewer,companion}"
# The boot provisioning report (provision.json), for the daemon to read at its
# boot (src/openviking/provisionreport.ts): the one directory this container
# shares with the daemon, which mounts it read-only where it reads the report,
# <app root>/state/openviking (docker-compose.yml, deploy/qcr-update.sh).
OV_PROVISION_REPORT="${QCR_OPENVIKING_PROVISION_REPORT:-/opt/quickreview/report/provision.json}"
OV_VENV="${QCR_OPENVIKING_VENV:-/opt/openviking/venv}"

# ~/.openviking is a SYMLINK onto the state volume, so memories, the vector db
# and ov.conf survive an image rebuild. The old daemon image used the same idiom.
mkdir -p "$OV_HOME/workspace" || echo "openviking: could not create $OV_HOME/workspace" >&2
BOOT_OK=1
# config.toml's [github] secrets_dir names a host path; the loader resolves it to
# the mount instead, as the daemon's container does.
export QCR_SECRETS_MOUNT="$SECRETS"
# Memory switched off in config.toml: the sidecar only idles, so no step below
# renders, migrates or provisions. An unreadable config counts as enabled (degrade,
# never block).
OV_ENABLED="$(node --input-type=module -e \
  'const m = await import(process.argv[1]); process.stdout.write(m.loadConfig().openviking.enabled ? "1" : "0")' \
  "$APP/dist/src/config.js" 2>/dev/null || echo 1)"
ov_config_value() {
  node --input-type=module -e \
    'const m = await import(process.argv[1]); process.stdout.write(String(m.loadConfig().openviking[process.argv[2]] ?? ""))' \
    "$APP/dist/src/config.js" "$1" 2>/dev/null || true
}
# The credential file names, all three by one rule: the environment when it
# names one (the VM's run spec passes each), else the same config.toml
# [openviking] the supervisor loads, else the knob default above. An empty
# variable names none: compose passes the embedding key file's name through
# with no default of its own, so a name set only in config.toml still wins
# over the knob default. Sets <var> and <var>_FROM, where the name came from.
ov_key_file() { # <var> <environment name> <config.toml key>
  local value="${!2:-}" from="$2"
  if [[ -z "$value" ]]; then
    value="$(ov_config_value "$3")"
    value="${value:-${!1}}"
    from="config.toml [openviking] $3"
  fi
  printf -v "$1" '%s' "$value"
  printf -v "${1}_FROM" '%s' "$from"
}
ov_key_file OV_ROOT_KEY_FILE QCR_OPENVIKING_ROOT_KEY_FILE root_key_file
ov_key_file OV_REVIEWER_KEY_FILE QCR_OPENVIKING_REVIEWER_KEY_FILE reviewer_key_file
ov_key_file OV_EMBEDDING_KEY_FILE QCR_OPENVIKING_EMBEDDING_KEY_FILE embedding_key_file
# The users to provision, the same way: compose names none in the environment.
if [[ -z "${QCR_OPENVIKING_PROVISION_USERS:-}" ]]; then
  OV_PROVISION_USERS="$(ov_config_value provision_users)"
  OV_PROVISION_USERS="${OV_PROVISION_USERS:-reviewer,companion}"
fi
# The namespace this host re-embeds: config.toml [openviking] user, the one the
# re-embed driver in sidecar-main resumes with the reviewer key
# (src/openviking/reembed.ts), so `prepare` journals that one as pending.
OV_USER="$(ov_config_value user)"
OV_USER="${OV_USER:-reviewer}"
# The ov.conf the permanent server opens (config.toml [openviking] config_file,
# by default <home>/ov.conf; src/openviking/supervisor.ts): the boot renders,
# migrates and provisions against that same file. Without a readable config,
# the one under OV_HOME.
OV_CONF="$(ov_config_value config_file)"
OV_CONF="${OV_CONF:-$OV_HOME/ov.conf}"
# The port: config.toml [openviking] port, the one sidecar-main serves on (it
# reads no environment for it), so the boot provisioning and the health check
# reach that server; the knob above only covers a config that cannot be read.
# The image's HEALTHCHECK (docker/memory/Dockerfile) probes the port recorded
# in $HOME/.qcr-openviking-port.
OV_CONFIG_PORT="$(ov_config_value port)"
if [[ "$OV_CONFIG_PORT" =~ ^[0-9]+$ ]]; then
  OV_PORT="$OV_CONFIG_PORT"
fi
# The runtime knobs the supervisor reads from the same config.toml [openviking]
# (src/openviking/supervisor.ts), by the same rule (the port is read above): the environment when it names
# one, else config.toml, else the knob default above - so the ov.conf this boot
# renders and the port it provisions on agree with the server the supervisor runs.
ov_setting() { # <var> <environment name> <config.toml key>
  local value
  if [[ -z "${!2:-}" ]]; then
    value="$(ov_config_value "$3")"
    if [[ -n "$value" ]]; then
      printf -v "$1" '%s' "$value"
    fi
  fi
}
ov_setting OV_WORKERS QCR_OPENVIKING_WORKERS workers
ov_setting OV_QUEUE_CONCURRENCY QCR_OPENVIKING_QUEUE_CONCURRENCY queue_concurrency
ov_setting OV_AUTH_MODE QCR_OPENVIKING_AUTH_MODE auth_mode
ov_setting OV_EMBEDDING_PROVIDER QCR_OPENVIKING_EMBEDDING_PROVIDER embedding_provider
ov_setting OV_EMBEDDING_MODEL QCR_OPENVIKING_EMBEDDING_MODEL embedding_model
ov_setting OV_EMBEDDING_DIMENSION QCR_OPENVIKING_EMBEDDING_DIMENSION embedding_dimension
ov_setting OV_LOCAL_EMBEDDER_PORT QCR_OPENVIKING_LOCAL_EMBEDDER_PORT local_embedder_port
printf '%s\n' "$OV_PORT" > "$HOME/.qcr-openviking-port" \
  || echo "openviking: could not record port $OV_PORT for the health check" >&2
if [[ "$OV_ENABLED" == 0 ]]; then
  BOOT_OK=0
  echo "openviking: memory is disabled in config.toml; boot steps skipped" >&2
fi
if [[ "$BOOT_OK" == 1 && -e "$HOME/.openviking" && ! -L "$HOME/.openviking" ]]; then
  if cp -a "$HOME/.openviking/." "$OV_HOME/" && rm -rf "$HOME/.openviking"; then
    :
  else
    BOOT_OK=0
    export QCR_OPENVIKING_BOOT_DISABLED=1
    echo "openviking: migration failed; original memory retained, boot steps skipped" >&2
  fi
fi
if [[ "$BOOT_OK" == 1 ]] && ! { [[ -L "$HOME/.openviking" ]] || ln -sfn "$OV_HOME" "$HOME/.openviking"; }; then
  BOOT_OK=0
  export QCR_OPENVIKING_BOOT_DISABLED=1
  echo "openviking: state link failed; boot steps skipped" >&2
fi

# Every key file name is joined onto the secrets dir by the steps below, so
# each is held to the rule the config load holds [openviking] *_key_file to:
# one plain file name there (config.ts isBareFileName, asked of the image's
# own build), whichever source gave it — the environment deploy.sh and ansible
# fill, or config.toml. A name that is not, or one the rule cannot be asked
# about, skips the boot steps that would read or write it; the sidecar still
# comes up and memory degrades, as the daemon refuses that config outright.
ov_bare_file_name() {
  node --input-type=module -e \
    'const m = await import(process.argv[1]); process.exit(m.isBareFileName(process.argv[2]) ? 0 : 3)' \
    "$APP/dist/src/config.js" "$1" 2>/dev/null
}
ov_check_key_file() { # <where the name came from> <name>
  local rc=0
  ov_bare_file_name "$2" || rc=$?
  if [[ "$rc" == 0 ]]; then
    return 0
  fi
  BOOT_OK=0
  if [[ "$rc" == 3 ]]; then
    echo "openviking: $1 must be a bare file name inside the secrets dir (got '$2'); boot steps skipped" >&2
  else
    echo "openviking: $1 = '$2' could not be checked (the config module did not load); boot steps skipped" >&2
  fi
}
if [[ "$BOOT_OK" == 1 ]]; then
  ov_check_key_file "$OV_ROOT_KEY_FILE_FROM" "$OV_ROOT_KEY_FILE"
  ov_check_key_file "$OV_REVIEWER_KEY_FILE_FROM" "$OV_REVIEWER_KEY_FILE"
  ov_check_key_file "$OV_EMBEDDING_KEY_FILE_FROM" "$OV_EMBEDDING_KEY_FILE"
fi

if [[ "$BOOT_OK" == 1 ]]; then

# ov.conf is RENDERED on every boot (scripts/openviking-ov-conf.mjs), so a knob change ships with a
# restart. The `||` is deliberate: a memory engine that cannot be configured
# must not stop the container from coming up.
OPENVIKING_CONF="$OV_CONF" QCR_SECRETS="$SECRETS" QCR_OV_HOST="$OV_BIND_HOST" \
QCR_OV_PORT="$OV_PORT" QCR_OV_WORKERS="$OV_WORKERS" \
QCR_OV_QUEUE_CONCURRENCY="$OV_QUEUE_CONCURRENCY" \
QCR_OV_AUTH_MODE="$OV_AUTH_MODE" \
QCR_OV_EMBEDDING_PROVIDER="$OV_EMBEDDING_PROVIDER" \
QCR_OV_EMBEDDING_MODEL="$OV_EMBEDDING_MODEL" \
QCR_OV_EMBEDDING_DIMENSION="$OV_EMBEDDING_DIMENSION" \
QCR_OV_EMBEDDING_KEY_FILE="$OV_EMBEDDING_KEY_FILE" \
QCR_OV_LOCAL_EMBEDDER_MODEL="$OV_LOCAL_EMBEDDER_MODEL" \
QCR_OV_LOCAL_EMBEDDER_DIMENSION="$OV_LOCAL_EMBEDDER_DIMENSION" \
QCR_OV_LOCAL_EMBEDDER_PORT="$OV_LOCAL_EMBEDDER_PORT" \
QCR_OV_ROOT_KEY_FILE="$OV_ROOT_KEY_FILE" \
node "$APP/scripts/openviking-ov-conf.mjs" \
  || echo "openviking: ov.conf render FAILED - the sidecar starts, memory degrades" >&2

# Embedder migration check - BEFORE any server starts. A store whose vector
# collection was built under a different embedder than ov.conf now names holds
# vectors the new embedder cannot read, and the server refuses to start on it.
# `prepare` moves that collection ASIDE (never deletes - the old vectors are
# the rollback) and journals every provisioned namespace in reembed.json,
# $OV_USER's as pending; the re-embed driver in sidecar-main rebuilds that one
# through the server's reindex API once /ready passes, and any other namespace
# is its key holder's (docs/memory-embeddings.md). On a matching store this is
# a no-op in milliseconds, every boot. Exit 0 by contract, `||` as belt.
node "$APP/scripts/openviking-reembed.mjs" prepare \
  --home "$OV_HOME" --config "$OV_CONF" \
  --users "$OV_PROVISION_USERS" --user "$OV_USER" \
  || echo "openviking: embedder migration check did not complete - the server may refuse to start on a mismatched store until an operator looks (docs/memory-embeddings.md)" >&2

# Boot provisioning - idempotent: it CREATES a missing user, LEAVES an existing
# one exactly as it is, never rotates a key. It starts the server (and, under
# the local embedder, the loopback service) in the foreground, briefly, and
# stops them again - the long-lived pair is sidecar-main's.
OV_EMBEDDER_ARGS=()
if [[ "$OV_EMBEDDING_PROVIDER" == "local" ]]; then
  OV_EMBEDDER_ARGS=(
    --embedder-python "$OV_VENV/bin/python"
    --embedder-script "$APP/scripts/openviking-embedder.py"
    --embedder-model "$OV_LOCAL_EMBEDDER_MODEL"
    --embedder-file "$OV_LOCAL_EMBEDDER_DIR/$OV_LOCAL_EMBEDDER_MODEL.gguf"
    --embedder-sha256 "$OV_LOCAL_EMBEDDER_SHA256"
    --embedder-port "$OV_LOCAL_EMBEDDER_PORT"
    --embedder-threads "$OV_LOCAL_EMBEDDER_THREADS"
  )
fi
node "$APP/scripts/openviking-provision.mjs" \
  --base "http://127.0.0.1:$OV_PORT" \
  --users "$OV_PROVISION_USERS" \
  --root-key-file "$SECRETS/$OV_ROOT_KEY_FILE" \
  --reviewer-key-file "$SECRETS/$OV_REVIEWER_KEY_FILE" \
  --report "$OV_PROVISION_REPORT" \
  --start-server \
  --bin "$OV_VENV/bin/openviking-server" \
  --config "$OV_CONF" \
  --host 127.0.0.1 --port "$OV_PORT" \
  "${OV_EMBEDDER_ARGS[@]}" \
  || echo "openviking: boot provisioning did not complete - the sidecar starts and memory degrades until it does" >&2

fi

# PID 1 is the supervisor: it owns the server, the embedder and the re-embed
# driver, and stops them on SIGTERM. It publishes the driver's block beside the
# provisioning report, in the directory the daemon reads.
export QCR_OPENVIKING_BIND_HOST="$OV_BIND_HOST"
export QCR_OPENVIKING_PROVISION_REPORT="$OV_PROVISION_REPORT"
exec node "$APP/dist/src/openviking/sidecar-main.js"
