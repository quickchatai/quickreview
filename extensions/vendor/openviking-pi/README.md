# openviking-pi — vendored, patched fork

The OpenViking pi extension our sessions load. Vendored, not depended on:
upstream ships it as an `examples/` directory, not a package, and we need thirteen
behaviour changes that upstream has no reason to make.

| | |
|---|---|
| Upstream | `github.com/volcengine/OpenViking` |
| Path | `examples/pi-coding-agent-extension` |
| Tag | `v0.4.15` |
| **Base commit** | **`d436baa23c83938b22bb0aab08b0ce48568b5ff4`** |
| Licence | Apache-2.0 (`LICENSE`, `NOTICE`) — the OpenViking *server* is AGPLv3, `examples/` is not |
| Entry point | `index.ts` (pi loads TypeScript sources directly) |
| Loaded by | `src/sessions.ts` → `extensionPaths()` → `pi --extension <path>` |

The base commit is pinned in `config.toml [openviking] extension_commit`, next
to the server `version` it must move with, and `tests/openviking-fork.test.ts`
fails on drift between the two.

## Why a fork rather than configuration

Every one of the thirteen patches was tried as configuration first and does not
exist there. The evidence is a spike against a **running v0.4.15 server plus
the pinned pi 0.84.1**, with transcripts, kept with the project's design
records. The short version: several of its findings contradict the OpenViking
docs, which lead the tag, so test against a running server before changing
anything here.

## The patch series

Thirteen numbered behaviour patches, applied in order over the vendored upstream
files, plus three unnumbered build patches (0000 scaffolding, 0012 typing, 0015 optional enums). They live in `patches/` as
`git apply`-able diffs — verified by applying the first thirteen, in order, to a
pristine `v0.4.15` extraction and diffing the result against this directory:
byte-identical. (0013, 0014 and 0015 are checked to apply on the tree the patches
before them produce; the full pristine-extraction replay has not been re-run
with them.) (`patches/` and `upstream.json` are meta and are not themselves
part of the reproduced tree.) Every hunk they add carries a greppable marker:

```sh
grep -rn "QCR PATCH" extensions/vendor/openviking-pi
```

### 0000 — vendoring and build conformance *(not a behaviour patch)*

* Fork banner in `index.ts`; `NOTICE` (Apache-2.0 §4(b) requires stating that
  the files were modified); this README.
* `vendor-pi-types.d.ts` — ambient declarations for
  `@earendil-works/pi-coding-agent` (`ExtensionAPI`), `typebox` and
  `@earendil-works/pi-ai`, written while pi was not installed here. Retired
  by 0012. This repo's `tsconfig.json` compiles `extensions/**/*.ts`, so the
  fork is typechecked even though it is never emitted.
* Three `[QCR build conformance]` fixes in `client.ts` for `strict` +
  `noUncheckedIndexedAccess`.
* `shared/setup-wizard.mjs`, `shared/plugin-config.mjs`,
  `shared/debug-log.mjs` deleted — unreachable from `index.ts`. The wizard in
  particular is an interactive installer, which has no place in a daemon.
* **Root-key guard** in `config.ts` (`withoutRootKey`). Upstream's credential
  resolver falls back to `ov.conf`'s `server.root_api_key`, and in our
  container `~/.openviking` is a symlink to the state volume holding the
  *server's own* ov.conf — so the fallback would silently authenticate every
  review session as ROOT. The phase rule is absolute: never an ADMIN or ROOT
  key anywhere (findings §1). If the resolved key is the server's root key it
  is dropped; the client then 401s and the extension reports "not reachable",
  which is loud. Keep this on any rebase.
* Only the files `index.ts` reaches are vendored — `scripts/`, upstream
  `tests/`, `DESIGN.md`, `TAKEOVER.md` and the upstream `README.md` are not.
  `upstream.json` lists exactly what was taken and what was left.
* `tsc` also *emits* the fork into `dist/extensions/vendor/openviking-pi/`.
  That output is dead: pi loads the `.ts` here, and the emitted `.js` would not
  even resolve its `.mjs` siblings (they are not copied). Ignore it.

### 0001 — `session_before_compact` is deleted

