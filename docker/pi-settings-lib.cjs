// The pi-settings policy both entrypoints share (docker/entrypoint.sh and
// docker/companion/entrypoint.sh). One source for: the terminal mode, the
// disabled built-in extensions, the skill-directory registration and the
// symlink-or-absent agents link. The values mirror
// packages/pi-plugin/src/pibuiltins.ts (PI_TUI_MODE, PI_DISABLED_BUILTINS);
// tests/pibuiltins.test.ts pins the two together.
"use strict";
const fs = require("fs");
const crypto = require("node:crypto");

const TUI_MODE = "regular";
const DISABLED_BUILTINS = ["-builtin:mcp", "-builtin:codemode", "-builtin:tool-search", "-builtin:llama.cpp"];
const isBuiltinEntry = (p) => /^[-+!]?builtin:/.test(p);

// Published by rename: a boot cut off mid-write leaves the old file, never
// truncated JSON that stops every later start.
function atomicJsonWrite(target, value) {
  const tmp = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    const mode = fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : 0o600;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode });
    fs.renameSync(tmp, target);
  } finally { fs.rmSync(tmp, { force: true }); }
}

// tuiMode plus the built-in switches. Any other global `builtin:` entry is
// dropped first, so DISABLED_BUILTINS is the only word settings say about them.
function applyTerminalPolicy(cfg) {
  if (!Array.isArray(cfg.extensions)) cfg.extensions = [];
  cfg.tuiMode = TUI_MODE;
  cfg.extensions = cfg.extensions.filter((p) => !isBuiltinEntry(p)).concat(DISABLED_BUILTINS);
}

// Registers each directory that is really there; a missing one is reported on
// its own line (under-equipped, never unable to start). Returns the present ones.
function registerSkillDirs(cfg, dirs, missingNote) {
  if (!Array.isArray(cfg.skills)) cfg.skills = [];
  const present = [];
  for (const d of dirs) {
    if (fs.existsSync(d)) {
      present.push(d);
      if (!cfg.skills.includes(d)) cfg.skills.push(d);
    } else {
      console.log("!! " + d + " is missing - " + missingNote);
    }
  }
  return present;
}

// Links `link` at `target`. Symlink-or-absent only: a REAL directory there is
// someone's own agents and is never clobbered.
function linkAgentsDir(link, target) {
  try {
    const st = fs.lstatSync(link, { throwIfNoEntry: false });
    if (st && !st.isSymbolicLink()) {
      console.log("!! " + link + " exists and is not a symlink - NOT touching it; the companion agent set is not discoverable");
    } else {
      if (st) fs.unlinkSync(link);
      fs.symlinkSync(target, link);
      console.log("pi user agents dir -> " + target);
    }
  } catch (e) {
    console.log("!! could not link " + link + ": " + e.message);
  }
}

module.exports = { TUI_MODE, DISABLED_BUILTINS, isBuiltinEntry, atomicJsonWrite, applyTerminalPolicy, registerSkillDirs, linkAgentsDir };
