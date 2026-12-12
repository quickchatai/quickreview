// The pick rule (packages/pi-plugin/src/modelpick.ts) over the installed pi's
// own catalog: for every built-in provider, how many models are candidates,
// what pi's default is, and which model a review with nothing pinned runs on.
//
// VERIFY-ON-PIN: a snapshot on purpose. The rule names no model, so this
// table is the one place that says what it picks today, and it changes
// whenever pi's catalog or pi's default table does. On a pi bump, read the
// diff row by row: a new flagship moving a row is the rule working; a row
// moving to a small tier or to another family is the rule misfiring.
//
// pi's default per provider is read by a deep import of its model-resolver
// table: the package exports only its root, so a file path is the way in. A
// test may do that; the core may not, and reads the same table through pi's
// root export instead.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { describe, expect, it } from "vitest";
import {
  candidatesOf,
  listPrice,
  pickModel,
  type PickableModel,
} from "@quickchatai/pi-quickreview/src/modelpick.js";

const root = join(import.meta.dirname, "..");
const { defaultModelPerProvider } = (await import(
  pathToFileURL(
    join(root, "node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js"),
  ).href
)) as { defaultModelPerProvider: Record<string, string | undefined> };

/** `provider, candidates, pi's default, the pick, how`. `how` is one of:
 * `default` (the newest is pi's default); `ratio n.nn` (the newest, at that
 * share of the default's list price); `unpriced default`, `no default` and
 * `default not in catalog` (the newest, with nothing to guard it against);
 * `guard: <id>` (pi's default, since that newest is priced far below it);
 * `no candidate` (pi's default, since no model passes the filter); `none`
 * (the provider has no model the rule can pick). */
type Row = [
  provider: string,
  candidates: number,
  piDefault: string | null,
  pick: string | null,
  how: string,
];

const PICKS: Row[] = [
  ["amazon-bedrock", 166, "us.anthropic.claude-opus-5-5", "openai.gpt-6.2-astra", "ratio 2.00"],
  ["ant-ling", 4, "Ling-3.1-flash", "Ling-3.1-flash", "guard: Ling-3.2-flash"],
  ["anthropic", 14, "claude-opus-5-5", "claude-opus-5-5", "default"],
  ["azure", 24, "gpt-6.2-sol", "gpt-6.3-astra", "ratio 4.00"],
  ["baseten", 11, "zai-org/GLM-5.3", "zai-org/GLM-5.4", "ratio 1.00"],
  ["cerebras", 2, "gpt-oss-120b", "qwen-3.8-27b", "ratio 2.25"],
  ["cloudflare-ai-gateway", 39, "workers-ai/@cf/zai-org/glm-5.3", "gpt-6.2-astra", "ratio 8.28"],
  ["cloudflare-workers-ai", 8, "@cf/zai-org/glm-5.3", "@cf/zai-org/glm-5.3", "default"],
  ["deepseek", 2, "deepseek-v4-pro", "deepseek-v4-pro", "default"],
  [
    "fireworks",
    25,
    "accounts/fireworks/models/kimi-k3",
    "accounts/fireworks/models/qwen4-max",
    "ratio 0.33",
  ],
  ["github-copilot", 27, "gpt-6.1-sol", "gpt-6.2-astra", "ratio 4.00"],
  ["google", 21, "gemini-4-argon", "gemini-4-argon", "default"],
  ["google-ai-ultra", 4, "gemini-4-hydrogen", "gemini-4-hydrogen", "default"],
  ["google-vertex", 12, "gemini-4-argon", "gemini-4-argon", "default"],
  ["groq", 4, "openai/gpt-oss-120b", "qwen/qwen3.8-27b", "ratio 4.62"],
  ["huggingface", 57, "moonshotai/Kimi-K2.7-Code", "zai-org/GLM-5.3", "ratio 0.39"],
  ["kimi-coding", 3, "kimi-for-coding", "k3.1-pro", "ratio 2.42"],
  ["meta", 6, "muse-spark-1.3", "muse-spark-1.3", "default"],
  ["minimax", 4, "MiniMax-M3", "MiniMax-M4", "ratio 2.60"],
  ["minimax-cn", 4, "MiniMax-M3", "MiniMax-M4", "ratio 2.39"],
  ["mistral", 10, "mistral-medium-latest", "zai-glm-5-4", "ratio 0.64"],
  ["moonshotai", 4, "kimi-k2.7-code", "kimi-k3.1-pro", "ratio 2.42"],
  ["moonshotai-cn", 4, "kimi-k2.7-code", "kimi-k3.1-pro", "ratio 2.42"],
  [
    "nvidia",
    12,
    "nvidia/nemotron-3.5-super-vl-120b-a12b",
    "z-ai/glm-5.3-flash",
    "unpriced default",
  ],
  ["openai", 23, "gpt-6.2-sol", "gpt-6.3-astra", "ratio 4.00"],
  ["openai-codex", 11, "gpt-6.2-sol", "gpt-6.3-astra", "ratio 4.00"],
  ["opencode", 72, "kimi-k3.1-pro", "gpt-6.3-astra", "ratio 4.00"],
  ["opencode-go", 29, "kimi-k3.1-pro", "kimi-k3.1-pro", "guard: gpt-6-luna"],
  ["openrouter", 273, "moonshotai/kimi-k2.7-code", "openai/gpt-6.3-astra", "ratio 11.62"],
  ["qwen-token-plan", 17, "qwen3.8-max", "glm-5.4", "unpriced default"],
  ["qwen-token-plan-cn", 17, "qwen3.8-max", "glm-5.4", "unpriced default"],
  ["qwen-token-plan-individual", 11, "qwen3.8-max", "glm-5.3", "unpriced default"],
  ["qwen-token-plan-individual-cn", 11, "qwen3.8-max", "glm-5.3", "unpriced default"],
  ["radius", 34, "deepseek-v4.1-flash", "gpt-6.2-astra", "ratio 64.00"],
  ["together", 20, "moonshotai/Kimi-K3", "zai-org/GLM-5.3", "ratio 0.29"],
  ["typesafe", 0, null, null, "none"],
  ["vercel-ai-gateway", 150, "zai/glm-5.3", "openai/gpt-6.3-astra", "ratio 8.28"],
  ["xai", 4, "grok-4.7", "grok-4.7", "default"],
  ["xiaomi", 2, "mimo-v2.6-pro", "mimo-v2.6-pro", "default"],
  ["xiaomi-token-plan-ams", 2, "mimo-v2.6-pro", "mimo-v2.6-pro", "default"],
  ["xiaomi-token-plan-cn", 2, "mimo-v2.6-pro", "mimo-v2.6-pro", "default"],
  ["xiaomi-token-plan-sgp", 2, "mimo-v2.6-pro", "mimo-v2.6-pro", "default"],
  ["zai", 5, "glm-5.3", "glm-5.4", "ratio 1.00"],
  ["zai-coding-cn", 2, "glm-5.3", "glm-5.4", "ratio 1.00"],
];

