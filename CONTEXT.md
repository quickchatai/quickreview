# Setup & scan

How quickreviewd learns a repo it has just been installed on, tunes its reviewer
to it, and reviews the whole codebase without a pull request. Driven by the
operator's companion; the deterministic half is `src/setup/`. It also names
the two packages, what a person meets first and the other coding-agent CLIs
it installs into
([ADR 0001](docs/adr/0001-plugin-and-app-nest.md)), the model a run uses
and what it may cost ([ADR 0002](docs/adr/0002-model-route.md)), and what runs
that model ([ADR 0003](docs/adr/0003-cli-engines.md)).

## Language

### Learning a repo

**Setup**:
Survey + review history + interview, producing the repo profile, the repo portrait and seeded memory.
_Avoid_: onboarding (that is installing quickreviewd itself), calibration

**Survey**:
Setup's read of the repo — agent-directive files and design docs in full, then a sample of each unit's code; it hunts no bugs.
_Avoid_: scan, audit, crawl

**Survey note**:
One convention or architecture note the survey's lens writes about the repo or one unit — an unpinned `#survey` entry in the reviewer's memory; a re-survey supersedes the previous run's notes.
_Avoid_: finding (a survey finds nothing wrong), learning

**Repo facts**:
What a repo says about itself in files, read without a model: stack, frameworks, CI, linters, design docs, style guides, agent-directive files — each with the file that shows it.
_Avoid_: metadata, detection results

**Review history**:
The human review comments on the repo's recently merged PRs plus the daemon's own rounds and `[feedback]`, condensed into themes; only the themes reach memory and the portrait.

**Review history digest**:
The raw review history as the VM reads it through the App and the operator pulls it into the state home (`qcr history pull`); it never leaves the state home.
_Avoid_: export, dump

**History theme**:
One recurring thing reviews of the repo ask for, in the companion's own words — never a quote, never a name; what the digest becomes.
_Avoid_: finding, insight

**Repo portrait**:
The repo facts plus the companion's stored narrative of them — what the interview starts from.
_Avoid_: profile (that is the tuning), summary

**Portrait facts**:
The portrait's deterministic half — stack and units, the conventions the repo writes down and what its tooling enforces, the history themes and, after a scan, what the scans found (findings by unit and state, the per-unit hotspots) — assembled into the state home under a key that moves only when their shape does. The version it replaced is kept.

**Portrait narrative**:
The companion's reading of the portrait facts, stored in the config home against the facts' key; stale once the facts move past it. The one it replaced is kept for a diff.
_Avoid_: summary, report

**Repo profile**:
The per-repo tuning of the reviewer, extending a base profile.
_Avoid_: config (that is the install's), portrait

**Re-tune**:
A change to the repo profile the companion makes itself after a scan, each change with its reason from what the scan found; logged in the state home, and live only once the operator deploys.
_Avoid_: re-interview, retrain

**Interview**:
Setup's conversation with the operator — adaptive, driven by the portrait, always covering four fixed points (goals, merge-blocking concerns, risk areas, style & tests) — whose answers become the repo profile.
_Avoid_: questionnaire, form

**Concern**:
One thing the interview asks the operator to weigh (security, data, money, tests…); it names the lenses its priority decides.
_Avoid_: category, area

**Priority**:
How much one concern matters to the repo — critical, important, normal or ignore — turned into lens settings by one table in code; normal is the reviewer as shipped.
_Avoid_: weight, score

**Pin proposal**:
A memory entry the companion proposes to pin, with one line of why; the operator pins it (or not) in the TUI.
_Avoid_: pin (a proposal is not one)

**Profile baseline**:
The repo profile as it stood before one of setup's writes — the files that write replaced and what the live config named then, kept in the state home under the write's id; what a replay's old side is put back together from.
_Avoid_: backup, snapshot (nothing is restored to the config home)

**Replay**:
One or two recent PRs reviewed twice as background subagents — once under the old profile, once under the new — priced before anything runs and shown side by side; nothing is posted. A lens case the two profiles build identically runs once and counts for both.
_Avoid_: re-review (that is a PR round), regression replay (that is the daemon-side benchmark over closed PRs)

### Cutting a repo up

**Unit**:
A stack-aware part of the repo — a Django app, a package, a workspace — owning one or more path prefixes; the grain every survey, scan and report works in.
_Avoid_: module, component, area

**Unit cut**:
The partition of the repo into units: proposed by the companion, adjusted by the operator, saved in the state home and reused until the operator asks for a new one.
_Avoid_: split, layout, grouping

**Unit candidate**:
The deterministic first guess at a unit, from a marker file (`apps.py`, a nested `package.json`, `go.mod`…); evidence for the companion's proposal, never the cut itself.

**Case**:
One unit, or one part of an oversized unit, handed to background subagents as a single piece of work; a part always carries its unit's name.
_Avoid_: job, chunk, batch

### Reviewing the whole repo

**Scan**:
A bug, design and nit review of a set-up repo with no pull request, of the whole repo or one folder of it, in two stages.
_Avoid_: audit, sweep (that is a PR lens), survey

**Stage 1**:
The scan's cheap wide pass — one case per unit, tests and migrations excluded — producing findings and deep-lens suggestions.

**Stage 2**:
The scan's deep, targeted plan — rows of file set × lens × tier with a cost — proposed by the companion (a deep proposal adds the deep floor after the companion's rows), optionally fitted to a budget, and started by the operator's word to the companion or a click in the TUI (no approval record; the start quotes the proposal's key).

