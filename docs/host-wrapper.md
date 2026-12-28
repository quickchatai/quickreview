# The host wrapper

`qcr` on a laptop is one shell file, `~/.local/bin/qcr`. The release image
writes it and pins its own version into it; everything else runs in a
throwaway container of that image.

## Install

```sh
docker run --rm --user "$(id -u):$(id -g)" -v ~/.local/bin:/out \
  ghcr.io/<owner>/<name>:<version> install
```

writes `~/.local/bin/qcr`. Without the `-v` mount, `install` prints an
installer instead: `docker run --rm <image> install | sh`. A locally built or
retagged image names itself: `-e QCR_IMAGE=<tag>`. The registry path is the owner and name of package.json's repository URL. The wrapper pins the image
version (the tag), not a digest, because an image cannot see its own digest from
inside.

The image is public on ghcr.io; a pull needs no login.

## What a call is

Every call is `docker run --rm -i --init` with `--cap-drop ALL` and
`--security-opt no-new-privileges`, plus `-t` when the verb is the home (a bare
`qcr` or `qcr home`), `tui`, `open`, `login` or `debug` and both ends are
terminals.

| mount                                        | from                                         |                                                                  |
| -------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------- |
| `/repo` (and the working directory under it) | the repository you stand in                  | read-only                                                        |
| a worktree's common git dir, at its own path | `git rev-parse --git-common-dir`             | read-only                                                        |
| `/opt/qcr/state`                             | volume `qcr-state`                           | read-write                                                       |
| `/qcr-login`                                 | volume `qcr-login`                           | read-only (read-write for `qcr model use` and `qcr model reset`) |
| `/qcr-config/profiles`                       | `~/.config/qcr/profiles`                     | read-only                                                        |
| `/run/qcr-in`                                | a per-call dir holding the GitHub token file | read-write                                                       |

The home takes a mount list of its own: no `/repo`, the `qcr-login` volume
read-write at pi's agent dir (its device login lands there, as `qcr login`'s
does), the `qcr-state` volume with its state home and its `config.toml` on it
(`QCR_CONFIG=/opt/qcr/state/home/config.toml`, so the repository it picks is
written and kept), and the token dir.

Only the profiles directory of the config home is mounted, never the install
home that holds `<install>/secrets/`. The gh config and
`docker.sock` are never mounted, and the ssh agent only into the TUI container
(below).

A call that can reach a model or GitHub starts as root with only `CAP_SETUID`
and `CAP_SETGID` and drops to your uid inside, so the model's tools run as
another uid (`docker/entrypoint.sh`). `version`, `help`, `install`,
`setup profile`, the home, `tui` and `login` start as you.

A host plugin's `qcr --schema N <verb> …` is the call its verb would be: the
wrapper reads the verb past the flag and hands the flag to the image, which
answers in contract N or refuses (`src/schemaflag.ts`). The verbs are `review`,
`scan`, `version`, `setup check`, which gets the GitHub token as a review does,
and `setup profile`, which gets none. With any other verb after it, the call is
a plain one the image refuses. Such a call prints no update notice.

## The TUI and its companion

`qcr tui` is two containers and no `docker.sock` anywhere. A TUI in
a container cannot run `docker exec`, and handing it the socket would make it
the host, so the wrapper does the companion's docker work itself, on the host,
and the two containers meet in a named volume.

1. **The companion, started by the wrapper.** The wrapper asks the image for the
   run it should make (`qcr companion plan`, `src/tui/companionplan.ts`): the
   mount list lives in one place, `CompanionLifecycle` in `src/tui/companion.ts`,
   and the shell holds no copy of it. The plan carries a hash, which the
   container carries as the label `qcr.plan`. The wrapper adopts a running
   container whose label matches, starts a stopped one, and removes and
   recreates one whose label differs (a new image after `qcr update`, a changed
   mount, a new flag) or that will not start; the pi home and the login are on
   volumes, so a recreate resumes. The companion is `qcr-tui-companion`, with its
   own pi home volume `qcr-companion-pihome`, so it never adopts or recreates a
   clone-route companion on the same machine. It has no ssh agent, no `~/.ssh`
   and no `docker.sock` (the companion boundary), and no memory (the sidecar is opt-in on a
   laptop). Its tmux server listens on `/run/qcr-tmux/<session>.sock` (the
   shipped session is `companion`), inside the `qcr-tui-companion-tmux` volume.
   The planner is handed the install's own `config.toml`, read-only — the one
   file the TUI container reads, never the config home — so it plans the
   `[companion]` the TUI will drive: the same session socket and pinned model.
   An install whose `[companion] enabled = false` gets one `off` line instead
   of a plan, and the wrapper starts no companion.