`extensions/ledger-pin.ts` is the sole owner of compaction. It re-pins the
review ledger block that pi's token-driven compaction would otherwise
summarise away; pi does not document how two registered handlers merge, and
the failure mode is losing the ledger — the one thing ledger-pin exists to
protect.

**Do not "restore and disable" via `takeover.enabled: false`.** Verified on
the running server (findings §4.2): upstream registers the handler
**unconditionally**. The knob only changed what it did — with takeover off it
still ran a synchronous `sync.commit()` on the compaction path — and takeover
defaults **on** (`config.takeoverEnabled = config.takeoverEnabled !== false`).

The same patch forces `takeoverEnabled = false` in `config.ts`, in code.
Takeover exists to *replace* compaction; with the handler gone, a takeover
that still advances its boundary on `turn_end` and rewrites `context` would be
the worst of both. `config.json` also says `takeover.enabled: false`, which is
belt-and-braces only — a config knob is something an operator can flip, and
this one is structural.

Touches: `index.ts` (handler + the `compacted` flag it set), `config.ts`,
`config.json`.

### 0002 — no ambient work in a subagent/leaf process

A pi-subagents child running one lens pass gets the read tools and nothing
else: no recall injection, no profile block, no turn sync, no commit.

Two reasons. The single-shepherd invariant (`docs/single-shepherd-invariant.md`) makes the
PR's one main pi the owner of the review; a pass is a stateless evaluator of a
diff and memory injected under it is unaccounted context. And a commit from a
leaf would archive the **shepherd's** session, because the OV session id
reaches the child through the inherited environment.

pi-subagents builds child argv with `--no-extensions` (findings §4.3), so a
leaf structurally never loads this file — that is layer one. This patch is
layer two, and it keys off **argv**, not env: the child inherits the parent's
environment, so an env marker would read as "main" inside every leaf. See
`qcr-leaf.ts` for the flag set and the fail direction (unknown argv ⇒ main).

Touches: `qcr-leaf.ts` (new), `index.ts` (five guards + the `registerTools`
call sites), `tools.ts` (the `leaf` option and the write-tool gate).

### 0003 — the extension never creates an OpenViking session

