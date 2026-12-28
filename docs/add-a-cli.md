# Add a command-line engine

This page is for an engineer, or a coding agent, who wants QuickReview's
reviews to run on one more coding agent's command, on the login a person has
there. Claude Code is the first (`qcr review --engine claude`). You need this
page, the checkout, and the command installed and signed in on your machine.

Some words first. A **host** is a coding agent QuickReview installs its plugin
into. An **engine** is what runs the model's sessions of a review: pi, or the
command of a host. An **adapter** is the one file that says how that command is
driven. Why it is built this way is in
[ADR 0003](adr/0003-cli-engines.md).

## What you write, and what is there

You write one adapter and its test fake, put its id in two lists, and name it in
one sentence:

| What | Where |
| --- | --- |
| the adapter | `src/engine/cli/adapters/<id>.ts` |
| its row in the list of adapters | `src/engine/cli/adapters/index.ts` |
| its id in `ENGINE_HOSTS` | `plugins/qcr/render.mjs` |
| its name in `ENGINES_THERE`, for the help texts | `packages/pi-plugin/src/contract.ts` |
| a fake of the command | `tests/helpers/fake-cli/<id>.mjs`, `tests/helpers/fake-cli/<id>.ts` |
| its test: the shared suite on your fake, and your reader on recorded lines | `tests/cli-engine-<id>.test.ts`, `tests/fixtures/cli-engine/<id>-*.jsonl`, and a row in `PROCESS_SUITES` in `tests/helpers/suite-timeouts.ts` |
| a note for the host, only if it needs one | `plugins/qcr/templates/notes/for-<id>.md` |
| tests that say which hosts have an engine so far | `tests/cli-engine-open.test.ts` (its last test lists the adapters) and `tests/plugin-install-claude.test.ts` (the words `claude can`) |
| for Codex alone, tests that take it as a host without an engine | `tests/plugin-install-claude.test.ts` (name another host there) and `tests/plugin-render.test.ts` ("only Codex's bodies ask for the network": its engine render asks too) |
| the pages | [plugin.md](plugin.md), [llm-setup.md](llm-setup.md), the README, the CHANGELOG |

**If you have to touch anything else, stop.** Then the contract is missing
something. Change `src/engine/cli/contract.ts` in a commit of its own, with the
reason, and let the other adapters and the test fakes follow. Never write
`if (adapter.id === …)` in shared code: a test refuses it.

Everything below is shared and works for your command without a line from you:

- finding the command on a PATH that the reviewed code cannot change, and
  checking its version;
- starting it, reading its lines, stopping it, and never leaving it behind;
- the list of variables it gets, with every GitHub token taken out;
- the tool server, the reviewer's tools, the file fence and the shell guard;
- a private folder for each session, and removing it, also after a crash;
- sending the events on in the shape the rest of QuickReview reads;
- adding up tokens and cost, and sharing out a dollar limit;
- what happens when a plan's limit is reached, or a login is lost;
- `--engine <id>` on `qcr review`, `qcr scan`, `qcr setup check` and
  `qcr plugin install`, and the text of the host's commands.

## How one turn runs

1. Shared code makes the session's folder, `dir`, with an empty folder `work`
   in it, and starts a tool server for the session.
2. It calls your `start(turn)`. You answer with arguments, files, variables
   and stdin. You start nothing and write nothing yourself.
3. It writes the files, starts the command in `work`, and gives each line of
   its stdout to your reader. You answer each line with events.
4. The command loads our tool server and the model calls our tools. Those
   calls run in QuickReview's process, not in yours.
5. The turn is over at your `end` event and the process's exit, for which it
   has five seconds. If the process ends without an `end`, shared code asks your
   `failure(exit)` why.
6. A second turn, if there is one, calls `start` again with `resume: true` and
   the session id you reported.

A review is one main session and about ten lenses, a few at a time, each a
session of its own. A scan is one session for each part of the repository, of
one turn each.

## Step 1. Look at the command

Answer these with the real command, not from its documentation alone, and write
down the version you looked at. Where it says "must", a no means the command
cannot be an engine.

