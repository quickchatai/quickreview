// The Ansible inventory, filled from the interview.
//
// `deploy/ansible/inventory.example.ini` is the tracked template and
// `inventory.ini` beside it is gitignored, operator-local and exactly where
// `scripts/deploy.sh` looks by default. So the guided route does not invent a
// path, an env var or a second inventory: it writes the file the manual route
// already reads, in the shape the example documents.
//
// One thing here is not obvious, and it is deliberate. The ingress choice has
// to reach the playbook as `cloudflared_enabled`, and the tracked
// `group_vars/all.yml` sets it to true. We do NOT edit that file: it is
// committed, and editing it would dirty the working tree — which is precisely
// what `scripts/deploy.sh` refuses to deploy. Instead the value rides the
// inventory as a HOST var on the host line. In Ansible's precedence order,
// inventory host vars outrank playbook group_vars/all, so the operator's
// answer wins without a single tracked byte changing and without an `-e`
// override the wizard would have to smuggle past the script.
//
// The step also pins the operator TUI to this machine: `[tui] target = "ssh"`
// (the shipped default, asserted rather than assumed), `[tui] ssh_host` = the
// recorded alias, and `[tui] container` / `memory_container` = the names the
// deploy gives the server's containers (never the compose route's). The TUI's
// native ssh mode is what this topology uses; its local mode
// (`target = "local"`) belongs to the this-computer route. And it points the
// daemon at the memory sidecar the deploy runs (`[openviking] endpoint =
// "remote"`, `host` = the sidecar's name), which deploy.sh requires of every
// release.
import { existsSync } from "node:fs";
import { effectiveInventoryPath } from "./deploysh.js";
import { join } from "node:path";
import type {
  CheckResult,
  OnboardAdapters,
  OnboardingStep,
  StepContext,
  StepReport,
} from "../engine.js";
import {
  configPath,
  ingressOptionOf,
  readConfigText,
  readTextOrNull,
  rootOf,
  writeAtomic,
} from "./compose.js";
import { assertNoDryRunEdit, patchToml, tomlString, type TomlEdit } from "./configfill.js";
import {
  declaredEmbedderOf,
  EMBEDDER_HOST_DEFAULTS,
  embedderHostVars,
  localEmbedderHostVars,
  localEmbedderRuntimeOf,
  type DeclaredEmbedder,
  type LocalEmbedderRuntime,
} from "./embeddings.js";
import { readTomlKey } from "./ingress.js";
import { SSH_USER_CHOICE_KEY } from "./ssh.js";
import { SSH_ALIAS_RE, TOPOLOGY_STEP_ID, sshAliasOf, topologyOf } from "./topology.js";

export const VM_INVENTORY_STEP_ID = "vm_inventory";

/** The inventory group the playbook targets (`hosts: quickreview`). */
export const INVENTORY_GROUP = "quickreview";

export function inventoryPath(root: string): string {
  return effectiveInventoryPath(root);
}

export function inventoryExamplePath(root: string): string {
  return join(
    process.env.QC_ANSIBLE_DIR || join(root, "deploy", "ansible"),
    "inventory.example.ini",
  );
}

export interface InventoryFacts {
  host: string;
  /** Empty when the operator's ssh config already sets the login user. */
  ansibleUser: string;
  pythonInterpreter: string;
  /** false ⇒ the playbook installs no cloudflared and depends on no token. */
  cloudflaredEnabled: boolean;
  /** The embedder config.toml declares. A hosted opt-in rides the
   * host line as host vars (the tracked group_vars say local); the local
   * default writes nothing. */
  embedder: DeclaredEmbedder;
  /** The local embedder's port and threads config.toml declares; a value
   * other than the shipped default rides the host line too. Absent ⇒ the
   * defaults. */
  localEmbedder?: LocalEmbedderRuntime;
}

/** Every host var this step may write, with the value the deploy uses when
 * the inventory sets none: the tracked group_vars default, which the loader's
 * own defaults mirror (tests hold the two equal). */
const HOST_VAR_DEFAULTS = EMBEDDER_HOST_DEFAULTS;

/** The embedder host vars the facts call for. */
function embedderVarsFor(f: InventoryFacts): Array<[string, string]> {
  return [
    ...embedderHostVars(f.embedder),
    ...(f.localEmbedder ? localEmbedderHostVars(f.localEmbedder) : []),
  ];
}

export const DEFAULT_PYTHON_INTERPRETER = "/usr/bin/python3";