`client.createSession()` is deleted, `getSession()` lost its `auto_create`
query parameter, and `sync.ensureSession()` no longer derives an id from pi's
session id — it **attaches** to an id the daemon put in the environment
(`OPENVIKING_SESSION_ID`, or `QCR_OV_SESSION_ID` which survives
`src/sessions.ts`'s `QCR_`-only argv prefix) and verifies it exists.

The daemon owns session lifecycle because creation carries a payload only it
knows: the extraction-disabling `memory_policy`
(`{self,peer,working_memory}.enabled = false`). Our deployment configures no
`vlm`, so a session created without it leaves a **failed background task on
every commit** (findings §2.3 / §2.5) while looking perfectly healthy.

No session id is a normal, non-fatal state: ambient sync is off, the memory
tools still work. Degrading memory-less is always allowed; blocking a review
round on memory never is.

Touches: `client.ts`, `sync.ts`, `index.ts` (the call site).

### 0004 — `viking_write`, the only write tool

Upstream's `viking_remember` is **not a write**: it appends
`[Remember — <category>] …` as a session message and relies on commit-time
extraction to promote it — i.e. on the `vlm` we deliberately do not configure.
Verified: nothing durable is produced (findings §3.2). Since sessions
authoring their own memories is the ratified design, they need a real write
tool.

`viking_write(uri, content, tags?, mode?, expect_hash?, wait?)`:

* **`content/batch-write` only, never `content/write`.** For memory targets
  `content/write` appends a server-side `MEMORY_FIELDS` footer that
  `content/read` strips again, so `read → sha256 → replace_if_hash` 409s
  forever and no API returns the stored hash. Files written through
  batch-write carry no footer and round-trip (findings §3.3).
* **Preconditions always.** `mode: "create"` sends `create_if_absent`;
  `mode: "replace"` **requires** `expect_hash` and sends `replace_if_hash`.
  There is no blind-overwrite path — a memory file is a shared document (the
  EOD curator and the TUI write it too) and a lost update is silent. A 409 is
  reported as a distinct outcome, with instructions to re-read rather than
  retry.
* **The response carries the hash of the bytes just written**, so a follow-up
  replace needs no read.
* **Tags** are rendered into the body as a visible `Tags: #a #b` line — plain
  text is what search indexes and what `content/read` returns unmodified — and
  *additionally* pushed to the retrieval tag list via `fs/attrs/set_tags`,
  best-effort, after the durable write. A `set_tags` failure narrows
  retrieval; it never loses the memory.
* **`wait: false` by default.** `wait` blocks on the semantic/vector refresh,
  measured at ~1.6 **core-seconds** per write on the 2-CPU container quota
  (findings §6). The bytes are durable either way; only searchability lags.

The patch also deletes `viking_forget` (curation belongs to the EOD sweep and
the TUI; retire is a tag+directory convention, not an `rm`, and a fuzzy
`>0.8`-match delete is a silent data-loss path) and `viking_add_resource` (the
reviewer reads code and CI results, it does not ingest the web —
and this was an unreviewed egress path).

Remaining tool set: `viking_search`, `viking_read`, `viking_browse`,
`viking_write`, `viking_archive_expand`. In a leaf, the same minus
`viking_write`.

The pure half — URI/tag validation, body rendering, hashing, request assembly
— lives in `qcr-write.ts` so it can be unit-tested; `tools.ts` cannot be
imported from a test because it pulls `typebox` and `@earendil-works/pi-ai`.

Touches: `qcr-write.ts` (new), `client.ts` (`batchWrite`, `setTags`),
`tools.ts`, `index.ts` (the advertised tool list).

### 0005 — a second memory namespace (the companion's reviewer key)

Upstream builds ONE `OVClient` from ONE key, so a pi reaches exactly the user
tree that key owns. The ratified design is asymmetric: **the companion
and the TUI can do everything with memory — full read and write over every piece
of it** — while automated review sessions hold the reviewer key alone and stay
confined server-side. The companion container already receives the second USER
key as `OPENVIKING_REVIEWER_KEY` (`docs/architecture/memory.md`, "Keys and confinement"); this patch
is what consumes it.

`qcr-namespaces.ts` resolves the extra namespaces and routes each tool call to
one; `index.ts` builds one `OVClient` per namespace (same endpoint, same
account, same actor peer — only the bearer key and `X-OpenViking-User` differ,
which is the pairing the server confines) and `tools.ts` addresses whichever one
the call names. The shape is the TUI's, not a second invention:
`src/tui/memory.ts` already runs one client per namespace with the namespace
prefixed onto every address.

Four properties are the patch:

* **Absence is normal.** No `OPENVIKING_REVIEWER_KEY` ⇒ no second namespace, no
  error, no `namespace` parameter in any tool schema, unprefixed answers — i.e.
  every review session keeps today's behaviour exactly, down to the tool
  descriptions the model sees.
* **The call says which tree it touches.** `namespace: "reviewer"` or a
  `viking://user/reviewer/…` URI; if both are given and disagree the call is
  REFUSED rather than resolved by a precedence rule, and every answer is
  prefixed `[<namespace>]`. Silently writing the wrong memory tree is the one
  failure here that is both invisible and durable.
* **`withoutRootKey` covers BOTH keys.** It is generic and `env`-parameterised
  now; the reviewer key goes through it before a client is built. A new key must
  not reopen the hole 0000 closed.
* **A leaf gains nothing.** `resolveExtraNamespaces` returns `[]` for a leaf,
  `index.ts` does not construct the clients in the leaf path, and
  `registerTools` discards namespaces handed to a leaf. Ambient work (recall,
  sync, commit) stays on the primary client in all cases — a second namespace is
  a TOOL surface only, never a second session.

Touches: `qcr-namespaces.ts` (new), `config.ts` (`withoutRootKey` generic +
`env`), `index.ts` (client construction, health probe, the advertised
namespaces), `tools.ts` (routing, the `namespace` parameter, prefixed answers).

### 0006 — writes that stick, errors that say so (S2)

Four changes, one reason: memory writes were dropped and memory failures were
read as empty answers.

* **A busy 409 is retried; a precondition 409 is not.** The server's
  batch-write takes a zero-timeout try-lock on its root directory, and a
  second writer into the same directory gets `409 CONFLICT` with
  `details.conflict_type = "path_busy"` and `retryable: true` — nothing was
  checked or written. The tool used to answer every 409 with "someone else
  edited the file — re-read it, never retry", for files nobody had touched:
  6 of the 8 EOD writes on 2026-10-05 died that way. `batchWrite` and
  `setTags` now retry exactly that answer, jittered and bounded (≤10 s,
  `qcr-honest.ts` `BUSY_RETRY`, the same rule as the daemon's client); a
  hash-precondition 409 carries no `path_busy` and stays a refusal.
* **`viking_write` takes several entries as ONE batch-write.** `entries[]`
  (or the old `uri` + `content` for one) — one request under the entries'
  deepest common directory, so a day's lessons take the directory lock once
  and land whole or not at all. The frozen EOD seed already said "it batches,
  so write today's entries in one call"; now it is true. A batch is routed by
  its entries' own addresses (`routeWrite`): in a two-key process (the
  companion) a batch of reviewer-tree entries goes to the reviewer key
  without naming the namespace, and one that straddles both trees is refused.
* **No failure reads as "No results found".** `find()` returns the envelope
  instead of collapsing every failure to `[]`, and `viking_search`,
  `viking_read` and `viking_browse` name a refused key, a dead server or a
  busy directory as what it is (`failureText`): before this, every failed
  memory call came back "No results found." or "No content at …", so an
  authentication outage read as an empty memory. "No content" / "Not found" /
  "Empty directory" now mean exactly that (a NOT_FOUND or an empty answer).
* **A refused key is re-read once.** The primary client's key is re-resolved
  from its source after an auth failure (`rereadApiKey` in `config.ts`) and
  the request retried once, only if the key actually changed — the daemon
  rewrites the sessions' `ovcli.conf` when its key rotates, and a running
  session used to keep sending the dead one until it died.

Touches: `qcr-honest.ts` (new), `qcr-write.ts` (`buildBatchWriteRequest`,
`routeWrite`),
`client.ts` (`rekey`, busy retry, `find` / `readLevel` / `lsResponse` /
`statResponse` envelopes), `config.ts` (`rereadApiKey`), `tools.ts`,
`index.ts` (the banner, the re-reader).

### 0007 — bounded recall, no commit (S3)

By the owner's ruling, PR sessions keep this extension, bounded — the
per-turn recall wait is capped at 500 ms and query expansion is off. Four
changes:

* **The `context` hook waits at most 500 ms for recall.** It used to await
  the whole recall before every provider request: a context search that could
  spend a 15 s expansion fuse, then a `/search/recall` fallback with its own
  10 s, then a raw find — against a server whose local embedder blocks its one
  event loop (search p50 22 s, max 155 s, 2026-10-03..06). Now every request
  of one recall runs on ONE deadline (`qcr-recall.ts` `budgetedFetch`): each
  gets the time left as its own timeout, and once none is left the next
  request is not sent — the fetch throws, which ends the fallback chain where
  it stands. `raceBudget` returns the hook on time whatever the chain is doing.
  A recall that misses the deadline leaves this run without a block; a late
  answer is dropped, never injected into a later turn (that would rewrite a
  message the provider has already cached). A caller may ask for less than
  `RECALL_WAIT_MS`, never more.
* **Query expansion is off — in code.** `config.json` says
  `"recallQueryExpansion": "off"`, and `config.ts` forces it (and the
  `Configured` flag that makes the request body carry it) after every
  override, including `OPENVIKING_RECALL_QUERY_EXPANSION`, the way PATCH 1
  forces takeover: a ruling is not a knob. Expansion is a model call the
  server makes before retrieval whenever a search carries a session id; this
  deployment runs no model for it. (`ov.conf retrieval.enable_intent = false`
  turns the server's own query planning off too — the entrypoints.)
* **A retired entry is never recalled.** Retire is a `#retired` header tag and
  the file stays in the indexed root. The daemon publishes the retired URIs
  it sees beside the sessions' ovcli.conf (`QCR_OV_RETIRED_FILE`,
  `src/memory/ovsession.ts` `writeRetiredUris`), and the TUI publishes the
  companion tree's into the state home the companion mounts (the same
  variable, set on the companion's pi); `retiredGuard` sends them as
  `exclude_uris` on a context search (never on list mode, which rejects the
  field) and drops any recalled entry whose own text opens with the tag,
  re-rendering the block in the server's envelope. The header rule is
  `parseHashTags`', pinned against it by test — a `#retired` quoted in prose
  is not a retirement.
* **Nothing commits a session.**: commit exists to promote session
  notes into memories through an extraction model this deployment does not
  run, so every commit archived the raw notes and produced nothing (143
  archives on the VM, 0 overviews). The 20k-token threshold commit (and the
  session GET after every synced turn that decided it), the commit on
  `session_shutdown` and the `/viking commit` command are gone;
  `SyncManager.commit()` sends nothing and queues nothing, and a commit an
  older build queued on disk is answered with a final refusal on replay, so
  it is dropped, never sent. Per-turn sync STAYS (same ruling); the raw tier ages out
  by the daemon's DELETE when the PR closes (and its reconcile sweep).

Touches: `qcr-recall.ts` (new), `recall.ts` (the bounded, retired-aware
search), `sync.ts` (no commit, the replay refusal), `index.ts` (the hook's
budget, the retired list, no shutdown commit, the command, the banner),
`config.ts` (expansion forced off), `config.json`.

### 0008 — PR-derived recall (S5)

The per-prompt recall queried with the WHOLE delivered message. In a PR
session that is a 55–80k-character round order, and the local embedder (S4)
embeds a query's first 128 tokens — the round template's fixed header, the
same for every PR — so every PR recalled the same ops notes and feedback
events, from every scope. The daemon already builds a PR-derived query for the
round's own context block (`roundContextQuery`: the PR title plus the areas
and file kinds the PR touches) and now publishes it, with the memory areas a
round may search (`experiences/` alone, the §1 layout built in S5), to
a per-session file (`QCR_OV_RECALL_HINT_FILE`, `src/memory/ovsession.ts`
`writeRecallHint`, rewritten at every round's dispatch).

* **A PR session recalls for its PR.** `before_agent_start` reads the hint
  (`qcr-hint.ts` `readRecallHint` — total, and fail-closed to the old
  behaviour: no file, a garbled one, an empty query or no usable area = no
  hint) and queues the hint's query instead of the prompt.
* **…and only where a round may look.** `scopeGuard` sends a context search
  or the `/search/recall` preset quotas naming the hint's areas alone, drops
  any recalled entry from outside them (re-rendering the block in the
  server's envelope), and keeps only in-area memories from the raw-find
  fallback.
* **Nothing else changes.** No hint (the overseer, the companion, a session
  born before its first round): the prompt, unscoped, as upstream. PATCH 7's
  500 ms budget, retired-entry exclusion and no-commit rules wrap the same
  chain.

Touches: `qcr-hint.ts` (new), `recall.ts` (`queueSearch`'s scope, the guard
in the chain), `index.ts` (the hint, the banner).

### 0009 — a PR session's memory tools stay in the round's areas (S7)

PATCH 8 kept the per-prompt RECALL inside the round's areas, but a PR session
also holds the explicit tools, and `viking_search` sent whatever `scope` the
model chose straight to the server — so a review round could reach the
daemon's finding cases (`finding-cases/`, which quote PR authors' replies: untrusted
text) and the full-text `[feedback]` events, both of which the spec keeps out
of a round until S9 decides how they are delivered.

* **Scoped where the daemon publishes a hint.** `toolScopeAreas` (qcr-hint.ts)
  reads the same per-session file as PATCH 8 — set on a PR session only — and
  answers its areas; a PR session whose hint cannot be read yet FAILS CLOSED
  to the round's areas (`DEFAULT_ROUND_AREAS`, pinned equal to the daemon's
  `ROUND_SEARCH_AREAS`). No hint variable (the overseer, the companion):
  unscoped, as upstream.
