## 2. A model login

A review runs on a model login kept by pi, the agent qcr runs its reviewers in, or on the provider's own API key in the environment. Check that a login is stored, without reading it:

```sh
test -s "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/auth.json" && echo "login stored"
```

If none is stored and no provider API key is set, the login is the person's to do: it opens pi's own `/login`, which needs a terminal and a browser, so you cannot run it for them. Give them the one line to run in a terminal of their own:

- `qcr login` when qcr is installed globally;
- `{{npx}} login` when it is not.

A review that runs with no usable login is refused with an error that names `qcr login`; the fix is the same line. Never read or print a token or key yourself.

Reviews run on a provider there is a login for, and QuickReview picks one. When the person wants another, or typed `model` after the command: `qcr model` prints the model reviews run on here and why, `qcr model use <provider>` (or `<provider>/<model>`) keeps their choice, and `qcr model reset` hands the pick back. Change it on their word only. These print lines for the user, not versioned JSON, and take no `--schema`.

## 3. This repository

```sh
qcr --schema {{schema}} setup check
```

Run it from inside the repository. It makes no model call, and exits 1 when something a review needs is missing. Report each entry of `checks` with its `detail`; for one with `ok: false` that is not `optional`, `detail` names the fix. An `optional` one is only a thing the user may want: a GitHub credential is needed to review a pull request, and a repo profile tunes the reviewer. An answer with `errors` and no `checks` is a check that could not run: report it as printed and stop.
