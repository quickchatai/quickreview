# selfimprove

This is a portable Agent Skill (agentskills.io format) that runs QuickReview's whole-repo scan in a loop: scan, fix, review, re-scan, for N fix rounds. N defaults to 2.

## Install

**From the next release.** `qcr` 1.8.1, the one on npm, has neither the command below nor contract 3, which this folder's skill needs. Until then, the folder at the tag [`v1.8.1`](https://github.com/quickchatai/quickreview/tree/v1.8.1/skills/selfimprove) is the one that goes with it.

The first way is QuickReview's own installer. It adds the loop as a command beside review, scan and setup, updates it with each release, and needs no copying ([docs/plugin.md](../../docs/plugin.md)):

```sh
npx @quickchatai/quickreview plugin install --to <host>   # claude, codex, copilot, cursor, opencode, gemini, antigravity or all
```

This folder is for everything else: a CLI the installer does not know, or a copy a repository keeps for itself. The skill is the whole `skills/selfimprove/` directory. Copy or symlink it into the location your CLI reads:

| CLI | Skill location | Invoke |
|---|---|---|
| Claude Code | `.claude/skills/selfimprove/` or `~/.claude/skills/` | `/selfimprove 3` |
| Codex | `.agents/skills/selfimprove/` or `~/.agents/skills/` | `$selfimprove 3` |
| opencode | `.agents/skills/` or `.claude/skills/` (also `.opencode/skills/`) | copy `commands/selfimprove.md` to `.opencode/commands/` for `/selfimprove 3`; otherwise ask for the selfimprove skill by name |
| pi | `.agents/skills/` or `~/.agents/skills/` | `/skill:selfimprove 3`, or copy `commands/selfimprove.md` to `~/.pi/agent/prompts/` for `/selfimprove 3` |

`commands/selfimprove.md` is a thin prompt wrapper for clients that want a separate command file. It uses `$ARGUMENTS`, which every one of these clients supports.

## Before you start

You need a `qcr` on `PATH` (`npm i -g @quickchatai/quickreview`) that knows the contract the skill was written for: it does when `qcr --schema 3 version` prints JSON. Run the skill from inside the checkout it should improve, or a worktree of it, or name that checkout with `QCR_REVIEWED_REPO`. The scan runs where `[scan] sandbox` in your config says, on the model login `qcr` has. To run it on a coding agent's own login instead, use the installer above.

## Subagents

The skill delegates fixers and reviewers when the client can (Claude Code, Codex, opencode, or pi with a subagent extension). Otherwise it works serially, and the review is a separate fresh pass over the diff.

## Explicit invocation only

The skill spends money on scans, so it is meant to run only when you ask for it:

- **Claude Code, Copilot CLI, Cursor, opencode, Antigravity and pi:** `disable-model-invocation: true` in the frontmatter stops them starting it on their own.
- **Codex:** `agents/openai.yaml` turns implicit invocation off.
- **Other clients:** they ignore both settings, and the skill body tells the agent to run only when invoked by name.

`disable-model-invocation` is a client extension, so a strict Agent Skills validator will flag it.

## Changing it

`SKILL.md` and `references/` are rendered. Their source is the one the host plugins are made from, `plugins/qcr/templates/selfimprove.md` and `plugins/qcr/templates/selfimprove/references/`. Change it there, then write the copy:

```sh
node plugins/qcr/render.mjs skill            # writes SKILL.md and references/
node plugins/qcr/render.mjs skill --check    # only checks the copy
```

`tests/plugin-render.test.ts` fails while the two differ. This README, `agents/` and `commands/` are written by hand.
