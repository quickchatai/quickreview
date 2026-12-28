#!/bin/sh
# qcr — the host wrapper. The release image writes this file to
# ~/.local/bin/qcr (`docker run … <image> install`, scripts/install-wrapper.sh)
# and pins the image version into it; nothing else of qcr lives on the host.
#
#   qcr review …         one throwaway container per call (`docker run --rm`):
#                        the container is the sandbox, there is no docker.sock
#                        in it and no Docker-in-Docker.
#   qcr review start …   a detached container of its own: the target is
#                        claimed in a short call, then the review runs in
#                        `qcr-review-<run id>` until it ends; `status` and
#                        `stop` find it by label. `stop` sends `docker stop -t
#                        <grace>`, then `docker kill`: the container is the
#                        hard-kill backstop for a driver whose loop is frozen.
#   qcr                  a bare qcr (or `qcr home`) opens the home: the image's
#                        pi with the plugin and its panel (home mode)
#   qcr tui              the operator TUI (tui mode), the one verb that starts
#                        the companion
#   qcr login [provider] pi's own /login, stored in the qcr-login volume
#   qcr update [version] pull a newer image and repin this file
#   qcr --schema N <verb> a host plugin's call: the verb after the flag
#                        decides the container as above, and the image reads
#                        the flag
#
# What a container gets, and nothing else:
#   the repo (the directory you stand in)    /repo               read-only
#   a worktree's common git dir              at its own path     read-only
#   the qcr-state volume                     /opt/qcr/state      read-write
#   the qcr-login volume                     /qcr-login          read-only
#                                            (only `login` and the home mount it
#                                            read-write, at pi's agent dir; its files are in
#                                            group 4747, which every call joins,
#                                            so a uid change never loses the login)
#   ~/.config/qcr/profiles                   /qcr-config/profiles read-only
#   the GitHub token's one-shot file         /run/qcr-in         read-write
#
# What it never gets: the gh config, the install home that holds
# <install>/secrets/ (only the profiles dir is mounted), the
# ssh agent, docker.sock. One call is the exception for the agent, never for
# docker.sock: the TUI container below. There is no GitHub App on a laptop and so no
# container that mounts secrets: the token is GITHUB_TOKEN, GH_TOKEN or
# `gh auth token`, resolved HERE on the host. It is handed over as a 0600 file
# in a fresh 0700 directory, which the image reads once and unlinks
# (packages/pi-plugin/src/ghcred.ts); it is never in -e/--env or in any argv.
#
# Model-reaching calls start as root with only CAP_SETUID/CAP_SETGID and drop to
# your uid inside, so the model's tools can run as another uid and the kernel
# keeps them off the process that holds the token (docker/entrypoint.sh).
# Every call: --init, --cap-drop ALL, no-new-privileges.
#
# The TUI is two containers and no docker.sock anywhere:
#   the companion   started, adopted or recreated HERE, on the host, from the
#                   `docker run` the image prints (`qcr companion plan`, so the
#                   mount list lives in one place, src/tui/companion.ts). It gets
#                   the ssh agent socket and ~/.ssh/config and known_hosts,
#                   read-only, as the TUI does (rule 8: full ssh to the VM), and
#                   never ~/.ssh whole, a key file or docker.sock. Its tmux
#                   server listens on a socket in the qcr-companion tmux volume.
#   the TUI         shares that volume and drives the companion with `tmux -S`
#                   instead of `docker exec`. It gets the same three ssh
#                   sources, read-only, for the ssh runner that reaches the VM.
#                   When it quits, this wrapper stops the companion unless
#                   another TUI is still using it.
# The owner's dev TUI with hot reload (rule 11) stays on the clone route.
#
# POSIX sh: it runs under macOS's /bin/sh and under dash.
set -eu

# Written by the installer. QCR_IMAGE tries another image without repinning.
QCR_PINNED_IMAGE='@@QCR_IMAGE@@'
IMAGE="${QCR_IMAGE:-$QCR_PINNED_IMAGE}"

# BEGIN launcher common
# Copied from scripts/launcher-common.sh by scripts/launcher-common-sync.mjs. Do not edit.
# What the host wrapper (scripts/qcr-host.sh), the Action (scripts/action.sh)
# and the installer (scripts/install-wrapper.sh) must agree on. POSIX sh.
# The Action and the installer source this file; the wrapper is installed on
# its own and carries a copy between its BEGIN/END markers, written and held
# equal by scripts/launcher-common-sync.mjs (tests/model-env.test.ts).

# The group that owns the login volume's files, so that a login made under one
# uid is readable under any other (the entrypoint's share_login).
LOGIN_GID=4747

# An image reference docker could not misread as an option: one token, and
# nothing a substitution could misread.
qcr_valid_image_ref() {
  case "$1" in
    '' | -* | *[!A-Za-z0-9._/:@-]*) return 1 ;;
  esac
  return 0
}
# END launcher common

