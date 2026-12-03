// The PR replay's two SIDES: which profile each one reviews with,
// resolved the way the daemon resolves its own at boot, and each built into
// its own agent set.
//
//   * NEW — the profile setup works on (the interview's, else the one the
//     live config names), as it is on disk now; or one named outright.
//   * OLD — by default the same profile as it stood before setup's LAST write
//     to it (baselines.ts): the recorded files put back over a copy of the
//     config home's `profiles/` in the state home, and resolved from there.
//     Or an earlier write by its id, another profile (`profile:<name>`), or
//     `none` — the reviewer as shipped, with no profile at all.
//
// Each side's config is the live `config.toml` under that side's profile (the
// profile wins, as in the daemon), and its build is `buildAgents` in `"pr"`
// mode — the round build wire.ts makes, composed from the same addenda (the
// registry, the config's, the profile's pack and its per-lens tuning) — with
// read-only leaves (`readOnlyLeaves`): the companion's case runner loads
// bash-guard as their only extension, so no memory tool exists there. What
// the daemon's build adds and a replay leaves out is the same-day feedback
// addendum (it is not the profile's).
//
// Builds land in `<state home>/replay/agents/<side>/`, the old side's config
// home in `<state home>/replay/home/old/`; both are rebuilt on every preview
// and start, so a replay always reads the profiles as they are.
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parseConfig, type Config } from "../config.js";
import { ecosystemFor, type Ecosystem } from "@quickchatai/pi-quickreview/src/ecosystem.js";
import type { HeuristicsExtension } from "@quickchatai/pi-quickreview/src/heuristics.js";
import {
  PASS_ADDENDA,
  buildAgents,
  configAddenda,
  identityVars,
} from "@quickchatai/pi-quickreview/src/include.js";
import {
  assertPathSegment,
  configHome,
  homeProfileLookup,
  locateConfig,
  PROFILES_DIR,
  type InstallEnv,
} from "../install.js";
import { lensTuningAddenda, roundAgentModels } from "@quickchatai/pi-quickreview/src/lenstuning.js";
import { postingPolicyAddenda } from "@quickchatai/pi-quickreview/src/postingpolicy.js";
import {
  applyProfileOverlays,
  loadProfileAddenda,
  loadProfileEcosystem,
  loadProfileHeuristics,
  loadProfileThreatModel,
  type ProfileLookup,
} from "@quickchatai/pi-quickreview/src/profiles.js";
import { latestBaseline, readBaselines, type ProfileBaseline } from "./baselines.js";
import type { Refusal, StateFs } from "./engine.js";
import { isAgentName } from "@quickchatai/pi-quickreview/src/scan/caseread.js";
import { checkProfile, copyTree, unlinkWritePath } from "./profile.js";
import type { SideName } from "./replay.js";
import { profileStatus, recoverProfileWrite } from "./tuning.js";

/** Where each side's agents are built, relative to the state home. */
export const REPLAY_AGENTS_DIR = "replay/agents";
/** Where the old side's config home is put back together. */
export const REPLAY_HOME_DIR = "replay/home/old";

/** Which profiles to compare. `old`: a baseline id, `profile:<name>`, or
 * `none`; null = the profile before setup's last write to the new one. */
export interface SideRequest {
  old: string | null;
  new_profile: string | null;
}

/** One side, resolved and built. */
export interface ReplaySide {
  name: SideName;
  /** The profile it reviews with ("" = none: the reviewer as shipped). */
  profile: string;
  /** Where the profile comes from, for the operator. */
  basis: string;
  /** The baseline it was put back from, when it was. */
  baseline: string | null;
  cfg: Config;
  ecosystem: Ecosystem;
  heuristics: HeuristicsExtension;
  /** The profile's threat model (`loadProfileThreatModel`), or null when it
   * keeps none: what a round of this side plans by when the repository keeps
   * no threat model of its own. */
  threatModel: string | null;
  agentsDir: string;
  /** The built agent file, or null when this build has no such agent. */
  agentText(agent: string): string | null;
}

export interface SidesDeps {
  /** The app checkout (the lens sources and the generic example profiles). */
  root: string;
  /** The install environment: where the live config and its config home are. */
  env: InstallEnv;
  /** The state home: absolute, and as the setup port. */
  stateRoot: string;
  state: StateFs;
  clock: () => Date;
}

const clean = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A side's profile before it is resolved: which one, from which config home. */
interface SideSource {
  profile: string;
  env: InstallEnv;
  basis: string;
  baseline: string | null;
}

/**
 * Resolve and build both sides of a replay — or say why not: no live config,
 * no profile to compare, no recorded write to compare against, a side that
 * would not load (the daemon's own check), a build that failed.
 */
