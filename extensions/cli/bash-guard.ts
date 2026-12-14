// The env shim for bash-guard: the one place the process's env and cwd become
// its config (packages/pi-plugin/extensions/bash-guard.ts). The env is read here, once, at
// activation. The agent dir this pi runs on (`PI_CODING_AGENT_DIR`: the login
// copy `qcr open` and a debug round hand it) is fenced like a secrets dir, so
// pi's own file tools and the model's bash cannot read the login in it.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  bashGuardConfigFromEnv,
  createBashGuard,
} from "@quickchatai/pi-quickreview/extensions/bash-guard.js";
import { loginSourceDirs } from "@quickchatai/pi-quickreview/src/engine/toolfence.js";

export default function activate(pi: ExtensionAPI): void {
  const config = bashGuardConfigFromEnv(process.env, process.cwd());
  void createBashGuard({
    ...config,
    secretDirs: [...config.secretDirs, ...loginSourceDirs(process.env)],
  })(pi);
}