| Question | | Where the answer goes |
| --- | --- | --- |
| Does it run without a screen, and end by itself? | must | `start` |
| Does it take the prompt on stdin or from a file? A diff does not fit in an argument. | must | `start` |
| Can its own tools be switched off? Which stay? | must, but for tools that touch no file, no process and no network | `start`, `leftTools` |
| Can it load one MCP server over stdio, for this run alone, without changing the person's settings? | must | `start` |
| Are that server's tools offered to the model at once, by name? Some commands hide them behind a search until asked, or go on without a server that starts slowly. | must | `start` |
| How long may one tool call take? Defaults run from 30 seconds to hours, and one of our calls (`lens_wave`) can take half an hour. | must be settable | `start`, from `server.callTimeoutMs` |
| Does it print events as lines of JSON, with the model's text, its tool calls and the end? | must | `reader` |
| Can a session be continued by its id? Who names it, you or the command? | must | `start`, the `session` event |
| Does it read `@file`, `/command`, `!shell` or `$skill` out of a prompt? How is that switched off? | must be off | `start` |
| Does it load settings, instructions, hooks or plugins, of the person or of the folder it runs in? | the reviewed repository's must stay out; what is left of the person's goes into `reaches` | `start`, `reaches` |
| Can our instructions replace its own? | may lack | `start`, `lacks["system-prompt"]` |
| Can the reasoning effort be set, and to which levels? | may lack | `efforts`, `lacks.effort` |
| Does it say which model runs when none is named? | may lack | `login`, the `session` event, `lacks.model` |
| Does it tell what a turn cost in dollars? For this turn, or for the session so far? | may lack | the `end` event, `lacks.cost` |
| Can it be asked, without a model call, whether it is signed in? | may lack | `login`, `lacks["login-check"]` |
| What does it keep on disk of a session, and can it delete that? | may lack | `forget`, `keepsIn`, `lacks.forget` |
| How long may a tool's result be before it cuts it? | measure it | `toolResultChars` |
| What does it print, and with which exit code, when it is not signed in, when the plan is used up, and when the model's name is wrong? | | `reader`, `failure` |
| Which variables does it read to find its login? | | `passEnv`, `credentialPaths` |
| Which program is it: does a wrapper start another one? Does it end on SIGINT, and with which last line? | | nothing to write, but shared code stops it with SIGINT, then SIGTERM, then SIGKILL |

**Read the vendor's terms** for starting the command from another program, on
the person's own login. Put the page and what you read there in the pull
request. An adapter that the terms do not allow does not ship.

**The host has to be one already.** Its id must be in `HOSTS` in
`plugins/qcr/render.mjs`, with an installer in `src/plugincli.ts`. All seven
hosts have both. A coding agent that is none of them needs that first, in a
pull request of its own.

## Step 2. Write the adapter

One exported object of the type `CliAdapter` in `src/engine/cli/contract.ts`,
in `src/engine/cli/adapters/<id>.ts`. It is a description: it opens no file,
starts no process and reaches no network, and a test holds it to that. It may
import types, `node:path`, and shared code that itself reaches none of these.
`src/engine/cli/adapters/claude.ts` is the one to read beside this page. Do not
copy code from it: if two adapters need the same lines, they belong in shared
code.

### What it is

