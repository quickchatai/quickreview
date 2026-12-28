---
status: accepted
built: yes — Claude Code is an engine of `qcr review`, `qcr scan` and `qcr setup check`, `[engine] spend_limit` and `--spend-limit` are in the tree, and the fences under "Consequences" hold them. No other host has an adapter yet; docs/add-a-cli.md is how one is added
---

# A coding agent the person already has can run the review

A review or a scan may run on an **engine** other than pi: the command of a
host, on the login the person already has there. Claude Code is the first
(`qcr review --engine claude`). pi stays the engine wherever none is named,
and it is the only engine of the bot, the release image and the GitHub Action.

An engine runs the model's sessions and nothing else. The plan, the lenses,
the prompts, the validator, the stores, the renderer and the one gate for
GitHub are the same code on every engine.

## What was decided

- **The seam is the session.** The core never talks to pi's SDK outside one
  module. The round, the lens runner and the scan's case runner each ask a
  host for a session and use a dozen members of it. That is the seam:
  `SessionHost` and `HostSession`
  (`packages/pi-plugin/src/engine/sessionhost.ts`). pi's host is one; the
  other, `CliHost`, hands out sessions whose turns are processes of a
  command-line tool.
- **One adapter per command.** What is particular to one command (its
  arguments, its event lines, its login check, its failures) is one file in
  `src/engine/cli/adapters/`. Everything else is shared, and no shared file
  names a host. The engine is in the app and not in the plugin, because a
  plain pi user does not need it to review
  ([ADR 0001](0001-plugin-and-app-nest.md)).
- **The reviewer's tools are ours.** The command's own tools are switched
  off. It gets the tool definitions pi has (`read`, `bash`, `grep` and the
  rest), behind QuickReview's file fence and shell guard, from a tool server
  that lives with the run. So what a reviewer can do is the same code on
  every engine. A command that cannot work this way is not an engine.
- **What it reads is text.** Code under review reaches the model as a
  message: never as a command, a file mention, an argument or a program on
  the path.
- **A gap is stated.** What a command cannot do is one sentence in its
  adapter and one behaviour in shared code. It is never a silent difference.
- **Its login is its own.** We start the installed, unmodified command as the
  person who signed in to it. We never open, copy or print a credential.
- **Its model is its own.** This amends [ADR 0002](0002-model-route.md),
  "there is one inventory, and it is pi's": an engine brings an inventory of
  one entry, the login it has and the model it reports. No model is named in
  our code, as before.
- **No dollar limit is a choice.** `[engine] spend_limit` in the config, or
  `--spend-limit` on a run, says `auto`, `on` or `none`. `auto` keeps every
  stop there was, with one exception: a run on a login that was read as a
  flat subscription has none, because its dollar figures are list prices and
  stop nothing real. Every other login keeps the stops. If a plan starts to
  bill while a run under `auto` is going, the run ends and says so.
- **A limit is handed out before it is spent.** Claude Code tells what a turn
  cost only when the turn ends, so a limit cannot be watched as on pi. Each
  session gets a part of it before it starts. The parts never add up to more
  than the limit, and each running session can pass its own part by one
  reply. A lens that finds the limit handed out waits for what another gives
  back, and a run can end before all of it is spent. A scan's stop is its
  estimate or, where that is more, twice the price of its dearest case.
- **Unknown is not zero.** A turn whose cost was not told makes the run's cost
  unknown. No sum leaves such a turn out.
- **Nothing is left behind.** What the command keeps of a review is deleted
  when the review ends, or the person is told what stays and where.
- **Who may start it.** `qcr review`, `qcr scan` and `qcr setup check`, when a
  person names the engine; `qcr review status`, only to clear what a killed
  run left; and `qcr plugin`, which runs the host's own plugin verbs. Never
  the daemon, the home, the TUI, the companion, a bot round, the image or a
  reviewing session. This replaces the rule that the project never starts
  `claude` outside its benchmark sandbox.

## Why

A person who works in Claude Code has a login, a plan and a model there. Until
now a review from inside it needed a second login, to a model provider, for
pi. For many people that is where the setup ends.