export function replaySides(
  deps: SidesDeps,
  req: SideRequest,
): { ok: true; sides: Record<SideName, ReplaySide> } | Refusal {
  let toml: string;
  let parsed: Config;
  try {
    const path = locateConfig({ env: deps.env }).path;
    toml = readFileSync(path, "utf8");
    parsed = parseConfig(toml);
  } catch (err) {
    return { ok: false, errors: [`the live config cannot be read: ${clean(err)}`] };
  }

  const home = { root: deps.root, env: deps.env };
  // A profile write awaiting recovery may have left a profile half written:
  // no side is resolved until it is retried, whichever profiles are named.
  const pending = recoverProfileWrite(
    { state: deps.state, profiles: home, memory: null, clock: deps.clock },
    false,
  );
  if (!pending.ok) return pending;
  let newProfile = (req.new_profile ?? "").trim();
  if (newProfile === "") {
    const status = profileStatus({
      state: deps.state,
      profiles: home,
      memory: null,
      clock: deps.clock,
    });
    // A refusal (a pending profile write awaiting recovery) carries the
    // operator's next step; it is returned, not read as "no profile".
    if ("ok" in status) return status;
    newProfile = status.profile ?? "";
  }
  if (newProfile === "") {
    return {
      ok: false,
      errors: [
        "no profile to replay: setup has written none and the live config names none — finish the interview's write, or pass new_profile",
      ],
    };
  }
  const newSource: SideSource = {
    profile: newProfile,
    env: deps.env,
    basis: `profile "${newProfile}" as it is now`,
    baseline: null,
  };

  const old = oldSource(deps, req.old, newProfile);
  if (!old.ok) return old;

  const sides = {} as Record<SideName, ReplaySide>;
  for (const [name, src] of [
    ["old", old.source],
    ["new", newSource],
  ] as const) {
    if (src.profile !== "") {
      const check = checkProfile({ root: deps.root, env: src.env }, src.profile);
      if (!check.ok)
        return {
          ok: false,
          errors: [`the ${name} side (${src.basis}) would not load:`, ...check.errors],
        };
    }
    try {
      sides[name] = buildSide(deps, name, src, parsed);
    } catch (err) {
      return {
        ok: false,
        errors: [`the ${name} side (${src.basis}) could not be built: ${clean(err)}`],
      };
    }
  }
  return { ok: true, sides };
}

/** What `old` names, as a side source — putting a baseline back together
 * in the state home when it names one. */
function oldSource(
  deps: SidesDeps,
  raw: string | null,
  newProfile: string,
): { ok: true; source: SideSource } | Refusal {
  const asked = (raw ?? "").trim();
  if (asked === "none")
    return {
      ok: true,
      source: {
        profile: "",
        env: deps.env,
        basis: "no profile — the reviewer as shipped",
        baseline: null,
      },
    };
  if (asked.startsWith("profile:")) {
    const name = asked.slice("profile:".length).trim();
    try {
      assertPathSegment("profile", name);
    } catch (err) {
      return { ok: false, errors: [clean(err)] };
    }
    return {
      ok: true,
      source: {
        profile: name,
        env: deps.env,
        basis: `profile "${name}" as it is now`,
        baseline: null,
      },
    };
  }
  const read = readBaselines(deps.state);
  if (read.state !== "ok") return { ok: false, errors: [read.error] };
  const known = read.baselines.map((b) => `${b.id} (${b.profile}, ${b.taken_at})`);
  const b =
    asked === ""
      ? latestBaseline(read.baselines, newProfile)
      : (read.baselines.find((x) => x.id === asked) ?? null);
  if (b === null) {
    return {
      ok: false,
      errors: [
        asked === ""
          ? `no write to profile "${newProfile}" was recorded, so there is no "before" to replay against`
          : `no recorded write ${JSON.stringify(asked)}`,
        `pass old: a recorded write's id${known.length ? ` (${known.join("; ")})` : " (none recorded yet)"}, "profile:<name>" for another profile, or "none" for the reviewer as shipped`,
      ],
    };
  }
  // Every later write to the same profile is unwound too (newest first, `b`
  // last): a file only a LATER write changed — a style guide redrafted after
  // `b` — must read as it did before `b`, not as it does now.
  const at = read.baselines.indexOf(b);
  const unwind = read.baselines
    .slice(at)
    .filter((x) => x.profile === b.profile)
    .reverse();
  return restoreBaseline(deps, b, unwind);
}