* **What the tools do in scope.** `viking_search` keeps only hits inside the
  areas and refuses a `scope` that names another area; `viking_read` reads
  only inside them; `viking_browse` lists them, the memories root (area names
  only) and anything outside memories, never another area. A `.`/`..` segment
  or an encoded dot is refused outright. The system prompt says so in one
  line, so a refusal is never a surprise.
* **Nothing else changes.** `viking_write` is untouched (a PR session writes
  where the conversation template tells it to; the server confines the key);
  `viking_archive_expand` addresses sessions, not memory.

Touches: `qcr-hint.ts` (the scope rules), `tools.ts` (the three read tools),
`index.ts` (the provider, the prompt line, the banner).

### 0010 — typed lessons: `viking_write` writes the header (S8)

The EOD curator wrote its lessons as prose — 10 of 17 with no machine header,
the rest spelling type, lens and evidence three ways in the body — so nothing
could tell which lens a lesson was for, whether it said "look for X" or "do not
raise X", or which candidate it adopted.

* **A structured `lesson` parameter** (top level for one entry, and per entry
  of `entries`): `{kind, lens, class, paths, evidence}`. The tool renders
  `#lesson kind=… lens=… class=… paths=… evidence=…` as the entry's FIRST line
  (`qcr-lesson.ts`), tags the entry `lesson`, and writes the author's prose
  after it. The daemon's reader is `src/memory/lessons.ts` `parseLesson`; the
  fork test pins the two against each other.