The engine never depended on pi for what makes a review good. The lenses, the
plan and the validator are ours, and so are the guards. What pi gives is a
model session with tools, and every coding agent has one. By their
documentation, all seven hosts can run without a screen, take instructions of
ours, load a tool server for one run, print events as lines and continue a
session by its id. Only Claude Code has been run as an engine so far. So the
work is one shared part and one small file per command, and not one integration
per command.

Giving the model our own tools is what keeps this safe and small. Each command
has other built-in tools, in other shapes, and one of them (Codex) has no tool
for reading a file at all. With our server, the boundary "a reviewer reads
code and never runs it" ([docs/exec-boundary.md](../exec-boundary.md)) has one
implementation, and the known bypasses are replayed against it once per
engine.

## Considered options

- **A package per command, or a plugin that bundles the engine.** Rejected: a
  version to keep in step for no user (ADR 0001 rejected the same for the
  core), and a second copy of the prompts.
- **The command's own reading tools.** Rejected: Codex has none, and two ways
  to read would double what has to be proven.
- **The vendor's agent SDK.** Rejected: one more dependency for each vendor,
  and it reads the login itself.
- **Choosing the engine by whichever login is found.** Rejected: it is silent,
  and it differs from one machine to the next. A person names the engine, on
  the run or when they install the plugin.
- **A key in the repository's profile, for the engine or for the limit.**
  Rejected: a repository must not choose who pays.
- **Reading any subscription as a flat one.** Rejected: team plans are also
  sold by use, and a paid gateway does not show in the login check. A stop
  that was not needed costs a person one flag. A missing one costs them money.
- **One limit that all sessions share.** Rejected where cost is told only at
  the end: with five sessions going at once, a limit of $15 could become $75.
- **A process group for each command, so that a stop could end it gently.**
  Rejected: the kill that the watchdog and the scan driver send to the run's
  group would no longer reach it. The price is that the cost of a stopped
  review is unknown.

## Consequences

- **pi does not move.** With no engine and no spend limit named, every string,
  plan key, event and file is what it was. One number is the exception: a plain
  `qcr scan … --json` prints the newest version of its payload, as it always
  did, and that is now 2.
- **The next command is an adapter,** its id in two lists and its name in one
  help sentence, a fake command for the tests, and a note for the host if it
  needs one
  ([docs/add-a-cli.md](../add-a-cli.md)). One conformance suite judges them
  all.
- **selfimprove is a command of every host plugin now**
  ([ADR 0001](0001-plugin-and-app-nest.md)). The pi plugin's is still to come.
- **Fences hold it** (`tests/fences-cli-engine.test.ts`, and the suites it
  names): only the three verbs reach the engine; no shared file names a host;
  the adapters and the renderer's list of engine hosts are the same; every
  tool reaches the command with pi's own schema and words; no code opens a
  login folder; the image refuses an engine.
- **What rests on the vendor.** That a command's tools stay off is checked at
  every start, and was proven by runs with a real login on two versions of
  Claude Code: 2.1.295, the oldest the adapter takes, and 2.1.358. A later one
  is let in untried and rests on that check. That a plan began to bill is read
  from a field of Claude Code's event stream that its documentation does not
  describe. If the field goes away, QuickReview cannot tell.
- **Terms are the vendor's.** Read them before an adapter ships. Anthropic
  does not allow developers to send requests through a person's plan on that
  person's behalf, and says in the same place that this does not stop a person
  from signing in to the unmodified Claude Code with their own subscription
  (<https://code.claude.com/docs/en/legal-and-compliance>). Starting the
  person's own installed command, on their machine, without touching its
  login, is the second as we read it. That is our reading, not a ruling. The
  same page also says what speaks against it: plan limits "assume ordinary,
  individual usage"; developers building products that interact with Claude
  "should use API key authentication"; running Claude Code "in your products or
  services" needs its Commercial Terms; and Anthropic may enforce this "without
  prior notice".

## Where the facts come from

The behaviour of Claude Code that the design rests on is documented by its
vendor, or was seen by running it:

- flags and output of a run without a screen:
  <https://code.claude.com/docs/en/headless>,
  <https://code.claude.com/docs/en/cli-reference>
- the variables it reads: <https://code.claude.com/docs/en/env-vars>
- tool servers and their time limits: <https://code.claude.com/docs/en/mcp>
- which logins its dollar figure is a bill for:
  <https://code.claude.com/docs/en/costs>
