# Architecture decisions

The decisions that shape this repository and would surprise a reader of the
code without their reasons. Each record is short: what was decided, why, and
what was rejected. A record's front matter says whether the tree already
matches it (`built:`). New records take the next number; a reversed decision
keeps its file and is marked `superseded by` the record that replaced it.

| ADR                                 | Decision                                                                                                                                                                                                                                                                                      |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [0001](0001-plugin-and-app-nest.md) | The plugin and the app nest: the plugin is what plain pi needs to review, the app is the managed product around it, and each works without the one outside it. Amended: one skill source renders the plugin's skills and every host plugin's, and host plugins run `qcr`, installed from npm. |
| [0002](0002-model-route.md)         | The model route: a review runs on any provider pi supports, on the credential the person has. The route is resolved once per run where pi is, an unpinned spec is an empty model, the newest version is picked under a guard, and the tiers are `light`, `standard` and `deep`.               |
| [0003](0003-cli-engines.md)         | CLI engines: a review or a scan may run on the command of a coding agent the person already has, on their login there. The seam is the session, the reviewer's tools are ours, one adapter per command, what a command cannot do is stated, and a run with no dollar limit is a choice.       |

The structural invariants that code and tests enforce are listed in
[`AGENTS.md`](../../AGENTS.md#invariants-an-agent-must-never-break); the words
these records use are defined in [`CONTEXT.md`](../../CONTEXT.md).