* **Refusals, before anything is sent:** an unknown lens id (the list is
  `LESSON_LENS_IDS`, pinned equal to the daemon's `ALL_PASSES`; a short
  `baseline` reads as `pass-baseline`), a kind outside the four, a class that
  is not a slug, a glob or ref with whitespace or a comma, no evidence, a
  target outside `memories/experiences/`, and `content` that opens with a
  header of its own.
* **Nothing else changes.** An entry without `lesson` is written exactly as
  before; a batch may mix the two.

Touches: `qcr-lesson.ts` (new), `qcr-write.ts` (the builder), `tools.ts` (the
schema and one guideline).

### 0011 — the review session's memory boundary, closed (integration review)

PATCHES 8 and 9 drew the boundary — a PR session's recall and tools reach the
round's areas (`experiences/`) only — and the integration review found three
ways through it once the case backfill filled `finding-cases/`:

* **The recall failed OPEN.** With no hint file yet — a recheck or ping-pong
  wake before the PR's next full round, i.e. every live PR right after the
  deploy, or a hint write that failed — the recall searched the whole tree,
  cases and full-text `[feedback]` events included, while the tools in the
  same state already failed closed. `recallScope` (qcr-hint.ts) now asks with
  the prompt INSIDE the round's areas whenever the hint variable is set; only a
  session without the variable (the overseer, the companion) is unscoped.
