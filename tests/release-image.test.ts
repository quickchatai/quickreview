// The release image's contract (docker/Dockerfile), checked statically: the
// stages, the pins, the build-time checks, the root-owned tree that any uid
// can run, and the one reviewer stub. The checks that are shell in the
// Dockerfile are EXECUTED here from the Dockerfile's own text, so the FATAL
// guards are proved to fail, not just to be present.
//
// Building the image is not part of the suite: it needs docker and the
// network. `QCR_RELEASE_IMAGE=<tag> npx vitest run tests/release-image.test.ts`
// adds the run-it checks against an image built locally:
//   docker build -f docker/Dockerfile -t qcr-release .
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config.js";
import { readInventory } from "./helpers/context-files.js";
import { copiedBeforeTsc, outOfTreeTypeInputs } from "./helpers/out-of-tree-imports.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string): string => readFileSync(join(root, rel), "utf8");
const dockerfile = read("docker/Dockerfile");
const ignore = read("docker/Dockerfile.dockerignore");
const groupVars = read("deploy/ansible/group_vars/all.yml");
const cfg = parseConfig(read("config.example.toml"));

const gv = (key: string): string | undefined =>
  new RegExp(`^${key}:\\s*"?([^"\\n#]+?)"?\\s*(?:#.*)?$`, "m").exec(groupVars)?.[1];
const arg = (name: string): string | undefined =>
  new RegExp(`^ARG ${name}=(.+)$`, "m").exec(dockerfile)?.[1];