/** Render the inventory, in the example's shape. Pure — the test reads it. */
export function renderInventory(f: InventoryFacts): string {
  const lines = [
    "# Written by the QuickReview onboarding wizard from your answers.",
    "# It is the file scripts/deploy.sh reads by default, and it is gitignored:",
    "# your real hostnames stay on this machine. Edit it by hand whenever you",
    "# like — re-running the wizard's inventory step is what rewrites it.",
    "#",
    "# cloudflared_enabled rides the HOST line as a host var on purpose: host",
    "# vars outrank the tracked group_vars/all.yml, so your ingress choice wins",
    "# without editing a committed file (a dirty tree is a deploy refusal).",
    "# A hosted-embeddings opt-in (config.toml [openviking] embedding_provider),",
    "# and a local embedder port or thread count other than the default, ride",
    "# the same line the same way; the shipped defaults need no host var.",
    "",
    `[${INVENTORY_GROUP}]`,
    [
      `${f.host} cloudflared_enabled=${f.cloudflaredEnabled ? "true" : "false"}`,
      ...embedderVarsFor(f).map(([k, v]) => `${k}=${v}`),
    ].join(" "),
    "",
    `[${INVENTORY_GROUP}:vars]`,
  ];
  if (f.ansibleUser !== "") lines.push(`ansible_user=${f.ansibleUser}`);
  else
    lines.push(
      "# ansible_user is not set here: your ~/.ssh/config already decides the login user.",
    );
  lines.push(`ansible_python_interpreter=${f.pythonInterpreter}`);
  return `${lines.join("\n")}\n`;
}

/** The first host line, the way deploy.sh's own awk reads it: the first line
 * that is not blank, a comment or a group header. */
function firstHostLine(text: string): string | null {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";") || line.startsWith("["))
      continue;
    return line;
  }
  return null;
}

/** The first host of the group, the way deploy.sh's own awk reads it. */
export function parseInventoryHost(text: string): string {
  return firstHostLine(text)?.split(/\s+/)[0] ?? "";
}

/**
 * Whether the hosts deploy.sh will act on are the recorded alias: the
 * inventory's first host (what `provision` runs against) and the release's
 * ssh target, which is `$QC_VM_HOST` when the inherited environment sets it
 * and the inventory's first host otherwise. Every deploy consults this BEFORE
 * mutating: the wizard checks and verifies the recorded alias over ssh, so a
 * deploy that targets another host would ship to a machine the wizard never
 * looked at. `null` when both are the alias.
 */
export function inventoryTargetMismatch(
  root: string,
  alias: string,
  path = inventoryPath(root),
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const existing = readTextOrNull(path);
  if (existing === null) {
    return (
      `${path} does not exist yet — Fix: run the ${VM_INVENTORY_STEP_ID} step; it fills it from your answers ` +
      "(the deploy has nothing to target without it)"
    );
  }
  const host = parseInventoryHost(existing);
  if (host !== alias)
    return (
      `${path} targets "${host || "(nothing)"}", not the recorded alias "${alias}" — Fix: run the ` +
      `${VM_INVENTORY_STEP_ID} step, or edit the file if the inventory is right and the alias is wrong`
    );
  // deploy.sh reads `${QC_VM_HOST:-<first host>}`: an empty value is unset.
  const vmHost = env.QC_VM_HOST ?? "";
  return vmHost === "" || vmHost === alias
    ? null
    : `QC_VM_HOST is "${vmHost}" in this environment, and scripts/deploy.sh releases to it, not to the recorded ` +
        `alias "${alias}" the wizard checks — Fix: unset QC_VM_HOST (or set it to "${alias}") where the wizard runs`;
}

/** The tracked group_vars/all.yml values for the names and the port a deploy
 * gives the VM's containers, used when the inventory sets no host var for
 * them (a test holds them equal to the file). */
export const GROUP_VARS_IMAGE_NAME = "quickreview-sandbox";
export const GROUP_VARS_MEMORY_CONTAINER = "quickreview-memory";
export const GROUP_VARS_WEBHOOK_PORT = 8787;

/** What scripts/deploy.sh resolves for the server it deploys. */
export interface VmDeployNames {
  /** The daemon's container (`image_name`). */
  daemonContainer: string;
  /** The memory sidecar's container, also its host name on the memory
   * network (`memory_container_name`). */
  memoryContainer: string;
  /** The loopback port the run spec publishes the daemon on (`webhook_port`). */
  webhookPort: number;
}