# The environment names a model credential is forwarded under, by name only
# (see the `docker run` at the end). The wrapper cannot ask pi, so the list is
# generated from the pi the image pins; tests/model-env.test.ts holds it equal.
# BEGIN pi model env names
# Generated by scripts/model-env-names.mjs from the pinned pi: the names pi
# reads a model credential from. Do not edit; run it with --write.
PI_MODEL_ENV_NAMES='
AI_GATEWAY_API_KEY
ANTHROPIC_API_KEY
ANTHROPIC_AUTH_TOKEN
ANTHROPIC_FEDERATION_RULE_ID
ANTHROPIC_IDENTITY_TOKEN_FILE
ANTHROPIC_OAUTH_TOKEN
ANTHROPIC_ORGANIZATION_ID
ANTHROPIC_SERVICE_ACCOUNT_ID
ANTHROPIC_WORKSPACE_ID
ANT_LING_API_KEY
AWS_ACCESS_KEY_ID
AWS_BEARER_TOKEN_BEDROCK
AWS_CONTAINER_CREDENTIALS_FULL_URI
AWS_CONTAINER_CREDENTIALS_RELATIVE_URI
AWS_PROFILE
AWS_SECRET_ACCESS_KEY
AWS_WEB_IDENTITY_TOKEN_FILE
AZURE_OPENAI_API_KEY
BASETEN_API_KEY
CEREBRAS_API_KEY
CLOUDFLARE_ACCOUNT_ID
CLOUDFLARE_API_KEY
CLOUDFLARE_GATEWAY_ID
COPILOT_GITHUB_TOKEN
DEEPSEEK_API_KEY
FIREWORKS_API_KEY
GCLOUD_PROJECT
GEMINI_API_KEY
GOOGLE_APPLICATION_CREDENTIALS
GOOGLE_CLOUD_API_KEY
GOOGLE_CLOUD_LOCATION
GOOGLE_CLOUD_PROJECT
GROQ_API_KEY
HF_TOKEN
KIMI_API_KEY
META_API_KEY
MINIMAX_API_KEY
MINIMAX_CN_API_KEY
MISTRAL_API_KEY
MOONSHOT_API_KEY
NVIDIA_API_KEY
OPENAI_API_KEY
OPENCODE_API_KEY
OPENROUTER_API_KEY
QWEN_TOKEN_PLAN_API_KEY
QWEN_TOKEN_PLAN_CN_API_KEY
QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY
QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY
QWEN_TOKEN_PLAN_TEAM_API_KEY
QWEN_TOKEN_PLAN_TEAM_CN_API_KEY
RADIUS_API_KEY
TOGETHER_API_KEY
TYPESAFE_API_KEY
XAI_API_KEY
XIAOMI_API_KEY
XIAOMI_TOKEN_PLAN_AMS_API_KEY
XIAOMI_TOKEN_PLAN_CN_API_KEY
XIAOMI_TOKEN_PLAN_SGP_API_KEY
ZAI_API_KEY
ZAI_CODING_CN_API_KEY
'
# END pi model env names

# Names pi reads when it makes a request, beside a credential of the block:
# the generator records what a provider's credential check asks for, and
# these are asked for later. Forwarded as the block's names are, by name only.
MODEL_ENV_COMPANIONS='AWS_SESSION_TOKEN'

PULL_HINT='check the version exists; a private mirror needs gh auth refresh -s read:packages, then  gh auth token | docker login ghcr.io -u <your github user> --password-stdin'

say() { printf 'qcr: %s\n' "$*" >&2; }
die() {
  printf 'qcr: %s\n' "$*" >&2
  exit 1
}

# Does this name point at something on this machine that the container does
# not have? A profile name (*_PROFILE), a file path (*_FILE), or a value that
# is the absolute path of a file here: nothing mounts it, and pi would count
# the provider as credentialed on the name alone and fail at its first call.
# Such a name is never forwarded.
host_only() { # host_only <name> <value>
  case "$1" in *_PROFILE | *_FILE) return 0 ;; esac
  case "$2" in /*) [ ! -f "$2" ] || return 0 ;; esac
  return 1
}

# QCR_MODEL_ENV: more names to forward, separated by commas or spaces. A name
# is an environment variable in capitals; one of this program's own prefixes
# is refused, so a GitHub token can never be sent this way.
model_env_extra=''
if [ -n "${QCR_MODEL_ENV:-}" ]; then
  model_env_extra="$(printf '%s' "$QCR_MODEL_ENV" | tr ',\t\n' '   ')"
  case "$model_env_extra" in
    *[!A-Z0-9_\ ]*) die "QCR_MODEL_ENV holds names of environment variables (capitals, digits and _), separated by commas" ;;
  esac
  for name in $model_env_extra; do
    case "$name" in
      [!A-Z]*) die "QCR_MODEL_ENV: $name is not the name of an environment variable" ;;
      GH_* | GITHUB_* | QCR_* | PI_* | OPENVIKING_* | GIT_*) die "QCR_MODEL_ENV: $name is not a model setting and is never forwarded" ;;
    esac
  done
fi

command -v docker >/dev/null 2>&1 || die "docker is not installed or not on PATH (https://docs.docker.com/get-docker/)"

# ---- small helpers ------------------------------------------------------------

valid_ref() { qcr_valid_image_ref "$1"; }

# The repository part of the image: no tag, no digest.
image_repo() {
  case "${1##*/}" in
    *@*) printf '%s\n' "${1%%@*}" ;;
    *:*) printf '%s\n' "${1%:*}" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

in_ci() {
  [ -n "${CI:-}" ] && [ "${CI:-}" != false ] && [ "${CI:-}" != 0 ] && return 0
  [ -n "${GITHUB_ACTIONS:-}" ] && return 0
  return 1
}

# A path --mount can spell.
mountable() {
  case "$1" in
    *,*) die "the path $1 holds a comma, which docker's --mount cannot take — move or link it" ;;
  esac
}

state_dir() { printf '%s\n' "${XDG_STATE_HOME:-$HOME/.local/state}/qcr/wrapper"; }

