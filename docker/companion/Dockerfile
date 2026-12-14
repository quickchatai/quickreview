# The clone route's scan sandbox image (src/scanbox.ts). Now this is NOT
# the companion: the local companion is the release image (docker/Dockerfile)
# in `companion` mode, built by `qcr companion rebuild`. What is left here is
# the throwaway container `qcr scan start` drives a scan in
# ([scan] sandbox = "docker", default image `qcr-scan`), through the one-shot
# mode of docker/companion/entrypoint.sh. It goes when scanbox moves onto the
# release image. A plain `docker build` from the app root (`qcr scan rebuild`
# runs it, after `npm run build`):
#
#   docker build -t qcr-scan -f docker/companion/Dockerfile \
#     --build-arg COMPANION_UID="$(id -u)" --build-arg BUILD_SHA=<stamp> .
#
# The context is the whole checkout, narrowed by the root .dockerignore to what
# the image copies: the built app (below).
#
# Deltas from the VM image:
#   - node:26 base instead of ubuntu + NodeSource (same major, less plumbing).
#   - no memory extension baked in: memory is OpenViking over the
#     host-owned forward, through the vendored extension mounted at /workspace.
#   - no gh CLI / mint-token credential helper / webhook port: the companion
#     reads the daemon over ssh and writes local files, it never mutates GitHub.
#   - its own pihome volume: never share the VM's auth.json (OAuth tokens
#     refresh in place; two hosts refreshing one grant is a hazard). One-time
#     `/login` inside the container is a HITL step.
FROM node:26-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    TZ=Europe/Warsaw