/** deploy.sh's `effective_var` for the three: the inventory's host var on
 * its first host line, else the tracked group_vars value. */
export function vmDeployNamesOf(inventoryText: string): VmDeployNames {
  const vars = parseInventoryHostVars(inventoryText);
  const port = vars.webhook_port ?? "";
  return {
    daemonContainer: vars.image_name || GROUP_VARS_IMAGE_NAME,
    memoryContainer: vars.memory_container_name || GROUP_VARS_MEMORY_CONTAINER,
    webhookPort: /^[0-9]{1,5}$/.test(port) ? Number(port) : GROUP_VARS_WEBHOOK_PORT,
  };
}

/** The same, read from the inventory deploy.sh uses. */
export function vmDeployNames(root: string): VmDeployNames {
  return vmDeployNamesOf(readTextOrNull(effectiveInventoryPath(root)) ?? "");
}

/** Host vars on that first host line, as written above. */
export function parseInventoryHostVars(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const token of firstHostLine(text)?.split(/\s+/).slice(1) ?? []) {
    const eq = token.indexOf("=");
    if (eq > 0) out[token.slice(0, eq)] = token.slice(eq + 1);
  }
  return out;
}

/**
 * The ingress the operator picked, expressed for the VM.
 *
 * On this route the tunnel is not a compose sidecar — the playbook installs
 * cloudflared as a HOST service when `cloudflared_enabled` is true. Only the
 * named tunnel is that; every other shape means "no cloudflared, you front the
 * daemon's loopback port yourself (or not at all, for polling)". The playbook
 * has no other task that depends on the tunnel, so this is one clean knob.
 */
export function cloudflaredEnabledFor(ingressId: string | null): boolean {
  return ingressId === "named";
}

export function ingressNoteFor(ingressId: string | null, webhookPort: number): string {
  switch (ingressId) {
    case "named":
      return (
        "cloudflared_enabled=true — the playbook installs the cloudflared service on the server from your `tunnel_token` " +
        "secret, and your permanent hostname fronts the daemon. This is the recommended shape on this route."
      );
    case "polling":
      return (
        "cloudflared_enabled=false — you chose polling-only, so the deploy installs no tunnel and nothing needs one: the " +
        "reconcile poll is the trigger path. A cloudflared service an earlier deploy installed is NOT stopped by this " +
        "(the deploy never stops one) — `sudo systemctl disable --now cloudflared` on the server if it is yours. " +
        "Nothing else has to change if you add a tunnel later."
      );
    case null:
      return (
        "cloudflared_enabled=false — no ingress shape is recorded yet. Run the ingress step; on this route the named " +
        "Cloudflare tunnel is the recommended answer."
      );
    default:
      return (
        `cloudflared_enabled=false — you chose "${ingressId}", which on this route means YOU run that tunnel on the server ` +
        `yourself, pointing it at 127.0.0.1:${webhookPort} (the playbook installs no sidecar there; the compose sidecars are ` +
        "the other topology). The named Cloudflare tunnel is the shape this route installs for you."
      );
  }
}

/** One config.toml string key this topology needs, and its value. */
interface WantedKey {
  section: string;
  key: string;
  want: string;
}

/** The two groups of config.toml keys the VM route asserts, each one check. */
export type VmConfigGroup = "tui" | "memory";
const VM_CONFIG_GROUPS: readonly VmConfigGroup[] = ["tui", "memory"];
const CHECK_NAME: Record<VmConfigGroup, string> = { tui: "tui", memory: "memory-endpoint" };

/** The `[tui]` keys that point the board at the server's containers, and the
 * `[openviking]` keys deploy.sh's preflight holds to the memory sidecar it
 * deploys (`endpoint = "remote"`, `host` = the sidecar's name): the shipped
 * config and a compose bring-up's both name other values, and a release
 * refuses them. */
function wantedConfig(alias: string, names: VmDeployNames): Record<VmConfigGroup, WantedKey[]> {
  return {
    tui: [
      { section: "tui", key: "target", want: "ssh" },
      { section: "tui", key: "ssh_host", want: alias },
      { section: "tui", key: "container", want: names.daemonContainer },
      { section: "tui", key: "memory_container", want: names.memoryContainer },
    ],
    memory: [
      { section: "openviking", key: "endpoint", want: "remote" },
      { section: "openviking", key: "host", want: names.memoryContainer },
    ],
  };
}

const keysText = (keys: readonly WantedKey[], read: (k: WantedKey) => string): string =>
  keys.map((k) => `${k.key} = "${read(k)}"`).join(", ");

