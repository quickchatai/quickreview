// The shim pi loads for the fleet muted theme (extensions/muted-theme.ts). It
// reads nothing from the process; it exists so each of the app's extensions
// is loaded through a factory shim under extensions/cli/, like the env shims
// beside it.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createMutedTheme } from "../muted-theme.js";

export default function activate(pi: ExtensionAPI): void {
  void createMutedTheme()(pi);
}
