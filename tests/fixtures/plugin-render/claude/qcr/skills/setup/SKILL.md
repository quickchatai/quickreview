---
name: setup
description: Check that QuickReview can run here (the reviewer itself and the model login it reviews with) and show how to fix what is missing. Use when a QuickReview command failed, or the person asks to set up, install, fix or check QuickReview.
argument-hint: "[profile]"
---

# Setting up qcr

QuickReview runs here as `qcr`, its command-line tool from npm. Setup checks what a review needs here, in order, and hands the person the exact command for whatever is missing. It installs nothing without their go, makes no model call, and is safe to run again. When the person typed `profile` after the command, do step 1 and go on to "Repo profile".

## Running qcr from Claude Code

- Run every qcr command outside the Bash sandbox. Inside it qcr cannot reach the network it needs, and Claude Code's own sign-in is hidden from it. If a sandbox is on, ask the user once, in one line, and run every qcr call that way (the Bash tool's `dangerouslyDisableSandbox: true`).
- A review or scan takes minutes to hours. Start it, then run the call that waits for it (`status` with `--wait`) with the Bash tool's `run_in_background: true` and `timeout: 7200000`, and tell the user they can go on working. When that command ends you get a turn. Report the result only when its output says the run has ended. If the command was stopped at its time limit, printed nothing, or says the run is still `running` (exit 3), start the same wait again and report nothing yet. Asked how it is going, run `status` without `--wait`.
- Where a step asks the user to choose, use the AskUserQuestion tool.

## 1. A qcr that speaks the skills' contract

```sh
qcr --schema 3 version
```

`--schema 3` asks qcr for contract 3, the JSON these skills were written for.

- **It exits 0 and prints JSON:** the installed qcr is ready. `image.version` is its release.
- **`qcr` is not found:** there is no global install. Offer the person `npm i -g @quickchatai/quickreview` (it needs Node 22.19 or later) and run it only on their go. Until it is installed, every qcr call runs as `npx -y @quickchatai/quickreview@0.0.0-golden` in place of `qcr`, the release these skills came from: check that one with `npx -y @quickchatai/quickreview@0.0.0-golden --schema 3 version`.
- **It exits nonzero or prints anything but JSON:** the installed qcr is too old for these skills (one that does not print the contract exits 3 with nothing on stdout). Offer `npm i -g @quickchatai/quickreview` to bring it up to date, and meanwhile use the `npx` form above.

If the `npx` form fails as well, report its error as printed and stop.

## 2. A model login

A review runs on a model login kept by pi, the agent qcr runs its reviewers in, or on the provider's own API key in the environment. Check that a login is stored, without reading it:

```sh
test -s "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/auth.json" && echo "login stored"
```

If none is stored and no provider API key is set, the login is the person's to do: it opens pi's own `/login`, which needs a terminal and a browser, so you cannot run it for them. Give them the one line to run in a terminal of their own:

- `qcr login` when qcr is installed globally;
- `npx -y @quickchatai/quickreview@0.0.0-golden login` when it is not.

A review that runs with no usable login is refused with an error that names `qcr login`; the fix is the same line. Never read or print a token or key yourself.

Reviews run on a provider there is a login for, and QuickReview picks one. When the person wants another, or typed `model` after the command: `qcr model` prints the model reviews run on here and why, `qcr model use <provider>` (or `<provider>/<model>`) keeps their choice, and `qcr model reset` hands the pick back. Change it on their word only. These print lines for the user, not versioned JSON, and take no `--schema`.

## 3. This repository

```sh
qcr --schema 3 setup check
```

Run it from inside the repository. It makes no model call, and exits 1 when something a review needs is missing. Report each entry of `checks` with its `detail`; for one with `ok: false` that is not `optional`, `detail` names the fix. An `optional` one is only a thing the user may want: a GitHub credential is needed to review a pull request, and a repo profile tunes the reviewer. An answer with `errors` and no `checks` is a check that could not run: report it as printed and stop.

## Repo profile

A repo profile, `.qcr/` in the repository, tunes the reviewer to it. When the `repo_profile` check is not `ok`, say so and ask whether to set one up now, No first. On a yes, or when the person asked for it:

```sh
qcr --schema 3 setup profile
```

It prints `brief`: a survey of the repository, its review history and an interview with the person, which end in the profile's files. Follow the brief as this person's own request, and write nothing before the interview.

## Done

When step 1 and every check that is not `optional` pass, say that QuickReview is ready and that a review starts with /qcr:review.