**Row**:
One case of stage 2: a set of files, which may span units, read by one deep lens at one tier, with the reason it deserves the look and the tests paired with its code.
_Avoid_: job, task

**Paired test**:
A test file stage 2 reads beside the code a row names, found by subject and directory; tests enter a scan only this way.

**Delta re-scan**:
Stage 1 over only the files whose content changed since the last scan — read by the ledger at other content, or new or different against the tree the last scan read. A file the last scan never reached is not a change.

**Match question**:
The findings a re-scan stopped reporting exactly, held beside the fresh findings of the same lens that might be them moved or reworded; the companion answers it whole, and every old finding it pairs with nothing is fixed.
_Avoid_: dedup, merge queue

**Coverage ledger**:
What a scan has read — file, content hash, lens and depth (with tier, sha, cost); the resume grain and the source of cost previews. A reading with no depth is standard; a standard reading never covers a deep plan, and a deep reading covers both.

**Deep scan**:
A scan at `[scan] depth = "deep"`: stage 1 names a deep lens for every file, every lens digs past its row's files (callers, siblings, the contract), and only a deep reading covers a file.
_Avoid_: full scan, thorough scan

**Deep floor**:
The rows a deep stage-2 proposal adds after the companion's: each `deep_lenses` lens the profile leaves on over every file stage 1 reads, a unit's chunk a row, no tests paired; the lenses' order is the priority under a budget.
_Avoid_: baseline (that is a PR lens), sweep

**Calibration run**:
The first stage-1 run at given settings: one case from each of a few units spread across the size range, under its own small hard cap, whose measured cost prices every later preview.
_Avoid_: dry run, trial

**Scan driver**:
The process that drives a scan run's cases — the companion, or a `qcr scan` driver — holding the driver lease while it does; a run recorded as running that no live lease names was interrupted.
_Avoid_: scan owner, scan host