2. **The TUI container.** It mounts that volume and drives the companion with
   `tmux -S <socket>` where the clone route runs `docker exec`
   (`src/tui/tmuxsocket.ts`; a `sh -c` script goes through `tmux run-shell`, so
   it runs inside the companion; anything else docker-shaped is refused by name,
   and a command that could start a tmux server is held back until one answers,
   so a server is never born in the TUI container). The channel dirs it shares
   with the companion (feed, alerts, evidence, the inject dir, the config
   mirror, the state home, the read-only token dir) are host dirs under the
   operator state home, created by the wrapper as you and mounted into the TUI
   at their own paths; the wrapper tells the TUI the host's `HOME` and XDG dirs
   in `QCR_HOST_*`, so both sides derive the same paths.
3. **The ssh runner's credentials go to the TUI container alone**, read-only:
   `SSH_AUTH_SOCK` (the host agent socket, or Docker Desktop's relay of it on
   macOS) at `/run/qcr-ssh-agent`, and `~/.ssh/config` and `~/.ssh/known_hosts`.
   The image gives ssh a passwd entry for the caller's uid (nss_wrapper), which
   it refuses to run without. An `Include`d file, an `IdentityFile` or a
   `ControlPath` under `~/.ssh` is not mounted: use the agent and a
   `ControlPath` outside `~/.ssh`, or `[tui] target = "local"`.
4. **The TUI reads the install's own `config.toml`** (`$QCR_CONFIG`, else
   `$XDG_CONFIG_HOME/qcr/<install>/config.toml`) when there is one, mounted
   read-only as that single file; otherwise the baked example.
5. **Quit stops the companion**, unless another TUI container is still running
   (label `qcr.role=tui`). A crash leaves it running, and the next start adopts
   it.

`--no-companion` (or `QCR_NO_COMPANION`) runs the TUI alone. A plan that cannot
be had, or a companion that will not run, does the same, with one line saying
so. A contributor's dev TUI with hot reload stays on the clone route.

## A review run is a container

`qcr review start` is a detached run, and in the image the run is a container.
The wrapper makes it in two calls, so that the lock and the target logic of
`src/reviewdetach.ts` are the ones the clone route has:

1. **The claim**, a short foreground container with no token (it only reads
   git, so `--uncommitted` works over the read-only `/repo`). It identifies the
   target, takes the lock, writes the run (`run.json` names the container and has
   no pid) and answers as `start` always did, in the caller's `--json` or text. A
   refusal (a target already under review, a bad target) is the call's answer and
   nothing else starts. The wrapper chose the run id and the container name and
   handed both over (`QCR_RUN_ID`, `QCR_REVIEW_CONTAINER`).
2. **The driver**, `docker run -d --rm --name qcr-review-<id>` with the labels
   `qcr.role=review` and `qcr.review.run=<id>`, the token handed over as for any
   review, running `review --container-run <id>`: it runs what the claim wrote,
   records its end in `exit.json`, and keeps its own output in the run's
   `driver.log`. If it cannot be started the wrapper runs `review stop` on the
   claim and fails the call.