/**
 * Assert (and, on write, correct) the `[tui]` and `[openviking]` keys this
 * topology needs: the TUI's ssh route to the server's own containers, and the
 * memory endpoint a release ships. One check per group in `groups`. This step
 * asserts both; the deploy corrects the memory group alone before its plan,
 * because deploy.sh refuses a release without it and an inventory written by
 * hand never ran this step.
 */
export function vmConfigChecks(
  adapters: OnboardAdapters,
  alias: string,
  names: VmDeployNames,
  write: boolean,
  groups: readonly VmConfigGroup[] = VM_CONFIG_GROUPS,
): CheckResult[] {
  const text = readConfigText(adapters);
  if (text === null) {
    return [
      {
        name: CHECK_NAME[groups[0] ?? "tui"],
        ok: false,
        detail:
          "config.toml does not exist yet — Fix: run the config_fill step; the VM route then points it at the server",
      },
    ];
  }
  const read = (k: WantedKey): string => (readTomlKey(text, k.section, k.key) ?? "").trim();
  const wanted = wantedConfig(alias, names);
  const okDetail: Record<VmConfigGroup, string> = {
    tui:
      `[tui] ${keysText(wanted.tui, (k) => k.want)} — your board reads the daemon over ssh, which is this ` +
      "topology's native mode, in the containers the deploy creates",
    memory:
      `[openviking] ${keysText(wanted.memory, (k) => k.want)} — the daemon uses the memory sidecar the deploy ` +
      "runs, which is what scripts/deploy.sh requires of a release",
  };
  const badDetail: Record<VmConfigGroup, (bad: readonly WantedKey[]) => string> = {
    tui: (bad) =>
      `[tui] ${keysText(bad, read)} does not point at the server's containers on ${alias} ` +
      `(it wants ${keysText(bad, (k) => k.want)}) — Fix: run the ${VM_INVENTORY_STEP_ID} step, which corrects them`,
    memory: (bad) =>
      `[openviking] ${keysText(bad, read)}, but a release on this route needs ` +
      `${keysText(bad, (k) => k.want)} (scripts/deploy.sh refuses the drift) — Fix: run the ` +
      `${VM_INVENTORY_STEP_ID} step, which corrects them`,
  };
  const bad = new Map(groups.map((g) => [g, wanted[g].filter((k) => read(k) !== k.want)]));
  if (!write) {
    return groups.map((g) => {
      const wrong = bad.get(g)!;
      return wrong.length === 0
        ? { name: CHECK_NAME[g], ok: true, detail: okDetail[g] }
        : { name: CHECK_NAME[g], ok: false, detail: badDetail[g](wrong) };
    });
  }
  const fix = groups.flatMap((g) => bad.get(g)!);
  if (fix.length > 0) {
    // Rule 1, structurally: the only file in the wizard that may write `dry_run`
    // is golive.ts, on an explicit confirmation after a proven round. Every
    // other config edit — this one included — is asserted clean first.
    const edits: TomlEdit[] = fix.map((k) => ({
      section: k.section,
      key: k.key,
      value: tomlString(k.want),
    }));
    assertNoDryRunEdit(edits);
    writeAtomic(configPath(adapters), patchToml(text, edits));
  }
  return groups.map((g) => ({ name: CHECK_NAME[g], ok: true, detail: okDetail[g] }));
}

export interface VmInventoryOptions {
  /** Default interpreter path written into the inventory. */
  pythonInterpreter?: string;
}

