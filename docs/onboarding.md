# Onboarding — the first run, and the setup wizard's steps

A bare `qcr` opens the **home**: QuickReview's own pi, with the plugin loaded
and a panel of your repository's pull requests. On a machine that is not set
up, the home opens on a short [setup checklist](#the-first-run-the-homes-setup-checklist)
instead, and turns into the panel once it is done.

`qcr onboard`, the wizard's own door, is gone. Its steps, described from
[Before you start](#before-you-start) on, set up what the first run does not:
the always-on daemon, a GitHub App and webhooks, a server over ssh, memory and
going live. Switching auto-review on runs the ones this machine needs, and the
home's [Advanced](#spend-tune-to-this-repo-and-advanced) button offers the
rest; everything they do also has a manual equivalent, indexed in
[the README's appendix](../README.md#appendix--setting-up-by-hand).

## The first run: the home's setup checklist

```sh
qcr
```

The card shows three steps. Each is detected first: a step that is already
true shows as done, with what was found ("@you · via gh", "owner/name · from
your qcr config"), and is never asked again.

1. **Sign in to a model provider.** Done when pi has a model credential: a
   login or an API key stored by pi's `/login`, or a provider key already in
   the environment, for any provider pi supports. With none, the step opens
   pi's own `/login`, which lists every provider, on your own pi home, so the
   chat, the panel and every review use the one login. The card says what it
   found ("<provider>, signed in with pi", "<provider>, <ENV_NAME> in the
   environment"). A credential state that cannot be read shows as unknown and
   is never counted as a gap. With several providers signed in, an optional
   **Review model** step shows which model reviews would run on and lets you
   choose ([docs/llm-setup.md](llm-setup.md)).
2. **Connect GitHub.** `gh` installed and signed in. When it is not, the card
   says what to run (`gh auth login`, in a shell), and `alt+n` checks again.
3. **Choose a repository.** One of your recently pushed repositories, or paste
   any `owner/name` or GitHub URL. It is written to your config's
   `[github] repo`, with the defaults the home fills in silently: the timezone
   (this machine's), the base branch (the repository's default branch) and
   your name and login (from `gh`). A value you set yourself is kept, and
   `dry_run` is never written.

The first-run checks are pi, git and `gh`, and a check shows only while it
fails. `alt+n` runs the next step (`alt+enter` is pi's); `f2` focuses the card,
where `⏎` does the same and Esc gives the editor back. Every step is also a
tool the chat's model can call: `home_sign_in`, `home_check_github`,
`home_choose_repo` and `home_setup_next`. `qcr tui` opens the admin TUI, and
only it starts the companion.

## One login per box

A machine has one model login: the one the home signed in to, in your own pi
home (`$PI_CODING_AGENT_DIR`, else `~/.pi/agent`), whichever provider it is
for. The home's chat, every review you start from it and auto-review all use
it, and exactly one process refreshes it at a time. The remembered model
choice (`qcr-model.json`) sits beside it, so they share that too.

- **Auto-review off:** the home's pi refreshes the login itself, by pi's own
  rule (a token with under five minutes left, under pi's own lock on
  `auth.json`).
- **Switching auto-review on** shares that login with the stack. Switch-on's
  login step writes `QCR_PI_LOGIN_DIR` (your pi agent dir) into the project
  `.env`, which mounts it into the daemon's container at `/opt/qcr/login`,
  and turns `[login_refresh] enabled` on in `config.toml`. The daemon's
  refresher then owns that `auth.json`: it refreshes well ahead of pi's
  window, so the home's pi never has a token to refresh and only reads it.
  Only the login is shared. pi's settings in the container stay its own, and
  your global pi settings are never written. A stack brought up before is
  recreated on the shared login, with its data kept.
- **Switching auto-review off** stops the daemon and its refresher with it,
  and the home's pi refreshes on its own again.
- **One at a time:** the refresher's lock, `loginrefresh.lock`, sits beside
  `auth.json`, so a second refresher on the box is refused. The lock is never
  `auth.json.lock`, which is pi's own.

**When the login expires or is revoked,** the home's login line says
_login expired_, and auto-review shows _Paused: login_. `alt+l` (`l` on the
focused panel, or the `home_relogin` tool) signs in again through pi's own
`/login`, for any provider. While auto-review runs, the home first pauses its refresher, the same
handover the image's `login` mode makes, and waits until the refresher says it
has paused. The refresher keeps its lock but writes nothing until the pause
ends. When the sign-in ends, however it ends, the pause is lifted, the
refresher reads the new login at once, and auto-review resumes on it. A pause
left behind by a home that was killed mid-login is lifted by the refresher
after 15 minutes. A raw `/login` typed in the home does not pause the
refresher, so switch auto-review off before you use it.

**A remote server** (the advanced route) has a model credential of its own, a
login made there or a key in its secrets dir, and refreshes its own login. The
host's login is never copied there.

## Spend, "Tune to this repo" and Advanced

- **The spend line** shows today's and this month's review cost: the home's
  own reviews (each finished run's cost, on the day it ended) and
  auto-review's recorded costs (its status snapshot's `today_spend_usd` and
  `month_spend_usd`), over the operations days and months (`[ops] timezone`,
  named on the snapshot as `spend_timezone`) as `qcr spend` counts them. It
  reads unknown when either cannot be read, for instance while auto-review is
  switched off with its data kept, never a zero.
- **Tune to this repo** (`t`, `alt+t`, `home_tune`) runs Setup: the chat's
  agent surveys a checkout of the repository, reads its review history when it
  can, interviews you, and writes the repo profile, `.qcr/` at the checkout's
  root, each file only on your yes (`home_tune_write`). The checkout is
  `QCR_REVIEWED_REPO`, `[companion] reviewed_repo_dir`, or the directory you
  opened the home from, whichever git says is the repository. The tune stays
  open through every file of the profile and ends with the one the agent
  marks as the last; the panel says so then, and reviews use the profile once
  you commit it. A write goes only to the file it names: a `.qcr/` or
  `addenda/` that is a link, or a planted temporary file, is refused, never
  written through. Nothing waits on it: until then, every review runs on the
  default profile.
- **Advanced** (`x`, `alt+x`, `home_advanced`) runs the wizard's own steps on
  the same checklist switch-on uses:
  - **A GitHub App:** `github_account` on the App route, `github_app` (the
    manifest flow, through the hosted callback relay when
    `QCR_ONBOARD_PUBLIC_ORIGIN` is set) and `app_slug_reconcile`;
  - **Webhooks:** `ingress`, a tunnel instead of polling (on the App route
    only: GitHub delivers webhooks to an App);
  - **Another server, over ssh:** `topology`, `ssh_preflight`,
    `vm_inventory` and `vm_deploy` of a release, this app's by default;
  - **Slack:** says what is set up; the concierge's own guided tool,
    [`npm run slack:setup`](#slack-later), sets up the rest;
  - **Dry-run or live:** "Stay in dry-run" first, then "Go live".
    Switching auto-review on brings it up in dry-run, so going live is its
    own act, here or from the auto-review switch while it runs in dry-run:
    a proof round first (the wizard's `proof_round`: auto-review reviews
    the selected pull request now, in dry-run, and the home shows the
    review it would have posted), then one more confirm, then the wizard's
    go-live step, which checks that proof against the daemon's own state.
    A proof round already on record stands. Going back to dry-run is your
    own edit of `dry_run`; nothing in the home moves it.

## The setup wizard

The wizard takes a machine with Docker to a working installation whose first
review you have watched happen. It is an interactive session: a pi agent talks
you through what the system is _while building it_, and every act it performs is
a named, deterministic tool whose result you see. The agent never improvises a
shell command; the tools do the work, and the agent reads their output back to
you honestly, red checks included.

This page is the reference for that session — what it asks, what it writes,
where it can stop, and what to do about it. The
[README quickstart](../README.md#quickstart) is the short version. If you would
rather assemble the installation yourself, everything the wizard does has a
manual equivalent; the ordered index is
[the README's appendix](../README.md#appendix--setting-up-by-hand), and the
wizard composes exactly those tools rather than replacing them.

## Before you start

- **Docker**, and the **Compose v2 plugin** (`docker compose`, not
  `docker-compose`). Nothing else is installed on your machine: QuickReview is
  one image, and the `qcr` command is a shell file that image writes
  ([docs/host-wrapper.md](host-wrapper.md)). Install it once and pin it to a
  release:

  ```sh
  docker run --rm --user "$(id -u):$(id -g)" -v ~/.local/bin:/out \
    ghcr.io/quickchatai/quickreview:<version> install
  ```

  The images are public on ghcr.io, so no registry login is needed. `qcr update`
  moves the pin to a newer release.

- **A GitHub sign-in on this machine** — `gh` logged in (`gh auth login`; on a
  Quickchat Boxes VM the Boxes GitHub connector has already done it). That is
  all the fast path needs: the reviewer runs on your own account. Only the App
  route needs a GitHub account that can create a GitHub App and install it on
  the repository you want reviewed.
- **On the server route only**: a Linux machine you already reach as `ssh
<alias>`, with passwordless sudo there, and `ansible-playbook` installed on
  _your_ machine — the deploy is an Ansible run from here, over your ssh.

The steps run inside the home, on its own pi at the pinned version
(`config.toml [pi]`, which the image carries and checks at every start), and on
the login the first run signed in to: there is no separate wizard session to
start or log in to. Switching auto-review on runs the steps this machine needs;
Advanced runs any one of the rest.

## Its checklist

Run it again any time. The checklist lives in
`state/onboarding/checklist.json` (in the `qcr-state` volume), and **a step claimed done is always
re-verified against reality before it is believed** — so a second run is a
resume, and a run on a finished installation is a diagnostic. A corrupt or
unreadable checklist degrades to a fresh one rather than failing, because the
resume re-verifies everything anyway.

Each step re-checks the file against the world before it is believed, and
demotes anything that no longer holds, naming what broke.

### What you need, and the fast path

Three things, and only three:

1. **a model credential** — pi's `/login` opens by itself the first time; any
   provider pi offers does, and so does a provider key in the environment (see
   [The model credential](#30--the-model-credential)). A reviewer that does not
   share this machine's login needs a credential of its own, once the stack is
   up: the model step names the one command;
2. **your GitHub sign-in** — `gh` logged in here (already true on a Boxes VM);
3. **one repository** you can read.

The recommended path takes the defaults all the way: the reviewer on **this
computer** (`local`), **polling** instead of webhooks, and **your own GitHub
account** instead of an App. Setup ends there: once the stack verifies, the
home's panel lists every open pull request of the repository. **Select one and
press `alt+r`** — the review starts at once, with no label to add, and its
progress shows in the panel. Every question a step asks maps to that step's
input; nothing asks you for what a step cannot take.

## The checklist

Nineteen steps, in this order. Three are specific to the server route and one
to the laptop route; the rest run on both, over whichever transport your
topology chose. The GitHub question splits the list a second way: your own
account (`user`) runs step 33, a GitHub App (`app`) runs steps 40 and 65. Step
33 stays enabled on both routes, since it is where the route is switched.

| # | step | route |
|---|---|---|
| 10 | preflight | both |
| 20 | topology — where the reviewer lives | both |
| 22 | ssh preflight | server |
| 30 | model credential | both |
| 33 | GitHub: your own account (the default), or an App | both |
| 35 | interview and `config.toml` | both |
| 36 | escalation (optional, off by default) | both |
| 38 | memory embeddings: local by default | both |
| 39 | webhook ingress | both |
| 40 | GitHub App: create, install, label | App |
| 60 | memory keys, phase A | both |
| 65 | reconcile the App's real slug | App |
| 68 | deploy inventory | server |
| 70 | bring the compose stack up | laptop |
| 71 | deploy to the server | server |
| 72 | memory keys, phase B | both |
| 74 | verify the running system | both |
| 76 | the proof round: review this one PR now (after setup) | both |
| 78 | go live, or stay in dry-run (after setup) | both |

Steps 76 and 78 are **after setup**: they run and verify like the others, but
the checklist completes without them, so setup finishes once the stack
verifies, and the first review happens in the home (`alt+r`). Going live is
later, from the home, once a review has completed.

### 10 — Preflight

Checks Node ≥ 22.19 (the supported Node; the image carries its own Node 26; an
older one is noted, not refused),
`docker --version` and `docker compose version`, asks the registry whether the
release image can be pulled, and captures your user id. The uid matters: the
containers run as it, so they can read the 0600 files you own in the secrets
directory. Root (uid 0) is refused: a daemon started as root drops to its own run
uid, which cannot read the files root owns. If you change user between here and
the bring-up, this step goes red again on the next verification.

The registry question is a note, not a failure: an image it cannot reach (most
often a `QCR_VERSION` no release carries) shows up here with its fix, but only the laptop route pulls the image from this
machine — the server route pulls it on the server, at its deploy — and preflight runs before you have chosen. Bring-up's pull
is the hard gate and carries the same fix.

Where the wizard runs inside the image there is no Docker, and never will be
(no docker CLI, no socket): preflight notes that, and bring-up prints the
commands to run on your host.

There is no disk-space or port check here. The bring-up reports Docker's own
errors instead, and the deploy script has its own preflights.

### 20 — Where should your reviewer live?

The first real question, and it shapes everything after it. Both answers are
first-class; neither is the advanced one.

**A VM or server over ssh — the recommendation when this computer sleeps** (a
laptop), because a reviewer that is asleep reviews nothing.

- It is on 24/7: pull requests opened while you sleep still get reviewed.
- You bring the box — any ssh-reachable Linux machine, a cheap cloud VM is
  plenty. The wizard does not create one for you.
- Setup rides the same Ansible deploy the maintainers use, with every one of its
  preflights: clean tree, version-pin coherence, disk space, and a warning when
  review rounds are still running.
- Your operator TUI reaches it over ssh, so you need an ssh alias and a key your
  agent can use — checked in the very next step, before anything is built.
- The recommended ingress here is a named Cloudflare tunnel on your own domain.

**This computer — everything in Docker on the machine the wizard runs on.** The
pick when that machine is itself an always-on server, such as a cloud VM you are
logged into.

- Nothing else to own: `docker compose up` and the whole system is here — the
  daemon and the memory engine, and the TUI reads them locally with no ssh.
- It reviews only while this machine is on and the containers are running:
  always, on a server; on a laptop, until you close the lid.
- Nothing to expose on the default path: the daemon polls GitHub for new pull
  requests every few minutes, with no webhook, tunnel or public URL.
- The honest way to try QuickReview, and a perfectly good permanent setup on a
  desktop that stays on or a cloud VM.

On the server route you give the **ssh alias** here — the name you would type
after `ssh`, as it appears in `~/.ssh/config`. Not a URL, not `user@host`. If
you normally type a full `user@host`, add a `Host` entry for it first: the
deploy, the TUI and the memory forward all use that one name.

**Switching topology later** is supported and costs you none of your answers.
Re-run this step with the other choice; it refuses once and explains what
changes, and takes the confirmation phrase `SWITCH TOPOLOGY` on the second call.
The repo, the App, the labels, the memory keys and your config are all kept, and
**nothing is torn down** — anything already running keeps running until you stop
it by hand.

### 22 — ssh: the alias, the agent, and the passphrase trap (server route)

Deliberately the first thing the server route does, before anything is minted,
written or deployed. It checks that ssh knows your alias, that your agent holds
a usable key, that a real connection succeeds **without prompting for
anything**, that sudo on that machine needs no password, and that
`ansible-playbook` is installed here.

The one worth understanding: a passphrase-protected key with no agent does not
fail, it _prompts_ — and a prompt inside a deploy is an invisible hang. Every
ssh the wizard runs carries `-o BatchMode=yes`, so it fails in the open instead.
When your agent is empty this step hands you the exact `ssh-add` line to run
**in your own shell**; the passphrase prompt belongs to your terminal and the
wizard will never try to type into it. With no agent at all, the line starts
one first, and that agent is reachable only from the shell that started it, so
you start `qcr` again from that shell before running the step again.

Passwordless sudo matters for the same reason: the deploy installs packages and
runs Docker as root on that machine, and a sudo password prompt would hang it
exactly the way an ssh passphrase would.

### 30 — The model credential

QuickReview runs on whatever model credential pi has: a subscription login, an
API key stored by `/login`, or a provider key in the environment, for any
provider pi supports. This step checks one thing: **a model route resolves
where the daemon runs.** It asks no route question and no key question, it
rewrites nothing in `config.toml`, and it writes no key file. How a route is
chosen, how to pin a model and what a review costs on it are in
[docs/llm-setup.md](llm-setup.md).

The step asks the same question, `qcr model --json`, in two places:

- **In the daemon's container**, once it runs. This is the answer that counts.
  `qcr model` reads the secrets dir's `model-env/` itself, and the login the
  daemon was handed, so the answer is what a review worker sees. Green reads
  "the daemon's pi runs `<provider>/<model>`", with the credential it runs on,
  and says so when a pinned model moved to another provider.
- **On this machine**, the home's pi. On this computer it stands in for a
  daemon that is not running yet, because the daemon mounts this machine's
  secrets dir and auto-review reviews on this machine's login
  ([One login per box](#one-login-per-box)). On the server route it is a note
  only: no login is ever copied to a server.

When the daemon's pi has no model credential, the step is red and names the
way in for the login the daemon actually reads:

- **a stack that shares this machine's login:** sign in here, with `/login` in
  the pi session or `qcr login` in a terminal;
- **a daemon with a pi home of its own** (the server route, or a stack brought
  up without the shared login): the one `docker exec` line that runs the
  image's `login` mode there. That login lands on the container's
  _persistent_ pi-home volume, so a container recreate does not cost it;
- **a key instead of a login:** a file `model-env/<ENV_NAME>` in the secrets
  dir, named for the environment variable the provider documents.

A model pinned in `config.toml` to a provider with no credential there is red
too, with the refusal that says how to sign in or drop the pin. An answer that
cannot be read is said as that, never as a route.

The wizard does not accept a pasted key through the pi session (the value would
land in a transcript). It points you at the secrets directory and the exact
command that writes the file `0600` (`deploy/collect-secrets.sh`, from a clone,
reads it with hidden input and asks which variable the key goes in). A key in
`model-env/` reaches the processes that ask pi for a credential (the daemon's
review workers, the preflight, `qcr model`, a `qcr review` or `qcr scan` run
from a shell, and the operator's takeover and debug panes) and no tool a
review worker's model runs: the companion container is never
handed it and keeps its own login, and the home's own pi reads a provider key
only from its own environment. The older `openai_api_key` file is still read,
and the image's entrypoint still exports it as `OPENAI_API_KEY`, so the
daemon, the tmux server and the login refresher hold that one key
([docs/llm-setup.md](llm-setup.md)).

What an older wizard recorded here (an auth route, a model prefix) is read
and ignored, whatever its value.

**Memory embeddings need nothing here.** The memory engine embeds locally by
default, inside the memory container, so no memory text leaves the machine,
and no model credential is ever read for embeddings. A hosted embedder is a
separate, explicit opt-in with its own key file: step 38. This step says so
as a note, never a blocker.

### 33 — GitHub: your own account, or a GitHub App

The step asks one thing, `github_auth`: **`user`** (your own GitHub account) or
**`app`** (a GitHub App). Where `gh auth token` works on this machine, `user` is
the default and the step goes straight ahead with no answer at all; with no
working sign-in and no answer it offers both and records nothing.

**`user` — your own account (recommended).** No App to create, nothing to paste,
any repository your account can read. It is **polling only** — webhooks are
delivered to Apps — and reviews are posted **as you**, as `COMMENT` reviews whose
body states the verdict (GitHub will not let anyone approve their own PR, and an
AI approval must never count as yours). What the step does, one ✓/✗ line each:

- **the token** — `qcr github-token sync`, run in-process: `gh auth token`
  (from the `gh` this shell resolves; `GH_TOKEN` / `GITHUB_TOKEN` when there is
  no gh), `GET /user` to prove it and name your login, then
  `<secrets>/github_token` written atomically, `0600`, the token alone. The
  file is written only once the repository, label and config checks below
  have passed: the daemon reads it, so a run that stops short leaves the
  token it runs on as it was. The login and the token's kind
  (`ghu_`/`gho_`/`ghp_`/`github_pat_`) are shown; the token never is.
- **the refresh** — a user crontab entry every 20 minutes, marked
  `# qcr github-token sync` (a re-run replaces it; each secrets dir, so each
  install, keeps its own), running absolute `node` and the built bin's front
  door, `dist/src/qcrbin.js` (it runs the refresh without the state database's
  SQLite driver, which an install can lack), with
  `--gh <the gh this wizard found>`, `--login <your login>`, on the server
  route `--push <your ssh alias>`, and `--secrets-dir`, because cron's `PATH`
  is not yours (on Boxes the signed-in
  gh is the broker wrapper in `/usr/local/bin`, and the `/usr/bin/gh` beside
  it has no login). The refresh writes that login's token or nothing: if gh is
  later switched to another account, the reviewer keeps its own token and the
  refresh says which account it found. Boxes'
  gh hands out an 8-hour `ghu_` token, so there the refresh is what keeps the
  reviewer signed in; a `gho_`/`ghp_` token does not expire. A machine with no
  `crontab` gets the manual command and a plain statement of what lapses, and
  so does a token read from `GH_TOKEN` / `GITHUB_TOKEN`: a scheduled job does
  not see the variable, so no entry is installed.
- **the repository** — call the step with `repo` (`owner/name` or its GitHub
  URL); with none, it lists the 15 repositories your account pushed to most
  recently. `GET /repos/{owner}/{repo}` proves your account can read it. A
  `repo` that does not parse is refused as given, never swapped for an earlier
  answer.
- **the labels** — the three trigger labels of [step 40](#40--github-app-create-install-label),
  created the same way, with your token, when your account may manage labels
  (triage or better). Otherwise they are skipped with the reason: nothing needs
  them for the first review.
- **the config** — `[github] auth = "user"`, `bot_login = "<your login>"`,
  `app_slug = ""` and `[ingress] shape = "polling"`. No App secrets exist on this
  route. The edits are parsed back before they are written: a result the TOML
  parser refuses is never written, and a `config.toml` that exists but cannot
  be read is refused, never replaced by the template.

On the server route the daemon reads its own copy of the token file, the one
`vm_deploy` in mode `provision` shipped. The refresh keeps that copy current:
after it has proven a token and written this machine's file, it ships the same
token to the server (`--push <alias>`) as
`ssh -o BatchMode=yes <alias> sudo -n sh -c …`, with the token on ssh's stdin,
never on a command line. On the server the push replaces only the file the
deploy placed, `<sandbox_root>/secrets/github_token` (`SANDBOX_ROOT` from the
run spec provision installed, `/etc/qcr/update.conf`), keeping its owner and
mode; a server the deploy never shipped a token to is refused, because
provision ships the first copy. Cron runs without your ssh agent, so the alias
needs a key ssh can use on its own; a push that fails makes the refresh's line
a ✗ and its exit 1. The step's verification asks the daemon's container, with
`qcr github-token check`, whether that copy signs in and as whom; when it does
not, it names the refresh command, which pushes at once and says why a push
fails, and `vm_deploy` in mode `provision` still ships it. An entry installed
before the push existed does not ship it, so verification calls it stale until
this step runs again.

**`app` — a GitHub App.** The step records the answer; steps 40 and 65 do the
rest.

You can switch later by running the step again with the other answer: the step
stays available on both routes. Nothing is deleted either way: an App's secrets
and your token file stay where they are. Switching to an App leaves
`config.toml` on your account, so the daemon keeps a credential it can use,
until the App exists: `app_slug_reconcile` then moves `auth`, `app_slug` and
`bot_login` together and restarts the daemon.

### 35 — The interview, and `config.toml`

Asks the handful of things only you can answer, and computes the rest.

Asked: the repository to review (`owner/name`), where your local checkout of it
is, your GitHub App's slug, your IANA timezone, the repository's default branch,
and — all optional — your display name, your GitHub login, your Slack member id,
and the fallback login for escalation `@`-mentions. Two more are asked only when
they apply: the ssh alias on the server route, and the public webhook hostname
when your ingress does not assign one itself.

Derived, never asked: the bot login (`<app_slug>[bot]`), the clone directory,
the secrets directory, the end-of-day and Slack timezones (they cascade off
`[ops] timezone`, so you state your day once), the backfill identity, the defect
sink, the companion's repo dir, and the escalation-mention fallback. A cascade is
a default: a timezone you set in `[eod]` or `[slack.policy]`, or a `[backfill]`
key, is yours, and the step neither rewrites nor flags it.

Three properties worth knowing:

- **It patches, it does not rewrite.** Every comment, blank line and key order in
  your file survives; a commented-out assignment is uncommented in place, and a
  spent `← FILL (n)` marker becomes `filled by qcr`. A re-run whose
  answers all match produces a byte-identical file and does not touch the disk.
- **It validates before writing.** The candidate is loaded with the daemon's own
  strict loader first; if it would not load, nothing reaches `config.toml`.
- **It never writes `dry_run`, in either direction.** A fresh config carries the
  shipped `true`; an existing config keeps whatever it has. Every config-writing
  step in the wizard refuses an edit that names that key however it is spelled.
  Going live is its own explicit act, at step 78.

Secrets are never collected here. The step reports which of `app_id`, `app.pem`,
`webhook_secret` (and `tunnel_token`, when your deployment shape needs it) are
present, and points at the GitHub App step or `deploy/collect-secrets.sh` for
the rest.

### 36 — Escalation (optional, off by default)

One question, and **"no" is the right answer for most teams** — it is also the
shipped default, so declining changes nothing at all.

The thing to be clear about before answering, because the name misleads: this
is **not** "send the hard ones to a human". The reviewer decides every pull
request itself, on the merits, and posts a verdict — that never changes, and
there is no setting here that makes a review wait for a person. What escalation
adds is a **note beside that verdict**: an @-mention of one named person,
pointing them at _one thing_ — this file and these lines, this migration, this
decision — with the question spelled out. It is a `[check this]` item with a
name on it.

If you turn it on, you must say two things, and the step will not finish
without both:

- **to whom** — `targets`, the closed list of GitHub logins escalation may
  ever reach, and `why`, in your own words, which is rendered verbatim in the
  note. One rule is written per login, so naming two people means **both** are
  told when a trigger fires;
- **what** — at least one trigger: paths touched (globs), a PR label, a
  severity floor on what the round posted, or a named check failing. All four
  together is fine; none of them is refused, because a rule that cannot fire is
  not a configuration.

Two optional answers:

- `shape` — `comment` (the default) posts the note. `review_request` **also**
  puts the pull request in that person's review-requested queue. Be aware of
  what you are choosing: GitHub words that queue entry "review this pull
  request", which is exactly what is _not_ being asked, so the note is still
  posted alongside it and says so explicitly. `comment` is the shape that
  matches the intent.
- `session_judgement` — may the reviewer _also_ escalate on its own judgement?
  Off by default. With it on it is still bounded to the same `targets`: a
  session that names anyone else is dropped by the daemon, not argued with.

You can re-run this step any time to change your mind, and you can write extra
`[[escalation.rules]]` blocks by hand — a re-run rewrites only the
`onboarding:<login>` rules the interview owns and leaves your own alone. The
`[escalation]` block in `config.example.toml` documents the whole grammar in
place.

Two things worth knowing while it is switched on. An escalation is recorded
only when it actually reaches GitHub, so running in dry-run first costs you
nothing — the same escalation still goes out for real when you go live. And
the same person is never pointed at the same file twice on one pull request,
however many rounds it takes.

### 38 — Memory embeddings: local by default

Decides where the memory engine computes the vectors it stores and searches by.
The shipped default is **local**: a small English embedding model
(`bge-small-en-v1.5`, its file pinned in the image) is served on
loopback inside the memory container, so nothing but the model call ever leaves
the machine — memory text included — and no key is needed. Calling the step with no
arguments keeps whatever `config.toml` already declares — the local default on a
fresh install, but a hosted provider an installation already chose stays hosted.
Moving an installation back to local takes an explicit `provider: "local"`.

The alternative is OpenAI's hosted embeddings (`provider: "openai"`, optionally
`model` and `dimension`; the defaults are `text-embedding-3-small` / `1536`).
The step says plainly what that means — every memory entry's text, and every
search query, is sent to OpenAI — writes `config.toml [openviking]
embedding_provider/model/dimension`, parses the result before writing it, and
then **stays red until the credential exists as its own file**,
`<secrets dir>/openai_embeddings_api_key`. A model credential of pi's (a
`model-env/` key, the older `openai_api_key` file, a login) is explicitly
not it: the two credentials are independent, so either can be set without the
other. As with every secret, the value never goes through the session — the
step points you at `bash deploy/collect-secrets.sh`, which has the prompt.

The answer reaches the boot through the route's own writer, from `config.toml`
as the single truth: on the laptop route the bring-up step (70) mirrors it into
the project `.env` (`QCR_OPENVIKING_EMBEDDING_*`, which `docker-compose.yml`
passes into the memory container); on the server route the inventory step (68) writes
a hosted opt-in as host vars on your inventory line (the tracked `group_vars`
say local), and `scripts/deploy.sh` refuses to deploy if `config.toml` and that
effective value ever disagree — that drift would reset the vector store for the
wrong embedder on the next boot.

Changing the embedder changes the vector space. An installation that already
holds memory is migrated at the next boot, never wiped and never left
unsearchable: the old vectors are moved aside (kept), the daemon re-embeds
reviewer memory through the server once it is ready, and the companion's
namespace is yours to rebuild from your PC with `qcr memory reembed`. The
memory text is never touched. [docs/memory-embeddings.md](memory-embeddings.md)
has the whole shape, the journal, and the rehearsal recipe.

### 39 — Webhook ingress

**The default is `polling`, on every route**: called with no answer, the step
applies it and says so in one line — the reviewer checks GitHub every few
minutes (`[daemon] poll_interval_s`) for pull requests to review; webhooks are
optional and can be added later by re-running this step. On your own GitHub
account (step 33) polling is the only shape: a tunnel answer is refused with
the reason.

Webhooks need an HTTPS URL for GitHub to deliver to. Four shapes, with their
real trade-offs. The upgrade worth having follows your topology: the quick
tunnel on this computer, the named tunnel on a server.

**`quick` — Cloudflare quick tunnel. No account, nothing to sign up for.**

- No account, no credential, no DNS: it works within seconds of `docker compose
up`.
- The `*.trycloudflare.com` hostname **rotates** on every tunnel restart — and
  the daemon re-points the App's webhook URL itself, so this costs you nothing
  to operate.
- No SLA and no support: Cloudflare can drop a quick tunnel at any time. The
  reconcile poll still triggers every review, so an outage costs webhook
  latency, not correctness.
- Not for a permanent installation you advertise — for that, pick the named
  tunnel.

**`ngrok` — a stable hostname, at the price of an account.**

- Needs an ngrok account and an authtoken; with a reserved domain the hostname
  never changes.
- Free-tier caps: roughly 20,000 requests a month and 1 GB of transfer, one
  online agent, and rate limits around 120 requests a minute. A busy repo can
  exhaust that; the paid tier lifts it.
- Without a reserved domain the hostname still rotates, and the same self-heal
  covers it.
- The authtoken lives in a _file_ in your secrets dir, never on a command line:
  `<secrets>/ngrok_authtoken`.

**`named` — your own Cloudflare tunnel, on your own domain.**

- A permanent hostname on a domain you own, with Cloudflare's SLA behind it.
- Needs a Cloudflare account, a zone, and a tunnel connector token (the secrets
  wizard collects it as `tunnel_token`).
- No rotation, so no webhook self-heal is needed or enabled.
- The same token works on either topology: as the compose sidecar here, or as
  the cloudflared service the Ansible playbook installs on the server.

**`polling` — no tunnel, nothing exposed (the default).** `[ingress] shape =
"polling"`.

- Nothing to install, nothing reachable from the internet: the daemon only makes
  outbound calls.
- The reconcile poll becomes the _only_ trigger path, so a review starts up to
  one poll interval late (`[daemon] poll_interval_s`, 300s by default).
- What degrades, plainly: author replies do not route to the PR's session (the
  ping-pong path is webhook-driven), the `[feedback]` tuning loop never sees a
  comment, and the CI-completed retry of a withheld approval waits for the next
  sweep.
- It is not a dead end — re-run this step later and pick a tunnel; nothing else
  has to change.
- Switching a server that already ran the named tunnel to polling does not stop
  its `cloudflared` service — the deploy never stops one. The verify step warns
  when it is still active; stop it yourself with
  `sudo systemctl disable --now cloudflared` if it is yours.

The step writes the `[ingress]` block in `config.toml`, `[server] hostname` when
you gave one (adding the `[server]` table if your file has none), and
`COMPOSE_PROFILES` in the project's `.env`. For `ngrok`, an empty hostname means
no reserved domain and drops one you chose before. It never accepts a token as an
argument: for `ngrok` and `named` it checks the secrets file exists, and while it
does not, the step writes nothing and tells you the `umask 077` line (or
`deploy/collect-secrets.sh`) to create it. Under `[github] auth = "user"` in
`config.toml` it refuses every shape but polling, whatever the checklist recorded.

When the stack already runs on this computer, the step restarts the daemon,
stops the tunnel sidecar of the shape you left and starts the one you picked; it
is not done until both happened. On a server, a named tunnel is the
`cloudflared` host service, which only `provision` installs: when the server
runs without it, the step says to run `vm_inventory` and then `vm_deploy` with
mode `provision`.

Note that re-running this step replaces the whole `[ingress]` section body, so
hand-tuned `debounce_ms` / `sweep_interval_s` values go back to their defaults.

It runs before the App step on purpose: a hostname you give here (`named`, or
`ngrok` with a reserved domain) is written into the App's manifest when step 40
creates the App, so GitHub delivers to it from the first event. That happens
once. If the App already exists when you pick or change a fixed hostname, the
step says so, and you set the webhook URL on the App's settings page yourself
— only a rotating tunnel is re-pointed by the daemon.

### 40 — GitHub App: create, install, label

One click, no transcription. See
[docs/github-app-setup.md](github-app-setup.md) for what the App is and the
manual route.

The wizard serves a page on `127.0.0.1` that form-posts **this repository's
pinned App manifest** — `deploy/github-app-manifest.json`, the same artifact the
tests hold to the webhook handler's event set and the gate's write grants. It is
consumed, never copied, and exactly three fields are overridden: the App name
(yours if you give one, otherwise suffixed for global uniqueness — and editable
on GitHub's own page either way), the redirect URL, and the webhook URL. The
permissions and events are whatever the pinned artifact says. The page does not auto-submit: you see what is about to be
created, and the click is yours.

On a hosted box whose browser is not on the same machine (a reverse proxy
forwards a public https origin to the box's `127.0.0.1:8788`), set
`QCR_ONBOARD_PUBLIC_ORIGIN=https://<public host>` before the wizard runs, and
`QCR_ONBOARD_SETUP_URL` when the page you open is not the origin itself. The
manifest's redirect URL becomes `<origin>/manifest-callback`, the listener
admits the proxy's Host header beside loopback, and it binds port 8788
strictly: a busy port is a clear refusal, never a silent move to a port the
proxy does not forward. The proxy forwards anyone who reaches it, so the page
answers only the link the wizard prints, which carries a key for this run
(`page_key`); anyone else gets a refusal, never the page or its state token.

GitHub redirects back to the wizard with a one-time code, which it exchanges for
the App id, private key and webhook secret — **the only moment GitHub ever
reveals that webhook secret** — and writes all three into your secrets dir as
`app_id`, `app.pem` and `webhook_secret`, `0600` in a `0700` directory, the same
three file names `deploy/collect-secrets.sh` writes. No credential passes
through your clipboard, and none is ever echoed back into the session.

Then you click Install on your repo. The wizard verifies it through the App's
own installation listing, checks that the repository is among the selected ones,
and creates the three labels:

| role        | name                    | colour |
| ----------- | ----------------------- | ------ |
| trigger     | `AI review requested`   | blue   |
| in progress | `AI review in progress` | yellow |
| reviewed    | `Automatic Review`      | green  |

Those are the shipped defaults. The names come from **your** `config.toml`
(`[github] trigger_label` and its two siblings, recorded by the interview at
step 35), so if you renamed any of them the wizard creates the labels your
installation actually triggers on. A label that already exists is left exactly
as it is — colour and description included. The security-review label
(`[security] label`, `qcr:security` by default) is not among them: create it
yourself if you want label requests for a security review
([profiles.md](profiles.md#asking-for-a-security-review)).

Two things that trip people up:

- **Manifest codes are single-use and expire an hour after GitHub issues them.**
  A rejected exchange is not a lost App: run the step again and it serves a
  fresh page with a fresh code. Nothing was written.
- **Organization Apps need an owner's approval for `members: read`** — and that
  approval is _deferrable_. It only powers the optional review-team trigger. The
  label trigger, which is the default way to ask for a review, works fully
  without it, so onboarding never waits for an org owner.

Re-running the step never creates a second App: with valid credentials already
in place it verifies the existing one instead. The only repository write it ever
makes is creating those label _definitions_ — it never applies a label to a PR,
never posts a review, never pushes a branch.

### 60 and 72 — Memory, in two phases

Memory is what lets the reviewer remember what it learned about your repo across
pull requests. Three keys make it work, and **where each one lives is a security
boundary**:

| key       | the secrets dir (the daemon's, read-only in its container) | the operator key file (yours)                       |
| --------- | ---------------------------------------------------------- | --------------------------------------------------- |
| root      | `openviking_root_key`                                      | never                                               |
| reviewer  | `openviking_reviewer_key`                                  | `OPENVIKING_REVIEWER_KEY`                           |
| companion | **never**                                                  | `OPENVIKING_API_KEY` and `OPENVIKING_COMPANION_KEY` |

The reviewer key is what the daemon and every review session hold, and the
server confines it to the reviewer's namespace. The companion key is yours; it
must never reach the daemon host, because the container mounts the whole secrets
directory read-only and a review session could read it there.

**The step is two-phase, and the first phase ending red is expected.** The root
key can be minted offline and must exist _before_ the daemon boots, because the
entrypoint renders it into the server's configuration — without it the memory
engine degrades to a mode with no per-user confinement at all. The two user keys
can only be issued _by a running server_. So step 60 places the root key, says
so plainly, and step 72 — after bring-up — mints the user keys, places them, and
proves the confinement with the four-cell matrix. An inconclusive matrix row
fails: a probe that cannot tell reach from refusal is never a pass.

The memory engine is never published on a host port, on either route: this
machine reaches it through the memory forward (`scripts/companion-memory-forward.mjs`,
`--local` on the laptop route, where it bridges into the compose `memory`
service, the container the engine runs in). On the laptop route the wizard opens
that forward itself for each memory step call and closes it when the call ends
(a forward that is already running, from `qcr tui` or the systemd unit, is used
and left alone), so step 72 needs nothing from you once the stack is up. On the
server route the step says which command starts one. There the daemon reads the copy of the reviewer
key a deploy shipped, and only `provision` copies the secrets dir (a `release`
never does): step 72 compares the server's copy with yours by hash — never the
key itself — and stays red, naming the provision, until they match.

Nothing is ever re-issued. A key that already exists is read back and
redistributed; a rotation would orphan every copy already handed out, so a file
holding a _different_ value is reported as a conflict and left alone.

**Declining memory is a supported answer, and the step tells the daemon.** The
reviewer then runs memory-less: rounds still run and are never blocked or
delayed by memory, the TUI's memory tab shows the store as unavailable, and the
end-of-day curator and the `[feedback]` sink have nowhere to write. Declining
mints and places nothing; its one write is `[openviking] enabled = false` in
config.toml — the daemon's word for "off" — so memory health reports "not
monitored" and raises nothing (on the server route it ships with the next
release). Configuring memory later switches it back on, and on this computer
also points the daemon at the compose memory service (`endpoint = "remote"`,
`host = "memory"`). Either switch restarts the daemon; until that restart is
confirmed, `state/onboarding/memory.restart-owed` says it is owed, so a run cut
off mid-restart still verifies red and the next run restarts it. The difference
matters: with memory left ON and no reviewer key, a missing key is what it is —
a credential failure — and memory health treats it as one: every
round prompt carries a short `MEMORY UNAVAILABLE THIS ROUND` note (the session
reviews normally and never mentions it in the posted review), the TUI board
shows `MEMORY AUTH FAILED`, the overseer is woken (`memory_auth_failed`, again
every 6 h) and, after 2 h, the TUI files one tracker ticket. On an install that
DOES want memory, the same wake fires once, harmlessly, on a first bring-up
before step 72 has placed the keys, and boot provisioning's first run (which
creates the users) raises one `memory_provision_failed` — both expected on a
fresh install.

One placement detail you may see: the key file's home is
`~/.config/qcr-operator/<install>/openviking-keys.env` — outside the secrets dir
and the config home, both of which the container mounts. A key file at the
legacy location (`~/.config/quickreview-bot/openviking-keys.env`) is never read;
`qcr install migrate` moves it. A layout that would put the
key file inside a mounted dir anyway is refused, and the wizard tells you the
`export QCR_OPENVIKING_KEYS=…` line — the TUI, the companion and
`scripts/companion-memory-forward.mjs` all read that variable, and you have to
set it yourself for them to find the relocated file.

### 65 — Reconcile the App's real slug

Your App's slug is only settled once the App exists: GitHub makes the name
globally unique, and you can rename it on GitHub's own page afterwards. The
config was filled before that. This step asks the App itself (`GET /app` with an
App JWT) and corrects `[github] app_slug` and `bot_login` to match. On a
switch from your own account it also sets `[github] auth = "app"`.

It matters more than it looks. `bot_login` is how the reviewer recognises its
own reviews and comments — and a wrong one fails _silently_: the posting guard
reads the bot's own review as a human approval, the ping-pong path mistakes its
own comments for the author's, and nothing else in the system checks it.

If it changed anything, the daemon is restarted, because the config is read once
at boot.

### 68 — The deploy inventory (server route)

Writes `deploy/ansible/inventory.ini` — the file `scripts/deploy.sh` reads —
from answers you have already given: the ssh alias, the login user your ssh
config resolves, and whether the playbook should install the cloudflared service
(yes for the named tunnel, no for every other ingress shape, in which case you
front the daemon's port yourself). It also points the operator TUI at that
machine and the containers the deploy creates there (`[tui] target = "ssh"`,
`[tui] ssh_host`, `[tui] container`, `[tui] memory_container`), and the daemon
at the memory sidecar the deploy runs (`[openviking] endpoint = "remote"` with
`host = "quickreview-memory"`, which `scripts/deploy.sh` requires of every
release, with memory on or off).

The deploy targets the inventory's first host, and a release goes to
`$QC_VM_HOST` instead when it is set. The wizard checks the recorded alias over
ssh, so it refuses to deploy while either one names another host.

`cloudflared_enabled` is written as a host var in the inventory rather than as
an override, because inventory host vars outrank the tracked `group_vars`, and a
tracked-file edit would be a dirty tree, which the deploy refuses on.

### 70 — Bring the compose stack up (laptop route)

Pulls the two released images and starts them. It writes `QCR_VERSION` (the
release both images are pinned to), `QCR_UID`, `COMPOSE_PROFILES`, the config
home, the secrets dir and the memory embedder's knobs into the project's
`.env`, and `[openviking] endpoint = "remote"` with `host = "memory"` into
`config.toml` (the daemon probes the memory service this stack runs; memory is
a container of its own, not a process inside the daemon's). It also writes
`QCR_CLONE_DIR`, the base clone's directory name, and refuses one the daemon
already has under its app root (`wt`, `login`, `dist`, …), as `scripts/deploy.sh`
does on the server route; `[github] clone_dir` sets a free one. Then it runs
`docker compose --project-directory <root> [--profile <p>] pull --ignore-buildable`
and `... up -d`, streaming every line. Nothing is built except the tunnel you
chose, from a small wrapper over the vendor's image.

**The first pull is the slow one.** It downloads the daemon image and the
memory image, and the memory image carries its embedding model, so it is the
larger of the two; how long that takes depends on your connection. That is
expected, not a hang — the output is streamed line by line and the wizard
prints an elapsed marker every 25 lines. Later starts reuse the layers already
here and take seconds. The wizard says so before the pull starts, not after.

A failed pull quotes Docker's own last lines. The usual causes are a `QCR_VERSION` no release carries, no disk space (`docker
system df`, then `docker system prune`), and a network failure mid-download —
all safe to retry, and a retry resumes from the layers already here.

**Where the wizard runs inside the image, it cannot run Docker** (there is no
docker CLI or socket in the image, by design), so this step starts nothing. It
prints the exact commands for your host, in order — make the project
directory, extract the compose file and the tunnel build context from the image
(`docker run --rm --entrypoint tar ghcr.io/quickchatai/quickreview:<version> -C
/opt/qcr -cf - docker-compose.yml docker/tunnel | tar -xf -`), write the
`.env`, `docker compose pull`, `docker compose up -d` — and stays red until you
have run them and run the step again to see the stack up. The paths in that
`.env` are the install's default config home; edit those lines if yours is
elsewhere. No secret is in any of it.

Bring-up's own success bar is "the compose command succeeded and the daemon
and memory containers are running". Whether the system _works_ is step 74's
question.

### 71 — Deploy to the server (server route)

Runs `scripts/deploy.sh` — the same script, with the same preflights, that the
maintainers run. The plan is always printed first (a `--dry-run` of the same
mode), then the real run. The first deploy is a `provision` (the host:
packages, Docker, your secrets and the updater) followed by `release <version>`;
later ones are `release <version>` alone, and you pass `provision` by name after
changing the inventory's host settings or the secrets. A release needs the
deploy manifest CI emitted for that version.

Before the plan, the step makes step 68's memory correction again: `config.toml`
names the server's memory sidecar (`[openviking] endpoint = "remote"`, `host` =
the sidecar's container name, `quickreview-memory` unless the inventory sets
`memory_container_name`). The script refuses a release without it, and an
inventory written by hand never ran step 68. Like every config edit in the
wizard, it never touches `dry_run`.

The wizard passes no skip flag and no environment override — there is nowhere in
the argv builder to put one — so the guided path gets byte-identically the
manual path's refusals: a dirty working tree, any version-pin mismatch, a
missing inventory or `ansible-playbook`, the playbook's own on-box checks, and
the advisory warning when review rounds are still running. If the script
refuses, that refusal is quoted to you exactly; the wizard neither bypasses nor
softens it. The two commonest on a first install are an uncommitted change and a
version-pin mismatch.

Nothing is built on the server: the release is the image CI built once from the
tag, and the server pulls it by digest. The first pull downloads the daemon and
memory images (the memory image carries its embedding model), which is the slow
part on a small connection.

After the deploy the wizard does not take the script's word for it — it asks
Docker on that machine what is running.

The script's post-deploy checks include a search with the reviewer's memory
key. A first deploy has no such key on the server yet: only the running memory
server can mint it (step 72), and the next `provision` ships it. Until then the
script says the search was not checked, and the deploy passes.

### 74 — Verify the running system, in layers

Three layers, each meaningful only if the one before it holds. A red layer stops
here and says what to do: nothing later would mean anything until it is fixed.

1. **Containers** — the daemon, its memory sidecar (unless you declined memory)
   and the ingress sidecar, when your shape has one, are running.
2. **Health** — the daemon answers `GET /health` with `{"ok":true}`. On the
   server route this is a `curl` run on the box, because the daemon's port is
   loopback-only there.
3. **Ping delivery** — GitHub's own delivery log shows a ping your daemon
   accepted. This proves the whole path from GitHub through your ingress into
   the daemon, end to end. Under the polling shape this layer is skipped and
   reported as not checked: nothing is exposed, so no ping can arrive, and the
   reconcile poll is the only trigger path. On your own GitHub account it is
   skipped too, with that reason: there is no App, so no App webhook to read.

Beside the health layer, one more check, `tui-route`: the operator TUI's own
read. It resolves `[tui]` exactly as `qcr tui` does (`src/tui/route.ts`) and
reads `status.json` through the same runner — local docker into the daemon
container on this machine, ssh on the server route — so a red check here is the
board that would otherwise open on "unreachable". It does not stop the ping
layer.

If the last ping failed, the wizard redelivers it once and watches for about
thirty seconds. If it still fails, the three things to check are: the webhook
URL must be this daemon's public address (on a rotating tunnel the daemon
re-points it itself, so give it a few seconds after bring-up); a 401 or 403
means the webhook secret on GitHub is not the one in your secrets dir; and a
timeout means the tunnel is not reaching the daemon.

This step is safe to run as often as you like. The only write it can make is
that App-scoped webhook redelivery — never a review, a label or a comment.

### 76 — The proof round (after setup)

The first review normally happens in the home, after setup: `alt+r` on a
selected pull request. The step stays because going live reads its record.

Call it with no answer and it lists the five most recently updated open pull
requests in the repository, yours marked (on your own account your PRs are the
main target). Name one — `pr` (its number) or `url` (its link) — and **the review
starts immediately**: no label to add. The wizard writes one `review-now`
command into the daemon's root-sealed operator channel (`commands/operator/`,
the channel `qcr drain` uses; `qcr review-now <pr>` is the same command from the
host), which queues the PR exactly as a fresh trigger label would, with no
GitHub write. The label stays the way later reviews are asked for — the
reviewer never reviews anything on its own initiative. The wizard does not
create a demo PR for you, deliberately. On a LIVE installation
(`dry_run = false`) it asks first, because that review posts.

Then it follows the round through the daemon's own state store, checking every
thirty seconds for up to thirty minutes, and when a verdict lands it **shows you
the review**, read out of `state/dryrun/` — so you judge the output while it is
still structurally impossible for it to have posted anywhere. It shows the
verdict (on the merits, and the event it would have been posted as), how many
findings, the top five, and where the full text is (the dry-run file, with the
command that prints it) — then the review body and each inline comment with
its file and line, alongside a count of every other would-be GitHub call the
gate recorded instead of executing.

If nothing happens it stops waiting and tells you what to check, in order: that
the label is exactly the configured one (a near-miss looks like nothing
happening); that the PR is in the configured repo, open, and not authored by the
App itself; that polling-only ingress means allowing one poll interval; then the
verification step and the daemon's event log. If a round _failed_, the commonest
first-install cause is the review session having no working model credential —
attach to the session and a login prompt there is your answer.

### 78 — Go live, or stay in dry-run (after setup)

The last decision, and it is yours alone, made after setup: re-run the wizard
and ask for it. It is offered only after a completed
proof round, and the wizard re-checks that round against the daemon's own state
store first: this is the one decision it will not make on the strength of a
checklist file. The round must still be there, finished, with the verdict you
were shown; when the daemon answers and it is not, the recorded proof is set
aside, so the next attempt runs a new proof round.

What it reads out:

> Right now `dry_run = true` in your config.toml. Everything runs — a labelled
> PR starts a round, the lenses read the diff, the session writes a review — but
> the single gate every GitHub write passes through records what it _would_ have
> done into `state/dryrun/` instead of doing it. Nothing this system has ever
> done has reached your repository.
>
> Going live sets that flag to false. From then on the reviewer posts for real:
> reviews and inline comments on labelled pull requests, its own status labels,
> and replies to the author. It still never dismisses anyone's review and
> never touches your default branch. It nominates a human reviewer only if you
> turned escalation on at step 36 — and then only the people you named, beside
> a verdict it has already decided.
>
> Declining is a completely normal answer, and not a lesser one.

**Declining is a finished installation, not a failure.** Labelled PRs get
reviewed, the reviewer learns, the TUI and the companion work, and every review
lands in `state/dryrun/` for you to read. You can flip whenever you like. A
decline is recorded only when both `config.toml` and the running daemon (its
`status.json`, the value it read at boot) say dry-run.

Accepting takes the explicit phrase `GO LIVE` — not "yes", because a flip is
worth a sentence. In a pi that loads the wizard's tool belt, the go-live tool
asks you for that phrase itself, in a dialog; what the model passes does not
count. The wizard then writes the flag, loads the result with the
strict loader to prove it reads back false, restarts the daemon (on the server
route that restart is `scripts/deploy.sh release <version>`, with all of its preflights
intact — so a flip can fail for a reason that looks unrelated, like a dirty
tree), and re-reads the flag from disk to confirm. Until that restart is
confirmed, `state/onboarding/golive.restart-owed` says it is owed, so a run cut
off mid-restart still verifies red.

This is the owner-only surface described in [docs/ownership.md](ownership.md):
the wizard offers, the owner decides, and no other step in the wizard can move
that flag as a side effect.

## Finishing, and the handoff

When every step is done, the finish tool re-runs the **entire** verification
checklist. Anything red comes back as the answer and the session does not exit —
onboarding is never presented as finished while something is broken. Every
required step green (an after-setup step never holds it up, and the result
names any still open) and it marks the checklist complete, writes
`state/companion/first-run.json` and closes itself; open the board with
`qcr tui`.

### The companion's first-run interview

That marker is what tells the companion this is a brand-new installation. On the
first TUI start it introduces itself and runs a calibration interview instead of
the ordinary daily greeting. Everything about it is optional and nothing in the
review system waits on it — reviews run exactly the same whether the interview
happens now, later, or never.

Four areas, conversationally, one at a time:

- **A repo tour it does not assume.** It explores your reviewed repo read-only
  first, forms its own inferences about the stack, the layout, the test culture
  and the CI shape, then presents them to you for correction. Your corrections
  are the truth; it never writes an unconfirmed inference into memory.
- **Review taste.** Where your blocker-versus-nit line is, how much style
  commentary you want, how strict to be about tests and docs, and what kinds of
  findings have annoyed you in past review.
- **Team and workflow norms.** Who merges, branch conventions, and who should be
  `@`-mentioned when a PR touches agent-directive files.
- **A read-back** of what it learned and what it is about to store.

Confirmed answers go into reviewer memory tagged `#calibration`, so the very
first review round benefits. The few standing instructions you confirm — the
blocker/nit line, the escalation mention — are pinned (moved into the pinned
area), the one part of memory with guaranteed reach into every round prompt.

Answers that map onto a `config.toml` knob become **proposals**, never silent
edits: a pitch plus a patch, waiting in the TUI's `[7] feedback` tab (its
PROPOSED pane) for your accept or reject. A proposal touching `dry_run` is structurally
refused.

You can redo or continue the interview any time by asking the companion in
conversation; it is not re-delivered as a mechanism, and it never nags.

## If it is interrupted

Run the wizard again. Completed steps are re-verified, not repeated,
and the session continues at the first unfinished one. Nothing you answered is
asked twice: answers live in the checklist as recorded choices, and steps read
each other's rather than re-asking.

If the wizard exits without the checklist verifying complete, it says so and
tells you to run it again. That is the normal shape of a multi-session setup —
the GitHub App install click, an org owner's approval, or an overnight image
build are all fine places to stop.

## Re-running it on a working installation

It doubles as a diagnostic. Every claimed-done step is re-verified against
reality — containers, health endpoint, GitHub's delivery log, the memory
confinement matrix, the config's own invariants — and anything that no longer
holds is demoted with the reason. `verify` never writes to the installation or
the reviewed repo: a re-run on a healthy installation changes nothing. Its one
outward act is the stack check's: when GitHub's delivery log shows the newest
webhook ping failed (or deliveries since it did), it asks GitHub to redeliver
that ping — on the App's own hook, never a review, label, branch or comment.
Running a step tool again is different: a step
that succeeds has acted on the installation, so it withdraws the completion
claim until `finish_and_exit` runs green again.

## Windows

There is no Windows-native path. Run everything inside **WSL2**: Docker
(Docker Desktop's WSL2 backend, or Docker Engine inside the distro), the `qcr`
wrapper, and the wizard itself. The preflight step depends on a POSIX user
id to match the containers' user to the files you own, and says so if it
cannot find one.

## Slack, later

The Slack concierge is deliberately not part of onboarding. Skipping it now
costs nothing, and setting it up later is its own guided tool:

```sh
npm run slack:setup            # deploy/collect-slack-secrets.mjs, from a clone: the image does not carry it yet
```

It creates the app, collects the two tokens into your secrets dir, picks the one
channel, builds the identity map and patches `config.toml`. It never deploys,
never starts anything, and never touches `dry_run`.

## Working on QuickReview itself

A clone is for developing QuickReview, not for running it, and none of the
above needs one. The developer route (build, test, and the home run from a
checkout with `scripts/qcr home`) is in
[CONTRIBUTING.md](../CONTRIBUTING.md#running-from-a-clone).

## What the wizard will not do

- Create the VM on the server route. You bring an ssh-reachable box; the
  playbook handles everything on it.
- Open a demo pull request in your repository for the proof round.
- Flip `dry_run` without your explicit confirmation phrase, or in the other
  direction at all.
- Improvise a shell command. Every act is a named tool, and the guide reads its
  result back to you rather than claiming an outcome.