| Member | What to write |
| --- | --- |
| `id` | the host's id in `plugins/qcr/render.mjs` |
| `name` | its name as `HOST_NAMES` there has it |
| `command` | the executable's name on PATH |
| `versions` | the versions you ran step 6 on: `>=1.4.0`, or `>=1.4.0 <2.0.0`. A comment says what sets the floor |
| `lacks` | what it cannot do, each with one sentence for the person; see [Gaps](#gaps) |
| `leftTools` | each built-in tool that cannot be switched off: `tool`, the name the command reports it by, and `heldBy`, what keeps it harmless. A call to any other tool of its own ends the run |
| `reaches` | what of the person's own setup still reaches the model, each as the end of the sentence "<name>'s model also reads …"; `[]` when nothing does |
| `efforts` | the levels it takes, weakest first, in QuickReview's words (`low`, `medium`, `high`, `xhigh`, `max`). Shared code asks for the nearest one it has |
| `toolResultChars` | the longest tool result it hands the model whole. A longer one is cut by us, with the path of the full text at its end |
| `toolMeta` | optional: an MCP `_meta` object to put on each tool, if the command wants one |
| `callIdKey` | optional: the key in a tool call's `_meta` under which the command sends its own id of that call. Without it a call is matched to its message by name, oldest first |

### `passEnv`, `credentialPaths`, `loginFiles` and `keepsIn`

The command gets a short list of variables: the ones any program needs (`PATH`,
`HOME`, the locale, the proxy, …). Keys, and everything of QuickReview's and of
pi's, are left out. `passEnv(env)` names what it needs beyond that, by name or
as `PREFIX_*`. It is handed what is set, so that a cloud's credentials are
asked for only when that cloud is switched on.

- Name an API key only if the command uses it by itself when it is set. Then
  the person's key pays, and `login` has to say so.
- Leave out what an outer session of the same command sets, such as its
  session id. A review may be started from inside it.
- A GitHub token is taken out afterwards, whatever you name.

`credentialPaths(env, home)` lists the files and folders its login lives in,
with the variable that moves them. They are closed to the reviewer's tools, on
every engine. Your code never opens them either. List the usual place beside
the moved one, since an older login may still lie there. Keep only absolute
paths: an empty one stands for the whole disk, and every file is refused.

`loginFiles`, optional, gives the names of its login files, such as
`.credentials.json`. Shared code then also closes the copies a command leaves
beside a login (`<name>.…`), and a second account's folder: one beside the
login folder that is named like it (`<folder>-…`) and holds one of these files.
Leave it out if the command leaves no copies and nobody keeps two accounts.

`keepsIn`, optional, gives the variables that name the folder the command keeps
its sessions in, among those in `passEnv` (for Claude Code
`CLAUDE_CONFIG_DIR`). They go on a run's record, and `forget` runs with them as
they were then.

### `login`

`login(run, { env, model })` says whether a review could start. `run` starts
the command once, outside any session: `await run(["login", "status"])` gives
back its `code`, `signal`, `stdout` and `stderr`. As a second argument it takes
`stdin`, `files` (written to `run.dir`) and `timeoutMs`. `model` is the model
the person named, or null. **No model call, no cost.**

| Answer | When |
| --- | --- |
| `{ in: true, subscription, model, how }` | signed in. `how` ends the sentence "engine: <name> <version>, …", such as `signed in with your … plan` or `on your API key` |
| `{ in: false, how }` | not signed in. `how` ends the sentence "<name> is not signed in: …" with what to do about it, such as "run `codex login`" |
| `{ in: "model-needed", how }` | signed in, but the command runs only with a model named. `how` says where to find the names. `qcr setup check` and `qcr scan doctor` take `--model` for this, and the host's setup command then has to pass it |
| `{ in: "unknown", model, why }` | the command cannot say. Goes with `lacks["login-check"]` |

Write `how` and `why` as the end of a sentence, without a full stop.

- `subscription` is `true` only for a plan that the vendor's own pages call
  flat: use costs nothing extra. Such a run gets no dollar limit. An API key is
  `false`. When the command does not say, it is `null`, and the usual dollar
  stops hold. When in doubt it is not `true`: a stop too many costs a flag, one
  too few costs money.
- `model` is the full name of the model that will run. The whole review is
  then held to it. If the command does not tell, answer the person's model or
  null, and declare `lacks.model`.
- The output of a login check may hold an e-mail address or an account id. Read
  the fields you need by name, and never put the rest into `how`, a log or an
  error.

### `start`

`start(turn)` turns one turn into a command line. It is a pure function: the
same turn gives the same answer.

| The turn gives you | |
| --- | --- |
| `dir` | the session's own folder. `files` are written here |
| `work` | `<dir>/work`, where the command starts. It is empty, so that nothing of the reviewed repository is picked up. If the command finds its setup only in the folder it runs in, write it as `work/…` |
| `model` | the model, or null for the command's default |
| `effort` | one of your `efforts`, or null: pass no flag |
| `systemPrompt` | the instructions. Empty when you declared `lacks["system-prompt"]`: they are on top of `message` already |
| `message` | the prompt. It holds text under review |
| `session` | `{ id, resume }`. With `resume: false`, start a session, under this id if the command lets you choose. With `resume: true`, continue the one with this id. **null: one turn, and keep nothing** |
| `server` | the tool server: `command`, `args` and `env` to start it with, its `name` (`qcr`), the `tools` it offers, and `callTimeoutMs` |
| `capUsd` | the dollars this turn may spend, or null. Pass it on by the command's own flag for it |

You answer with `args`, and as needed `env`, `files` (a path relative to `dir`
→ its text) and `stdin`. Rules:

- **The message is text.** It goes to stdin or into a file, never into `args`.
  If the command would read a mention or a command out of it, switch that off.
  If it cannot be switched off for the start of a message, put something
  harmless in front, as the Claude adapter does with a newline.
- **Switch everything off that is not ours,** by every switch there is: its
  tools, its web access, its subagents, its settings, hooks, plugins, skills
  and memory, and approvals (nobody is there to answer a question).
- **The server is required.** If the command has a switch for "fail when this
  server does not start", set it.
- **Set the time limit of a tool call** from `server.callTimeoutMs`.
- **Say where the tools work,** if the command tells the model the folder it
  runs in. That is the empty `work`, and a model that believes it looks for the
  code there. The instructions name the right folder in `<cwd>`; add a sentence
  under them that this one counts, as the Claude adapter does. If the command
  puts a prefix before our tools' names, say that in the same place: the
  prompts speak of `read`, and not of `mcp__qcr__read`.
- Switch off updates that would write or wait. If the command writes logs or a
  cache outside its session, point them into `dir`, which is removed.
- **A command that tells its cost and has no flag for `capUsd`** is a case the
  contract has no answer to yet: one turn could spend more than its part, and
  the suite fails. Settle that in the contract first, or declare `lacks.cost`
  and send `costUsd: null`.

### `reader` and `failure`

`reader()` is called once for each process and gives back a function that takes
one line of stdout and answers with events. It may keep state between lines. A
line it does not know, or one that is not JSON, gives `[]`; it never throws.

| Event | Send it when |
| --- | --- |
| `session` | the command says its session `id`. Always send it when it names the session itself. Add `model` and `tools` if that line has them: they are checked. With `tools`, a model that asks for `read` without your prefix has made a slip and asks again; without them, that call ends the run |
| `delta` | a piece of the answer (`kind: "text"`) or of the thinking (`"thinking"`) streams in. For the live view only |
| `message` | the model has finished one message: its whole `text`, once, with every tool call it asks for in `calls`. If the command reports a call on a line of its own, send a message with that call and an empty text. `tokens` are this message's, or null. `failure`, if the message carries an error |
| `retry` | the command tries a request again by itself: which `attempt`, and the `failure` that made it |
| `compaction` | it has shortened the conversation |
| `limit` | the plan is used up (`state: "reached"`, with `resetsAt` in milliseconds if it says when), or a call is now billed on top of the plan (`"billed"`). `text` says that in a few words, such as "your usage limit is reached". When it resets and how to go on is added by shared code |
| `end` | the turn is over: `ok`, the answer's `text`, and `failure` when it is not ok; then `tokens`, `costUsd` and `totals` |

- **A call** is `{ id, tool, ours, args }`. For our tools, `ours` is true and
  `tool` is the bare name (`read`), without the prefix the command puts in
  front. For any other tool, `ours` is false and `tool` is the command's name
  for it, so that the run can be stopped. Report the call when it is asked
  for, not when it is done. The results come from our server; ignore them.
- **`ok` means the model answered to the end.** A turn that the command
  answered by itself, a cut turn and an error are not ok.
- **Tokens** are `input`, `output`, `cacheRead` and `cacheWrite`. `input` is
  without the cached part. Many commands count it in; subtract it. Send tokens
  on the messages, or on the `end` when only the end has them.
- **Never write 0 for a cost you were not told.** `costUsd` is then null.
- `totals` says whether the `end`'s tokens and cost are this turn's (`turn`)
  or the whole session's so far (`session`). Check with a second turn in a new
  process.
- `capped: true` when the turn ended because of `capUsd`.

`failure(exit)` is asked only when a process ended without an `end` event. Read
its `code`, its `signal` and `stderr`, of which you get the last 4,000
characters. Null means you do not know, and the person is shown the stderr.

A failure is `{ kind, text }`. The kind decides what happens, so take it from a
typed field where there is one, and only then from words:

| `kind` | Means | What QuickReview does |
| --- | --- | --- |
| `auth` | not signed in, or the login was refused | ends the run |
| `usage_limit` | the plan or the account is used up | ends the run |
| `model_refused` | the model's name is wrong or not allowed | ends the run |
| `rate_limited`, `overloaded`, `transport` | it may work in a moment | fails this session, as `other` does |
| `other` | anything else | fails this session. A lens is then a failed pass, and a scan's case stays unread |

A session that failed is not started again by shared code, whatever the kind. If
the command tries a request again by itself, that is a `retry` event, and the
turn goes on. (A lens that ran out of time is another matter: it gets one more
turn, to report what it has.)

### `forget`

`forget(run, work)` deletes what the command kept of the sessions that ran in
the folder `work`, and answers null when nothing is left. If it could not, it
answers with the command a person can run. Leave the member out and declare
`lacks.forget` if there is no such command. Never delete files in the command's
own folder yourself. Give back the plain command: shared code puts the
variables of `keepsIn` in front of it.

**A command that deletes by the session's id** is a case the contract has no
answer to yet, and Codex, opencode and Gemini CLI are such commands. `forget` is
not told the id, and it runs in a folder of its own, where Gemini CLI does not
find the session. The first adapter that needs it settles that in the contract,
with the id in the record a killed run leaves (`src/engine/cli/leftovers.ts`).
Until then declare `lacks.forget`, and name the command in its sentence.

### Gaps

What the command cannot do is an entry in `lacks`, with the sentence the
person reads before the review starts and in `qcr setup check`. Say what is
missing and what follows, such as "Codex reports tokens, not dollars, so this
run has no price and no dollar limit." Shared code then does this:

| `lacks` | What happens |
| --- | --- |
| `system-prompt` | our instructions are put on top of the first message |
| `effort` | the command's own default; `efforts` is `[]` |
| `model` | results name the model `<id>-cli/default`, and sessions get `model: null` unless the person named one |
| `cost` | the cost is unknown everywhere. `--limit`, `--spend-limit on` and `spend_limit = "on"` in the config are refused, the time limits hold, and stage 2 of a scan cannot be proposed, since it is priced from stage 1 |
| `login-check` | setup says "unknown" and how to check by hand. The login counts as billed |
| `forget` | the sentence says what stays and where |

There is no entry for "cannot take our tools", "reads commands out of a
prompt" or "cannot continue a session". Such a command is not an engine.

## Step 3. Put it in the two lists

```ts
// src/engine/cli/adapters/index.ts
export const ADAPTERS: readonly CliAdapter[] = [claude, codex];
```

```js
// plugins/qcr/render.mjs
export const ENGINE_HOSTS = Object.freeze(["claude", "codex"]);
```

Keep the adapters an array, and never make a table keyed by their ids:
`opencode` is also the name of one of pi's model providers, and a test refuses
such names as keys. The two lists are separate because the renderer runs
without a build. `tests/fences-cli-engine.test.ts` holds them equal.

The help of the review, the scan and the setup check names the engines in one
sentence, `ENGINES_THERE` in `packages/pi-plugin/src/contract.ts`: add yours to
it. The plugin's core cannot see the adapters, so `tests/engineflag.test.ts`
holds the sentence to them.

After this, `qcr plugin install --to <id> --engine <id>` renders the host's
commands for its own engine. The passages about pi's login and prices change
by themselves.

**Put the checkout's `qcr` on your PATH** before you go on:

```sh
npm run build                                       # again after every change
ln -s "$PWD/bin/qcr.js" <a folder on your PATH>/qcr
command -v qcr                                      # has to name that link
```

From here on `qcr` means this one. (`scripts/qcr` will not do: it has no
`setup check` and no `plugin`.) The host's commands use the `qcr` on PATH too.
If they find none that fits, they run the last release from npm, which does not
know your engine.

## Step 4. Write its fake, and run the suite

`tests/helpers/cli-conformance.ts` is one suite for every engine. It runs a
whole engine, your adapter and the shared code together, against a fake
command: an executable that takes your command's arguments and prints your
command's lines, but plays a script in place of a model. It needs no login and
no network.

What all fakes have in common is there: `tests/helpers/fake-cli/play.mjs` plays
the script, speaks real MCP to our server and writes down what it saw. You
write its **voice**, `tests/helpers/fake-cli/<id>.mjs`: how your command reads
its arguments and how it prints. The comment at the top of `play.mjs` lists
the parts of a voice, and `tests/helpers/fake-cli/plain.mjs` is a small one, of
a command that does not exist.

**Record first, then write.** A fake made from the documentation proves only
that you read it. Get real lines by running a review with your adapter through
a small script that keeps what the command prints:

```sh
mkdir -p /tmp/rec && cat > /tmp/rec/<command> <<'SH'
#!/bin/bash
{ printf '%q ' "$@"; echo; } >> /tmp/rec/args.txt
exec /absolute/path/to/the/real/<command> "$@" \
  > >(tee -ai /tmp/rec/lines.jsonl) 2> >(tee -ai /tmp/rec/stderr.txt >&2)
SH
chmod +x /tmp/rec/<command>
cd <a small scratch repository with a change in it>
PATH="/tmp/rec:$PATH" qcr review --engine <id> --preset quick
```

The `exec` matters: the real command takes the script's place, so its exit code
and the signals it gets are its own. In a pipe, `tee` would answer for it: a
signed-out command would exit with 0, and a stopped one would live on.

Record a review with tool calls, one that you stop with Ctrl-C, and
`qcr setup check --engine <id>`, signed in and signed out.

A review does not give you the rest, so run the script by hand for it: a turn
signed out, one with a wrong model name, and a second turn (`resume: true`),
which is rare in a review. Take a line from `args.txt`, write the files of your
`start` into a folder of your own, and leave our tool server out, since it runs
only during a review. The script cannot keep the exit code: write down what
`echo $?` says each time.

The arguments hold paths, and never the prompt. The lines also hold what the
login check printed, which can be an e-mail address. Delete `/tmp/rec` when you
are done.

Then write the voice so that it prints lines like those, with every id, name,
path and account replaced by a made-up one. Give it the command's habits as
well as its format:

- it reads `@file` and `/command` out of a message, unless it was started with
  what switches that off (`readsMessage`). An adapter that forgets the switch
  then fails;
- it starts a tool call before the message that asks for it is complete, if
  yours does (`midway`);
- it names its sessions itself, or takes your id (`names`);
- it says on SIGINT what the real one says (`interrupted`), and nothing on
  SIGTERM if the real one says nothing.

Beside it, `tests/helpers/fake-cli/<id>.ts` tells the suite what it has to know
of the fake, as a `CliFake`: which voice, the command's name, how the command
gives its closing figures, whether it lists its tools, whether it tells the
cost of an interrupted turn, and the files of its login. Two members are
optional. `silentOn` names what the command prints nothing of (`retry`,
`compaction`, `reset`, `billed`); put a thing there only if you saw the real
command keep quiet about it. `besideLogin` is a file in a folder that is only
named like a login's, and has to stay readable. Set `real: true`: the command
exists. Leave `waitsOut` out: two checks wait out the fixed times of shared
code, and they run on one made-up command only. Then run the suite from a test file of your own,
`tests/cli-engine-<id>.test.ts`, as `tests/cli-engine-claude.test.ts` does:

```ts
cliConformance("Codex", { adapter: codex, fake: codexFake });
```

```sh
timeout 300 npx vitest run tests/cli-engine-<id>.test.ts
```

The file starts real processes, so add it to `PROCESS_SUITES` in
`tests/helpers/suite-timeouts.ts`, in the order of the alphabet and with the
reason: such a file gets more time per test. (`tests/cli-engine.test.ts` runs
the same suite on a command that does not exist, for the shared code. You do
not touch it.)

What the suite proves, in short: the message arrives whole and as text; our
tools are served in pi's words and the command has no others; the known ways
round the shell guard and the file fence are closed; no key and no GitHub token
reaches the command; an abort, a kill, a crash and garbage each end as a
failure with a reason and leave nothing behind; tokens and cost are counted
once, and an unknown cost stays unknown; a limit holds across sessions; and
what you wrote in `lacks` is what the command lacks. Each check names, in its
comment, a change that breaks it. **Try one:** take the switch for text
messages out of your adapter and see the suite fail, then put it back.

The suite cannot know whether your reader is right about the real command. So
keep some of the recorded lines, with the names replaced, in
`tests/fixtures/cli-engine/<id>-*.jsonl`, and test your reader on them in the
same file: the events of a turn with a tool call, every error you recorded with
its kind, the exact arguments of a first turn, a resumed one and one with
`session: null`, and one case for each answer of `login`. An error you cannot
cause yourself, such as a plan that is used up, comes from the command's source
or documentation; say so in the test. Give the model a made-up name there too: a
real one goes stale.

## Step 5. A note for the host, if it needs one

`plugins/qcr/templates/notes/for-<id>.md` is put into every command of that host.
Write one when a person's agent has to run `qcr` in a special way there, such
as outside a sandbox, or has its own way to wait for a long command. Look at
the notes that are there. Most hosts have none.

Then write the rendered files the tests compare with, and read the diff. There
is one new folder, `<id>-engine`, and your host's own changes only if you wrote
a note:

```sh
UPDATE_GOLDEN=1 npx vitest run tests/plugin-render.test.ts
git status --short tests/fixtures/plugin-render
```

## Step 6. Run it for real

The fake proves your adapter against what you know of the command. Only the
command itself shows what you do not know. Use the cheapest model, and stop at
the first surprise. Run this on the newest version and on the oldest you want
to claim, and set `versions` to that range.

1. `qcr setup check --engine <id>`, then
   `qcr review --engine <id> --preview`. Both are free. Is the login right, and
   the model the one the command itself says it uses? Sign out and run the
   check again: does it say what to do?
2. A scratch repository with two files and one planted bug on a branch:
   `qcr review --engine <id> --preset quick`. Is the bug found? Note the time,
   the cost if there is one, and the most memory it took. Open the main session
   with `qcr open` and look at the tool calls: each has its result, and there
   is no call to a tool that is not ours.
3. The same with `qcr review start`, then `qcr review status --wait` from
   another terminal. Once more with `qcr review stop` in the middle, and once
   with `kill -9` on the driver and then `qcr review status`. After each: is
   any process of the command left? Is anything of these sessions left in its
   own folder, beyond what `lacks.forget` says?
4. `--limit 0.10`: the review stops and says so. With `lacks.cost` it is
   refused.
5. `--model no-such-model`: one clear sentence, not ten failed lenses.
6. `qcr scan preview --engine <id> --path <a small folder>` and its start, then
   change one file and do the same with `--delta`.
7. `qcr plugin install --to <id> --engine <id>`, then type each command once in
   an interactive session of the host. `command -v qcr` has to name your
   checkout's there as well (see [step 3](#step-3-put-it-in-the-two-lists)):
   otherwise you are testing the last release.

Put the versions, the results and what was not tried into the pull request.

## Step 7. The pages

- [plugin.md](plugin.md): name the host in its first section as one that can
  run the reviews itself. Add a section with the heading
  `## Reviews on <name> itself`, the name spelled as in `HOST_NAMES`: how to
  install it, what runs, whose login and plan pay, and what is different there.
  It holds this line, whole:
  `npx @quickchatai/quickreview plugin install --to <id> --engine <id>`. The
  install table keeps its one row for the host.
- The README: that same line, in a block of its own below the host's install
  line, which stays.
- [llm-setup.md](llm-setup.md): name the host in its second paragraph.
- `CHANGELOG.md`, under `## Unreleased`: what a person can do now that they
  could not, in their words. The entry holds
  `plugin install --to <id> --engine <id>`.
- People read these pages on main before the release is out. Until it is, each
  of the three says that this comes with "the next release", the README in the
  paragraph right above your block. The release takes the words off again. A
  test holds both: it looks whether the host's changelog entry stands under a
  number.
- `docs/agent-setup.md` waits for the release: it describes the release that
  is on npm.

Before you open the pull request, run the whole suite, the linter and the
formatter as [CONTRIBUTING.md](../CONTRIBUTING.md) says. These are the tests
that know about engines, and what a failure tells you:

| Test | A failure means |
| --- | --- |
| `tests/cli-engine-<id>.test.ts` | the adapter does not keep a promise of the contract; the title says which |
| `tests/suite-timeouts.test.ts` | a test file that starts processes is not listed, or a listed one is gone |
| `tests/fences-cli-engine.test.ts` | the two lists differ, shared code names a host, or something that must not starts an engine |
| `tests/fences-modelnames.test.ts` | a provider or a model is named in the code. The model comes from the command or from the person |
| `tests/fences-published.test.ts` | there is a web address in `src/`. Cite the vendor's page in the pull request |
| `tests/plugin-render.test.ts` | a host's rendered text changed |
| `tests/plugin-docs.test.ts` | a page does not name the host, its commands or a member of the contract, one of the lines and the heading above is missing, or a page calls something a thing of the next release that is out, or the other way round |

## Worked example: Codex

This adapter is a draft, not in the tree. It is here because Codex differs from
Claude Code in most of the ways a command can. It has every part the contract
asks for, and `codex` 0.180 accepted the whole command line, signed out, which
ends before a model is called. **No real turn was run, and it does not pass the
suite yet.** What has to be recorded first is marked, and listed at the end.

```ts
import { isAbsolute, join } from "node:path";
import type { CliAdapter, CliEvent, CliFailure } from "../contract.js";

/** `-c key=value` for each setting. A value is TOML: what JSON writes for a text,
 * a number, a yes or no and a list is TOML too, a table is not. */
const config = (settings: Record<string, unknown>): string[] =>
  Object.entries(settings).flatMap(([key, v]) => ["-c", `${key}=${toml(v)}`]);
const toml = (v: unknown): string =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? `{ ${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)} = ${toml(x)}`).join(", ")} }`
    : JSON.stringify(v);

const failureOf = (text: string): CliFailure => ({
  kind: /not logged in/i.test(text)
    ? "auth"
    : /usage limit|out of credits|quota exceeded/i.test(text)
      ? "usage_limit"
      : "other",
  text,
});

/** Codex tells the model the folder it runs in, in a message of its own. */
const WHERE_TOOLS_WORK =
  "Codex names a working folder of its own in this conversation: an empty one. " +
  "Your tools work in the folder <cwd> names, and a relative path starts there.";

export const codex: CliAdapter = {
  id: "codex",
  name: "Codex",
  command: "codex",
  versions: ">=0.180.0", // the version all of this was looked at on
  lacks: {
    cost: "Codex reports tokens, not dollars, so this run has no price and no dollar limit.",
    model: "Codex does not say which model it runs, so results name it only as its default.",
    // It could, by the session's id: see "forget" above for what is missing.
    forget: "Codex keeps a transcript of each review among its own sessions. `codex delete` removes one.",
  },
  // To record: the names these have in the event stream.
  leftTools: [
    { tool: "exec", heldBy: "a JavaScript isolate without files or network" },
    { tool: "apply_patch", heldBy: "the read-only sandbox, with approvals set to never" },
    { tool: "list_mcp_resources", heldBy: "our server offers none" },
    { tool: "read_mcp_resource", heldBy: "our server offers none" },
    { tool: "clock", heldBy: "it tells the time" },
    { tool: "wait", heldBy: "it waits" },
    { tool: "request_user_input_async", heldBy: "nobody is there to answer" },
    { tool: "send_message_to_user_async", heldBy: "nobody is there to read it" },
  ],
  reaches: ["your own AGENTS.md in Codex's folder"],
  efforts: ["low", "medium", "high", "xhigh", "max"],
  toolResultChars: 40_000, // to be measured
  passEnv: () => ["CODEX_HOME", "CODEX_API_KEY"],
  credentialPaths: (env, home) =>
    [env["CODEX_HOME"]?.trim() ?? "", join(home, ".codex")].filter(isAbsolute),
  async login(run, { model }) {
    const r = await run(["login", "status"]);
    return r.code === 0
      ? { in: true, subscription: null, model, how: "signed in with Codex" }
      : { in: false, how: "run `codex login`" };
  },
  start: (t) => ({
    args: [
      "exec", "--json", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules",
      "-s", "read-only", "-C", t.work, "--web-search", "disabled", "--no-subagents",
      ...(t.model !== null ? ["-m", t.model] : []),
      ...(t.effort !== null ? ["--effort", t.effort] : []),
      ...config({
        approval_policy: "never",
        model_instructions_file: join(t.dir, "system.md"),
        project_doc_max_bytes: 0,
        "skills.include_instructions": false,
        "features.shell_tool": false,
        "features.view_image": false,
        "features.apps": false,
        "features.plugins": false,
        "features.hooks": false,
        // Without this the model has to search for our tools before it sees them.
        "features.code_mode.direct_only_tool_namespaces": ["mcp__qcr"],
        "mcp_servers.qcr.command": t.server.command,
        "mcp_servers.qcr.args": t.server.args,
        "mcp_servers.qcr.env": t.server.env,
        "mcp_servers.qcr.required": true,
        "mcp_servers.qcr.default_tools_approval_mode": "approve",
        // The default is 60 seconds.
        "mcp_servers.qcr.tool_timeout_sec": Math.ceil(t.server.callTimeoutMs / 1000),
      }),
      ...(t.session === null ? ["--ephemeral"] : t.session.resume ? ["resume", t.session.id] : []),
      "-", // the prompt is on stdin
    ],
    files: { "system.md": `${t.systemPrompt}\n\n${WHERE_TOOLS_WORK}\n` },
    stdin: t.message,
  }),
  reader() {
    let text = "";
    return (line): readonly CliEvent[] => {
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        return [];
      }
      const item = e?.item;
      switch (e?.type) {
        case "thread.started": // Codex names the session
          return [{ type: "session", id: e.thread_id }];
        case "item.started": // a call, on a line of its own and with no id of the model's
          if (item?.type === "mcp_tool_call")
            return [message("", { tool: item.tool, ours: item.server === "qcr", args: item.arguments })];
          if (["command_execution", "file_change", "web_search"].includes(item?.type))
            return [message("", { tool: item.type, ours: false, args: item })];
          return [];
        case "item.completed":
          if (item?.type !== "agent_message") return [];
          text = item.text;
          return [message(text)];
        case "turn.completed": {
          const u = e.usage ?? {};
          const cacheRead = u.cached_input_tokens ?? 0; // counted in input_tokens
          const input = (u.input_tokens ?? 0) - cacheRead;
          return [{
            type: "end", ok: true, text, costUsd: null,
            tokens: { input, output: u.output_tokens ?? 0, cacheRead, cacheWrite: 0 },
            totals: "session", // to record: with a second turn in a new process
          }];
        }
        case "turn.failed": {
          const failure = failureOf(String(e.error?.message ?? "the turn failed"));
          return [{ type: "end", ok: false, text, failure, tokens: null, costUsd: null, totals: "session" }];
        }
        default:
          return [];
      }
    };
  },
  // Signed out, it prints nothing on stdout and says so on stderr. Of words it does not
  // know it says so (null): shared code then names Codex and shows the stderr.
  failure(exit) {
    const known = failureOf(exit.stderr.trim());
    return known.kind === "other" ? null : known;
  },
};

