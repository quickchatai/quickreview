## 2. {{hostname}} and this repository

Reviews run on {{hostname}} itself, on the login it already has. From inside the repository, run

```sh
qcr --schema {{schema}} setup check{{engine}}
```

It makes no model call, and exits 1 when something a review needs is missing. Report each entry of `checks` with its `detail`; for one with `ok: false` that is not `optional`, `detail` names the fix. Signing in to {{hostname}} is the user's to do, in a terminal of their own. Never read or print a token, a key or an account's details. An `optional` one is only a thing the user may want: a GitHub credential is needed to review a pull request, and a repo profile tunes the reviewer. An answer with `errors` and no `checks` is a check that could not run: report it as printed and stop.
