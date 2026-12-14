// pi's own `/login`, typed for the person: the argv that starts pi in a fresh
// tmux session and sends `/login` once its input box is drawn. A leaf with no
// imports, so `qcr login` (src/npmverbs.ts) and `qcr scan login`
// (src/scanbox.ts) share it without one reaching the other.

/** pi itself, with `/login` (or `/login <provider>`) typed and sent for the
 * user: pi runs in a fresh tmux session, and qcr reads pi's input box, the
 * lines between the last two editor borders on screen, every 0.3 s (a second
 * after a key, which counts as three polls toward the 30 s). Empty, it gets the keys and an Enter; still holding exactly
 * the keys, one more Enter (an Enter sent while pi still starts is lost, and
 * the first one may only accept the autocomplete). Anything else in the box is
 * one of pi's menus (the provider list, a provider's own login methods), and
 * no key goes in again. pi draws every selection in that box, so this holds
 * whatever title pi or a provider gives the menu, where an Enter would pick
 * its default: a browser login, opened again on every poll. pi starts with
 * `--no-approve`: a login needs nothing from the folder qcr was run in, so a
 * project folder neither stops it at pi's trust prompt nor gets trusted. A pi
 * that has already exited ends the wait at once. After 30 s the terminal
 * attaches regardless, so every login pi offers is there and quitting pi ends
 * it; a failed attach (no terminal) ends the session instead of leaving pi
 * running where nobody can reach it. The script ends when pi's session does,
 * never at a detach (Ctrl-b d), after which `tmux attach` exits 0 with pi
 * still running: the terminal attaches again. Its callers release the login
 * refresher's hold and read the login store when it ends, so that end must
 * be pi's. `pi` is the pi to start: the
 * scan image's CLI on its PATH by default; the release image's entrypoint and
 * `qcr scan login` into the running companion (a release image) pass its one
 * pi, node_modules/.bin/pi (src/picli.ts `piCliIn`), and `qcr login` the
 * pinned package's own bin (src/picli.ts `piCliPath`). The path may hold any
 * character a file name can (a home under "/Users/Jane Doe" included): it
 * reaches tmux as one word.
 *
 * `agentDir`, when given, is pi's agent dir for this session, named on pi's
 * own command line (`env PI_CODING_AGENT_DIR=…`): a tmux server that is
 * already running starts every new session in the environment IT started
 * with, not the caller's, so an agent dir carried only in the environment
 * would sign pi in somewhere other than where `qcr login` paused the
 * refresher and looks for the login. */
export function loginInPi(provider?: string, piPath?: string, agentDir?: string): string[] {
  const pi = piPath ?? "pi";
  if (provider !== undefined && !/^[A-Za-z0-9._-]+$/.test(provider))
    throw new Error(
      `scan login: provider ${JSON.stringify(provider)} is not a plain provider name`,
    );
  usablePath("pi binary", pi);
  if (agentDir !== undefined) usablePath("agent dir", agentDir);
  // tmux runs a command given as several words directly, with no shell, so
  // each word only has to survive this script's own sh.
  const command = [
    ...(agentDir !== undefined ? ["env", `PI_CODING_AGENT_DIR=${agentDir}`] : []),
    pi,
    "--no-approve",
  ]
    .map(shWord)
    .join(" ");
  const keys = provider ? `/login ${provider}` : "/login";
  // The input box, its side padding (pi's editorPaddingX) trimmed and blank
  // lines dropped; awk fails while fewer than two borders are drawn (pi still
  // starting), and the loop then only waits.
  const box =
    `tmux capture-pane -p -t "$s" 2>/dev/null | awk '/──────────/ { b[++n] = NR } { l[NR] = $0 } ` +
    `END { if (n < 2) exit 1; for (i = b[n - 1] + 1; i < b[n]; i++) ` +
    `{ sub(/^ +/, "", l[i]); sub(/ +$/, "", l[i]); if (l[i] != "") print l[i] } }'`;
  return [
    "sh",
    "-c",
    `s=qcr-login-$$; tmux new-session -d -s "$s" ${command} || exit 1; i=0; ` +
      `while [ $i -lt 100 ]; do tmux has-session -t "$s" 2>/dev/null || break; ` +
      `if e=$(${box}); then ` +
      `if [ -z "$e" ]; then tmux send-keys -t "$s" -l '${keys}'; tmux send-keys -t "$s" Enter; sleep 1; i=$((i+3)); ` +
      `elif [ "$e" = '${keys}' ]; then tmux send-keys -t "$s" Enter; sleep 1; i=$((i+3)); ` +
      `else break; fi; fi; ` +
      `sleep 0.3; i=$((i+1)); done; ` +
      // A detach (Ctrl-b d) ends `tmux attach` with 0 while pi runs on, and
      // this script's end is taken for pi's: the terminal goes back to pi
      // until its session is gone.
      `while :; do tmux attach -t "$s" || { tmux kill-session -t "$s" 2>/dev/null; exit 1; }; ` +
      `tmux has-session -t "$s" 2>/dev/null || exit 0; ` +
      `echo 'pi is still open: back to it. Quit pi to end the login.' >&2; sleep 1; done`,
  ];
}

/** A path a terminal command can carry: not empty, and no control
 * character (a newline would end the command it rides on). Anything else is
 * quoted (`shWord`), never refused. */
function usablePath(what: string, path: string): void {
  if (path === "" || /[\u0000-\u001f\u007f]/.test(path))
    throw new Error(`scan login: ${what} ${JSON.stringify(path)} is not a usable path`);
}

/** One sh word: as it is when every character is plain in sh (`@` and `+`
 * are: an npm install's pi lives under @earendil-works/), else single-quoted,
 * a quote inside written as '\''. */
function shWord(word: string): string {
  return /^[A-Za-z0-9._/@+-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}