/** The provider's chat models, as the rule reads them. */
function chatModels(provider: string): PickableModel[] {
  return getBuiltinModels(provider as Parameters<typeof getBuiltinModels>[0]);
}

function rowOf(provider: string): Row {
  const models = chatModels(provider);
  const piDefaultId = defaultModelPerProvider[provider];
  const candidates = candidatesOf(models, piDefaultId).length;
  const got = pickModel(models, piDefaultId);
  if (got === null) return [provider, candidates, piDefaultId ?? null, null, "none"];
  const def = models.find((m) => m.id === piDefaultId);
  const how = got.guarded
    ? `guard: ${got.newest?.id}`
    : got.pick === "pi-default"
      ? "no candidate"
      : got.model.id === piDefaultId
        ? "default"
        : piDefaultId === undefined
          ? "no default"
          : def === undefined
            ? "default not in catalog"
            : listPrice(def) > 0
              ? `ratio ${(listPrice(got.model) / listPrice(def)).toFixed(2)}`
              : "unpriced default";
  return [provider, candidates, piDefaultId ?? null, got.model.id, how];
}

describe("the pick rule over pi's catalog", () => {
  // MUTATION: set GUARD_RATIO to 0.5 in modelpick.ts — the `together`
  // (0.29), `fireworks` (0.33) and `huggingface` (0.39) rows fall back to
  // pi's default and this fails. Set it to 0.01 and the `opencode-go` row
  // runs the small tier.
  // MUTATION: return `ranked` unfiltered from withoutVariants — the
  // `vercel-ai-gateway`, `fireworks`, `baseten` and `xiaomi` rows pick a
  // speed tier and this fails.
  it("every built-in provider picks the model the table names", () => {
    const providers = [...getBuiltinProviders()].sort();
    expect(providers.map(rowOf)).toEqual(PICKS);
  });

  // Stated apart from the table, so a re-snapshot of the table cannot move
  // one of these without this test saying so.
  // pi 1.10.0's catalog lists GPT-6.3 Astra, a version above everything else
  // OpenAI has there, so the providers that carry it pick it by version; the
  // ones that do not yet (GitHub Copilot, Cloudflare's gateway, Radius) stay
  // on GPT-6.2 Astra, which sits beside GPT-6.2 Sol at the same version and
  // four times the list price: the price tie-break picks the dearer one, as
  // the rule states (docs/llm-setup.md), where pi's own default is Sol. The
  // same tie-break now lands on pi's default for Google: the catalog prices
  // Gemini 4 Argon above Neon.
  // MUTATION: set GUARD_RATIO to 0.5 in modelpick.ts — `together` falls back
  // to pi's default and this fails.
  it("reproduces the picks the rule was chosen for", () => {
    const pick = (provider: string): string | undefined =>
      pickModel(chatModels(provider), defaultModelPerProvider[provider])?.model.id;
    for (const provider of ["openai", "azure", "opencode", "openai-codex"])
      expect(pick(provider), provider).toBe("gpt-6.3-astra");
    for (const provider of ["github-copilot", "radius", "cloudflare-ai-gateway"])
      expect(pick(provider), provider).toBe("gpt-6.2-astra");
    expect(pick("anthropic")).toBe("claude-opus-5-5");
    expect(pick("google")).toBe("gemini-4-argon");
    // The newest at a third of pi's default's price is above the guard.
    expect(pick("together")).toBe("zai-org/GLM-5.3");
    expect(pick("xai")).toBe("grok-4.7");
    expect(pick("deepseek")).toBe("deepseek-v4-pro");
    // The one aggregator whose newest version is a small tier: the guard
    // sends it to pi's default.
    expect(pick("opencode-go")).toBe(defaultModelPerProvider["opencode-go"]);
  });
});
