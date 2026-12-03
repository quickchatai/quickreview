// Loads a build-free ESM module from the repo's `scripts/` folder — the ones
// the container entrypoint runs before any build and the daemon shares, so a
// contract is spelled once. Found by walking up from this file (src/openviking
// in a checkout, dist/src/openviking in a build; `scripts/` sits at the repo
// root either way). Node's require(esm) keeps the load synchronous.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const loaded = new Map<string, unknown>();

export function loadScriptModule<T>(name: string): T {
  const hit = loaded.get(name);
  if (hit) return hit as T;
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const file = join(dir, "scripts", name);
    if (existsSync(file)) {
      const mod = createRequire(import.meta.url)(file) as T;
      loaded.set(name, mod);
      return mod;
    }
    const up = dirname(dir);
    if (up === dir) throw new Error(`scripts/${name} not found`);
    dir = up;
  }
}
