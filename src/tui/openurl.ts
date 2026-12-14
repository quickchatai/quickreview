// Open a URL in the operator's browser, detached. A launcher that cannot be
// spawned (xdg-open missing, ENOENT) emits 'error' on the ChildProcess; left
// unhandled that is an uncaughtException, and the TUI's handler exits — so
// a failed browser launch is reported, never fatal to the board. A launcher
// that starts and then exits non-zero (xdg-open with no handler for the URL)
// is reported too: the caller's "opened" notice must not stand alone.
//
// Where the TUI runs decides whether there is a browser to reach at all. The
// wrapper's `qcr tui` runs in the release image: a launcher spawned there
// runs inside the container and opens nothing on the operator's desktop, so
// the TUI says the URL and why instead, and never claims it opened.
import { spawn } from "node:child_process";
import { detectInstall } from "../installkind.js";

export function openUrlDetached(
  url: string,
  onError: (message: string) => void,
  launcher = "xdg-open",
): void {
  const child = spawn(launcher, [url], { detached: true, stdio: "ignore" });
  child.on("error", (err) => onError(`✖ could not open ${url} — ${launcher}: ${err.message}`));
  child.on("exit", (code) => {
    if (code !== null && code !== 0)
      onError(`✖ could not open ${url} — ${launcher} exited with code ${code}`);
  });
  child.unref();
}

/**
 * The TUI's browser opener (`AppHooks.openUrl`) for the app at `pkgRoot`
 * under `env`: in the release image it launches nothing, says the URL on the
 * notice line and returns false (not opened); anywhere else it hands the URL
 * to the launcher and returns true.
 */
export function browserOpenerFor(
  pkgRoot: string,
  env: Readonly<Record<string, string | undefined>>,
  notice: (line: string) => void,
  launch: (url: string, onError: (message: string) => void) => void = openUrlDetached,
): (url: string) => boolean {
  if (detectInstall(pkgRoot, env).kind === "image")
    return (url) => {
      notice(`open ${url} in your browser — this TUI runs in a container, which cannot reach it`);
      return false;
    };
  return (url) => {
    launch(url, notice);
    return true;
  };
}
