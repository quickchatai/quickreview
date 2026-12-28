## Running qcr from Claude Code

- Run every qcr command outside the Bash sandbox. Inside it qcr cannot reach the network it needs, and Claude Code's own sign-in is hidden from it. If a sandbox is on, ask the user once, in one line, and run every qcr call that way (the Bash tool's `dangerouslyDisableSandbox: true`).
- A review or scan takes minutes to hours. Start it, then run the call that waits for it (`status` with `--wait`) with the Bash tool's `run_in_background: true` and `timeout: 7200000`, and tell the user they can go on working. When that command ends you get a turn. Report the result only when its output says the run has ended. If the command was stopped at its time limit, printed nothing, or says the run is still `running` (exit 3), start the same wait again and report nothing yet. Asked how it is going, run `status` without `--wait`.
- Where a step asks the user to choose, use the AskUserQuestion tool.
