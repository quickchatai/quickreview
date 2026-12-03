// The image a checkout's version runs: ghcr.io/<owner>/<name>:<version>, owner
// and name from package.json's repository URL. One rule for the installer
// (scripts/install-wrapper.sh) and the Action (scripts/action.sh).
//   node scripts/image-from-package.mjs <path to package.json>
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function imageFromPackage(pkg) {
  const m = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(pkg.repository?.url ?? "");
  if (!m || !pkg.version) return null;
  return `ghcr.io/${m[1].toLowerCase()}/${m[2].toLowerCase()}:${pkg.version}`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const image = imageFromPackage(JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")));
  if (image === null) process.exit(1);
  console.log(image);
}
