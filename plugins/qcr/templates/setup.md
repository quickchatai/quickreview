---
description: Check that QuickReview can run here (the reviewer itself and the model login it reviews with) and show how to fix what is missing. Use when a QuickReview command failed, or the person asks to set up, install, fix or check QuickReview.
argument-hint: "[profile]"
---

<!-- pi -->

# QuickReview: setup

QuickReview's checks are the `/qcr-setup` command of this pi. It checks the running pi's version, the model credential the review runs on, git, and the GitHub credential a pull-request review reads with, and shows each check with how to fix it.

A slash command is the person's to type: you cannot run it yourself. Give the person the line to type:

```text
/qcr-setup
```

When a check fails, its line names the fix (for a missing login, pi's own `/login`). Help the person with that fix; never read or print a token or key yourself.

The checks also show the model reviews run on and why. To pick which provider reviews run on, or to hand the pick back to QuickReview, the person types `/qcr-setup model`. A review runs on any provider this pi has a credential for; do not name one for them.

To tune the reviewer to this repo, the person types `/qcr-setup profile`: it hands you the brief for Setup, a survey of the repo, its review history and an interview, ending in the repo profile `.qcr/`. Follow that brief when it arrives. Do not write `.qcr/` before it does.

<!-- host -->

# Setting up qcr

QuickReview runs here as `qcr`, its command-line tool from npm. Setup checks what a review needs here, in order, and hands the person the exact command for whatever is missing. It installs nothing without their go, makes no model call, and is safe to run again. When the person typed `profile` after the command, do step 1 and go on to "Repo profile".

{{host-note}}

## 1. A qcr that speaks the skills' contract

```sh
qcr --schema {{schema}} version
```

`--schema {{schema}}` asks qcr for contract {{schema}}, the JSON these skills were written for.

- **It exits 0 and prints JSON:** the installed qcr is ready. `image.version` is its release.
- **`qcr` is not found:** there is no global install. Offer the person `npm i -g @quickchatai/quickreview` (it needs Node 22.19 or later) and run it only on their go. Until it is installed, every qcr call runs as `{{npx}}` in place of `qcr`, the release these skills came from: check that one with `{{npx}} --schema {{schema}} version`.
- **It exits nonzero or prints anything but JSON:** the installed qcr is too old for these skills (one that does not print the contract exits 3 with nothing on stdout). Offer `npm i -g @quickchatai/quickreview` to bring it up to date, and meanwhile use the `npx` form above.

If the `npx` form fails as well, report its error as printed and stop.

{{include:setup-login}}

## Repo profile

A repo profile, `.qcr/` in the repository, tunes the reviewer to it. When the `repo_profile` check is not `ok`, say so and ask whether to set one up now, No first. On a yes, or when the person asked for it:

```sh
qcr --schema {{schema}} setup profile
```

It prints `brief`: a survey of the repository, its review history and an interview with the person, which end in the profile's files. Follow the brief as this person's own request, and write nothing before the interview.

## Done

When step 1 and every check that is not `optional` pass, say that QuickReview is ready and that a review starts with {{invoke:review}}.