There is no pid and no in-image watchdog: the container is the process group
and the hard-kill backstop. `status` and `stop` are throwaway containers that
read the run on the state volume; since the image cannot see docker, the wrapper
lists the review containers that are up in `QCR_LIVE_REVIEWS` (for `start`,
`status`, `stop` and `live`), and a run is alive while its container is listed
(a run claimed less than 30 s ago is taken to be starting). A run whose container
is gone without a result is `failed`. The list is taken once, when the call
starts, so a call that keeps polling (`status --wait`, `live --follow`) cannot
see a container go: it holds a run as going only while the run's driver keeps
writing its heartbeat on the state volume, and gives up after a minute without
one (`status --wait` exits 3), for a fresh call with a fresh list to ask again.

`qcr review stop [RUN_ID]` has the image mark the run stopped and free its
target, then `docker stop -t <grace>` and `docker kill`: the driver gets the grace
(`QCR_STOP_GRACE`, default 10 s) to abort its sessions and unwind, and a driver
whose loop is frozen, which no signal reaches, is killed with its container at
the grace's end. With no id it stops the newest review container that is up. A
review that is not detached (`qcr review …`) is unchanged.

`qcr review post RUN_ID` is a throwaway container too. One that is cut short
holds its review for ten minutes, since the next container cannot see whether
it still runs; the refusal says when to try again.

## The login

`qcr login` is pi's own `/login`, typed for you in a throwaway container: the
same script the clone route's `qcr scan login` uses (`loginInPi`,
`src/scanbox.ts`). It mounts the `qcr-login` volume read-write at pi's agent
dir, as the home does; it holds no repo, no state, no profiles and no
GitHub token. `qcr model use` and `qcr model reset` mount it read-write at
`/qcr-login`, to keep the remembered choice beside the login; they start no
model. Every other call mounts it read-only at `/qcr-login`, and the
engine takes a refresh-disabled copy of it (`packages/pi-plugin/src/engine/auth.ts`): only a
login ever refreshes. A headless run with a model API key in the environment
(see "Model credentials" below) needs no login at all, and nothing ever starts
one.

The volume outlives every uid. Each call joins a fixed group (gid 4747,
`--group-add`, `QCR_LOGIN_GID`); when pi exits, `login` moves everything pi
wrote into that group at `0660` (directories `2770`); the cli mode keeps the
group when it drops to `QCR_RUN_UID`, while the model's tools, which clear
their groups, never hold it. So a login made under one uid is read under any
other, and a later login under a third can rewrite it. The files stay closed
to every uid outside the group. (`0660`, not `0640`, because a re-login under
another uid must be able to write.)

A new volume starts as the image's `/home/qcr/.pi/agent` is, which the
Dockerfile makes `0777` so that any uid can log in the first time.

To check a login by hand, with no model call: `qcr login`, finish pi's
`/login`, quit pi; then
`docker run --rm --mount type=volume,src=qcr-login,dst=/l,readonly --user 4321:4321 --group-add 4747 --entrypoint ls <image> -ln /l`
lists `auth.json` as `0660`, group 4747, and `cat`ing it works under that
other uid; the same line without `--group-add 4747` is refused.

## The GitHub token

No GitHub App on a laptop. The wrapper takes `GITHUB_TOKEN`, then
`GH_TOKEN`, then `gh auth token`, writes it to a `0600` file in a fresh `0700`
directory (under `$XDG_RUNTIME_DIR` on Linux, `$TMPDIR` elsewhere), mounts that
directory and names the file in `QCR_GH_TOKEN_FILE`. The image reads the file
once and unlinks it (`packages/pi-plugin/src/ghcred.ts`). The token is never in
`-e`, `--env` or any argument list, and the directory is removed when the call
ends.

## Model credentials

A model credential in your environment reaches the container by name only: the
wrapper adds `-e <NAME>` for each name that is set, and docker reads the value
from your environment, so no key is ever in an argument list. The names:

- **pi's own**, for every built-in provider: the variables pi reads a model
  credential from (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`,
  `XAI_API_KEY`, `OPENROUTER_API_KEY`, `AWS_ACCESS_KEY_ID` with
  `AWS_SECRET_ACCESS_KEY`, and so on). The wrapper cannot ask pi, so the list
  is the block between `# BEGIN pi model env names` and
  `# END pi model env names` in the wrapper itself, generated from the pi the
  image pins (`scripts/model-env-names.mjs`) and held equal to it by
  `tests/model-env.test.ts`.
- **the names in `QCR_MODEL_ENV`**, separated by commas: a provider's extra
  setting, or the key of a provider you added to pi yourself
  (`QCR_MODEL_ENV=MY_GATEWAY_KEY qcr review`). A name that starts with `GH_`,
  `GITHUB_`, `QCR_`, `PI_`, `OPENVIKING_` or `GIT_` is refused: those are this
  program's and git's own, never a model's.
- `DIGITALOCEAN_API_KEY`, an older spelling kept for the installs that set it
  (pi has no built-in provider under that name: a `models.json` in the login
  must define one), and `QCR_DEBUG`.

Two rules sit beside the list, the same in the Action:

- `AWS_SESSION_TOKEN` is forwarded with pi's own names: temporary AWS
  credentials are the key pair and this token, which pi reads when it makes a
  request. The region is not a credential: name `AWS_REGION` in
  `QCR_MODEL_ENV`.
- A name that points at this machine is never forwarded: a profile name
  (`*_PROFILE`), a file path (`*_FILE`), or any value that is the absolute
  path of a file here, such as `GOOGLE_APPLICATION_CREDENTIALS`. The wrapper
  mounts no `~/.aws` and no such file, so the container would hold the name
  and nothing it names, and pi would count the provider as credentialed on
  the name alone. Use a key, or `qcr login`.

Which model a review then runs on is the route's: `qcr model` says it, and
`qcr review --model <provider/model>` pins it for one run.

## Verbs

- `qcr` (and `qcr home`) opens the home (`home` mode): the image's pi with the
  plugin and the home's panel. Its `gh` reads the handed-over token as
  `GH_TOKEN`, in the home's own environment only. It starts no companion.
- `qcr tui [pr|overseer]` opens the admin TUI (`tui` mode) and runs its
  companion (see "The TUI and its companion"); only it starts the companion.
- `qcr login [provider]` runs pi's own `/login` over the `qcr-login` volume
  (see "The login" below).
- `qcr review start|status|stop` make a run a container of its own (see "A
  review run is a container").
- `qcr open` and `qcr review --debug-pi` are pi's own interactive UI: with a
  terminal on both ends they run `-it`, on the same state volume. Neither is
  handed a GitHub token: pi on a kept session reads none, and a debug round
  therefore takes a branch or uncommitted target, not a PR. `--debug-pi` keeps
  the root start of every model-reaching call: the engine starts that pi
  through setpriv as the separate tool uid, so its bash cannot read the
  engine's process.
- `qcr scan …` runs in the call's own container, which is the scan sandbox
  (`QCR_IN_SCAN_SANDBOX=1`); `scan start` and `scan stage2 start` get
  `--foreground`, because a driver detached in a throwaway container would end
  with it. Every repository is `/repo` in there, over the one `qcr-state`
  volume, so the wrapper names the host checkout it mounted
  (`QCR_HOST_CHECKOUT`), and a scan keeps its state in that checkout's own
  folder on the volume, where `qcr open scan` reads it too
  (`src/scanenv.ts`). The clone route's docker launch (`src/scanbox.ts`) is
  unchanged.
- Everything else goes to the image's `cli` mode, exactly as typed. The wrapper
  always names the mode, so `qcr daemon` or `qcr mint` cannot select an image mode.
- `qcr update [version]` pulls the image of that version (by default the
  newest release: GitHub's latest release of the repository the image comes
  from, read with `curl`, since the release pushes no `latest` tag), has it
  write its own wrapper into a temporary directory and replaces
  `~/.local/bin/qcr` with that file. When the newest release cannot be read,
  it says so and asks for the version.

## The update notice

After a call on a terminal, at most once a day, the wrapper reads the newest
release the same way and prints one line when it is newer than the pinned
version. It never runs in CI (`CI` or `GITHUB_ACTIONS` set), when stderr is not
a terminal, or with `QCR_NO_UPDATE_NOTICE` set, and it never changes the call's
exit status.
