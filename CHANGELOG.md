# Release notes

## Unreleased

- **Reviews and scans can run on Claude Code, on the login you already have
  there.** Until now every review ran in pi and needed a pi login or a
  provider's API key. `qcr plugin install --to claude --engine claude` (or
  `--engine claude` on `qcr review` and `qcr scan`) runs the same lenses, the
  same validator and the same checks in your installed Claude Code. Its own
  tools are off: the reviewer reads through QuickReview's tools, behind the
  guards it has in pi. QuickReview never reads your Claude login, and what
  Claude Code keeps of a review is deleted when the review ends. It needs
  `claude` 2.1.295 or later. pi stays the default everywhere: without the flag,
  reviews and scans keep running there
  ([docs/plugin.md](docs/plugin.md#reviews-on-claude-code-itself)).

- **selfimprove is a command of every host plugin.** `/qcr:selfimprove 3` scans
  the repository, sorts the findings, fixes them, by default has each fix
  reviewed by an agent that did not write it, and scans again, for as many
  rounds as you say (2 when you say none). It was a folder to copy by hand. It
  runs only when you type its name, and it asks before it pushes or opens a
  pull request, unless you chose pull requests when it was set up. In pi,
  `/selfimprove` stays as it is. An installed plugin gets the command with
  `qcr plugin update`.

- **In every host plugin, a review command with no target now covers what you
  have not committed yet, together with the branch.** It was the branch's
  commits alone; `/qcr-review` in pi always did it this way. It changes with
  `qcr plugin update`, on pi's login too. While there are uncommitted or new
  files, such a review reads the whole branch each time and keeps no record
  for the next one. Ask for the branch's commits alone, and a second review
  reads only what is new since the last.

- **The commands in every host plugin do more.** After a review of a pull
  request you are asked whether to post it, and reviews run in the background.
  `scan` can also settle which findings only moved between two scans, dismiss
  one on your word, read chosen files again with one special lens each (stage
  2), and draft a threat model on its own. `setup` also checks the repository,
  lets you choose the provider when reviews run in pi, and can write the review
  profile. An installed plugin gets this with `qcr plugin update`.

- **`[engine] spend_limit` and `--spend-limit` say whether a run stops at a
  price.** `auto`, the default, keeps the stops there were. The one exception
  is a run on Claude Code with a Claude Pro, Max or Ultra plan: it has no
  dollar limit, since its dollar figures are list prices and not your bill,
  and the preview says so. It ends when the plan starts to bill for more use;
  with `none` it goes on, and the preview says which. `none` takes the dollar limit off every review and
  scan you start, `on` keeps it on every login, and a `--limit` you name always
  holds. The time limits stay, and so do the bot's own limits and the stop of a
  scan started from the companion ([docs/llm-setup.md](docs/llm-setup.md#price)).

- **`qcr review` takes what `/qcr-review` takes in pi.** `--preset quick`,
  `full`, `security` or `state-machines`; `--branch NAME` for a branch you are
  not on; and `--with-uncommitted` for the branch and what you have not
  committed yet, as one review. `qcr review post RUN_ID` posts a finished
  review of a pull request that was not posted, or whose own post failed,
  through the same gate and under the same `dry_run`.

- **`qcr setup check` and `qcr setup profile` are new.** The first checks, with
  no paid call, that a review can run here on the engine you name, and gives
  the fix for each thing that is missing. In the release image it checks for pi
  alone. The second prints the steps that
  write the repository's review profile, for your coding agent to follow.

- **For a script that reads `--json`:** `qcr --schema 3` is the new contract.
  Its scan payload may say `cap_usd: null`, a run with no dollar limit, whose
  `spent_usd` is null when nobody can tell it. So may the ledger's `cost_usd`,
  and `unpriced_cases` then counts what a sum leaves out. Its `setup` payload
  is new. Contracts 1 and 2 print what they did, with two additions for a
  review of a pull request: `post_dry_run: true` while `dry_run` is on, and
  `post_ready` also when the review's own post failed. Without `--schema`,
  `qcr scan … --json` (and `/qcr-scan … --json` in pi) now says
  `schema_version: 2`, and `qcr version --json` says `schemas.scan: 2`. For a
  scan with a dollar limit whose costs are all known, nothing else moved. A
  script that wants version 1 calls `qcr --schema 2 scan …`.

- **A background review that had printed its result is `done`** in
  `qcr review status`, and can be posted, also when it was stopped or killed
  while it cleared up behind itself. This holds in pi as well.

## 1.8.1

- **A lens pass that runs out of time is asked to report, not started
  again.** A pass the deadline ended used to be retried from nothing on a new
  session: on a large change it read the same files a second time and was
  ended again, and the round could not post. The second attempt now continues
  the same session, which is told its time is up and asked for the findings
  it has and the changed files it did not get to. It still starts again on a
  fresh session when there is nothing to continue (the model never answered,
  as in a provider outage). A second timeout fails the pass as before, with
  the same `timed out after N min (retried once)` text.

- **A lens pass gets 15 minutes by default, up from 8.** On a large change
  with a slower model a required pass could still be reading when
  `[engine] lens_pass_deadline_min` ended it, twice, and the round never
  posted. The default is now 15: a pass that uses both of its attempts ends
  inside 30 minutes, under `[daemon] round_passes_max_min` (35). A config
  that sets the key keeps its own value.

- **A round that keeps ending without a verdict is retried a bounded number
  of times.** A session whose required passes fail ends its round without a
  verdict file, and the daemon requeues the round. Each replacement started
  its passes, which renewed the retry budget, so the same round was redone
  for as long as the passes kept failing, every one logged as attempt 1.
  These requeues now spend a budget that starting passes does not renew:
  after `[daemon] max_self_requeues` of them (2 by default) at one commit the
  review fails loud, as it does for a required pass that failed. A verdict
  applied at the commit, or a new commit, renews it.

- **A session that is compacting is no longer taken for a hung one.** pi
  summarises a long conversation before the turn that would pass its window,
  and a worker reports its command accepted only once that turn starts. On a
  long-running pull request the summary could take longer than the two
  minutes a worker has to accept: the worker was ended (`stage_accept`), the
  next one met the same history, and two in a row parked the pull request.
  A worker now says when a compaction runs, and that time does not count
  against the accept window. A session that ended its round without a verdict
  is likewise left to finish the compaction its worker runs after the turn
  before it is ended; the round's requeue waits for it. Both waits are
  bounded by `[daemon] session_compaction_max_s` (600), which nothing read
  before. A worker the daemon ended is now recorded by the stage that ran
  over (`the worker was ended: stage_accept`) instead of the worker's own
  last words.

- **A review the daemon gave up on says so on the pull request, and a push or
  a fresh request restarts it.** A pull request whose review failed for good
  (its workers failed twice in a row, or its retries ran out with no automatic
  retry) was held until an operator pressed `u`; nothing on the pull request
  said so, and a new commit or a new review request was ignored. The daemon
  now posts one comment per such failure, saying the review could not be
  completed for the commit and what restarts it. A new commit restarts the
  review by itself, on a fresh session, as `restart-session` does; so does a
  review requested again after the failure, except where a review may
  already have been posted for that commit, which still waits for a new
  commit or the operator. Each push or request restarts it once: a review
  that fails again the same way stays held until the next one. In dry-run
  the comment is written to `state/dryrun/` like every other post.

## 1.8.0

- **A check GitHub never marked finished no longer holds an approval back for
  good.** GitHub can leave the check-run of a finished job reporting
  `in_progress`, with its conclusion set, beside a workflow run that has
  completed. The reviewer counted that check as still running: the approval
  stayed withheld "pending green CI", every retry read pending again, and
  asking for the review again got no answer. A check-run whose own workflow
  run has completed is now read by its conclusion. This needs the workflow
  runs to be readable (the App's Actions read permission); without them a
  check counts by its status, as before. `scripts/pr-checks.sh` marks such a
  row `[stale status — …]`.

- **A session no longer runs into its model's higher price.** Several models
  price a whole request at a higher rate once its input passes a size:
  272,000 tokens on `gpt-6.3-astra` and its family, at twice the input price
  and one and a half times the output price. pi compacts a session only near
  the end of the model's window, which on those models is the step itself,
  and on others reaches far past it (a 1,050,000-token window over a
  272,000-token step). Every session QuickReview starts now gets a window
  that ends 16,384 tokens below the step, so with pi's own reserve it
  compacts once its next request is estimated above 239,232 tokens. The step
  is read from pi's catalogue for whichever model runs; a step too low for a
  review to fit under is left alone ([docs/llm-setup.md](docs/llm-setup.md),
  "Price").

### pi 1.10.0

`qcr` and the release image carry pi 1.10.0, from 1.5.2. The pi plugin still
runs on pi 1.4.0 and any later 1.x.

**One thing to do on an install that runs the image:** if your config.toml
sets `[pi] version`, change it to `"1.10.0"`, or delete the line to take the
shipped value. The container refuses to start when the config names another
pi than the image carries (`pi version mismatch ... refusing to start`), and
`scripts/deploy.sh` refuses to deploy over the same difference.

- **New models.** pi's catalogue adds `gpt-6.3-astra`, `gpt-6.2-astra` and
  `gpt-6.2-sol` on the ChatGPT login, on OpenAI and on Azure, among others.
  Name one with `--model` or under `[models]`, for example
  `model = "openai-codex/gpt-6.3-astra:high"`. None of them has a fitted
  estimate, so `qcr review` and `/qcr-review` on one ask for your word once
  and stop at a spend limit.
- **A review with no model pinned moves to a newer model** on most
  providers. The rule picks the newest version and, at the same version, the
  dearer model: on the ChatGPT login, OpenAI, Azure, OpenRouter, OpenCode and
  Vercel's gateway that is now `gpt-6.3-astra`, at four times the list price
  of `gpt-6.2-sol`; where pi lists no 6.3 yet (GitHub Copilot, Cloudflare's
  gateway, Bedrock) it is `gpt-6.2-astra`. `qcr model` shows which model
  runs; pin `[models] model` to keep another.
- **pi's own default model moved** to `gpt-6.2-sol` on OpenAI, Azure and the
  ChatGPT login, and to `@cf/zai-org/glm-5.3` on Cloudflare.
- **The lenses keep reading their warm-up from the cache on the ChatGPT
  login.** pi 1.6 moved the system prompt of a ChatGPT-login request from
  `instructions` into the request's input, and the pack-first rewrite read it
  only from `instructions`: on pi 1.6 and later every request would have gone
  out unpacked, with one warning per session. The rewrite reads both shapes,
  so the pi plugin keeps working on an older pi too.
- A weight precision in a model id (`bf16`, `fp8`) is no longer read as its
  version, so a model whose name carries no version cannot rank as the
  newest by its precision.
- undici is at 8.12.4, the version pi pins, for its security advisories.

## 1.7.1

- Switching `[github] trigger` from `"all"` back to `"label"` drops the
  rounds `"all"` queued that have not started, so the reviewer no longer
  reviews pull requests nobody asked for. A labelled or team-requested pull
  request keeps its round, and a round already running finishes.

## 1.7.0

Two changes for a host that runs the reviewer for someone else, such as
Quickchat Boxes: an App's installation token works as the reviewer's own
token, and a repository can be reviewed without the trigger label.

- `[github] trigger = "all"` reviews every open pull request that is not a
  draft and not a bot's, once per head commit, without the trigger label.
  The default, `"label"`, is unchanged.
- Under `[github] auth = "user"`, a GitHub App installation token works in the
  `github_token` file: with `bot_login = "<slug>[bot]"`, the reviewer
  recognises its own review threads under the App's bare slug too.

## 1.6.0

Three changes: a review is quiet by default, the lenses of a round read
their shared context from the provider's cache again, and QuickReview runs
on pi 1.5.2 (both below).

A review is now quiet by default, wherever it runs: the bot on a pull
request, `qcr review` in a terminal and `/qcr-review` in pi. It raises and
posts (in a terminal or in pi: lists) what someone must act on, and nothing
below that.

- **No nits, nothing below P2.** The lenses no longer raise nits or `P3`
  findings (naming, style, structure, duplication, leftovers, doc wording,
  missing-test asks), unless one names a wrong behaviour someone can hit, which
  is then raised at its honest severity. The validator kills what it would have
  demoted to a nit, and the posting step withholds any that slip through.
  Blockers, `P2` questions (a likely defect in a rare state), `[check this]`
  items and security questions post as before, and the verdict still depends
  on blockers only. A wrong behaviour that the style lens, or a lens outside
  its own lane, used to report as a nit or a `P3` question is now raised at
  its honest severity, so it can be a blocker.
- The style lens reports only breaks of rules your repository enforces — a
  lint, format or type check its CI runs, or a written house rule whose break
  does something — as defects, never a cosmetic nit. The intent lens is not
  planned under quiet.
- **To get the previous review back**, set `quiet = false` under `[review]`
  in `config.toml`: nits, `P3` questions, the intent lens and the
  `[review] nits` policy return exactly as they were.
- A profile's own rules are quiet too. A house pack's rule that asks for a
  nit or a `P3` is outranked: the pack posts its blocker-class rules as
  before, and its nits only with `quiet = false`. Quiet is a `config.toml`
  key; a `profile.toml` cannot set it.
- Whole-repository scans are unchanged.
- The benchmark reviews with quiet off unless an arm sets
  `--config review.quiet=true`, so it reproduces the published numbers, which
  were all measured with the previous review.

### The lenses read their shared context from cache again

The lenses of a round share one context pack. It is sent once, in a warm-up
request, and every lens is meant to read it from the provider's prompt cache
on its first request. On the ChatGPT login (pi's `openai-codex-responses`
API) almost no lens did: the warm-up ran, and each lens then paid for the
whole pack again. In five whole reviews on builds of this fix 96 of 97 lenses read
it, and 86 to 88% of the lenses' input tokens came from cache in the four
where that was counted. What was wrong, what was measured and what stays the
provider's is in [docs/prompt-caching.md](docs/prompt-caching.md).

Nothing to do on an existing install. What behaves differently:

- **A round has one cache key for each model, tool list and thinking level.**
  `[engine] lens_cache_group` now defaults to 32, from 5: a smaller group
  only bought a warm-up for every group after the first. A config that sets
  the key keeps its value; remove a `lens_cache_group = 5` you copied from the
  old example to get the new default.
- **A warm-up is one request.** Its whole prompt is one closing message, and
  every lens request repeats that message after the pack, so a lens extends
  its warm-up word for word. A warm-up whose model answers with a tool call is
  ended at that answer; before, it ran to its time limit while its lenses
  waited 30 s. A warm-up that warmed nothing is started once more by the next
  lens that joins.
- **A planned lens is sent its task.** The lens wave puts the task file's
  text in the lens's prompt; a lens no longer spends two requests fetching it.
- **`lens-ledger.jsonl` says whether the cache hit.** Each line of a cache
  group carries `turn1` (what the first request paid for, read from cache and
  wrote) and `group`; a group that is sent the pack also carries `prefix`
  (hashes of the first request, never its text). A lens whose request does
  not extend its warm-up is named once per group in the run's log, with the
  part that differs.
- **No other provider gets the pack.** The pack stays on the one API it pays
  on. It was built and measured on the Messages API, where every lens read it
  and the review cost about twice as much, and taken out again. On the chat
  completions API of two open models it was costed from a real review's
  requests and would have saved nothing, so nothing is built there. The cache
  key, the task a planned lens is sent and the ledger's `turn1` and `group`
  are the same on every provider; the warm-up and `prefix` come with the
  pack.
- The benchmark's lenses are now sent the case's pack as `qcr review`'s are.
  Before, they read the pack file through a tool, which a review on the
  ChatGPT login does not.

### pi 1.5.2

`qcr` and the release image carry pi 1.5.2, from 1.4.0. The pi plugin still
runs on pi 1.4.0 and any later 1.x.

**One thing to do on an install that runs the image:** if your config.toml
sets `[pi] version`, change it to `"1.5.2"`, or delete the line to take the
shipped value. The container refuses to start when the config names another
pi than the image carries (`pi version mismatch ... refusing to start`), and
`scripts/deploy.sh` refuses to deploy over the same difference.

- **New models.** pi's catalogue adds `gpt-6.1-terra` on the ChatGPT login
  and on OpenAI, and `claude-fable-5-2` on Anthropic, among others. Name one
  with `--model` or under `[models]`.
- **pi's own default model moved** for several providers: Anthropic to
  `claude-opus-5-5`, OpenAI to `gpt-6.1-sol`. The ChatGPT login's default is
  unchanged. An install that pins no model on one of the others may start on
  a different model; `qcr model` shows which.
- pi 1.5 keeps a prompt cache warm for up to 30 minutes after a turn ends,
  on models with a cache lifetime. QuickReview's own sessions keep the
  earlier behaviour, warming only while a session streams: the refreshes are
  requests no round asked for, and a round's cost does not count them.
- Every other package is at its latest, which clears the open `minimatch`
  advisory.

## 1.5.1

Fixes from an end-to-end test of 1.5.0 on a fresh install: a partial
config.toml loads, a one-off profile review keeps its own checkpoint and
works from the terminal, and the terminal output loses two debug lines.

- **A config.toml needs only the keys you change.** Every table and key it
  leaves out takes the shipped value from `config.example.toml`, on every
  surface that reads it (`qcr review`, the pi plugin, the daemon,
  `qcr config check`): `[review] profile = "state-machines"` alone is a whole
  config, and an empty config.toml is no config.toml. Before, a partial file failed with
  `config.toml: missing key 'github'` and a stack trace. A key you set is
  checked as before, and a wrong value now refuses in one line naming the file
  and the key.
- **A config.toml that leaves out `[guards] no_checks_is_red` now withholds
  approval on a head with no checks**: it takes the shipped value, `true`. A
  repo with no CI at all sets `no_checks_is_red = false` to keep approving.
- An existing scan image (`qcr-scan`) now also carries `config.example.toml`;
  run `qcr scan rebuild` once before the next scan.
- A one-off `/qcr-review --profile NAME` review keeps its checkpoint apart
  from the normal review's: the next normal review covers the change since
  its own last review, not "nothing new", and the next review under that
  profile builds on the one-off's.
- An install whose configured `[review] profile` is named (a shipped profile
  or a house pack) reviews a target in full once if that target's review state
  was last saved before 1.5.0. Such a state does not record which profile
  saved it, and a one-off `--profile` run saved there too, so it is not taken
  as the configured profile's. An install with no profile set is unaffected.
- `qcr review --profile NAME` reviews under that profile for one run, as
  `/qcr-review --profile NAME` does, with its own checkpoint. `--preview`
  shows that profile's plan, and an unknown name is refused in one line that
  lists the shipped and local profiles.
- A terminal `qcr review` no longer prints two internal debug lines among its
  progress: a cache group's `[lens] pin-evidence cache-group-disposed …` and
  `[ledger-pin] debug: ignoring LEDGER PR #0 …`. Both now go to the run's log,
  `out/pi-stderr.log`; a warning a person should act on still reaches the
  terminal.

## 1.5.0

Two additions: QuickReview runs on any model provider pi supports, and a
state-machine review joins the security review (below).

QuickReview runs on any model provider pi supports, on the credential you
already have. The shipped config names no model. With one login or key a
review runs on it; with several, a terminal asks once and remembers.
`qcr model` (or `/qcr-setup model` in pi) shows which model runs and why, and
changes the choice. `--model` picks for one run and overrides every pinned
tier and lens for that run. The whole of it is in
[docs/llm-setup.md](docs/llm-setup.md).

### Migration: nothing to do

A config that names models keeps running on them: every spec you wrote is a
pin. A config pinned to a provider you have no login for runs on another
provider that serves the same model when there is exactly one, or one of the
same family, and says so. Before, this worked only between the two OpenAI
providers.

Three things behave differently on an existing install:

- **Tiers a config left out follow the config's own model.** A config that
  sets `[models] default` and `conversation` but not all three
  `[models.tiers]` used to get the missing tiers on
  `openai-codex/gpt-6.1-sol`. They now run on the config's own model.
- **`[models] default` names nothing of its own** when `conversation` or
  `model` is set. `default` and `conversation` are replaced by one optional
  `model`; both older keys are still read and fold into it.
- **A stored login keeps its provider.** A stored login that can last the run
  is used even when a key for the same provider is in the environment, which
  is pi's own order. The key is used when the login cannot last.

`[models.pricing]` is read and ignored: prices come from pi.

### The tiers are `light`, `standard` and `deep`

`terra-med`, `sol-med` and `sol-high` are read everywhere they were, for
good: config, profiles, levers, verdict files and stored rows. Output uses
the new names: agent names, the `lenses` of `--json`, the scan preview's
`tier`.

**Rolling back:** roll back only to a version that reads both spellings. An
older release refuses a tier it does not know, and reads a round that carries
a new name as a required pass that is missing.

### Price

- A model the estimate was not measured on shows no dollar estimate, asks
  once, and stops at $15 (`unmeasured_limit_usd` in `.git/qcr-review.json`)
  or at `--limit`.
- The estimate holds for the measured model through the API it was measured
  on (`openai-codex-responses`). The same model through another API (an API
  key, Azure, a gateway) is unmeasured, and a run names the models that have
  no estimate.
- A model pi has no price for has no dollar stop, and its spend shows as
  unknown, never `$0.00`. `qcr spend`, `qcr today`, the digest and the TUI
  print the known sum and the number of rounds whose cost is unknown.
- `--json`: review schema 2 (contract 2) adds `model`, `alternatives`,
  `tiers`, `price_basis` and a nullable `estimate_usd`. Contract 1 is
  unchanged on the measured model and refuses, with a message, where it
  cannot state the price. Installed host skills move to contract 2 with
  `qcr plugin update`.

### Credentials

- Sign-in surfaces name no provider: the home's first step is "Sign in to a
  model provider" and opens pi's own `/login`, `qcr login` takes any provider
  pi offers, and a provider key in the environment counts as signed in.
- A login whose tokens are shorter than a review (GitHub Copilot) runs inside
  pi (`/qcr-review`) and on the bot. `qcr review` outside pi says so and
  names what works.
- Secrets dir: `model-env/<ENV_NAME>` carries any provider's key, one file
  per environment variable. `openai_api_key` still works.
- The host wrapper and the Action forward any provider's key from the
  environment by name. The Action gains a `model` input.
- The setup wizard's model step checks one thing, that a model credential
  works where the daemon runs. It asks no route question and rewrites no
  config.

### The bot

- The bot reports the model it runs on (`qcr status`) and raises an alert,
  `model_route_changed`, when that changes: a lost login that turned a
  subscription into a metered key, a pin that moved to another provider, or a
  new credential that moved an unpinned bot.
- A bot round has no dollar stop on any model, as before: its deadline and
  turn budgets hold it.
- A provider that accepts the credential and refuses the model is no longer
  reported as an expired login.
- The prompt-cache pack applies to the API family it was built for, and a
  lens on any other API runs without the warm-up
  ([docs/prompt-caching.md](docs/prompt-caching.md)).

### State-machine review

Eight `pass-sm-*` lenses review implicit state machines: a status field, a
set of flags or a stored copy of other state that a change can leave in a
combination the code mishandles. They cover the states, transitions,
unhandled states, transient states left set, event order, stale copies,
lifecycle order and stored state. They share one contract
(`prompts/pass-sm-common.md`), run at the `deep` tier, and each holds
`state_explore`, a read-only tool over the PR's committed objects that lists
the lines where something may be missing and the writes, reads, exits and
siblings of a name. The validator
replays each finding's trace. Details: "State-machine review" in
[docs/profiles.md](docs/profiles.md).

- **The default review plans a state lens on its own** when a change shows a
  strong signal, such as a new member of an existing enumeration or a
  transient state entered in code that handles no failure
  (`[state_machines] triggers`, `strong` by default). A round that plans one
  costs more than before. `off` restores the old plan; `all` adds the weak
  signals.
- **Ask for one on a PR** with the `qcr:state-machines` label, an
  `@<bot> state-machines` comment from an owner, member or collaborator, or
  `qcr review-now <pr> --state-machines`.
- **Ask for one locally** with `qcr review --state-machines` or
  `/qcr-review --state-machines`: the usual plan plus the eight lenses. The
  `/qcr-review state-machines` preset runs them and the validator only.
- **A state-machine-only bot** is the `state-machines` profile
  (`[state_machines] only`): every other lens off, posting scoped to
  state-machine findings (`[posting] scope = "state"`), and an APPROVE means
  "no state-machine finding". `[security] only` and `[state_machines] only`
  together are refused at load.

### Fixes

- **A withheld approval no longer stays withheld at an unchanged head.** A
  cancelled CI run that a newer, successful run of the same workflow and
  event replaced no longer reads red, in the gate and in `pr-checks.sh`. A
  retry round that withholds the approval again keeps it owed, so green CI
  re-queues the PR. The board shows `APPROVE·withheld` when the code verdict
  was APPROVE and GitHub has only a COMMENT.

### Docs and benchmark data

- The README leads with the install command; the full benchmark results are
  in [BENCHMARKS.md](BENCHMARKS.md).
- The benchmark dataset has a DOI (10.57967/hf/11598) and downloads with no
  login. Its `state_machines/` folder holds the state-machine study, and
  `bench/aacr/recompute/state_machines.py` recomputes its numbers (tag
  `bench-data-v1.1`).

## 1.4.2

Fewer false pass-plan alerts. The check that holds a round's executed passes
against its plan raised a mismatch for two things the round instructions
allow: a pre-approval sweep that found nothing and so ran no validator, and
the exploit chain's `compose` step, which runs after the other passes only
when they turned up security leads. Both now conform; a validator skipped
over real candidates, an unplanned pass and a pass at the wrong tier still
raise the alert.

## 1.4.1

The bot no longer freezes on a diff. One pattern the security checks match
against a pull request's import lines could take exponential time on a long
dotted module name: a PR that removed two bracketed Python imports in a row
held the daemon's loop at full CPU, with no reconcile, no heartbeat and no
review, and a restart froze again on the same PR. That pattern, and two
others that read a PR's text in more than linear time (the ufw task key over
a line of carriage returns or line separators, and a SQL `UNIQUE KEY` over a
schema file), now read in linear time and match exactly what they matched
before.

## 1.4.0

QuickReview installs into seven coding-agent CLIs from npm and runs on Node
22.19 or newer. It gains a security review, and the bot rides out network
failures that used to need an operator.

### The Claude Code plugin moves off Docker

QuickReview installs into Claude Code, Codex, Copilot CLI, Cursor, opencode,
Gemini CLI and Antigravity from npm, through one installer:
`npx @quickchatai/quickreview plugin install --to <host|all>`, then
`qcr plugin update` and `qcr plugin uninstall --from <host|all>`
([docs/plugin.md](docs/plugin.md)). It needs no Docker, no image and no
GitHub package token.

The Docker-based Claude Code plugin is gone: its setup script, the image
wrapper install it ran, and this repository's own marketplace. If you
installed it, remove it, then install the new one:

```sh
claude plugin uninstall qcr@quickreview
claude plugin marketplace remove quickreview
npx @quickchatai/quickreview plugin install --to claude
```

Name the old plugin in full: the new one is `qcr@quickreview-local`, and both
answer `/qcr:review`. While the old one is installed, `qcr plugin install` and
`qcr plugin update` say so. `qcr plugin install --project` installs into
Claude Code for you in this repository only (`.claude/settings.local.json`).
The release image's own `qcr` wrapper is unchanged.

`qcr scan` on the host scans the checkout it runs in, even when
`[companion] reviewed_repo_dir` names another repository: that setting is
read only outside any checkout. From inside the companion's repository, or a
worktree of it, the scan still uses the companion's checkout and state.
`QCR_REVIEWED_REPO` still names any checkout. A preview and a start now name
the checkout they scan (`repo`).

### Security review

Fourteen `pass-sec-*` lenses review security: identity (authentication
coverage, privilege escalation, IAM, tokens), the classes (access,
injection, boundaries, secrets and data, supply chain, LLM, variants of a
known bug) and three deep ones (check-then-use races, infrastructure,
exploit chains). They share one contract, read a person-written threat
model (`.qcr/threat-model.md`, or the profile's) and the security facts
computed from the change, and are planned when the change carries a
security signal (`[security] triggers`).

- **Ask for one on a PR** with the `qcr:security` label or an
  `@<bot> security` comment from an owner, member or collaborator
  (`[security] label`, `command`).
- **Ask for one locally** with `qcr review --security` or
  `/qcr-review --security`: the usual plan plus the whole family. The
  `/qcr-review security` preset runs the family and the validator only.
- **A security-only bot** is the `security` profile (`[security] only`):
  every other lens off, only security findings post, and an APPROVE means
  "no security finding". `[posting] security_max` gives security findings
  their own budget and `[posting] scope = "security"` posts only them.
- **A security scan** keeps the kinds you name (`[scan] kinds`, e.g.
  `["security"]`) and runs the lenses you list (`[scan] lenses`). With
  `[scan] threat_model` set (the security profile sets `"auto"`) a scan
  drafts the threat model first, at its own price, into the state home and
  never the repository: `qcr scan threat-model propose|start`, or as the
  first step of `/qcr-scan` and of every host's scan skill.

### Runs on more machines

- **Node 22.19 or newer**, down from 26: both packages declare
  `engines.node ">=22.19"`, and CI tests on Node 22, 24 and 26.
- **better-sqlite3 is optional.** An install where the native driver cannot
  build still installs. `qcr` itself and `qcr review`, `scan`, `login`,
  `pi`, `version`, `update` and `plugin` run without it; a verb that needs
  the state store says so and how to fix it.

### For scripts and plugins

- `qcr --schema N review|scan|version …` asks for one host-plugin contract
  (contract 1: review v1, scan v1, version v1). It implies `--json`; a
  contract this qcr does not print exits 3 with nothing on stdout, and the
  version payload lists the `contracts` it accepts. The plugin's `qcr-json`
  wrapper is gone.
- `qcr scan preview|start --path DIR`, `qcr scan stage2 propose --path DIR`
  and `/qcr-scan --path DIR` scan one folder of the repo. The folder is part
  of the plan key, and the scan payload gains `path` (null for the whole
  repo), still scan v1.

### The bot rides out network failures

- **A transient GitHub read no longer drops a review.** Reads and GraphQL
  queries are tried up to three times (a `retry-after` of 20 s or less is
  honoured; mutations are never retried), and a check listing that moves
  while it is read is read again rather than returned partial. A transient
  read in the pre-check before an approval defers the post, where it used to
  withdraw it and leave the PR waiting for an operator. A 4xx rejection
  clears the post and hands the session GitHub's own message, and a thread
  reply carries a hidden marker so a retry never posts it twice.
- **A transient failure with nothing posted retries by itself.** A model
  provider outage, a dead worker, or a post whose retry window ran out with
  nothing on GitHub now waits and retries at any stage (15 minutes, doubling
  to 6 hours) instead of waiting for `u`. It stays visible on the board, in
  Slack and in `qcr status`, which prints one line per open incident with its
  next retry or "operator u required". Whatever may already be on GitHub
  still stays with the operator: for example a post that may have landed, a
  malformed verdict or a posted round with no verdict. Self-requeues wait 2
  then 8 minutes, a worker turn the provider ended is requeued after 2, 8
  and 30 minutes, and a failed conversation reply no longer holds the PR's
  next round.
- **Model provider blips are absorbed.** The bot's pi sessions retry the
  provider for about 13 minutes (10 attempts, from 5 s doubling to 2
  minutes); an operator's own `retry` in pi's `settings.json` still wins. A
  rate limit or overload no longer parks a PR on the worker breaker, and a
  spent usage window drains it rather than parking. Thread replies and PR
  conversation answers that hit a transient GitHub failure wait on a
  schedule of about 3 hours instead of spending one of their three strikes.
- **Nothing on the network hangs the daemon.** Every daemon `git fetch` and
  `git clone` has a timeout, and a failed clone leaves no half-written
  repository. A failing dispatch backs off per PR, from 30 s to 30 minutes
  (anomaly `dispatch_failing`), and so does a failing webhook delivery
  (`webhook_delivery_failing`). Webhooks that arrive during a breaker drain
  are kept and handled after it lifts; a deploy drain still drops them. Slack announcements no longer block the verdict and deadline paths,
  and an incident alert that never reached Slack is sent again. A
  base-advance recheck that failed to read is retried rather than lost.
- **A memory server that stops answering is restarted**, after 3 failed
  health probes over at least 90 s (`[openviking] liveness_failures`,
  `liveness_span_s`, `liveness_startup_grace_s`).
- **Escalation rules read unknown facts as unknown.** A transient failure
  reading a path, label or check list defers the evaluation for 5 minutes,
  where it used to read as empty and skip the rule; a read GitHub refuses
  outright counts as a known absence.
- **One review, not two, when CI was still running.** An approval the bot
  withheld for running CI, then gave once CI went green, now posts as one
  line pointing at the review above, not a second copy of the whole review.
- **The improvement channel's git runs no hooks** from the reviewed
  repository's clone: it carries the same git pins as every other git the
  daemon starts.

## 1.3.2

The pi plugin reviews again in a plain pi. Installed with `pi install
npm:@quickchatai/pi-quickreview`, `/qcr-review` failed with
`ERR_MODULE_NOT_FOUND` for `@earendil-works/pi-coding-agent`: pi installs a
package without its peers, and the review's engine, loaded on first use,
looked for pi beside the plugin. The plugin now resolves pi's own packages
from the running pi. The `qcr` app was not affected.

The bot rides out a provider blip and raises less noise:

- **A breaker drain lifts itself.** A two-second network drop to the model
  provider could fail the rounds running at that moment, trip the worker
  crash-loop breaker and drain the bot until an operator ran `drain off`. A
  breaker drain now lapses after 15 minutes; if workers fail again it drains
  again, each time twice as long, up to 4 hours. A PR's first network failure
  no longer counts toward it, and a breaker drain an older daemon left
  standing heals on upgrade. An operator's own drain is unchanged.
- **The round-stage supervisor kills fewer live rounds.** The optional lenses
  the daemon dispatches with a round now count toward its first fan-out, and
  a plan of more than 20 lenses gets one more minute per lens, up to 20, on
  its passes bound.
- **Reviewer memory no longer stalls on its own locks.** The OpenViking
  extension sends one turn sync at a time per session, in order, where a
  session could send overlapping appends of the same messages and hold the
  server's session locks for minutes.
- **Fewer false anomalies.** A follow-up round whose new lenses found nothing
  no longer raises a pass-plan mismatch for skipping its validator, a recheck
  that upheld the review no longer finds the ledger stale, and an ignored
  ledger nudge is raised once rather than at every check.

## 1.3.1

The first published release of the changes below: the 1.3.0 tag's release
run was cancelled before it published anything. The release workflow no
longer runs a paid end-to-end review behind an approval: a tag goes from the
two-arch build and its offline smoke to the ghcr images and the npm stage.

## 1.3.0

### The pi plugin's commands are renamed

The pi plugin (`@quickchatai/pi-quickreview`) shares pi's command namespace
with every other extension, so its commands now carry the `qcr-` prefix, and
each is also shipped as a skill of the same name
([ADR 0001](docs/adr/0001-plugin-and-app-nest.md)). The old names are gone,
with no alias:

| Removed        | Use instead                                                                       |
| -------------- | --------------------------------------------------------------------------------- |
| `/review`      | `/qcr-review`                                                                     |
| `/scan`        | `/qcr-scan`                                                                       |
| `/selfimprove` | `/selfimprove` in the app's own pi (`qcr pi`): it is no longer part of the plugin |

`/qcr-setup` keeps its name. It checks the pi version, the login, git and
the GitHub credential, and no longer offers to install the `qcr` app. It
offers instead to set up this repo's profile (`.qcr/`) with your agent, No
first, and `/qcr-setup profile` starts that straight away.

`/qcr-review` also changes how it runs:

- It reviews in the background. The command returns at once, the status line
  shows the progress, and the result arrives in the session as a message.
  `/qcr-review --stop` stops it, and so does ending the session.
- A bare `/qcr-review` reviews the current branch against its base together
  with its uncommitted changes, as one review. `/qcr-review NAME` reviews the
  branch `NAME`; a PR number or URL and `--uncommitted` work as before.
- A preset may come first: `quick`, `full` or `security`. `--full` is now the
  `full` preset, and `--branch` is the bare command; both are still accepted.
- Where the result goes is no longer asked. It is shown in the session and
  kept as markdown and JSON. `--to` is still accepted, and of its
  destinations only `json` still changes anything. After a PR review, the
  posting rule in pi's settings decides: `"quickreview": { "posting": "ask" }`
  (the default) asks, with "No, keep it here" first; `"never"` and `"always"`
  skip the question. A post is one comment-only review through the gate,
  recorded and not sent while the install keeps `dry_run` on.