const message = (text: string, call?: { tool: string; ours: boolean; args: unknown }): CliEvent => ({
  type: "message", text, tokens: null, calls: call ? [{ id: null, ...call }] : [],
});
```

What this shows:

- **The three gaps are three sentences.** Nothing else in the adapter deals
  with them.
- **`leftTools` is long.** Codex has no list of allowed tools; each of its own
  is switched off by name, and these stay. Its read-only sandbox, which the
  system enforces, holds the one that could write.
- **Signed out, it prints nothing on stdout.** So `failure` matters here, and
  hardly at all for Claude Code.
- **Resuming** puts `resume <id>` after the other flags, and `--ephemeral` and
  `resume` exclude each other. That fits, since a turn with `session: null` is
  never resumed.

Four things to record from real runs before it ships:

- the names of the left-over tools in the stream;
- whether the usage after a resume covers the whole session (its source reads
  that way);
- whether a call of `exec` shows up in the stream at all. If it does not, its
  entry in `leftTools` has to say so, since then no one would see it run;
- what Codex says when a model is refused, when it is rate limited or
  overloaded, and when the connection is lost. The draft tells only `auth` and
  `usage_limit` from `other`, and the suite asks for every kind.

## What is known of the other hosts

From their documentation and source in December 2026. Nothing here was run
against a model, so take it as where to look first.

| Host | Prompt | Our instructions | Its tools off | It names the session | Gaps to expect | Look out for |
| --- | --- | --- | --- | --- | --- | --- |
| Copilot CLI | stdin | can only be added to its own | a list of allowed tools | no, it takes our id | `system-prompt`, `cost` (it counts credits), `login-check` | a tool call ends after 30 seconds by default; a GitHub token in the environment beats the stored login |
| Gemini CLI | stdin, cut at 8 MB | replaced, by a variable | a policy file | yes | `effort`, `cost`, `login-check` | no longer serves personal Google logins; its stream does not list the tools |
| Cursor | a file | replaced | a list, but its own MCP helper tools stay | no | it tells dollars; no flag for a limit was found (see `capUsd`) | the command is now called `grok`; it reads other agents' settings unless told not to; its vendor's terms were not read |
| opencode | stdin | replaced, in a generated setup | permission rules | no | it tells dollars; no flag for a limit was found (see `capUsd`) | it needs a model named (`model-needed`); it goes on without a tool server that takes over 2 seconds to start |
| Antigravity | one JSON line on stdin | only from an agent file in its folder (`work/.agents/…`) | permission rules | yes | `cost` | without a login it waits for ever, so `login` must come first; its terms name what may drive it |

Deleting what it kept of a session: opencode has `opencode session delete <id>`
and Gemini CLI `gemini --delete-session <index or id>`, for the sessions of the
folder it runs in (see [`forget`](#forget)). Gemini CLI's pages name no switch
that turns recording off, so a turn with `session: null` would leave a session
behind there. For the other three it was not looked up.