* **A scoped search ranked across the tree and filtered afterwards.** `find`
  answered the top K of the WHOLE user root and the tool dropped what lay
  outside the areas — with ~1,800 cases beside ~180 curated entries, mostly
  "No results found." `viking_search` and the recall's raw-find fallback now
  send the areas as the server's `target_uri` LIST (`scopedFindTargets`;
  `client.find` takes a list), so the server ranks inside them; the fallback's
  skills source is not asked at all in a scoped session. The post-filter stays
  as the belt.
* **A PR session could write what reaches every round.** `viking_write` in a
  scoped session refuses `experiences/`, `preferences/` (the pinned head
  included) and `finding-cases/` (`scopedWriteRefusal`): a review session
  reads untrusted PR text, and a lesson is curated from people's outcomes, not
  from its conclusions. And in ANY session a hand-typed `#lesson` header (no
  `lesson` parameter) is refused (`handTypedLessonRefusal`) — the header is the
  tool's to write; a typed one would adopt learner candidates unchecked.

Touches: `qcr-hint.ts`, `qcr-lesson.ts`, `qcr-write.ts`, `tools.ts`,
`index.ts`, `client.ts`.

### 0012 — typechecked against the real pi *(not a behaviour patch)*

pi and pi-ai are exact dependencies of this repo (package.json), so the fork is
typechecked against pi's own types and `vendor-pi-types.d.ts` is deleted. The
one type error that surfaced is `event.prompt` in `index.ts`'s
`before_agent_start` hook: pi 1.3.0 types that event as a union whose custom
variant has no `prompt`. The read is cast, not changed, so a custom event still
passes `undefined` exactly as before. Marked `[QCR build conformance]`.

Touches: `index.ts`, `vendor-pi-types.d.ts` (deleted), this README.