# The install's own config.toml, or nothing when it has none: the install
# locator's order — $QCR_CONFIG, an absolute $QCR_CONFIG_HOME, else the XDG
# install home. The TUI reads it, and so does the companion's planner, so the
# two agree on its [companion].
install_config() {
  case "${QCR_CONFIG_HOME:-}" in
    /*) cfghome="${QCR_CONFIG_HOME%/}" ;;
    *) cfghome="${XDG_CONFIG_HOME:-$HOME/.config}/qcr/${QCR_INSTALL:-default}" ;;
  esac
  f="${QCR_CONFIG:-$cfghome/config.toml}"
  if [ -f "$f" ]; then printf '%s\n' "$f"; fi
}

# ---- the newest release ---------------------------------------------------------

# The newest release's version (X.Y.Z): GitHub's latest release of the
# repository an image at ghcr.io/<owner>/<name> comes from, which never names a
# prerelease. There is no `latest` image tag to ask instead. Fails when the
# image is not on ghcr.io, there is no curl, or GitHub did not answer.
newest_release() { # newest_release <image repository>
  case "$1" in
    ghcr.io/*/*) ;;
    *) return 1 ;;
  esac
  command -v curl >/dev/null 2>&1 || return 1
  tag="$(curl -fsSL --max-time 8 -H 'Accept: application/vnd.github+json' \
    "https://api.github.com/repos/${1#ghcr.io/}/releases/latest" 2>/dev/null |
    sed -n 's/.*"tag_name": *"v\{0,1\}\([0-9]\{1,\}\.[0-9]\{1,\}\.[0-9]\{1,\}\)".*/\1/p' | head -n 1)"
  [ -n "$tag" ] || return 1
  printf '%s\n' "$tag"
}

# Is release $1 (X.Y.Z) newer than $2 (X.Y.Z, or a prerelease of one)?
is_newer() { # is_newer <release> <version>
  awk -v a="$1" -v b="$2" 'BEGIN {
    if (a !~ /^[0-9]+\.[0-9]+\.[0-9]+$/) exit 1
    pre = index(b, "-") > 0
    sub(/-.*/, "", b)
    if (b !~ /^[0-9]+\.[0-9]+\.[0-9]+$/) exit 1
    split(a, x, "."); split(b, y, ".")
    for (i = 1; i <= 3; i++) if (x[i] + 0 != y[i] + 0) exit (x[i] + 0 > y[i] + 0 ? 0 : 1)
    exit (pre ? 0 : 1)
  }'
}

# ---- qcr update ---------------------------------------------------------------

