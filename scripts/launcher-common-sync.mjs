// Keeps the copy of scripts/launcher-common.sh inside scripts/qcr-host.sh (which
// is installed on its own and cannot source it) equal to the source.
//   node scripts/launcher-common-sync.mjs --write | --check
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const BEGIN_MARK = "# BEGIN launcher common";
export const END_MARK = "# END launcher common";
export const COPY_FILE = "scripts/qcr-host.sh";

export function renderBlock(source) {
  return [
    BEGIN_MARK,
    "# Copied from scripts/launcher-common.sh by scripts/launcher-common-sync.mjs. Do not edit.",
    source.trimEnd(),
    END_MARK,
  ].join("\n");
}

export function blockOf(text) {
  const begin = text.indexOf(BEGIN_MARK);
  if (begin < 0 || text.indexOf(BEGIN_MARK, begin + 1) >= 0) return null;
  const end = text.indexOf(END_MARK, begin);
  if (end < 0 || text.indexOf(END_MARK, end + 1) >= 0) return null;
  return text.slice(begin, end + END_MARK.length);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || (mode !== "--write" && mode !== "--check")) {
    process.stderr.write("usage: launcher-common-sync.mjs [--write | --check]\n");
    process.exit(2);
  }
  const block = renderBlock(readFileSync(join(ROOT, "scripts/launcher-common.sh"), "utf8"));
  const path = join(ROOT, COPY_FILE);
  const text = readFileSync(path, "utf8");
  const old = blockOf(text);
  if (old === null) {
    process.stderr.write(`${COPY_FILE}: no single launcher common block\n`);
    process.exit(1);
  }
  if (old !== block) {
    if (mode === "--check") {
      process.stderr.write(
        `${COPY_FILE}: the block is not scripts/launcher-common.sh (run with --write)\n`,
      );
      process.exit(1);
    }
    writeFileSync(
      path,
      text.replace(old, () => block),
    );
  }
}