export function vmInventoryStep(opts: VmInventoryOptions = {}): OnboardingStep {
  const pythonInterpreter = opts.pythonInterpreter ?? DEFAULT_PYTHON_INTERPRETER;

  function facts(ctx: StepContext): InventoryFacts {
    const configText = readConfigText(ctx.adapters) ?? "";
    const host = sshAliasOf(ctx.choices);
    const typedUser =
      typeof ctx.input.ansible_user === "string" ? ctx.input.ansible_user.trim() : "";
    const recordedUser =
      typeof ctx.choices[SSH_USER_CHOICE_KEY] === "string"
        ? ctx.choices[SSH_USER_CHOICE_KEY].trim()
        : "";
    // The last run's user and interpreter belong to the host it wrote: kept
    // for that host, never carried to a new alias.
    const prior = ctx.data.host === host ? ctx.data : {};
    return {
      host,
      // The ssh config's own answer is the right default: it is what plain
      // `ssh <alias>` uses, so ansible and the operator agree by construction.
      ansibleUser:
        typeof ctx.input.ansible_user === "string"
          ? typedUser !== ""
            ? typedUser
            : recordedUser
          : typeof prior.ansible_user === "string"
            ? prior.ansible_user
            : recordedUser,
      pythonInterpreter:
        typeof ctx.input.python === "string" && ctx.input.python.trim() !== ""
          ? ctx.input.python.trim()
          : typeof prior.python === "string"
            ? prior.python
            : pythonInterpreter,
      cloudflaredEnabled: cloudflaredEnabledFor(ingressOptionOf(ctx.choices)?.id ?? null),
      embedder: declaredEmbedderOf(configText),
      localEmbedder: localEmbedderRuntimeOf(configText),
    };
  }

  async function act(ctx: StepContext, write: boolean): Promise<StepReport> {
    const root = rootOf(ctx.adapters);
    const alias = sshAliasOf(ctx.choices);
    if (topologyOf(ctx.choices) !== "vm" || alias === "" || !SSH_ALIAS_RE.test(alias)) {
      return {
        ok: false,
        checks: [
          {
            name: "alias",
            ok: false,
            detail: `no ssh alias is recorded — run the ${TOPOLOGY_STEP_ID} step with choice: "vm" and ssh_host: "<alias>" first`,
          },
        ],
      };
    }
    const path = inventoryPath(root);
    if (!existsSync(inventoryExamplePath(root))) {
      return {
        ok: false,
        checks: [
          {
            name: "ansible",
            ok: false,
            detail: `${inventoryExamplePath(root)} is missing — Fix: run the wizard from the QuickReview checkout; the deploy ships with it`,
          },
        ],
      };
    }

    const f = facts(ctx);
    const rendered = renderInventory(f);
    const checks: CheckResult[] = [];
    const ingressId = ingressOptionOf(ctx.choices)?.id ?? null;
    // What the deploy names and publishes on the server: from the inventory
    // this run writes, or the one verify finds.
    const names = vmDeployNamesOf(write ? rendered : (readTextOrNull(path) ?? ""));

    if (write) {
      writeAtomic(path, rendered);
      checks.push({
        name: "inventory",
        ok: true,
        detail:
          `${path} written from your answers: host ${f.host}` +
          `${f.ansibleUser !== "" ? `, ansible_user ${f.ansibleUser}` : " (login user left to your ~/.ssh/config)"}` +
          `, ${f.pythonInterpreter}. This is the file scripts/deploy.sh reads by default — no environment override, no second copy`,
      });
    } else {
      // The same target check every deploy runs before it mutates anything.
      const mismatch = inventoryTargetMismatch(root, f.host);
      checks.push(
        mismatch === null
          ? {
              name: "inventory",
              ok: true,
              detail: `${path} targets ${f.host}${cloudflaredNote(readTextOrNull(path) ?? "")} — the deploy has an inventory to run against`,
            }
          : { name: "inventory", ok: false, detail: mismatch },
      );
    }

    checks.push(
      write
        ? {
            name: "ingress",
            ok: true,
            detail: ingressNoteFor(ingressId, names.webhookPort),
          }
        : ingressVerifyCheck(readTextOrNull(path) ?? "", ingressId, names.webhookPort),
    );
    if (!write) {
      const embedder = embedderVerifyCheck(readTextOrNull(path) ?? "", f);
      if (embedder) checks.push(embedder);
    }
    checks.push(...vmConfigChecks(ctx.adapters, alias, names, write));
    return {
      ok: checks.every((c) => c.ok),
      checks,
      data: {
        inventory: path,
        host: f.host,
        cloudflared: f.cloudflaredEnabled,
        ansible_user: f.ansibleUser,
        python: f.pythonInterpreter,
      },
    };
  }

  return {
    id: VM_INVENTORY_STEP_ID,
    title: "Fill the deploy inventory from your answers",
    explain:
      "Writes deploy/ansible/inventory.ini — the file the deploy reads — from what they have already told you: the ssh alias, " +
      "the login user their ssh config resolves, and whether the playbook should install the Cloudflare tunnel service (yes " +
      "for the named tunnel, no for every other ingress shape, in which case they front the daemon's port themselves). It also " +
      "points the operator TUI at that machine's containers and the daemon at the memory sidecar the deploy runs. Nothing " +
      "is asked twice here; call it with no arguments unless they want a " +
      "different login user or a non-standard python path on the server.",
    order: 68,
    enabled: (choices) => topologyOf(choices) === "vm",
    parameters: {
      type: "object",
      properties: {
        ansible_user: {
          type: "string",
          description:
            "Login user on the server. Omit unless it differs from what their ~/.ssh/config already resolves.",
        },
        python: {
          type: "string",
          description: `Python interpreter path on the server. Omit to keep the recorded override, or the Ubuntu/Debian default (${DEFAULT_PYTHON_INTERPRETER}) when none is recorded; to reset an override, pass the default path explicitly.`,
        },
      },
    },

    run: (ctx) => act(ctx, true),
    verify: (ctx) => act(ctx, false),
  };
}