do_update() { # do_update [version]
  repo="$(image_repo "$IMAGE")"
  version="${1:-latest}"
  if [ "$version" = latest ]; then
    version="$(newest_release "$repo")" ||
      die "update: could not read the newest release of $repo (GitHub's latest release, read with curl) — name the version: qcr update <version>"
  fi
  valid_ref "$version" || die "update: \"$version\" is not a version tag"
  new="$repo:$version"
  say "pulling $new"
  docker pull "$new" >&2 || die "update: the pull of $new failed — $PULL_HINT"
  case "$0" in
    */*) self="$0" ;;
    *) self="$(command -v "$0" 2>/dev/null || true)" ;;
  esac
  [ -n "$self" ] && [ -f "$self" ] || die "update: cannot tell where this wrapper lives ($0)"
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/qcr-update.XXXXXX")" || die "update: no temporary directory"
  mountable "$tmp"
  # The new image writes its own wrapper, already pinned to itself.
  docker run --rm --init --user "$(id -u):$(id -g)" --cap-drop ALL \
    --security-opt no-new-privileges -e "QCR_IMAGE=$new" \
    --mount "type=bind,src=$tmp,dst=/out" "$new" install >&2 ||
    {
      rm -rf "$tmp"
      die "update: $new could not write its wrapper"
    }
  [ -x "$tmp/qcr" ] || {
    rm -rf "$tmp"
    die "update: $new wrote no wrapper"
  }
  # mv, not cp: this shell is reading the old file, which keeps its inode.
  mv -f "$tmp/qcr" "$self" || {
    rm -rf "$tmp"
    die "update: could not replace $self"
  }
  rm -rf "$tmp"
  say "now pinned to $new"
}

# ---- the once-a-day notice ----------------------------------------------------

# After a call, on a terminal, never in CI: say when a release newer than the
# pinned version exists. At most one look a day (the stamp is written before
# the look, so a failed look is not retried until tomorrow). Never the cause
# of a failed call.
maybe_notice() {
  in_ci && return 0
  [ -z "${QCR_NO_UPDATE_NOTICE:-}" ] || return 0
  # A plugin or a script has no terminal on stderr and does not want the line.
  [ -t 2 ] || [ -n "${QCR_NOTICE_ANYWHERE:-}" ] || return 0
  dir="$(state_dir)"
  stamp="$dir/update-notice"
  now="$(date +%s 2>/dev/null)" || return 0
  last=0
  [ -f "$stamp" ] && last="$(cat "$stamp" 2>/dev/null || echo 0)"
  case "$last" in '' | *[!0-9]*) last=0 ;; esac
  [ $((now - last)) -ge 86400 ] || return 0
  mkdir -p "$dir" 2>/dev/null && printf '%s\n' "$now" >"$stamp" 2>/dev/null || return 0
  repo="$(image_repo "$IMAGE")"
  # the pinned version: the tag after the repository (none for a digest)
  mine="${IMAGE#"$repo"}"
  mine="${mine#:}"
  newest="$(newest_release "$repo")" || return 0
  if is_newer "$newest" "$mine"; then
    say "a newer qcr image is available ($newest, this is $mine) — run \`qcr update\`"
  fi
  return 0
}

# ---- the verb -----------------------------------------------------------------

verb="${1:-}"
# `qcr --schema N <verb>`, a host plugin's call, is the image's to read
# (src/schemaflag.ts): the wrapper finds the verb past it, and hands it to the
# image in front of the call's own arguments. A verb with no versioned payload
# is one plain call the image refuses.
schema=''
case "$verb" in
  --schema)
    schema="--schema=${2-}"
    shift
    [ "$#" = 0 ] || shift
    ;;
  --schema=*)
    schema="$verb"
    shift
    ;;
esac
if [ -n "$schema" ]; then
  verb="${1:-}"
  case "$verb:${2:-}" in
    review:* | scan:* | version:* | setup:check | setup:profile) ;;
    *) verb=--schema ;;
  esac
fi
if [ "$verb" = update ]; then
  shift
  [ "$#" -le 1 ] || die "usage: qcr update [version]"
  do_update "$@"
  exit 0
fi

# mode: the image's entrypoint mode. tty: the verbs that need a terminal.
# split: a call that can reach a model or GitHub (the root start, a token).
# gh: whether the call is handed the GitHub token (not `open`).
mode=cli
tty=0
split=1
drop=0
gh=1
case "$verb" in
  # The home is the person's own pi, as `qcr` from npm opens it: pi's agent
  # dir on the login volume, read-write (its device login lands there), its
  # config and sessions on the state volume, and the GitHub token for its `gh`.
  '')
    mode=home
    tty=1
    split=0
    ;;
  home)
    mode=home
    tty=1
    split=0
    drop=1
    ;;
  tui)
    mode=tui
    tty=1
    split=0
    drop=1
    ;;
  login)
    mode=login
    tty=1
    split=0
    drop=1
    ;;
  # The model's tools read no GitHub token in an open: pi on a kept session
  # needs none (src/opencli.ts strips it), so the wrapper stages none.
  open)
    tty=1
    gh=0
    ;;
  debug) tty=1 ;;
  review)
    # --debug-pi runs the round in pi's own interactive UI, in this terminal.
    # The image starts that pi as the separate tool uid (src/engine/debugpi.ts),
    # so the call keeps the root start of every model-reaching call; it is still
    # given no GitHub token: branch and uncommitted targets only.
    for a in "$@"; do
      if [ "$a" = --debug-pi ]; then
        tty=1
        gh=0
      fi
    done
    ;;
  # The brief for a repo profile is made from the checkout alone.
  setup) [ "${2:-}" != profile ] || split=0 ;;
  version | --version | -V | help | --help | -h | install) split=0 ;;
  --schema)
    split=0
    gh=0
    ;;
esac

# A scan runs in the foreground: the container ends with the call, and a
# driver detached inside it would end with the container. That holds for
# every start: the scan's, stage 2's and stage 0's (threat-model start).
if [ "$verb" = scan ]; then
  fg=0
  case "${2:-}" in
    start) fg=1 ;;
    stage2 | threat-model) [ "${3:-}" != start ] || fg=1 ;;
  esac
  for a in "$@"; do
    [ "$a" != --foreground ] || fg=0
  done
  [ "$fg" = 0 ] || set -- "$@" --foreground
fi

# ---- qcr review start|status|stop: a run is a container --------------------

# phase is set on the two inner calls of a `review start` below: claim (a short
# call that identifies the target, takes the lock and writes the run, with no
# token) and driver (the detached container that is the run).
phase="${QCR_WRAPPER_PHASE:-}"
run_id="${QCR_RUN_ID:-}"
review_container=''
rverb=''
[ "$verb" != review ] || rverb="${2:-}"
# `qcr model use|reset` write the remembered choice (see the login mount).
mverb=''
[ "$verb" != model ] || mverb="${2:-}"

# The wrapper's own path, to call itself for the two inner calls.
self_path() {
  case "$0" in
    */*) printf '%s\n' "$0" ;;
    *) command -v "$0" 2>/dev/null || true ;;
  esac
}

if [ "$rverb" = start ] && [ -z "$phase" ]; then
  help=0
  for a in "$@"; do
    case "$a" in --help | -h) help=1 ;; esac
  done
  if [ "$help" = 0 ]; then
    self="$(self_path)"
    [ -n "$self" ] && [ -f "$self" ] || die "review start: cannot tell where this wrapper lives ($0)"
    # The id is the wrapper's, so the container can carry it from the first call
    # (the image's own ids look the same: <UTC time>-<6 hex>).
    rand="$(od -An -N3 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"
    [ -n "$rand" ] || rand="$$"
    id="$(date -u +%Y%m%d%H%M%S)-$rand"
    rc=0
    QCR_WRAPPER_PHASE=claim QCR_RUN_ID="$id" sh "$self" ${schema:+"$schema"} "$@" || rc=$?
    [ "$rc" = 0 ] || exit "$rc"
    QCR_WRAPPER_PHASE=driver QCR_RUN_ID="$id" sh "$self" "$@" >/dev/null || rc=$?
    if [ "$rc" != 0 ]; then
      # The run is claimed and nothing runs it: free the target.
      sh "$self" review stop "$id" >/dev/null 2>&1 || true
      die "review start: the review container could not be started"
    fi
    [ -n "$schema" ] || maybe_notice
    exit 0
  fi
fi
if [ -n "$phase" ]; then
  case "$phase" in claim | driver) ;; *) die "unknown QCR_WRAPPER_PHASE $phase" ;; esac
  case "$run_id" in
    '' | -* | *[!A-Za-z0-9._-]*) die "a review phase needs QCR_RUN_ID" ;;
  esac
  review_container="qcr-review-$run_id"
  # the driver runs what the claim wrote, not the user's arguments again
  if [ "$phase" = driver ]; then set -- review --container-run "$run_id"; fi