# ripgrep and fd (Debian's fd-find, which pi also finds as `fdfind`): pi's
# grep and find tools run them from the PATH, and without them download their
# own into the pi home, which in a scan is a tmpfs they cannot run from.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git jq openssh-client ripgrep fd-find tzdata \
    && rm -rf /var/lib/apt/lists/*

# tmux 3.5a from source — bookworm ships 3.3a, below the ≥3.5 needed for
# `extended-keys-format csi-u` (modified keys actually reaching pi). Recipe
# copied from the VM image so both sides speak the same key protocol.
ARG TMUX_VERSION=3.5a
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential libevent-dev libncurses-dev bison pkg-config \
    && curl -fsSL https://github.com/tmux/tmux/releases/download/${TMUX_VERSION}/tmux-${TMUX_VERSION}.tar.gz \
      | tar xz -C /tmp \
    && cd /tmp/tmux-${TMUX_VERSION} && ./configure && make -j"$(nproc)" && make install \
    && rm -rf /tmp/tmux-${TMUX_VERSION} \
    && apt-get purge -y bison && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

# pi — pinned, never floating. Pin must equal config.toml [pi], package.json's
# `qcrPi` block and deploy/ansible/group_vars, or every VERIFY-ON-PIN assumption
# in this repo is void.
ARG PI_PACKAGE=@earendil-works/pi-coding-agent
ARG PI_VERSION=1.10.0
RUN npm install -g ${PI_PACKAGE}@${PI_VERSION}

# No memory extension is installed here. The companion's memory is OpenViking
# on the VM, reached over a host-owned forward, and its pi extension is the
# vendored+patched `extensions/vendor/openviking-pi` bind-mounted at /workspace
# and passed with `--extension` by src/tui/companion.ts — nothing to bake into
# the image. Do not add a local memory package (pi-memory, qmd): a second
# engine writing a local MEMORY.md would fork the companion's memory silently.

# Non-root, and the uid MUST match the invoking host user: every interesting
# mount here is a host bind mount the companion writes (/alerts, /feed,
# /workspace, /tracker), so a mismatched uid means "Permission denied" on the
# very first alert file (the VM image's 1001 does not transfer to a laptop). Both
# scripts/companion-e2e.sh and scripts/smoke-companion.sh build with
# `--build-arg COMPANION_UID="$(id -u)"`; the default is the usual desktop
# 1000. --non-unique because node:26 already ships a uid-1000 `node` user.
ARG COMPANION_UID=1000
RUN useradd --create-home --non-unique --uid ${COMPANION_UID} companion \
    && mkdir -p /home/companion/.pi /workspace /tracker /feed /alerts \
    && chown -R companion:companion /home/companion /feed /alerts

COPY docker/companion/entrypoint.sh /usr/local/bin/entrypoint.sh
# The memory health watcher. Baked into the image rather than read off
# /workspace so it starts with the container, before any repo build exists.
COPY docker/companion/memory-health.mjs /usr/local/lib/qcr/memory-health.mjs
# The pi-settings policy shared with the VM entrypoint.
COPY docker/pi-settings-lib.cjs /usr/local/lib/qcr/pi-settings-lib.cjs
# The tmux config shared with the VM image (one source).
COPY docker/vm/tmux.conf /usr/local/lib/qcr/tmux.conf
RUN chmod 0755 /usr/local/bin/entrypoint.sh && chmod 0644 /usr/local/lib/qcr/memory-health.mjs /usr/local/lib/qcr/pi-settings-lib.cjs /usr/local/lib/qcr/tmux.conf

# The app, baked in for the scan sandbox (src/scanbox.ts): a `qcr scan`
# driver runs from /opt/qcr and needs nothing from the checkout — the built
# dist, its runtime dependencies, and the agent, prompt, seed and profile
# trees the scan's agent build reads. src/ and extensions/ ride along so an
# extension loaded from here resolves its imports. Root-owned: the companion
# user reads it and never writes it. The list is src/appstamp.ts BAKED_PATHS.
WORKDIR /opt/qcr
COPY package.json package-lock.json /opt/qcr/
# The review core's workspace manifest first: `npm ci` links the package.
COPY packages/pi-plugin/package.json /opt/qcr/packages/pi-plugin/package.json
RUN npm ci --omit=dev && npm cache clean --force
COPY dist /opt/qcr/dist
COPY packages/pi-plugin /opt/qcr/packages/pi-plugin
COPY src /opt/qcr/src
COPY extensions /opt/qcr/extensions
COPY agents /opt/qcr/agents
COPY prompts /opt/qcr/prompts
COPY seeds /opt/qcr/seeds
COPY profiles /opt/qcr/profiles
COPY docker/companion /opt/qcr/docker/companion
# The shipped defaults: a scan reads its mounted config.toml over this file
# (src/shippeddefaults.ts), so a scan without it refuses to load any config.
COPY config.example.toml /opt/qcr/config.example.toml
# The build stamp: the hash `qcr companion rebuild` computed over exactly the
# files copied above. `qcr scan start` refuses an image whose stamp is not
# the checkout's (src/appstamp.ts).
ARG BUILD_SHA=unstamped
LABEL qcr.build-sha="${BUILD_SHA}"
RUN printf '%s\n' "${BUILD_SHA}" > /opt/qcr/BUILD_SHA

# Mount points — the lifecycle code (src/tui/companion.ts) wires the host side:
#   /home/companion/.pi  named volume companion-pihome (OAuth, sessions, memory)
#   /workspace           the review-sandbox repo, rw
#   /tracker             the issue tracker, rw (actor `companion`)
#   /feed                TUI → companion ambient snapshots
#   /alerts             companion → TUI alert files
#
# A scan sandbox container (src/scanbox.ts) mounts a different, smaller set:
# the reviewed repo read-only, the state home, its own pi home volume and the
# config, and runs `node /opt/qcr/dist/src/cli.js scan … --foreground`
# through the entrypoint's one-shot mode.
#
# Its ssh to the VM (the companion boundary, full ssh) is the host's agent socket,
# ssh config and known_hosts, mounted read-only by src/tui/companion.ts — never
# a key file. Memory does not ride it: OpenViking is reached over a forward
# owned by the host (scripts/companion-memory-forward.mjs), at
# OPENVIKING_ENDPOINT on the qcr-memory docker bridge with the two USER keys
# docker passes in via --env-file.
VOLUME ["/home/companion/.pi"]

USER companion
# HOME must be set EXPLICITLY. `useradd --non-unique --uid 1000 companion`
# leaves two passwd entries at uid 1000, and docker resolves `USER companion`
# back through the uid to the FIRST of them — node:26's own `node` user — so
# HOME would be /home/node while the pihome volume is mounted on
# /home/companion/.pi. Everything pi writes to $HOME/.pi (settings, trust,
# `auth.json`) would then land on the container's writable layer and the OAuth
# login would not survive a recreate. Do not remove this line, and do not
# "simplify" it by dropping the companion user: uid 1000 is required to write
# /workspace and /tracker as the host user, so the collision cannot be avoided
# — only overridden.
ENV HOME=/home/companion
WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