/** Instruction lines with continuations joined and comments dropped. */
const instructions = (text: string): string[] =>
  text
    .replace(/\\\n/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
const lines = instructions(dockerfile);
/** The Dockerfile with its comments gone: what the checks below are about. */
const code = lines.join("\n");
/** The body of the one RUN line containing `needle`. */
const runWith = (needle: string): string => {
  const hits = lines.filter((l) => l.startsWith("RUN ") && l.includes(needle));
  expect(hits, `RUN lines containing ${needle}`).toHaveLength(1);
  return hits[0]!.slice(4);
};

describe("release image — stages and pins", () => {
  it("has the build and release stages, release last (the default target)", () => {
    const stages = [...dockerfile.matchAll(/^FROM\s+\S+\s+AS\s+(\S+)$/gm)].map((m) => m[1]);
    expect(stages).toContain("build");
    expect(stages).toContain("release");
    expect(stages.at(-1)).toBe("release");
  });

  it("is multi-arch by construction: no pinned platform, no arch literal", () => {
    expect(code).not.toMatch(/--platform/);
    expect(code).not.toMatch(/\b(amd64|arm64|aarch64|x86_64)\b/);
    // the one arch-dependent line asks dpkg
    expect(code).toContain("dpkg --print-architecture");
  });

  it("pi: ARG defaults == config.toml [pi] == group_vars == package.json", () => {
    const pkg = JSON.parse(read("package.json")) as {
      dependencies: Record<string, string>;
    };
    expect(arg("PI_VERSION")).toBe(cfg.pi.version);
    expect(arg("PI_VERSION")).toBe(gv("pi_version"));
    expect(arg("PI_PACKAGE")).toBe(cfg.pi.package);
    expect(arg("PI_PACKAGE")).toBe(gv("pi_npm_package"));
    expect(pkg.dependencies[cfg.pi.package]).toBe(arg("PI_VERSION"));
  });

  it("node default == group_vars; tmux's version is the Dockerfile's alone", () => {
    expect(arg("TMUX_VERSION")).toMatch(/^\d+\.\d+[a-z]?$/);
    expect(gv("tmux_version")).toBeUndefined();
    expect(arg("NODE_MAJOR")).toBe(gv("node_major"));
  });

  it("carries the labels the VM's updater reads: layout, preflight, run spec, the pi pin", () => {
    expect(dockerfile).toMatch(
      /LABEL qcr\.layout="release" \\\n\s+qcr\.preflight="true" \\\n\s+qcr\.runspec="2" \\\n\s+qcr\.pi="\$\{PI_VERSION\}"/,
    );
    expect(dockerfile).toContain('LABEL qcr.build-sha="${BUILD_SHA}"');
    // The run spec the image needs is the one scripts/deploy.sh renders.
    const deploy = readFileSync(resolve(root, "scripts/deploy.sh"), "utf8");
    expect(/^RUNSPEC_VERSION=(\d+)$/m.exec(deploy)?.[1]).toBe("2");
  });

  it("carries the bot's setid helper: qcr-setid with file capabilities, one identity, its gate group labelled", () => {
    // MUTATION: drop the setcap line — the build check and this test fail
    expect(dockerfile).toMatch(/ARG QCR_SETID_GID=4748\n/);
    expect(dockerfile).toMatch(/ARG QCR_TOOL_UID=65534\n/);
    expect(dockerfile).toMatch(/ARG QCR_TOOL_GID=4749\n/);
    // built from the repo's own source, with the identity compiled in — never a
    // copy of setpriv, which could switch to any uid (root among them)
    expect(dockerfile).toContain(
      'gcc -O2 -Wall -Wextra -Werror -DTOOL_UID="${QCR_TOOL_UID}" -DTOOL_GID="${QCR_TOOL_GID}"',
    );
    expect(dockerfile).not.toMatch(/command -v setpriv\)" \/usr\/local\/libexec/);
    expect(dockerfile).toContain(
      'install -o root -g "${QCR_SETID_GID}" -m 0750 /tmp/qcr-setid /usr/local/libexec/qcr/qcr-setid',
    );
    expect(dockerfile).toContain(
      "setcap cap_setuid,cap_setgid=ep /usr/local/libexec/qcr/qcr-setid",
    );
    // the build fails unless the capabilities really are on the file
    expect(dockerfile).toMatch(
      /getcap \/usr\/local\/libexec\/qcr\/qcr-setid \| grep -q 'cap_setgid,cap_setuid=ep'/,
    );
    expect(dockerfile).toContain('LABEL qcr.setid-gid="${QCR_SETID_GID}"');
    expect(dockerfile).toContain('qcr.tool-uid="${QCR_TOOL_UID}"');
    expect(dockerfile).toContain('qcr.tool-gid="${QCR_TOOL_GID}"');
    expect(dockerfile).toContain(
      'ENV QCR_IMAGE_TOOL_UID="${QCR_TOOL_UID}" QCR_IMAGE_TOOL_GID="${QCR_TOOL_GID}"',
    );
    // the source refuses root at compile time, and every switch but the one identity
    const src = read("docker/setid/qcr-setid.c");
    expect(src).toContain("#if TOOL_UID == 0 || TOOL_GID == 0");
    expect(src).toContain('"--reuid=" STR(TOOL_UID)');
    expect(src).toContain('"--regid=" STR(TOOL_GID)');
    expect(read("docker/Dockerfile.dockerignore")).toContain("!docker/setid/qcr-setid.c\n");
    // the capabilities are set after everything that could drop them, and the
    // world-readable sweep of the app root never reaches the helper
    const at = dockerfile.indexOf("setcap cap_setuid");
    expect(dockerfile.slice(at)).not.toMatch(/(chown|chmod|install)[^\n]*libexec\/qcr\/qcr-setid/);
    expect(dockerfile).toMatch(/chmod -R a\+rX,go-w \/opt\/qcr &&/);
    // the entrypoint's default is the same path and gate group
    const entry = read("docker/entrypoint.sh");
    expect(entry).toContain('SETID_HELPER="${QCR_SETID_HELPER:-/usr/local/libexec/qcr/qcr-setid}"');
    expect(entry).toContain("${QCR_SETID_GID:-4748}");
    // qcr.preflight says the image HAS `daemon --preflight`: it is labelled
    // by the change that adds the subcommand, never before it exists, so until then
    // qcr-update refuses every image (nothing deploys before the cutover).
    const hasSubcommand =
      spawnSync("grep", ["-rlF", "--", "daemon --preflight", "src"], { cwd: root }).status === 0;
    expect(hasSubcommand).toBe(true);
    expect(dockerfile).toMatch(/qcr\.preflight\s*=\s*"true"/);
  });

  it("install lines reference the ARGs, never a literal version", () => {
    expect(runWith("FATAL: pi versions disagree")).toContain(
      "node_modules/${PI_PACKAGE}/package.json",
    );
    expect(code).not.toMatch(/pi-coding-agent@\d/);
    expect(dockerfile).toContain("tmux-${TMUX_VERSION}");
  });

  it("pi comes from npm ci alone: no global pi CLI", () => {
    expect(lines).toContain("RUN npm ci --no-audit --no-fund");
    expect(code).not.toContain("npm install -g");
    expect(code).not.toContain("npm root -g");
    // the one pi's bin is there, and no pi answers on the PATH
    expect(runWith("! command -v pi")).toContain("[ -x /opt/qcr/node_modules/.bin/pi ]");
  });

  it("builds tmux from source; there are no OpenViking layers", () => {
    expect(lines.some((l) => /^RUN .*\.\/configure && make/.test(l))).toBe(true);
    expect(runWith("tmux -V")).toBe("tmux -V");
    expect(code).not.toMatch(/openviking|llama|\.gguf/i);
  });

  it("the build stage compiles with tsc and verifies dist", () => {
    expect(lines).toContain("RUN npx tsc -b && node scripts/verify-dist.mjs");
    // the pi Plugin's skills are gitignored and rendered, here as in a checkout's
    // build; the release stage takes them with the rest of packages/.
    // MUTATION: drop the render from the build stage — this fails.
    expect(lines).toContain("RUN node plugins/qcr/render.mjs pi");
    expect(lines).toContain("COPY plugins/qcr/templates plugins/qcr/templates");
    // …then ships production dependencies only
    expect(runWith("npm prune")).toContain("--omit=dev");
  });
});

describe("release image — any uid, a root-owned tree", () => {
  it("bakes /opt/qcr and runs from it", () => {
    expect(lines).toContain("WORKDIR /opt/qcr");
    expect(lines.at(-2)).toBe("WORKDIR /opt/qcr");
    // the one entrypoint, mode dispatch (tests/entrypoint.test.ts)
    expect(lines.at(-1)).toBe('ENTRYPOINT ["/opt/qcr/docker/entrypoint.sh"]');
  });

  it("creates no user and chowns nothing: the caller picks the uid", () => {
    expect(code).not.toMatch(/useradd|adduser|chown|--chown/);
    // the companion's and the VM's per-uid build args are gone
    expect(code).not.toMatch(/COMPANION_UID|REVIEW_UID/);
    // a default for a bare `docker run` is numeric: it needs no passwd entry
    expect(lines.filter((l) => l.startsWith("USER "))).toEqual(["USER 1000:1000"]);
  });

  it("fixes HOME at a world-writable sticky dir, so every uid has one", () => {
    expect(lines).toContain("ENV HOME=/home/qcr");
    expect(runWith("/home/qcr")).toContain("install -d -m 1777 /home/qcr /home/qcr/.pi");
  });

  it("makes pi's agent dir writable by any uid, so a new login volume starts that way", () => {
    expect(runWith("/home/qcr")).toBe(
      "install -d -m 1777 /home/qcr /home/qcr/.pi && install -d -m 0777 /home/qcr/.pi/agent",
    );
  });

  it("makes the tree world-readable and writable by no runtime uid", () => {
    expect(runWith("chmod -R")).toBe(
      "chmod -R a+rX,go-w /opt/qcr && chmod 0444 /opt/qcr/AGENTS.override.md",
    );
  });

  it("lets git read repos mounted under any owner", () => {
    expect(runWith("safe.directory")).toBe("git config --system --add safe.directory '*'");
  });

  it("bakes code, seeds, manifest and profiles", () => {
    const copies = lines.filter((l) => l.startsWith("COPY ") && !l.includes("--from"));
    for (const dir of ["src", "extensions", "agents", "prompts", "seeds", "profiles", "schemas"])
      expect(copies, dir).toContain(`COPY ${dir} ./${dir}`);
    expect(copies).toContain(
      "COPY tests/fixtures/seed-manifest.json ./tests/fixtures/seed-manifest.json",
    );
    expect(lines).toContain("COPY --from=build /src/dist ./dist");
    expect(lines).toContain("COPY --from=build /src/node_modules ./node_modules");
    // the review core: node_modules/@quickchatai/pi-quickreview is a link to
    // ../../packages/pi-plugin, so without this every core import dangles
    expect(lines).toContain("COPY --from=build /src/packages ./packages");
  });

  // `qcr regression` has no default case set: the committed one is a
  // synthetic fixture whose heads exist in no repository, so the image has
  // nothing to carry it for (src/replay.ts NO_DEFAULT_SET).
  // MUTATION: copy tests/fixtures/regression-cases.json into the image — this fails.
  it("carries no regression case set: `qcr regression` takes the one --set names", () => {
    expect(lines.filter((l) => l.includes("regression-cases"))).toEqual([]);
  });

  it("every host path the Dockerfile copies is admitted by its own .dockerignore", () => {
    const admitted = new Set(
      ignore
        .split("\n")
        .filter((l) => l.startsWith("!"))
        .map((l) => l.slice(1)),
    );
    expect(ignore.split("\n").find((l) => l && !l.startsWith("#"))).toBe("*");
    const sources = lines
      .filter((l) => l.startsWith("COPY ") && !l.includes("--from"))
      .flatMap((l) => l.split(/\s+/).slice(1, -1))
      .map((p) => p.replace(/\/$/, ""));
    const covers = (a: string, s: string): boolean => s === a || s.startsWith(`${a}/`);
    for (const s of new Set(sources))
      expect(
        [...admitted].some((a) => covers(a, s)),
        s,
      ).toBe(true);
    // nothing else rides: every admitted path is copied
    for (const a of admitted)
      expect(
        sources.some((s) => covers(a, s)),
        a,
      ).toBe(true);
  });

  it("the build stage copies every file the app imports from outside its trees", () => {
    // src/plugincli.ts types itself from plugins/qcr/render.d.mts; without it
    // tsc reads the untyped render.mjs and the build stage fails.
    // MUTATION: drop the `COPY plugins/qcr/render.d.mts` line — this fails.
    const inputs = outOfTreeTypeInputs(root);
    expect(inputs).toContain("plugins/qcr/render.d.mts");
    for (const rel of inputs) expect(copiedBeforeTsc(lines, rel), rel).toBe(true);
  });

  it("the secrets and state of a checkout are never admitted", () => {
    for (const bad of ["state", "evidence", ".env", "secrets", ".git"])
      expect(ignore.split("\n")).not.toContain(`!${bad}`);
    expect(ignore).toContain("**/.git");
    expect(ignore).toContain("**/node_modules");
  });
});

describe("release image — the reviewer stub", () => {
  it("lands as /opt/qcr/AGENTS.override.md, read-only, in the engine's cwd", () => {
    expect(lines).toContain("COPY deploy/reviewer/AGENTS.override.md ./AGENTS.override.md");
    // no full contributor guide anywhere in the tree: pi would find it
    expect(lines.filter((l) => /\b(AGENTS|CLAUDE)\.md\b/.test(l))).toEqual([]);
  });

  it("the inventory records the image's cwd loading exactly the stub", () => {
    const row = readInventory().routes["release-image"];
    expect(row?.cwd).toBe("/opt/qcr");
    expect(row?.effective).toEqual([
      { path: "/opt/qcr/AGENTS.override.md", source: "deploy/reviewer/AGENTS.override.md" },
    ]);
  });
});

describe("release image — rule 5: no claude", () => {
  it("asserts its absence and installs nothing of Anthropic's", () => {
    expect(lines).toContain("RUN ! command -v claude");
    expect(code).not.toMatch(/@anthropic-ai|claude-code|claude_driver/);
  });

  it("the claude arm lives only in bench/aacr/Dockerfile", () => {
    const bench = read("bench/aacr/Dockerfile");
    expect(`${bench}\n${dockerfile}`).toMatch(/claude/);
    expect(lines.filter((l) => /claude/i.test(l))).toEqual(["RUN ! command -v claude"]);
  });
});

// ---- the shell checks, executed ---------------------------------------------

interface Sandbox {
  dir: string;
  bin: string;
  env: NodeJS.ProcessEnv;
}

/** A scratch /opt/qcr: the seed trees and manifest, plus a fake npm. */
function sandbox(): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), "release-image-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const manifest = JSON.parse(read("tests/fixtures/seed-manifest.json")) as {
    files: Record<string, string>;
  };
  const app = join(dir, "opt-qcr");
  mkdirSync(join(app, "tests", "fixtures"), { recursive: true });
  copyFileSync(
    join(root, "tests/fixtures/seed-manifest.json"),
    join(app, "tests", "fixtures", "seed-manifest.json"),
  );
  for (const rel of Object.keys(manifest.files))
    for (const at of [rel, join("seeds", rel)]) {
      mkdirSync(dirname(join(app, at)), { recursive: true });
      copyFileSync(join(root, at), join(app, at));
    }
  return {
    dir,
    bin,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      PI_PACKAGE: cfg.pi.package,
      PI_VERSION: cfg.pi.version,
    },
  };
}