fi

# The review containers that are up, by name: the image has no docker to ask, and
# a run that is a container is alive while its container is.
live_reviews=''
have_live=0
if [ "$phase" != driver ]; then
  case "$rverb:$verb" in
    start:* | status:* | stop:* | *:live)
      if names="$(docker ps --filter label=qcr.role=review --format '{{.Names}}' 2>/dev/null)"; then
        live_reviews="$(printf '%s\n' "$names" | tr '\n' ' ')"
        have_live=1
      fi
      ;;
  esac
fi

# `stop` names the container to stop after the image has marked the run stopped:
# the run id it was given, else the newest review container that is up.
stop_target=''
if [ "$rverb" = stop ] && [ -z "$phase" ]; then
  want=''
  skip=2
  for a in "$@"; do
    if [ "$skip" -gt 0 ]; then
      skip=$((skip - 1))
      continue
    fi
    case "$a" in -*) ;; *) [ -n "$want" ] || want="$a" ;; esac
  done
  if [ -z "$want" ]; then
    want="$(docker ps --filter label=qcr.role=review --format '{{.Label "qcr.review.run"}}' 2>/dev/null | sed -n 1p)"
    [ -z "$want" ] || set -- "$@" "$want"
  fi
  case "$want" in
    '' | -* | *[!A-Za-z0-9._-]*) ;;
    *) stop_target="qcr-review-$want" ;;
  esac
fi

uid="$(id -u)"
gid="$(id -g)"

# ---- clean-up -------------------------------------------------------------------

tokdir=''
companion_name=''

# Stop the companion this call ran, unless another TUI container still uses it.
# Its conversation and login live on volumes, so the next start is a resume.
stop_companion() {
  [ -n "$companion_name" ] || return 0
  name="$companion_name"
  companion_name=''
  others="$(docker ps -q --filter label=qcr.role=tui 2>/dev/null || true)"
  [ -z "$others" ] || return 0
  say "stopping the companion…"
  docker stop "$name" >/dev/null 2>&1 || true
}

# shellcheck disable=SC2329 # run by the EXIT trap
cleanup() {
  [ -z "$tokdir" ] || rm -rf "$tokdir"
  stop_companion
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# ---- the companion ----------------------------------------------------------

# The host's ssh agent socket as docker can bind it, or nothing. Docker Desktop
# relays the host agent at a fixed path inside its VM.
host_ssh_agent() {
  if [ "$(uname -s)" = Darwin ]; then
    [ -z "${SSH_AUTH_SOCK:-}" ] || echo /run/host-services/ssh-auth.sock
  elif [ -n "${SSH_AUTH_SOCK:-}" ] && [ -S "$SSH_AUTH_SOCK" ]; then
    mountable "$SSH_AUTH_SOCK"
    echo "$SSH_AUTH_SOCK"
  fi
}

# Start, adopt or recreate the companion container from `qcr companion plan`.
# Sets companion_name, tui_mounts, tui_volumes and tui_env (newline lists) for
# the TUI container. Returns 2 when the install's config turns the companion
# off (the plan's `off` line), other non-zero when it cannot be run.
ensure_companion() {
  # The planner reads the install's config, the one file the TUI reads too
  # (read-only, never the config home), so it plans the [companion] the TUI
  # will drive: the same session socket, model and `enabled`.
  plan_cfg=/opt/qcr/config.example.toml
  plan_mount=''
  cfg="$(install_config)"
  if [ -n "$cfg" ]; then
    mountable "$cfg"
    plan_cfg=/qcr-config/config.toml
    plan_mount="type=bind,src=$cfg,dst=$plan_cfg,readonly"
  fi
  # The companion's ssh sources (rule 8): the planner sees no other file of the
  # host's, so the present ones are named to it and it mounts them read-only.
  ssh_agent="$(host_ssh_agent)"
  ssh_cfg=''
  ssh_kh=''
  if [ -f "$HOME/.ssh/config" ]; then
    mountable "$HOME/.ssh/config"
    ssh_cfg="$HOME/.ssh/config"
  fi
  if [ -f "$HOME/.ssh/known_hosts" ]; then
    mountable "$HOME/.ssh/known_hosts"
    ssh_kh="$HOME/.ssh/known_hosts"
  fi
  plan="$(docker run --rm --init --user "$uid:$gid" --cap-drop ALL \
    --security-opt no-new-privileges -e "QCR_IMAGE=$IMAGE" -e "QCR_HOST_HOME=$HOME" \
    ${plan_mount:+--mount "$plan_mount"} -e "QCR_CONFIG=$plan_cfg" \
    -e "QCR_HOST_XDG_CONFIG_HOME=${XDG_CONFIG_HOME:-$HOME/.config}" \
    -e "QCR_HOST_XDG_STATE_HOME=${XDG_STATE_HOME:-$HOME/.local/state}" \
    ${QCR_INSTALL:+-e "QCR_INSTALL=$QCR_INSTALL"} \
    ${ssh_agent:+-e "QCR_HOST_SSH_AUTH_SOCK=$ssh_agent"} \
    ${ssh_cfg:+-e "QCR_HOST_SSH_CONFIG=$ssh_cfg"} \
    ${ssh_kh:+-e "QCR_HOST_SSH_KNOWN_HOSTS=$ssh_kh"} \
    "$IMAGE" cli companion plan)" || return 1
  [ -n "$plan" ] || return 1
  case "$plan" in
    off\ *)
      say "the companion is off: ${plan#off }"
      return 2
      ;;
  esac
  name=''
  hash=''
  tui_mounts=''
  tui_volumes=''
  tui_env=''
  mkdirs=''
  set --
  while IFS= read -r line; do
    kind="${line%% *}"
    value="${line#* }"
    case "$kind" in
      name) name="$value" ;;
      plan) hash="$value" ;;
      mkdir) mkdirs="$mkdirs$value
