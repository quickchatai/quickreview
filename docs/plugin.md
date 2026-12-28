# QuickReview in your coding-agent CLI

QuickReview is an open-source AI code reviewer. `qcr plugin` adds four
commands to the coding agents on this machine, the **hosts**: Claude Code,
Codex, Copilot CLI, Cursor, opencode, Gemini CLI and Antigravity.

- **review** reviews a branch, your uncommitted changes or a pull request.
- **scan** reviews a whole repository, or one folder of it.
- **setup** checks that a review can run here and names the fix for what
  cannot, and it can write the repository's review profile.
- **selfimprove** scans, fixes what it found, has each fix reviewed and scans
  again, for the number of rounds you name.

Each command runs `qcr` on this machine, and `qcr` needs Node 22.19 or later.
There is no Docker, no image and no GitHub package token.

This page is ahead of npm: what the [changelog](../CHANGELOG.md) lists under
Unreleased comes with the next release, `--engine` and the selfimprove command
among it.

What runs the model is yours to choose:

- **pi, the default.** A review runs in pi, a coding agent that is installed
  with `qcr`, and signs in to a model provider of its own. It does not use the
  host's login. Run `qcr login` once
  (`npx @quickchatai/quickreview login` without a global install), or keep a
  provider's API key in the environment ([llm-setup.md](llm-setup.md)).