### 0013 — `createOpenViking(cfg)`: a factory over a value (`[QCR PATCH 12]`)

The extension no longer reads the process. `index.ts` exports
`createOpenViking(cfg): ExtensionFactory`, and its default export is the shim:
it reads the process once (`qcr-shim.ts`) and calls the factory, so a tmux pi
that loads this file by path and an SDK session that attaches the factory run
the same code. `cfg` (`OpenVikingConfig`) carries the resolved `OVConfig`, the
leaf flag, the extra namespaces' credentials, the credential env the key
re-reader resolves from, the daemon's OV session id, the cwd, the retired-URI
and recall-hint files, the debug log and the offline queue's settings.

* **The overlay moves.** The env overlay in `config.ts` `loadConfig` (the
  workspace-peer and recall overrides) is now `envOverlay` in `qcr-shim.ts`,
  passed to `loadConfig` as an option and applied at the same point. Its first
  five lines re-assigned what the credential resolver had already read from the
  same env, and are dropped. Old and new `loadConfig` were compared on ten
  environments and agree field for field.
* **The pending queue's home moves.** `shared/pending-queue.mjs` no longer
  reads `OPENVIKING_PENDING_*` or the home directory; each function takes the
  queue's `{ dir, maxRetries?, ttlDays?, replayLimit? }`. Without a `dir` the
  queue is off. `SyncManager` takes it, and the debug log, as constructor
  options.
