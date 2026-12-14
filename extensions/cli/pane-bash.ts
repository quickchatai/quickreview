// The env shim for a pane's bash (extensions/pane-bash.ts): the one place the
// process's env and cwd become its config.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { activatePaneBash } from "../pane-bash.js";

export default function activate(pi: ExtensionAPI): void {
  activatePaneBash(pi, process.env, process.cwd());
}