" ;;
      tui-mount) tui_mounts="$tui_mounts$value
" ;;
      tui-volume) tui_volumes="$tui_volumes$value
" ;;
      tui-env) tui_env="$tui_env$value
" ;;
      run) set -- "$@" "$value" ;;
    esac
  done <<EOF
$plan
EOF
  [ -n "$name" ] && [ -n "$hash" ] && [ "$#" -gt 0 ] || return 1
  # The host dirs the companion and the TUI share, made as you: docker would
  # invent a missing bind source root-owned.
  while IFS= read -r dir; do
    [ -z "$dir" ] || mkdir -p "$dir" || return 1
  done <<EOF
$mkdirs
EOF
  while IFS= read -r dir; do
    [ -z "$dir" ] || mountable "$dir"
  done <<EOF
$tui_mounts
EOF
  # What exists, and whether it is the container this plan describes.
  have="$(docker inspect --format '{{.State.Running}} {{index .Config.Labels "qcr.plan"}}' "$name" 2>/dev/null || true)"
  create=1
  case "$have" in
    "true $hash") create=0 ;;
    "false $hash")
      if docker start "$name" >/dev/null 2>&1; then create=0; else docker rm -f "$name" >/dev/null 2>&1 || true; fi
      ;;
    '') ;;
    *)
      say "the companion no longer matches this image or its mounts — recreating it"
      docker rm -f "$name" >/dev/null 2>&1 || return 1
      ;;
  esac
  if [ "$create" = 1 ]; then docker "$@" >/dev/null || return 1; fi
  companion_name="$name"
}

# The TUI starts its companion first; --no-companion (or QCR_NO_COMPANION) skips
# it, and so does a plan that cannot be had: the TUI then runs without one.
companion=0
if [ "$mode" = tui ]; then
  companion=1
  for a in "$@"; do
    [ "$a" != --no-companion ] || companion=0
  done
  if [ -n "${QCR_NO_COMPANION:-}" ]; then
    # The TUI reads the flag, not the variable: tell it, or it runs its own
    # companion pipeline against a companion nobody started.
    [ "$companion" = 0 ] || set -- "$@" --no-companion
    companion=0
  fi
fi
tui_mounts=''
tui_volumes=''
tui_env=''
if [ "$companion" = 1 ]; then
  rc=0
  ensure_companion || rc=$?
  if [ "$rc" = 2 ]; then
    # Off by the install's config, which the TUI reads too: it starts none.
    companion=0
  elif [ "$rc" != 0 ]; then
    say "the companion could not be started — the TUI runs without it"
    companion=0
    set -- "$@" --no-companion
  fi
fi

# Keep the user's arguments exactly as they are: the docker command is built
# after them and rotated in front (no eval, no quoting).
if [ "$drop" = 1 ]; then shift; fi
if [ -n "$schema" ]; then set -- "$schema" "$@"; fi
nuser=$#

# -t only with a terminal on both ends, or docker refuses to start. The driver
# of a review run is detached.
flags='-i'
if [ "$tty" = 1 ] && [ -t 0 ] && [ -t 1 ]; then flags='-it'; fi
if [ "$phase" = driver ]; then flags='-d'; fi

# ---- the repo -----------------------------------------------------------------

if root="$(git rev-parse --show-toplevel 2>/dev/null)" && [ -n "$root" ]; then
  root="$(cd "$root" && pwd -P)"
else
  root="$(pwd -P)"
fi
here="$(pwd -P)"
rel="${here#"$root"}"
mountable "$root"