function sh(s: Sandbox, script: string): { status: number | null; stderr: string } {
  // the Dockerfile's RUN steps `cd /opt/qcr`; point that at the scratch copy
  const r = spawnSync("/bin/sh", ["-c", script.replaceAll("/opt/qcr", join(s.dir, "opt-qcr"))], {
    env: s.env,
    encoding: "utf8",
  });
  return { status: r.status, stderr: r.stderr };
}

describe("release image — the build-time checks fail when they should", () => {
  const hasJq = spawnSync("jq", ["--version"]).status === 0;

  it("has no check on pi's subagent example: the lens tool is ours", () => {
    expect(code).not.toContain("examples/extensions/subagent");
  });

  it.skipIf(!hasJq)("FATAL: a seed that no longer hashes to the manifest", () => {
    const s = sandbox();
    try {
      const step = runWith("seed-manifest.json | sha256sum");
      expect(sh(s, step).status).toBe(0);
      const victim = Object.keys(
        (JSON.parse(read("tests/fixtures/seed-manifest.json")) as { files: object }).files,
      )[0]!;
      // drift in the live tree…
      writeFileSync(join(s.dir, "opt-qcr", victim), "drifted\n");
      expect(sh(s, step).status).not.toBe(0);
      // …and in the canonical copy under seeds/
      copyFileSync(join(root, victim), join(s.dir, "opt-qcr", victim));
      expect(sh(s, step).status).toBe(0);
      writeFileSync(join(s.dir, "opt-qcr", "seeds", victim), "drifted\n");
      const bad = sh(s, step);
      expect(bad.status).not.toBe(0);
      expect(bad.stderr).toContain("FATAL: the baked seeds do not match");
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });

  it("! command -v claude fails when a claude is on PATH", () => {
    const s = sandbox();
    try {
      const step = runWith("command -v claude");
      // a PATH the host's own claude is not on
      s.env.PATH = s.bin;
      expect(sh(s, step).status).toBe(0);
      const claude = join(s.bin, "claude");
      writeFileSync(claude, "#!/bin/sh\n");
      chmodSync(claude, 0o755);
      expect(sh(s, step).status).not.toBe(0);
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });

  it("the one pi's version must agree with the ARG and config.example.toml", () => {
    const s = sandbox();
    try {
      const step = runWith("FATAL: pi versions disagree");
      // the scratch tree has no node_modules pi: the step refuses…
      expect(sh(s, step).status).not.toBe(0);
      // …and passes once node_modules and config both say 1.10.0
      const pkg = join(s.dir, "opt-qcr", "node_modules", cfg.pi.package);
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: cfg.pi.version }));
      copyFileSync(
        join(root, "config.example.toml"),
        join(s.dir, "opt-qcr", "config.example.toml"),
      );
      expect(sh(s, step).status).toBe(0);
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ version: "9.9.9" }));
      const bad = sh(s, step);
      expect(bad.status).not.toBe(0);
      expect(bad.stderr).toContain("FATAL: pi versions disagree");
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });

  it("FATAL unless pi is node_modules/.bin/pi alone", () => {
    const s = sandbox();
    try {
      const step = runWith("! command -v pi");
      // a PATH the host's own pi is not on
      s.env.PATH = s.bin;
      // no bin in node_modules: refused…
      const none = sh(s, step);
      expect(none.status).not.toBe(0);
      expect(none.stderr).toContain("FATAL: pi must be node_modules/.bin/pi alone");
      // …the bin alone passes…
      const binDir = join(s.dir, "opt-qcr", "node_modules", ".bin");
      mkdirSync(binDir, { recursive: true });
      writeFileSync(join(binDir, "pi"), "#!/bin/sh\n");
      chmodSync(join(binDir, "pi"), 0o755);
      expect(sh(s, step).status).toBe(0);
      // …and a second pi on the PATH is refused
      writeFileSync(join(s.bin, "pi"), "#!/bin/sh\n");
      chmodSync(join(s.bin, "pi"), 0o755);
      expect(sh(s, step).status).not.toBe(0);
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });
});

// ---- the image itself (opt-in) ----------------------------------------------

const image = process.env.QCR_RELEASE_IMAGE;
describe.skipIf(!image)("release image — a locally built image", () => {
  const run = (user: string, ...args: string[]) =>
    spawnSync("docker", ["run", "--rm", "--user", user, image!, ...args], { encoding: "utf8" });

  it.each(["1000:1000", "4242:4242", "0:0"])("version --json runs under uid %s", (user) => {
    const r = run(user, "version", "--json");
    expect(r.status, r.stderr).toBe(0);
    const v = JSON.parse(r.stdout) as { schema_version: number; pi: { version: string } };
    expect(v.schema_version).toBe(1);
    expect(v.pi.version).toBe(cfg.pi.version);
  });

  it("nothing under /opt/qcr but state/ is writable, HOME is, claude is absent", () => {
    const r = spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "--user",
        "4242:4242",
        "--entrypoint",
        "sh",
        image!,
        "-c",
        "! touch /opt/qcr/x 2>/dev/null && touch /opt/qcr/state/x && mkdir -p $HOME/.pi && ! command -v claude && tmux -V",
      ],
      { encoding: "utf8" },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(root, "docker/Dockerfile"))).toBe(true);
  });
});
