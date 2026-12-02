// How this qcr was installed, read from where its package sits.
//
// A leaf: no import of the app, so the daemon's host check (src/runhost.ts) and
// the npm bin's verbs (src/npmverbs.ts) share it without the daemon reaching
// the login and pi verbs.
import { existsSync } from "node:fs";

/** The release image's app root (src/tui/companion.ts `CONTAINER.app`). */
export const IMAGE_APP_ROOT = "/opt/qcr";

export type Installer = "npm" | "pnpm" | "bun";

/** How this qcr was installed, read from where its package sits. */
export type InstallKind =
  | { kind: "image" }
  | { kind: "checkout"; root: string }
  | { kind: "global"; installer: Installer; root: string }
  /** `project`: the project the package is a dependency of, where its
   * update runs (the dir above the outermost `node_modules/`). */
  | { kind: "local"; installer: Installer; root: string; project: string };

/** The directory npm's global root sits in, when `p` is a package directly
 * inside one: `<prefix>/lib` for `<prefix>/lib/node_modules/<pkg>` (unix), the
 * `npm` prefix itself for `…/npm/node_modules/<pkg>` (Windows). Null for any
 * other shape — a package nested under another package's `node_modules/` is
 * that package's dependency wherever it sits. */
function npmGlobalHolder(p: string): string | null {
  const m = /^(.*\/(?:lib|[Nn][Pp][Mm]))\/node_modules\/(?:@[^/]+\/)?[^/@][^/]*\/?$/.exec(p);
  return m ? m[1]! : null;
}

/** Where this qcr's package sits, and who put it there. The path decides
 * first (pnpm's and bun's global stores are recognisable); otherwise the user
 * agent of the package manager that ran it (`npm_config_user_agent`); npm is
 * the default. A package outside any `node_modules/` is a checkout; the
 * release image is its own kind.
 *
 * npm's global root is recognised by its shape AND by what holds it: a
 * directory named `lib` (or `npm`) that holds a `package.json` is a project,
 * whose dependency the project updates — never `npm install -g`. `isFile`
 * is that probe (the filesystem by default). */
export function detectInstall(
  pkgRoot: string,
  env: Readonly<Record<string, string | undefined>>,
  isFile: (path: string) => boolean = existsSync,
): InstallKind {
  const p = pkgRoot.replace(/\\/g, "/");
  if (p === IMAGE_APP_ROOT || p.startsWith(`${IMAGE_APP_ROOT}/`) || env["QCR_IMAGE_TOOL_UID"])
    return { kind: "image" };
  const parts = p.split("/");
  if (!parts.includes("node_modules")) return { kind: "checkout", root: pkgRoot };
  const ua = (env["npm_config_user_agent"] ?? "").trim();
  let installer: Installer = "npm";
  if (/\/\.bun\/install\/global\//.test(p) || /\/\.bun\//.test(p)) installer = "bun";
  else if (/\/pnpm\/global\//.test(p) || p.includes("/.pnpm/") || /\/pnpm-global\//.test(p))
    installer = "pnpm";
  else if (ua.startsWith("pnpm/")) installer = "pnpm";
  else if (ua.startsWith("bun/")) installer = "bun";
  // npm's global root is <prefix>/lib/node_modules (unix) or <prefix>/node_modules
  // (Windows) — the package directly in it, and no project holding it; pnpm's
  // and bun's global stores are named for it.
  const npmHolder = npmGlobalHolder(p);
  const global =
    (npmHolder !== null && !isFile(`${npmHolder}/package.json`)) ||
    /\/pnpm\/global\//.test(p) ||
    /\/pnpm-global\//.test(p) ||
    /\/\.bun\/install\/global\//.test(p) ||
    (env["npm_config_global"] ?? "") === "true";
  if (global) return { kind: "global", installer, root: pkgRoot };
  // The outermost node_modules is the project's own: a nested dependency's
  // and pnpm's store (`node_modules/.pnpm/…/node_modules/`) sit inside it.
  const above = parts.slice(0, parts.indexOf("node_modules")).join("/");
  return {
    kind: "local",
    installer,
    root: pkgRoot,
    project: pkgRoot.slice(0, above.length) || "/",
  };
}