/** The playbook reads the flag as `cloudflared_enabled | bool`, so a
 * hand-edited `yes`/`on`/`1`/`True` (quoted or not) is true to the deploy and
 * must be true here — ansible's own BOOLEANS_TRUE set, everything else false. */
function ansibleBool(value: string): boolean {
  const v = value
    .trim()
    .replace(/^(["'])(.*)\1$/, "$2")
    .trim()
    .toLowerCase();
  return ["y", "yes", "on", "1", "true", "t", "1.0"].includes(v);
}

/** `cloudflared_enabled` in the tracked group_vars/all.yml — what the deploy
 * uses when the inventory sets no host var (a test holds the two equal). */
export const GROUP_VARS_CLOUDFLARED_ENABLED = true;

/** Verify's ingress check reads what the FILE holds — the deploy consumes the
 * file, not the choice. An absent host var falls back to the tracked
 * group_vars/all.yml default. An absent file is the inventory check's red
 * already; this one stays quiet about it. */
function ingressVerifyCheck(
  text: string,
  ingressId: string | null,
  webhookPort: number,
): CheckResult {
  const note = ingressNoteFor(ingressId, webhookPort);
  if (text === "") return { name: "ingress", ok: true, detail: note };
  const raw = parseInventoryHostVars(text).cloudflared_enabled;
  const effective = raw === undefined ? GROUP_VARS_CLOUDFLARED_ENABLED : ansibleBool(raw);
  const wanted = cloudflaredEnabledFor(ingressId);
  if (effective === wanted) return { name: "ingress", ok: true, detail: note };
  return {
    name: "ingress",
    ok: false,
    detail:
      `the inventory says cloudflared_enabled=${effective ? "true" : "false"}` +
      `${raw === undefined ? " (no host var — the tracked group_vars default)" : ""}, but your recorded ingress ` +
      `choice ${ingressId === null ? "(none yet)" : `"${ingressId}"`} means cloudflared_enabled=${wanted ? "true" : "false"} ` +
      `— the deploy reads the file. Fix: run the ${VM_INVENTORY_STEP_ID} step; it rewrites it from your answers`,
  };
}

/** Verify's embedder check: the effective value of every embedder host var
 * the deploy renders (the inventory's host var, else the group_vars default)
 * against what config.toml now declares — deploy.sh refuses the same drift.
 * null for an absent file, which the inventory check is red about already. */
function embedderVerifyCheck(text: string, f: InventoryFacts): CheckResult | null {
  if (text === "") return null;
  const have = parseInventoryHostVars(text);
  const want = Object.fromEntries(embedderVarsFor(f));
  const drift = Object.entries(HOST_VAR_DEFAULTS).filter(
    ([key, fallback]) => (have[key] ?? fallback) !== (want[key] ?? fallback),
  );
  if (drift.length === 0) {
    return {
      name: "embedder",
      ok: true,
      detail: "the inventory renders the embedder config.toml declares",
    };
  }
  return {
    name: "embedder",
    ok: false,
    detail:
      `the inventory renders ${drift.map(([k, d]) => `${k}=${have[k] ?? d}`).join(", ")}, but config.toml declares ` +
      `${drift.map(([k, d]) => `${k}=${want[k] ?? d}`).join(", ")} — scripts/deploy.sh refuses that drift. Fix: run the ` +
      `${VM_INVENTORY_STEP_ID} step; it rewrites the host line from config.toml`,
  };
}

function cloudflaredNote(text: string): string {
  const vars = parseInventoryHostVars(text);
  const parts = [
    ...(vars.cloudflared_enabled === undefined
      ? []
      : [`cloudflared_enabled=${vars.cloudflared_enabled}`]),
    ...(vars.openviking_embedding_provider === undefined
      ? []
      : [`the ${vars.openviking_embedding_provider} embedder opt-in`]),
  ];
  return parts.length ? ` with ${parts.join(" and ")}` : "";
}