**Scan sandbox**:
Where a `qcr scan start` driver runs by default: a throwaway container from the scan sandbox image (`qcr scan rebuild`; not the companion's), mounting only the reviewed repo (read-only), the state home, the companion's pi login (read-only — each case runs on a private, refresh-disabled copy) and the config, and refused when the image was built from other code than the checkout's.
_Avoid_: scan container (it is one, but the term names the boundary), companion (the companion is the long-lived session)

**Hard stop**:
The dollar cap a run never spends past — for a scan, the estimate the operator approved (the calibration cap for a calibration run); for a review, twice its estimate where there is one (a measured model, or the repo's own rates) and the spend limit on an unmeasured model. Reaching it aborts what is in flight, and a scan's ledger holds only what finished. A run on an unpriced model has no hard stop, whatever estimate the repo's own rates give it: pi counts no cost there, so no dollar figure can hold it, and its time and turn limits do. A run has none either when the person took it off (the spend limit setting `none`), or on an engine whose login was read as a flat subscription. On an engine that tells its cost only when a session ends, the stop is handed out in parts before sessions start. The parts never add up to more than the stop; each running session can pass its own by one reply. A scan's stop is there its estimate or, where that is more, twice the price of its dearest case.
_Avoid_: budget (that is what the operator gives stage 2's proposal), estimate (the estimate is what a run is expected to cost; the stop is what holds it)

**Deep-lens suggestion**:
Stage 1's pointer for stage 2: a lens, the files it should read, and one line on why.

**Scan finding**:
A candidate defect from a scan, new, promoted, dismissed or fixed, and possibly marked "may not be valid".
_Avoid_: issue, ticket (a promoted finding becomes one)

**Dismissal**:
The operator's word that a scan finding is not a problem, with a reason; it holds across re-scans and leaves an unpinned memory note so PR rounds stop raising it.

**Promotion**:
Filing one ticket for a scan finding — in the issue tracker effort its work belongs in, or as a markdown file without a tracker — stamped with the fingerprint so it is never filed twice, and closed with the scan's sha when a re-scan finds it fixed.
_Avoid_: export, escalation

**Scan memory**:
What a scan teaches about the repo — recurring patterns and one hotspot per unit — written to reviewer memory as unpinned `#scan` entries, capped per scan; never an individual finding.
_Avoid_: findings memory

### The packages and the first run

**Plugin**:
The inner package, `@quickchatai/pi-quickreview`: the review core and the `/qcr-*` commands, and everything a person using plain pi needs to review. It works with no app.
_Avoid_: core (the core is the plugin's engine code, a layer inside it), extension, host plugin (that is a host's, and runs the app)

**App**:
The outer package, `@quickchatai/quickreview` with the `qcr` bin: the managed product built on the plugin (home, setup, auto-review, TUI, memory).
_Avoid_: CLI (the bin is one door into the app), daemon

**Home**:
The app's own customised pi session that a person lands in: login, the setup checklist, then the repository's pull requests with buttons to review them.
_Avoid_: dashboard, board (the TUI's), companion

**Host**:
A coding-agent CLI other than pi that QuickReview installs into, such as Claude Code, Codex or Cursor.
_Avoid_: client, agent (the reviewer's own sessions are agents too)

**Host plugin**:
The skills and manifests that let a host run reviews and scans through the app's `qcr`, written once with the plugin's own skills. It holds no part of an engine: a host that is one too is started by `qcr`, not by its plugin. "Plugin" alone is always the pi package.
_Avoid_: plugin (alone), extension, integration

**Engine**:
What runs a review's or a scan's model sessions: pi by default, or a host's own command on its own login, when a person names it. Everything around the sessions (the plan, the lenses, the validator, the post) is the same on every engine.
_Avoid_: runtime, backend, provider (an engine reaches a model through its provider)

**Adapter**:
The one file that says how a host's command is driven as an engine: its arguments, its event lines, its login check, its failures, and what it cannot do.
_Avoid_: driver (a scan has one), integration, plugin

**Full review**:
The review as shipped, on its default plan of lenses, as opposed to the `full` preset, which reviews the whole change again at the highest effort.
_Avoid_: full (alone, that is the preset), complete review

**Auto-review**:
The opt-in always-on daemon that reviews new pull requests by polling; reviewing one pull request from the home does not need it.
_Avoid_: the bot, live mode (dry-run and live are a separate switch)

### The model a run uses

**Model route**:
The provider and model a run uses, resolved once per run from pi's credentials, a pin, or a remembered choice. On another engine it is the login that engine has and the model it reports, or the model `--model` names.
_Avoid_: login route, twin (the retired switch between two providers), provider (alone: a route names the model too)

**Pin**:
A model a person named: `--model` for one run, `[models] model`, or a tier or lens entry in the config. A pin is never silently replaced: its model runs, or the run refuses.
_Avoid_: default model (a pin is stated, a default is not); to pin a memory entry is reviewer memory's word (see Pin proposal)

**Remembered choice**:
The provider, and sometimes the model, a person picked for reviews on one pi home — the answer to a run's question, or one stated with `qcr model use` — kept beside pi's logins.
_Avoid_: pin (a pin is in the config or on the command line), saved default (that is pi's own)

**Tier**:
One of light, standard, deep: a thinking level and, when pinned, a model, that a lens runs at.
_Avoid_: terra-med, sol-med, sol-high (the older names, read on every input and never written), rung, depth (that is a scan's)

**Measured model**:
A model the review estimate was fitted on; only a run wholly on it shows the fitted estimate (a repo that sets its own rates gets an estimate at those rates on any model).
_Avoid_: default model, supported model (every model pi offers is supported)

**Unmeasured**:
Priced by pi, never fitted: a run on such a model shows no estimate and is held by a spend limit, unless the repo sets its own rates.
_Avoid_: unsupported, unknown price (the list price is known; what a review costs on it is not)

**Unpriced**:
pi has no list price for the model: no dollar stop, and the run's spend is recorded as unknown. A repo's own rates still give such a run an estimate; they do not give it a stop.
_Avoid_: free, $0