/** A copy of the config home's `profiles/` with baseline `b` put back, in
 * the state home — the profiles as they read before that write. `unwind`
 * is every recorded write to `b.profile` from the newest down to `b`
 * itself, applied in that order. */
function restoreBaseline(
  deps: SidesDeps,
  b: ProfileBaseline,
  unwind: readonly ProfileBaseline[] = [b],
): { ok: true; source: SideSource } | Refusal {
  const out = join(deps.stateRoot, REPLAY_HOME_DIR);
  try {
    assertPathSegment("profile", b.profile);
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    // The copy keeps links: one that led inside profiles/ leads to the same
    // place in the copy (`copyTree`), one that leads out of it (a profile
    // directory linked into the operator's dotfiles) still points into the
    // LIVE tree, so every link on the path of a restoring write is cut first
    // — the same hazard, and the same guard, as `checkStaged`.
    const real = join(configHome(deps.env), PROFILES_DIR);
    const root = join(out, PROFILES_DIR);
    if (existsSync(real)) copyTree(realpathSync(real), root, [real]);
    const dir = join(root, b.profile);
    for (const w of unwind) {
      if (!w.existed) {
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      for (const [rel, text] of Object.entries(w.files)) {
        const full = join(dir, assertPathSegment("profile file", rel));
        unlinkWritePath(root, relative(root, full));
        if (text === null) rmSync(full, { force: true });
        else {
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, text);
        }
      }
    }
  } catch (err) {
    return {
      ok: false,
      errors: [`the profile before write ${b.id} could not be put back together: ${clean(err)}`],
    };
  }
  const env: InstallEnv = { ...deps.env, QCR_CONFIG_HOME: out };
  if (b.existed) {
    return {
      ok: true,
      source: {
        profile: b.profile,
        env,
        basis: `profile "${b.profile}" before write ${b.id}`,
        baseline: b.id,
      },
    };
  }
  // The write CREATED the profile: before it, PR rounds used whatever the
  // live config named then.
  const then = b.config_named;
  if (then === null) {
    return {
      ok: false,
      errors: [
        `before write ${b.id} the live config could not be read, so what reviewed then is unknown — pass old explicitly`,
      ],
    };
  }
  if (then === b.profile) {
    return {
      ok: false,
      errors: [
        `before write ${b.id} the live config already named "${b.profile}", which did not exist yet — pass old explicitly ("none", or "profile:<name>")`,
      ],
    };
  }
  return {
    ok: true,
    source: {
      profile: then,
      env,
      basis:
        then === ""
          ? `no profile (before write ${b.id} created "${b.profile}")`
          : `profile "${then}" (the live config's, before write ${b.id} created "${b.profile}")`,
      baseline: b.id,
    },
  };
}

/** One side's config and build: the live config under the side's profile,
 * composed the way wire.ts composes a round's build. */
function buildSide(deps: SidesDeps, name: SideName, src: SideSource, parsed: Config): ReplaySide {
  const lookup: ProfileLookup = homeProfileLookup(src.env);
  const base = structuredClone(parsed);
  base.review = { ...base.review, profile: src.profile };
  const cfg = applyProfileOverlays(deps.root, base, lookup);
  const ecosystemName = loadProfileEcosystem(deps.root, src.profile, lookup);
  const heuristics = loadProfileHeuristics(deps.root, src.profile, lookup);
  const threatModel = loadProfileThreatModel(deps.root, src.profile, lookup);
  const outDir = join(deps.stateRoot, REPLAY_AGENTS_DIR, name);
  buildAgents(join(deps.root, "agents"), outDir, {
    root: deps.root,
    mode: "pr",
    readOnlyLeaves: true,
    tiers: cfg.models.tiers,
    riskPasses: cfg.models.risk_passes,
    validateTier: cfg.models.validate_tier,
    vars: identityVars(cfg),
    ecosystem: ecosystemName,
    models: roundAgentModels(cfg),
    addenda: [
      ...PASS_ADDENDA,
      ...configAddenda(cfg.review, cfg.security),
      ...loadProfileAddenda(deps.root, src.profile, lookup),
      ...lensTuningAddenda(cfg.lenses),
      ...postingPolicyAddenda(cfg.posting),
    ],
  });
  return {
    name,
    profile: src.profile,
    basis: src.basis,
    baseline: src.baseline,
    cfg,
    ecosystem: ecosystemFor(ecosystemName),
    heuristics,
    threatModel,
    agentsDir: outDir,
    agentText: (agent) => {
      if (!isAgentName(agent)) return null;
      try {
        return readFileSync(join(outDir, `${agent}.md`), "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw new Error(`the built agent ${agent} cannot be read: ${clean(err)}`, { cause: err });
      }
    },
  };
}