gitdir=''
if common="$(git -C "$root" rev-parse --git-common-dir 2>/dev/null)" && [ -n "$common" ]; then
  case "$common" in
    /*) ;;
    *) common="$root/$common" ;;
  esac
  if [ -d "$common" ]; then
    common="$(cd "$common" && pwd -P)"
    case "$common" in
      "$root" | "$root"/*) ;;
      *)
        mountable "$common"
        gitdir="$common"
        ;;
    esac
  fi
fi

# ---- the GitHub token (GITHUB_TOKEN, GH_TOKEN, gh; no App on a laptop) -----

# The claim call only reads git: it needs no token, and a token file is read once.
# The home is handed it too: its `gh` lists and opens the pull requests.
if { [ "$split" = 1 ] || [ "$mode" = home ]; } && [ "$gh" = 1 ] && [ "$phase" != claim ]; then
  token="${GITHUB_TOKEN:-}"
  [ -n "$token" ] || token="${GH_TOKEN:-}"
  if [ -z "$token" ] && command -v gh >/dev/null 2>&1; then
    token="$(gh auth token 2>/dev/null || true)"
  fi
  if [ -n "$token" ]; then
    # A tmpfs on Linux, the user's temp dir elsewhere. 0700 dir, 0600 file; the
    # token goes through a redirection, never through an argument list.
    base="${TMPDIR:-/tmp}"
    if [ "$(uname -s)" = Linux ]; then
      case "${XDG_RUNTIME_DIR:-}" in
        /*) if [ -d "$XDG_RUNTIME_DIR" ]; then base="$XDG_RUNTIME_DIR"; fi ;;
      esac
    fi
    tokdir="$(umask 077 && mktemp -d "$base/qcr-in.XXXXXX")" || die "no private directory for the GitHub token under $base"
    mountable "$tokdir"
    (umask 077 && printf '%s' "$token" >"$tokdir/gh-token") || die "could not stage the GitHub token"
    # A root host's split review drops to uid 1000 in the container (below), with no capability to
    # read another owner's 0700 directory: hand it the staging, as scripts/action.sh does.
    if [ "$split" = 1 ] && [ "$uid" = 0 ]; then
      chown -R 1000:1000 "$tokdir" || die "could not hand the staged GitHub token to uid 1000"
    fi
  fi
  token=''
fi

# ---- the docker command ---------------------------------------------------------

set -- "$@" docker run --rm "$flags" --init
if [ "$phase" = driver ]; then
  # Found by label (status, stop) and by name (docker stop).
  set -- "$@" --name "$review_container" --label qcr.role=review --label "qcr.review.run=$run_id"
fi
if [ "$split" = 1 ]; then
  run_uid="$uid"
  run_gid="$gid"
  # The image refuses a root run uid; a root host runs the review as 1000.
  [ "$run_uid" != 0 ] || run_uid=1000
  [ "$run_gid" != 0 ] || run_gid=1000
  set -- "$@" --user 0:0 --cap-drop ALL --cap-add SETUID --cap-add SETGID
  set -- "$@" -e "QCR_RUN_UID=$run_uid" -e "QCR_RUN_GID=$run_gid"
else
  set -- "$@" --user "$uid:$gid" --cap-drop ALL
fi
set -- "$@" --security-opt no-new-privileges
# Every call that can touch the login volume is in its group.
set -- "$@" --group-add "$LOGIN_GID" -e "QCR_LOGIN_GID=$LOGIN_GID"

if [ "$mode" = login ]; then
  # pi's own /login, written to the login volume: the only read-write mount of
  # it. A login needs no repo, no state and no profiles.
  set -- "$@" --mount "type=volume,src=qcr-login,dst=/home/qcr/.pi/agent"
elif [ "$mode" = home ]; then
  # The home works on a GitHub repository, not on the directory you stand in:
  # no repo mount. pi's agent dir is the login volume, read-write, as login's
  # is. Its state home, sessions and config.toml (the repository it picks,
  # which it writes) live on the state volume, so they persist and stay
  # writable; the install home is never mounted.
  set -- "$@" --mount "type=volume,src=qcr-login,dst=/home/qcr/.pi/agent"
  set -- "$@" --mount "type=volume,src=qcr-state,dst=/opt/qcr/state"
  set -- "$@" -e QCR_STATE_HOME=/opt/qcr/state/home
  set -- "$@" -e QCR_CONFIG=/opt/qcr/state/home/config.toml
else
  # The repo, read-only; a worktree's common git dir at its own path.
  set -- "$@" --mount "type=bind,src=$root,dst=/repo,readonly" -w "/repo$rel"
  # Every repository is /repo in here, over the one qcr-state volume: the host
  # path is what keys a repository's own scan state (src/scanenv.ts).
  set -- "$@" -e "QCR_HOST_CHECKOUT=$root"
  if [ -n "$gitdir" ]; then
    set -- "$@" --mount "type=bind,src=$gitdir,dst=$gitdir,readonly"
  fi

  # State and login. The state volume mounts over the image's world-writable
  # <root>/state, so a new volume starts writable by any uid.
  set -- "$@" --mount "type=volume,src=qcr-state,dst=/opt/qcr/state"
  # With a companion the state home is the host's own dir, which the companion
  # mounts too (the plan names it), not the volume.
  [ "$companion" = 1 ] || set -- "$@" -e QCR_STATE_HOME=/opt/qcr/state/home
  # `qcr model use` and `qcr model reset` write the remembered choice beside
  # the login (packages/pi-plugin/src/modelchoice.ts): the one cli call that
  # mounts the volume read-write. It starts no model and runs no tool.
  login_mode=',readonly'
  case "$mverb" in use | reset) login_mode='' ;; esac
  set -- "$@" --mount "type=volume,src=qcr-login,dst=/qcr-login$login_mode"

  # The user profile dir, read-only, and ONLY it. Not the install home.
  profiles="${XDG_CONFIG_HOME:-$HOME/.config}/qcr/profiles"
  if [ -d "$profiles" ]; then
    profiles="$(cd "$profiles" && pwd -P)"
    mountable "$profiles"
    set -- "$@" --mount "type=bind,src=$profiles,dst=/qcr-config/profiles,readonly"
    set -- "$@" -e QCR_CONFIG_HOME=/qcr-config
  fi

  # The baked example is the config: a bare image has no config home. The TUI
  # alone reads the install's own config.toml when there is one (its [tui]
  # target and ssh_host), the one file, read-only, never the config home.
  cfgfile=''
  if [ "$mode" = tui ]; then cfgfile="$(install_config)"; fi
  if [ -n "$cfgfile" ]; then
    mountable "$cfgfile"
    set -- "$@" --mount "type=bind,src=$cfgfile,dst=/qcr-config/config.toml,readonly"
    set -- "$@" -e QCR_CONFIG=/qcr-config/config.toml
  else
    set -- "$@" -e QCR_CONFIG=/opt/qcr/config.example.toml
  fi
fi

# ---- the TUI container --------------------------------------------------------

if [ "$mode" = tui ]; then
  set -- "$@" --label qcr.role=tui
  # The ssh runner reaches the VM through the agent and the user's ssh config,
  # read-only (the companion gets the same three, through its plan).
  agent="$(host_ssh_agent)"
  if [ -n "$agent" ]; then
    set -- "$@" --mount "type=bind,src=$agent,dst=/run/qcr-ssh-agent"
    set -- "$@" -e SSH_AUTH_SOCK=/run/qcr-ssh-agent
  fi
  for f in config known_hosts; do
    if [ -f "$HOME/.ssh/$f" ]; then
      mountable "$HOME/.ssh/$f"
      set -- "$@" --mount "type=bind,src=$HOME/.ssh/$f,dst=/home/qcr/.ssh/$f,readonly"
    fi
  done
fi
if [ "$companion" = 1 ]; then
  # The tmux socket volume and the host dirs the TUI shares with the companion,
  # each at its own host path, so both sides resolve the same config.
  set -- "$@" -e QCR_TUI_COMPANION=tmux-socket
  while IFS= read -r v; do
    [ -z "$v" ] || set -- "$@" --mount "type=volume,src=${v%%:*},dst=${v#*:}"
  done <<EOF
$tui_volumes
EOF
  while IFS= read -r p; do
    [ -z "$p" ] || set -- "$@" --mount "type=bind,src=$p,dst=$p"
  done <<EOF
$tui_mounts
EOF
  while IFS= read -r e; do
    [ -z "$e" ] || set -- "$@" -e "$e"
  done <<EOF
$tui_env
EOF
fi

if [ "$mode" = cli ]; then
  if [ "$verb" = scan ]; then
    # The container is the scan sandbox (src/scanbox.ts IN_SANDBOX_ENV): the
    # scan runs in this process, never in a container of its own (no docker
    # here). It re-takes a refresh-disabled copy of the login before each case.
    set -- "$@" -e QCR_IN_SCAN_SANDBOX=1 -e QCR_REVIEWED_REPO=/repo
    set -- "$@" -e QCR_SCAN_AUTH_SRC=/qcr-login
  else
    # The login volume is only a source: the review copies it, refresh disabled.
    set -- "$@" -e PI_CODING_AGENT_DIR=/qcr-login
  fi
  if [ -n "$phase" ]; then
    set -- "$@" -e "QCR_RUN_ID=$run_id" -e "QCR_REVIEW_CONTAINER=$review_container"
  fi
  if [ "$have_live" = 1 ]; then set -- "$@" -e "QCR_LIVE_REVIEWS=$live_reviews"; fi
fi

if [ -n "$tokdir" ]; then
  set -- "$@" --mount "type=bind,src=$tokdir,dst=/run/qcr-in"
  set -- "$@" -e QCR_GH_TOKEN_FILE=/run/qcr-in/gh-token
fi

# Model credentials for a headless run: the NAME only, docker reads the value
# from this process's environment, so no key is ever in an argument list. The
# names are pi's own (the block above), whatever provider they belong to, plus
# with their request-time companions, DIGITALOCEAN_API_KEY (an older spelling
# some installs set; pi does not know the name) and QCR_DEBUG. One that points
# at a profile or a file on this machine stays here (host_only): the container
# has neither.
for name in $PI_MODEL_ENV_NAMES $MODEL_ENV_COMPANIONS DIGITALOCEAN_API_KEY QCR_DEBUG; do
  eval "val=\${$name-}"
  [ -n "$val" ] || continue
  host_only "$name" "$val" || set -- "$@" -e "$name"
done
# QCR_MODEL_ENV names more: a provider's extra settings, or the key of a
# provider you added to pi yourself. The image's own names are not model
# names and are never forwarded this way.
for name in $model_env_extra; do
  eval "val=\${$name-}"
  [ -n "$val" ] || continue
  host_only "$name" "$val" || set -- "$@" -e "$name"
done
val=''
if [ "$flags" = '-it' ]; then set -- "$@" -e TERM; fi

set -- "$@" "$IMAGE" "$mode"

# The user's arguments were first; rotate them behind the command.
i=0
while [ "$i" -lt "$nuser" ]; do
  a="$1"
  shift
  set -- "$@" "$a"
  i=$((i + 1))
done

rc=0
"$@" || rc=$?
if [ "$rc" = 125 ]; then say "docker could not start the container — $PULL_HINT"; fi

# The detached driver returns as soon as its container has started, and the
# exit trap removes the token dir at once. The image reads the token file once
# and unlinks it (takeHandoffToken), but only after its entrypoint and Node have
# booted, so the dir must outlive that: wait for the file to be taken. A driver
# that never takes it fails the start (the caller then stops the container).
if [ "$rc" = 0 ] && [ "$phase" = driver ] && [ -n "$tokdir" ]; then
  wait_s="${QCR_TOKEN_WAIT:-30}"
  case "$wait_s" in '' | *[!0-9]*) wait_s=30 ;; esac
  ticks=$((wait_s * 10))
  while [ -e "$tokdir/gh-token" ] && [ "$ticks" -gt 0 ]; do
    sleep 0.1
    ticks=$((ticks - 1))
  done
  if [ -e "$tokdir/gh-token" ]; then
    say "the review container did not take its GitHub token within ${wait_s}s"
    rc=1
  fi
fi

# `review stop`: the image has marked the run stopped (and freed its target);
# now end its container. docker stop gives the driver QCR_STOP_GRACE seconds
# (default 10) to abort its sessions and unwind, then kills the container
# itself; docker kill follows for a container that stop could not end. The
# container is the hard-kill backstop for a driver whose loop is frozen.
if [ "$rc" = 0 ] && [ -n "$stop_target" ]; then
  grace="${QCR_STOP_GRACE:-10}"
  case "$grace" in '' | *[!0-9]*) grace=10 ;; esac
  docker stop -t "$grace" "$stop_target" >/dev/null 2>&1 || true
  docker kill "$stop_target" >/dev/null 2>&1 || true
fi
[ -n "$phase" ] || [ -n "$schema" ] || maybe_notice
exit "$rc"
