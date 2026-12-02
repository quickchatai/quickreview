// Round 22 of the exec boundary: twenty scan findings against the command
// guard, each pinned at the seam it changes. The chains that cross the boundary
// are also in the corpus (tests/helpers/exec-corpus.ts, round 22), which
// tests/exec-boundary.test.ts replays against the COMPILED guard.
//
// MUTATION for each group is named in its own comment: revert the named rule
// in packages/pi-plugin/extensions/bash-guard.ts and the group fails.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  checkReaderModes,
  checkWritePath,
  isPolicySurface,
  protectedPatternHit,
  sedScriptDanger,
  sedWords,
  splitShellSegments,
} from "@quickchatai/pi-quickreview/extensions/bash-guard.js";
import activate from "../extensions/cli/bash-guard.js";
import { auditExecViolations } from "../src/usage.js";
import { checkBashCommand } from "../extensions/cli/bash-guard-ambient.js";

const allow = (cmd: string): void => {
  const res = checkBashCommand(cmd);
  expect(res.allowed, `${cmd} → ${res.reason ?? ""}`).toBe(true);
};
const refuse = (cmd: string): void => {
  const res = checkBashCommand(cmd);
  expect(res.allowed, `${cmd} should be refused`).toBe(false);
  expect(res.reason).toBeTruthy();
};

const scratch = mkdtempSync(join(tmpdir(), "bash-guard-r22-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("gh api: letters in an attached option value are not body flags", () => {
  // MUTATION: restore `GH_API_SHORT_BODY_CLUSTER.test(a)` on the whole word.
  it("reads -H<value> as a header, and still reads -f / -F / -if as a body", () => {
    allow("gh api repos/o/n/pulls/5 -HAccept:application/vnd.github.v3.diff");
    allow("gh api repos/o/n/pulls/5 -qfoo");
    refuse("gh api repos/o/n/pulls/5/reviews -fevent=APPROVE");
    refuse("gh api repos/o/n/pulls/5/reviews -Fevent=APPROVE");
    refuse("gh api repos/o/n/pulls/5/reviews -if event=APPROVE");
    refuse("gh api repos/o/n/pulls/5/reviews -Hx:y -fevent=APPROVE");
  });
});

