## Which qcr to run

Every call here is written `qcr --schema {{schema}} …`. `--schema {{schema}}` asks qcr for contract {{schema}}, the JSON this skill was written for: every payload leads with the `schema_version` the contract names, and the flag implies `--json`. Never call qcr without it, and never read fields from a payload you did not get this way.

Before the first call, check the qcr on this machine:

```sh
qcr --schema {{schema}} version
```

If it exits 0 and prints JSON, go on. If `qcr` is not found, exits nonzero or prints anything but JSON, it is missing or older than this skill. Offer the user `npm i -g @quickchatai/quickreview` (it needs Node 22.19 or later), run it only on their go, and stop if they say no.
