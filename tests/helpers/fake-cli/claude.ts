// What the conformance suite has to know of the fake Claude Code (claude.mjs).
import type { CliFake } from "../cli-conformance.js";

export const claudeFake: CliFake = {
  module: "claude.mjs",
  command: "claude",
  model: "claude-example-1",
  figures: ["session"],
  listsTools: true,
  pricesInterrupted: true,
  loginFiles: [
    ".claude/.credentials.json",
    ".claude.json",
    ".config/anthropic/credentials",
    ".claude.json.backup",
    ".claude-work/.credentials.json",
  ],
  besideLogin: ".claude-worktrees/repo/a.txt",
  real: true,
};