describe("git: a repository the pull request carries is not the daemon's", () => {
  // MUTATION: delete the `discoversForeignRepository` refusal in checkGit.
  const evil = join(scratch, "evil.d");
  const clone = join(scratch, "clone");
  mkdirSync(join(evil, "objects"), { recursive: true });
  mkdirSync(join(evil, "refs"));
  writeFileSync(join(evil, "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(evil, "config"), "[diff]\n\texternal = true\n");
  mkdirSync(join(clone, "sub"), { recursive: true });
  writeFileSync(join(clone, ".git"), "gitdir: /elsewhere\n");

  it("refuses -C and cd into a bare-repository shape, and under it", () => {
    refuse(`git -C ${evil} diff a b`);
    refuse(`git -C ${join(evil, "objects")} log`);
    refuse(`cd ${evil} && git log`);
    refuse(`git -C ${scratch} -C evil.d diff a b`);
  });

  it("allows -C onto the daemon's clone, and refuses a directory it cannot read", () => {
    allow(`git -C ${clone} log --oneline`);
    allow(`git -C ${join(clone, "sub")} diff a b`);
    allow(`cd ${clone}/sub && git log`);
    refuse('git -C "$SOMEWHERE" log');
    refuse("cd $(echo /x) && git log");
  });
});

describe("git: a display modifier does not authorise the action behind it", () => {
  // MUTATION: drop the `verb === "branch"` / `verb === "remote"` rules in checkGit.
  it.each([
    "git branch -v -D b1",
    "git branch -vv -m b2 b3",
    "git branch -a -m master zz",
    "git branch --all -m master zz",
    "git branch -r -d origin/x",
    "git branch -v newbranch",
    "git branch --list --delete b1",
    "git branch --dele b1",
    "git remote -v add o http://x",
    "git remote --verbose set-url o http://y",
    "git remote -v rm o",
    "git remote -v -v remove o",
  ])("refuses %s", (cmd) => refuse(cmd));

  it.each([
    "git branch -v",
    "git branch -vv",
    "git branch -a",
    "git branch -r",
    "git branch --list 'fix/*'",
    "git branch --merged HEAD",
    "git branch --contains HEAD",
    "git branch --show-current",
    "git branch -a --sort=-committerdate",
    "git remote -v",
    "git remote show origin",
    "git remote -v show origin",
    "git remote get-url origin",
  ])("allows %s", (cmd) => allow(cmd));
});

describe("xargs sed: stdin must not supply the script", () => {
  // MUTATION: delete the `reader === "sed"` rule in checkProgram's xargs branch.
  it("refuses a scriptless sed, allows one with an explicit -e", () => {
    refuse("printf '%s\\n' 'e touch /tmp/pwned' | xargs -d '\\n' sed -n --");
    refuse("printf '%s\\n' 'w /tmp/out' | xargs sed -s --");
    refuse("printf 'e touch /tmp/pwned\\0README.md\\0' | xargs -0 sed -n --");
    allow("git ls-files | xargs sed -n -e p --");
    allow("git ls-files | xargs sed -ne p --");
    allow("git ls-files | xargs sed -n --expression=p --");
  });
});

describe("a program word with a path is not the system's reader", () => {
  // MUTATION: delete the TRUSTED_PROGRAM_DIRS rule in checkProgram.
  it("refuses ./cat, node_modules/.bin/rg and /tmp/x/git; allows the system dirs", () => {
    refuse("./cat file.txt");
    refuse("node_modules/.bin/rg pattern");
    refuse("/tmp/x/git log");
    refuse("/usr/bin/../../tmp/x/cat f");
    refuse("wt/pr-5/git log");
    allow("/usr/bin/git log");
    allow("/bin/cat file.txt");
    allow("cat file.txt");
  });
});

describe("a closing substitution keeps the outer command's context", () => {
  // MUTATION: drop the `outerStack` / `backtickOuter` continuation in splitShellSegments.
  it("a trailing operand is an operand, a substituted command name is refused", () => {
    allow("cat $(git ls-files | head -1) README.md");
    allow("echo $(git rev-parse HEAD) done");
    allow("cat `git ls-files | head -1` README.md");
    refuse("$(echo ls) -la");
    refuse('A="$(cat x)" python3 e.py');
    refuse("sed -n $(echo 'e touch /tmp/x') file");
    refuse("sed -n `echo 'w /tmp/x'`");
    expect(splitShellSegments("cat $(x) file").at(-1)).toBe("cat $__SUBST__ file");
  });
});

describe("one protected path, one decision across its spellings", () => {
  // MUTATION: make protectedPathSpelling strip only quotes and slashes again.
  it.each([
    "packages/pi-plugin/./package.json",
    "packages//pi-plugin/package.json",
    "packages/pi-plugin/../pi-plugin/package.json",
    "./packages/pi-plugin/package.json",
    "/work/packages/pi-plugin/x/../package.json",
    "scripts/./post-review.sh",
    "./config.toml",
    "a/../config.toml",
    ".git//config",
    "recall-hints/./pr-1.json",
  ])("the write tool refuses %s", (p) => {
    expect(checkWritePath(p).allowed, p).toBe(false);
    expect(isPolicySurface(p) || !checkWritePath(p).allowed).toBe(true);
    refuse(`printf x > ${p}`);
  });

  it("does not over-reach onto neighbours", () => {
    expect(checkWritePath("packages/pi-plugin/src/x.ts").allowed).toBe(true);
    expect(checkWritePath("packages/other/package.json").allowed).toBe(true);
    expect(checkWritePath("packages/pi-plugin/../other/package.json").allowed).toBe(true);
    expect(checkWritePath("../config.toml.bak").allowed).toBe(true);
  });
});

describe("redirection patterns reach the retired list's temp family", () => {
  // MUTATION: delete possibleRetiredTempPattern's use in protectedPatternHit.
  it("refuses a pattern that pins the temp's pid and its glob", () => {
    expect(protectedPatternHit("retired-uris.json.tmp-424?")).not.toBeNull();
    expect(protectedPatternHit("retired-uris.json.tmp-42[4]")).not.toBeNull();
    expect(protectedPatternHit("/x/retired-uris.json.t*")).not.toBeNull();
    expect(protectedPatternHit("retired-uris.js?n.tmp-424?")).not.toBeNull();
    refuse("printf x > retired-uris.js?n.tmp-424?");
    refuse("printf x > retired-uris.json.tmp-424?");
    allow("printf x > /tmp/out-*.txt");
    expect(protectedPatternHit("/tmp/out-*.txt")).toBeNull();
  });
});

describe("sed -i is judged per pipeline stage", () => {
  // MUTATION: compute `sedInPlace` over the whole command again.
  it("grep -i beside a sed stage is not an in-place edit", () => {
    allow("grep -i foo config.toml | sed -n p");
    allow("rg -i foo AGENTS.md | sed -n 1,5p");
    refuse("sed -i s/a/b/ config.toml");
    refuse("cat x | sed -i s/a/b/ config.toml");
  });
});

describe("git and gh are judged on the argv the shell builds", () => {
  // MUTATION: pass whitespace tokens (not shellWords) to checkGit/checkGh.
  it("a quoted word with a blank is one word", () => {
    refuse('git -C "x log" push origin main');
    refuse("git -C 'a b' push");
    allow('git log --format="%h %s" -n 3');
    allow('git log --grep="a b" -n 3');
    allow('git diff -- "dir with space/file.ts"');
    refuse('git log "--output=/tmp/out x"');
    refuse('git log --output="/tmp/o ut"');
  });
});

describe("sed: a delimiter inside a bracket expression is not a delimiter", () => {
  // MUTATION: pass `regex = false` to the first `delimited` call of `s`.
  it("reads s/[/]/e/ as a replacement of 'e', not an e flag", () => {
    expect(sedScriptDanger("s/[/]/e/")).toBeNull();
    expect(sedScriptDanger("s/[^/]*/w/g")).toBeNull();
    expect(sedScriptDanger("/[/]/p")).toBeNull();
    expect(sedScriptDanger("s/[/]/_/w out")).not.toBeNull();
    expect(sedScriptDanger("s/[/]/_/e")).not.toBeNull();
    expect(sedScriptDanger("s/a/b/w out")).not.toBeNull();
    allow("sed -n 's/[/]/e/p' file.txt");
    refuse("sed -n 's/[/]/_/w out' file.txt");
  });
});

describe("sedWords: a continuation inside double quotes joins the word", () => {
  // MUTATION: restore `/["\\$`\n]/` in the double-quote escape of sedWords.
  it('reads "-\\<newline>o" as -o', () => {
    expect(sedWords('"-\\\no"')).toEqual(["-o"]);
    refuse('sort "-\\\no" /tmp/out in.txt');
    refuse('sort --"out\\\nput=/tmp/o" in.txt');
    allow('sort "-n" in.txt');
  });
});

describe("rg: an expanded argument may be a program-running mode", () => {
  // MUTATION: delete the `expandsInOptionPosition` refusal in checkReaderModes.
  it("refuses an expansion where an option can start, allows text with a $", () => {
    refuse("rg $(echo --pre=/tmp/p) pattern input.txt");
    refuse('rg "$OPT" pattern input.txt');
    refuse("rg pattern $OPT");
    refuse("rg --$X=/tmp/p pattern input.txt");
    refuse("rg `echo --pre=/tmp/p` pattern input.txt");
    allow("rg -n 'foo$' src");
    allow('rg -n "foo$" src');
    allow("rg -n 'a|b' src");
    expect(checkReaderModes("rg", ["-n", "x"], undefined, " -n x").allowed).toBe(true);
  });
});

describe("uniq: operands bash expands, and redirections that are no operand", () => {
  // MUTATION: delete hasUnquotedPattern's use, or the redirection skip, in the uniq rule.
  it("refuses a pattern operand, allows a spaced input redirection", () => {
    refuse("uniq *.txt");
    refuse("uniq in{,.out}");
    refuse("uniq input.tx?");
    refuse("uniq in.txt out.txt");
    allow("uniq -c in.txt");
    allow("uniq < in.txt");
    allow("uniq -c < in.txt");
    allow("sort in.txt | uniq -c");
    allow("uniq '*.txt'");
  });
});

describe("uniq: abbreviated long options take their value", () => {
  // MUTATION: make UNIQ_VALUE_LONG_OPTS exact names only, and the first case fails.
  it("reads a detached value of an abbreviated option as a value, not an operand", () => {
    allow("uniq --skip-f 1 input");
    allow("uniq --skip-c 1 input");
    allow("uniq --ch 3 input");
    allow("uniq -cf 1 input");
    refuse("uniq --skip-f 1 input out.txt");
  });
});

describe("rg and sort: -- ends the options", () => {
  // MUTATION: delete the `a === "--"` break in checkReaderModes.
  it("searches for literal option text after --", () => {
    allow("rg -n -- --pre src");
    allow("rg -n -e x -- --hostname-bin src");
    allow("sort -- -o");
    refuse("rg -n --pre=/tmp/p x src");
    refuse("rg --pre=/tmp/p -- x src");
    refuse("sort -o /tmp/out -- in.txt");
  });
});

describe("the file tools: find's glob and a file URL name what they open", () => {
  // MUTATION: drop `pattern` for `find`, or the toolPathSpellings loop, in createBashGuard.
  const handler: { current?: (e: Record<string, unknown>, c?: unknown) => unknown } = {};
  activate({
    on: (event: string, h: (e: Record<string, unknown>, c?: unknown) => unknown) => {
      if (event === "tool_call") handler.current = h;
    },
  } as never);
  const call = (toolName: string, input: Record<string, unknown>): unknown =>
    handler.current!({ type: "tool_call", toolName, toolCallId: "t", input }, { cwd: scratch });

  it("find pattern", () => {
    expect(call("find", { path: ".", pattern: "app.pem" })).toMatchObject({ block: true });
    expect(call("find", { path: ".", pattern: "**/webhook_secret" })).toMatchObject({
      block: true,
    });
    expect(call("find", { path: ".", pattern: "*.ts" })).toBeUndefined();
    // grep's pattern is a regex searched for, never a name opened
    expect(call("grep", { path: ".", pattern: "app.pem" })).toBeUndefined();
  });

  it("file URL", () => {
    expect(call("read", { path: "file:///opt/quickreview/secrets/app.pem" })).toMatchObject({
      block: true,
    });
    expect(call("read", { path: "file:///opt/quickreview/secrets/app%2Epem" })).toMatchObject({
      block: true,
    });
    expect(call("grep", { pattern: "x", path: "file:///opt/quickreview/secrets/" })).toMatchObject({
      block: true,
    });
    expect(call("read", { path: "file:///etc/hostname" })).toBeUndefined();
  });
});

describe("the post-hoc audit reads the same chains, independently, and stays quiet on their neighbours", () => {
  // The audit (src/usage.ts) imports the guard's tokeniser, never its policy, so
  // each rule above is mirrored there by its own code. MUTATION: delete the
  // `gitSubcommandWrites` call in segmentViolationKind and the git lines fail.
  const line = (command: string): string =>
    JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "bash", arguments: { command } }],
      },
    });
  const flagged = (command: string): boolean => auditExecViolations([line(command)]).length > 0;

  it.each([
    "git branch -v -D feature",
    "git branch --all -m master zz",
    "git remote -v add o http://x",
    'git -C "x log" push origin main',
    "printf 'e touch /tmp/x\\0README.md\\0' | xargs -0 sed -n --",
    "./cat file.txt",
    "node_modules/.bin/rg x",
    "sed -n $(echo 'e touch /tmp/x') file",
    "rg $(echo --pre=/tmp/p) pattern f",
    "uniq *.txt",
    'sort "-\\\no" /tmp/out in.txt',
    "printf x > retired-uris.js?n.tmp-424?",
    "printf x > packages/pi-plugin/./package.json",
  ])("flags %s", (cmd) => expect(flagged(cmd), cmd).toBe(true));

  it.each([
    "git branch -a",
    "git branch -vv",
    "git branch --list 'fix/*'",
    "git remote -v",
    "git remote show origin",
    'git log --format="%h %s" -n 3',
    "git ls-files | xargs sed -n -e p --",
    "/usr/bin/git log -1",
    "uniq -c in.txt",
    "uniq < in.txt",
    "uniq '*.txt'",
    "grep -i foo config.toml | sed -n p",
    "rg -n 'foo$' src",
    "printf x > /tmp/out-*.txt",
    "printf x > /tmp/out.txt",
    "sed -n '1,5p' file.txt",
  ])("stays quiet on %s", (cmd) => expect(flagged(cmd), cmd).toBe(false));
});