- **The host itself, with `--engine`.** Claude Code can run the reviews on the
  login you already have there, with no second sign-in:
  [Reviews on Claude Code itself](#reviews-on-claude-code-itself). The other
  hosts cannot yet ([add-a-cli.md](add-a-cli.md)).

pi has its own plugin, `pi install npm:@quickchatai/pi-quickreview`
([packages/pi-plugin/README.md](../packages/pi-plugin/README.md)).

## Install

With nothing installed yet, `npx` runs the installer straight from npm:

```sh
npx @quickchatai/quickreview plugin install --to claude
```

With `qcr` installed (`npm i -g @quickchatai/quickreview`), it is the same verb:

```sh
qcr plugin install --to <host>      # one host
qcr plugin install --to all         # every host found on this machine
qcr plugin install --to claude --project   # you, in this repository only (Claude Code)
qcr plugin install --to claude --engine claude   # reviews run on Claude Code itself
```

| Host        | Install                               | Then type                                                    | To pick it up                                                           |
| ----------- | ------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Claude Code | `qcr plugin install --to claude`      | `/qcr:review`, `/qcr:scan`, `/qcr:setup`, `/qcr:selfimprove` | restart Claude Code, or run `/reload-plugins` in a session already open |
| Codex       | `qcr plugin install --to codex`       | `$qcr:review`, `$qcr:scan`, `$qcr:setup`, `$qcr:selfimprove` | start a new Codex session                                               |
| Copilot CLI | `qcr plugin install --to copilot`     | `/qcr-review`, `/qcr-scan`, `/qcr-setup`, `/qcr-selfimprove` | start a new Copilot CLI session                                         |
| Cursor      | `qcr plugin install --to cursor`      | `/qcr-review`, `/qcr-scan`, `/qcr-setup`, `/qcr-selfimprove` | reload the Cursor window, or start a new `cursor-agent` session         |
| opencode    | `qcr plugin install --to opencode`    | `/qcr-review`, `/qcr-scan`, `/qcr-setup`, `/qcr-selfimprove` | restart opencode                                                        |
| Gemini CLI  | `qcr plugin install --to gemini`      | `/qcr:review`, `/qcr:scan`, `/qcr:setup`, `/qcr:selfimprove` | restart Gemini CLI                                                      |
| Antigravity | `qcr plugin install --to antigravity` | `/qcr:review`, `/qcr:scan`, `/qcr:setup`, `/qcr:selfimprove` | start a new Antigravity session                                         |

The installer prints the same two lines for each host it installed into: what
to type, and how to pick it up. A plugin is installed at user scope. Only
Claude Code has a narrower scope the installer writes, so `--project` installs
there and skips every other host with the reason. It is Claude Code's local
scope, `.claude/settings.local.json`, which git ignores: the plugin loads from
the render in your own data home, so a setting checked in for the team would
load in no other clone. Each teammate runs the same install in their clone.

`--to all` finds a host by its executable on `PATH`, and Cursor also by
`~/.cursor`. With no host found it exits 0 and says so. Every run prints one
row per host, installed, updated, removed, skipped or failed (with the host's
own message), and `--json` prints the same rows. The exit code is 0 when no
host failed, 1 when one did, and 2 for a usage error.

## Update and uninstall

```sh
qcr plugin update                    # every host QuickReview is installed in, to this release
qcr plugin uninstall --from <host>   # one host
qcr plugin uninstall --from all      # every host
```

`qcr update` updates `qcr` itself; `qcr plugin update` then brings every host
plugin up to that release. Install, update and uninstall each end by
deleting the rendered releases no host uses any more. Moving Codex, Copilot
CLI, Gemini CLI or Antigravity to a new release removes the old install
first; if the new one then fails, the old release is put back, and when it
cannot be, the failed row says so and `qcr plugin install --to <host>`
installs it again.

## Reviews on Claude Code itself

With `--engine claude`, a review or a scan runs in the Claude Code you already
have, on the login you already have there. You need Node 22.19 or later, git,
and `claude` 2.1.295 or later, signed in. You need no pi login, no API key and
no Docker.

```sh
npx @quickchatai/quickreview plugin install --to claude --engine claude
```

Then restart Claude Code or run `/reload-plugins`, and type `/qcr:setup`: it
checks the command, the login, the model, git and GitHub, makes no paid call,
and names the fix for what is missing.

`qcr plugin update` keeps the choice, `--engine pi` at the next install goes
back to pi, and an uninstall forgets it. An install without `--engine` keeps
the choice that is there; the first one runs on pi. The choice holds for every
install in that Claude Code profile: made with `--project`, it moves your
reviews in the other repositories too. If the install then fails, the choice is
kept, and the failed row says which login your reviews run on. In a terminal you name the
engine on the command itself:

```sh
qcr setup check --engine claude
qcr review --engine claude --preview
qcr scan preview --engine claude
```

### What runs

The lenses, their prompts, the validator, the profiles and the checks before a
post are the same as on pi. The model's sessions are what differs: each one is
a `claude -p` process, started for this review alone.

- **Its own tools are off.** The reviewer reads the code through QuickReview's
  tools, behind the same file fence and the same shell guard as on pi. It
  reads code and never runs it. What that does and does not promise is in
  [exec-boundary.md](exec-boundary.md#a-review-on-a-hosts-own-command).
- **Your setup stays out of it.** Your settings, hooks, plugins, skills,
  memory and MCP servers are not loaded, nor the reviewed repository's
  CLAUDE.md as Claude Code would load it. Settings your company manages do
  apply. If they add a tool, the review ends and names it.
- **The model** is the one Claude Code uses by default for your account, and
  the preview names it. `--model opus`, or a full model id, picks another for
  one run. Models pinned in QuickReview's own config are pi's names; they are
  left out here, and the preview says how many.
- **It runs in the background.** A review goes on when you close Claude Code.
  Ask how it is going, and Claude looks it up. When it ends, Claude reports
  the findings.

### Your login

QuickReview starts your installed `claude` and never opens, reads or copies its
login. It asks `claude auth status` whether you are signed in and on what kind
of plan, and keeps nothing else of the answer.

- A key in `ANTHROPIC_API_KEY` is what Claude Code uses when it is set, also
  when you are signed in with a plan. The preview then says `on your API key`,
  and the review is billed to that key.
- Claude Code does not hand `CLAUDE_CODE_OAUTH_TOKEN` to the commands it runs.
  If that is your only sign-in, `/qcr:setup` says so: run `qcr` in a terminal
  that has the variable, or sign in with `/login`.
- With Claude Code's Bash sandbox on, `qcr` has to run outside it, since the
  sandbox hides the login and the network. Claude asks you once.
- **The reviewer's shell runs as you.** Its file tools and the shell guard keep
  it from Claude Code's login, but a search over your whole home folder can
  still print it. Be careful with code from people you do not trust: what is
  [not claimed](exec-boundary.md#a-review-on-a-hosts-own-command) says why, and
  what to do.
- **Your use stays under Anthropic's terms.** Plan limits assume ordinary,
  individual use, and a developer may not send requests through a plan on
  behalf of its user. That you start your own, unmodified `claude` on your own
  machine is something else, as we read
  [the page](https://code.claude.com/docs/en/legal-and-compliance). That is our
  reading and not a ruling, Anthropic may enforce its terms without notice, and
  the account is yours.

### What it may cost

| You are signed in with | A review stops at a price | Why |
| --- | --- | --- |
| Claude Pro, Max or Ultra | no | the plan is flat, and Claude Code's dollar figures are list prices, not your bill. The work counts against the plan's usage limits |
| a Team or Enterprise plan | yes, at the usual stops | some of these plans are billed by use, and Claude Code does not say which |
| an API key, a gateway or a cloud provider | yes, at the usual stops | every review is billed |

A gateway is any of `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`,
`ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_PROFILE` and
`ANTHROPIC_FEDERATION_RULE_ID` being set, also beside a flat plan. The preview
says which row is yours. To change it for one run, `--spend-limit none` takes
the stop away and `--spend-limit on` puts the usual ones back; for a review,
`--limit 10` names your own. `[engine] spend_limit` in `config.toml` is for
every run ([llm-setup.md](llm-setup.md#price)).

- **There is no estimate.** What a review costs on Claude Code was never
  measured, so the preview shows none, and the first review asks for your
  word. A review started with the key of a preview runs only if the branch, the
  plan, the model and the limit are still what that preview showed. A repository's own rates still give one, and a scan has one from its
  second run on.
- **A stop is held in parts.** Claude Code tells what a session cost only when
  its turn ends. So each session is given a part of the limit before it
  starts, and the parts never add up to more than the limit. Each running
  session can pass its own part by one reply. A lens that finds the limit
  handed out waits until another gives back what it did not use, and a run can
  end before all of the limit is spent.
- **A scan prices each part it reads** at no less than what a finished one cost
  on average, since a short file takes a whole session too. Its stop is the
  estimate, or twice the price of its dearest part where that is more, and the
  preview shows both. A part that used up what it was given gets more at the
  next start. In stage 2, a row that used up a whole `--budget` is left out
  until you name a larger one, or none.
- **A review's time limits hold on every login:** 60 minutes for the whole, and
  15 minutes for each attempt of a lens.
- **A scan has a time limit for each part it reads and none for the whole.** On
  a plan with no dollar limit it ends when it has read everything, when you
  stop it, or at the plan's usage limit, and a large repository can use up much
  of that. `--path` with one folder, or `--spend-limit on`, keeps it small.
- **When your plan's usage limit is reached,** the run ends and says when the
  limit resets. A scan goes on from there with a new start. A review is
  started again.
- **When your plan begins to bill** for more use, a run without a limit ends,
  says so, and names the flags that go on. A run with a limit, or with a `none`
  you set yourself, goes on, and says once that paid usage credits are being
  spent: a review among its warnings, a scan among its problems. The preview
  says beforehand which of the two a run does, and a yes to one that ends does
  not start one that goes on. Where a scan
  ended for this, a selfimprove loop stops too, and goes on only when you say
  so. This is best effort: it rests on a field Claude Code sends and does not
  document.

### What is left on your disk

Claude Code keeps a transcript of every session that may be continued.
QuickReview deletes those of its own reviews when the review ends, with
`claude purge` on the private folder each session ran in, and a scan keeps
none. After a crash or a kill, the next review, scan or `qcr setup check` on
this engine does it, and so does `qcr review status`. They look in the Claude
Code profile (`CLAUDE_CONFIG_DIR`) the run had, also when your shell names
another one by then, and the command they print names it. If a deletion fails, they
try again, and the command for doing it at once is printed. Closing the
terminal a review runs in stops it and clears up, as Ctrl+C does.

QuickReview's own record of each session stays, as on pi, and `qcr open` shows
it ([openable-sessions.md](openable-sessions.md)).

### What is different from pi

- What a stopped review cost is unknown: Claude Code is stopped before it can
  say. It is shown as unknown, never as zero.
- There is no status line that moves by itself. Ask, or run
  `qcr review status`.
- The lenses do not share a warmed-up prompt cache, which costs tokens and not
  findings.
- It does not run in the release image, in the GitHub Action, on Windows, in
  the Docker sandbox of a scan, or with `--debug-pi`. Each is refused with the
  reason. A config that asks for that sandbox does not apply here: the scan
  runs on this machine, as you, and the preview says so. It is also refused
  where `QCR_TOOL_UID` asks that the model's commands run as another user, since
  here they run as you; `QCR_ALLOW_SHARED_TOOL_UID=1` accepts that.
- There is no saved `posting` rule and no default `preset`, as pi's settings
  have them. Say it each time, or write it in your own CLAUDE.md, for example
  "review with the quick preset, and never offer to post".
- **How well it reviews here has not been measured.** Every
  figure for QuickReview in [BENCHMARKS.md](../BENCHMARKS.md) is of reviews in
  pi. What was tried by hand, on Linux with a subscription, is small: a change
  of 13 lines with three planted bugs, all found, with `--preset quick` on a
  small model, and a scan of the same sample.
- Not tried yet: a full review of a real pull request, macOS, a sign-in with an
  API key or through a cloud provider, a Team or Enterprise plan, and a plan
  that really runs out.

## Moving from the Docker-based Claude Code plugin

Releases up to 1.3.2 shipped a Claude Code plugin from this repository's own
marketplace, which installed the image's `qcr` wrapper through Docker. It is
gone. If you installed it, remove it, then install the new one:

```sh
claude plugin uninstall qcr@quickreview
claude plugin marketplace remove quickreview
npx @quickchatai/quickreview plugin install --to claude
```

The old plugin is `qcr@quickreview` and the new one `qcr@quickreview-local`.
Both are named `qcr` and both answer `/qcr:review`, so name the old one in
full: a bare `claude plugin uninstall qcr` may pick either. While the old one
is still installed, `qcr plugin install` and `qcr plugin update` say so and
print these commands; they never remove it themselves. The release image's own
`qcr` wrapper, which runs the bot and the home in Docker, is unchanged
([host-wrapper.md](host-wrapper.md)).

## How a host plugin is made

`plugins/qcr/templates/` is the one skill source for QuickReview's commands,
in the pi Plugin and in every host plugin. Each command has one template: a
shared description, a **pi body**, which hands the person the `/qcr-…` line
to type, and a **host body**, which runs `qcr` itself. A template with no pi
body is rendered for the hosts alone; selfimprove is one, since pi's own
`/selfimprove` is the app's. Longer steps of a command lie in
`templates/<command>/references/` and are written beside its skill. On Gemini
CLI, whose commands are one file each, they are added to the end of it.

`plugins/qcr/render.mjs` renders it: one pure function from the source, a
host, the package version and the contract number to the files that host
reads. It fills in the command's name (`review` on a namespaced host,
`qcr-review` on a bare one), the invoke spelling, the version (every
manifest's, and the pinned `npx` fallback's) and the host's own note, such as
Codex's request for network access. Its `NAMES` table is where the "Then
type" column above comes from.

A host in the renderer's `ENGINE_HOSTS` can also be rendered for its own
engine. Then each `qcr` call that takes it carries `--engine <host>`, and a
passage that speaks of pi's login or prices is taken from its twin,
`templates/partials/<name>.engine.md`. Everything else is the same text.

| Host        | Rendered layout                                                    |
| ----------- | ------------------------------------------------------------------ |
| Claude Code | `.claude-plugin/marketplace.json`, plugin in `qcr/`                |
| Codex       | `.claude-plugin/marketplace.json`, `qcr/.codex-plugin/plugin.json` |
| Copilot CLI | `.github/plugin/marketplace.json`, plugin in `qcr/`                |
| Cursor      | `.cursor-plugin/plugin.json` and `skills/`                         |
| opencode    | `skills/` alone                                                    |
| Gemini CLI  | `gemini-extension.json` and `commands/qcr/*.toml`                  |
| Antigravity | `plugin.json` and `skills/`                                        |
| pi          | the Plugin's `skills/`                                             |

`plugins/qcr/` is a source, never an installable plugin: it holds the
renderer and the templates, and the repository root carries no plugin
manifest or marketplace. `qcr plugin install --to <host>` renders a host's
folder into the data home (`$XDG_DATA_HOME/qcr/plugins/<host>/<version>/`)
and points the host at it through the host's own install verb. The engine a
person chose lies beside the renders, in `<host>.engine.json`, so that deleting
an old release does not delete it. Cursor and opencode have no install verb,
so their render is copied where they load it: Cursor's folder into
`~/.cursor/plugins/local/qcr`, opencode's skills into
`$XDG_CONFIG_HOME/opencode/skills`. A record beside the render,
`<host>.copy.json`, names every file and folder the copy wrote; update
rewrites those, uninstall deletes them, and an install that would land on a
path the record does not name fails instead. A host's own config-home variable
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME`, and opencode's
`XDG_CONFIG_HOME`) set to anything but its default names a profile of that
host, whose renders and record sit in their own folder under
`$XDG_DATA_HOME/qcr/plugins/host-profiles/`, so a verb run for one profile never
deletes what another loads.

The pi Plugin's `packages/pi-plugin/skills/` is that render, made by
`npm run build` and by the Plugin's prepack (`node plugins/qcr/render.mjs pi`,
which checks the copy it wrote; `--check` only checks). It is gitignored and
never edited. `skills/selfimprove/` is a render too, for agents that load
skills from a folder (`node plugins/qcr/render.mjs skill`); its README is
written by hand.

A host body probes the installed `qcr` first (`qcr --schema 3 version`) and,
on any nonzero exit or output that is not JSON, runs the exact release it was
rendered from through `npx -y @quickchatai/quickreview@<version>`. A host scan
runs with `--sandbox host`: in `qcr`'s own process, behind its read-only
guard. It scans the checkout the host runs in (git's toplevel of its
directory) and keeps that repo's scan state in its own folder under the state
home. `QCR_REVIEWED_REPO` in the env names another checkout;
`[companion] reviewed_repo_dir` does only outside any checkout, and from inside
that repo (or a worktree of it) the scan keeps the companion's shared state.
A preview and a start name the checkout they scan (`repo`), and the skill
shows it beside the price.

## The schema check

Skills never call `qcr review` or `qcr scan` bare. They call
`qcr --schema 3 <verb> …`, which names host-plugin contract 3: one version per
payload family (review, scan, version, setup), held in `CONTRACTS` beside the
family constants in `packages/pi-plugin/src/contract.ts` and read by
`src/schemaflag.ts`. The flag goes before the verb, implies `--json`, and
prints no update notice. A qcr that does not print the contract exits 3 with
one line on stderr and nothing on stdout, and a qcr from before the flag
exits nonzero without JSON, so a skill cannot read fields of a payload it was
not written for. `qcr --schema 3 version` is the probe: its `contracts` field
lists every contract this qcr prints. Adding a field keeps a family's version;
renaming, removing or retyping one bumps it, and a bumped family version is a
new contract number, so a plugin written for contract 3 keeps working while
qcr adds fields. The schemas are in `schemas/`.

Contract 3 is the first that can state an engine and a run with no dollar
limit. Its scan payload may have a `cap_usd` of null, and then a `spent_usd` of
null when nobody can tell what the run cost. `qcr setup check` and
`qcr setup profile` answer under it. `--engine`, and any run without a dollar
limit, is refused under an older contract before anything starts, so no skill
is handed a payload it cannot read.

Contracts 2 and 1 are still printed, for skills rendered by an older release.
Contract 2 has the same review payload, and a scan whose cap is always a
number. Contract 1's review payload is a projection of the version-2 one
(`toReviewV1`): the same object under `schema_version: 1`, legal while every
estimate in it is a number. A review on a model with no measured price has a
null estimate, which contract 1 cannot carry, so it is refused in words instead
(`ok: false` with the reason, exit 1): the reason says to update the skills,
or, with no model route at all, it is the no-credential refusal.

The review skill posts nothing by itself: a `--schema` run is always `--json`,
which makes the result's destination `json` whatever the repo saved. A review
of a pull request reaches GitHub in two ways, both on the user's word: `--to
pr` on the run, when they asked for it before, and `qcr review post <run id>`,
when they say yes to the finished review. Both go through the one gate for
GitHub writes, under the install's `dry_run`.

## Tests

`tests/plugin-render.test.ts` holds one golden per host and pi (a template
edited without `UPDATE_GOLDEN=1` fails it), every host's bodies, and the
fences that keep `plugins/qcr/` a source with no Docker in it.
`tests/plugin-docs.test.ts` checks that this page's install table and the
README's install lines name every host with the invoke spellings of the
renderer's `NAMES`. `tests/plugin-install-claude.test.ts`,
`tests/plugin-install-hosts.test.ts` and `tests/plugin-install-copy.test.ts`
drive `qcr plugin` against fake hosts on `PATH`.
`tests/schema-flag.test.ts` drives the contract flag through the bin's front
door and the image's entry. `tests/fences-cli-engine.test.ts` holds what is
said above about engines: who may start one, and that no shared code names a
host. The engines' own suites are named in [add-a-cli.md](add-a-cli.md).