* **Leaf detection is shim-only.** `isLeafProcess(argv, env)` has no process
  defaults and only `qcr-shim.ts` calls it; the factory takes `leaf` as a
  value. The stale comment in `qcr-leaf.ts` (it said a leaf "structurally
  never loads this file" and cited pi 0.84.1 as the pin) is rewritten.
* **Every hook gets a deadline and a catch** (`qcr-hooks.ts`
  `boundedHook`, defaults in `HOOK_TIMEOUT_MS`). A hook that throws or misses
  its deadline carries on as though it had done nothing, and says so in the
  debug log. `tool_call` is a guard and fails closed instead: a failure
  refuses the call, which is also what pi does with a throwing handler.

Not moved: `shared/credentials.mjs` still resolves `~/.openviking` through the
home directory and `shared/recall-core.mjs` still reads `OPENVIKING_STATE_DIR`
for its legacy cache; both are upstream files outside this patch's scope.

Touches: `index.ts`, `config.ts`, `sync.ts`, `qcr-leaf.ts`, `qcr-shim.ts`
(new), `qcr-hooks.ts` (new), `shared/pending-queue.mjs` and `.d.mts`, `NOTICE`,
this README.

### 0014 — one turn sync in flight per session (`[QCR PATCH 13]`)

The `turn_end` hook runs under a deadline (`qcr-hooks.ts`), and a deadline
that passes returns without cancelling the hook's work. Upstream's
`syncBranch` then ran on in the background, and under a slow server the next
turn started a second sync from the same watermark — which only advances once
a whole sync has finished. One process sent the same messages to one OV
session several times at once; the server takes a tree lock per session
append, so they queued on it, timed out client-side (and were queued for
replay), and the health probes queued behind them. On the bot it was measured
at up to five appends in flight to one session from its one worker.

`SyncManager.syncBranch` now runs one sync at a time. A turn that ends while
one runs queues its branch, in memory and in order; the running sync then
sends each queued branch in turn, so the process sends nothing twice and
nothing at once, and a later turn (a branch switch included) never overwrites
an earlier one. Upstream's watermark is a count of entries, so a queued branch
as long as the one before it would read as sent; what was sent is now
remembered by pi's entry ids, and only entries without ids fall back to the
count. The offline queue on disk is
not used for this: it is shared by every worker, it collapses identical
payloads and replays by write time, all of which would reorder or drop turns.

A bot worker disposes its session without `session_shutdown`, so the queued
turns must go out before the prompt resolves: `agent_end` awaits
`SyncManager.drain()`, and its deadline in `qcr-hooks.ts` is raised from 1 s
to turn_end's 30 s. With nothing queued, `drain()` settles at once; with a
slow server the prompt can resolve up to 30 s later than before. Turns still
queued when that deadline passes are lost with the worker, as a running sync
was before this patch; the pi transcript keeps them.

Touches: `sync.ts`, `index.ts`, `qcr-hooks.ts`, `NOTICE`, this README.

## Rebasing onto a newer upstream

```sh
git clone --filter=blob:none https://github.com/volcengine/OpenViking /tmp/ov
git -C /tmp/ov checkout <new-tag>
# 1. Refresh the vendored files (only the ones listed by `git ls-files` here):
#    copy examples/pi-coding-agent-extension/{index,config,client,recall,sync,
#    tools,takeover}.ts, config.json, lib/, shared/ and examples/LICENSE.
# 2. Re-apply, in order:
for p in extensions/vendor/openviking-pi/patches/0*.patch; do
  git apply --3way "$p" || echo "RESOLVE: $p"
done
# 3. Re-verify all eleven patches, then:
timeout 900 npm test && npm run build
```

Then update `extension_commit` and `version` in `config.toml [openviking]`,
the base commit in `NOTICE` and in the table above, and re-run the live
verification below. A bump re-verifies **all ten** patches — a patch that no
longer applies is a patch whose reason may have changed, not a patch to drop.

`tests/openviking-fork.test.ts` is the guard rail: it asserts the ten patches
are still present (markers, and the *absence* of what each one removed) and
that the pinned commit here matches `config.toml`. It cannot tell you whether
upstream grew a *new* compaction handler or a *new* write tool — read the
upstream diff for those two things specifically.

## What is verified, and what is not

Verified on a running v0.4.15 + pi 0.84.1 (findings, with transcripts):
the extension loads on our pinned pi and registers its tools; `takeover.enabled
: false` does not unhook `session_before_compact`; `viking_remember` is not a
durable write; `batch-write` preconditions 409 correctly and the
`MEMORY_FIELDS` footgun is real; pi-subagents children carry `--no-extensions`;
`OPENVIKING_PEER_ID` overrides the path-derived peer id.

Also verified, for 0005: the reviewer USER key reaches `user/reviewer/` and is
refused on `user/companion/` when paired with the other user's header — that is
the four-cell matrix `node scripts/companion-memory-forward.mjs verify` runs,
and it is what makes two USER keys safe. What it proves is the SERVER's
confinement, not this extension's plumbing.

**Not yet verified end to end** (needs a session smoke on the VM, where a real
model provider exists): that a `viking_write` entry is readable through the
daemon's client against a live server, and that the ledger block survives a
real compaction with this fork loaded. The second half of that is the open
item — "does a no-op second handler drop ledger-pin's pinned block?" —
which this patch series makes moot by construction rather than by measurement.
Fold both into `npm run smoke:session`.

Also unverified live, for 0007: that pi awaits the `context` handler before
the provider request exactly as upstream's comment says (the 500 ms bound is
unit-tested on the recall manager and pinned structurally on the hook), and
that the pinned server takes `exclude_uris` on the context face as the
daemon's own search already does. Fold both into the session smoke.

Also unverified live: a `viking_read`/`viking_write` through the SECOND
(reviewer) client from the companion's pi. The key and the server-side
confinement are proven; the extension-side routing is covered by unit tests
only. Fold it into the companion smoke (`npm run smoke:companion`).

### 0015 — optional enum parameters on pi 1.5 *(not a behaviour patch)*

pi-ai 1.5 validates tool arguments with its own schema package, and its
`StringEnum` now returns a plain object where it returned a typebox schema.
typebox's `Type.Optional` over an object it did not build writes its
`~optional` marker as an ordinary, enumerable key, so
`Type.Optional(StringEnum(...))` put `"~optional": true` into the schema of
`viking_write`'s `mode` (and of `namespace`, where there is a choice) on every
route that loads this file beside the repo's own typebox: the SDK sessions.
The interactive pi, which supplies its own typebox, sent the schema without
it, and the two requests no longer matched (canary 10, the bot's request).

`tools.ts` builds those parameters through `optionalEnum`, which hands
typebox the enum as `Type.Unsafe` first. The schema that is sent is the one
pi 1.4.0 sent: `{ "type": "string", "enum": [...] }`, optional. Marked
`[QCR build conformance]`.

Touches: `tools.ts`, this README.
