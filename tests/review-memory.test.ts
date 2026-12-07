// Memory when set up (src/reviewmemory.ts): `qcr review` seeds the prompt from
// OpenViking when it is configured and reachable; otherwise it reviews without
// memory and says so once. The assembler is a stub — no server, no network.
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ContextAssembler, MemoryRead } from "../src/memory/context.js";

vi.stubEnv(
  "QCR_CONFIG",
  resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "config.toml"),
);

const { REVIEW_MEMORY_URL_ENV, openReviewMemory, openReviewMemoryAt, seedReviewMemory } =
  await import("../src/reviewmemory.js");
const { loadConfig } = await import("../src/config.js");
const { setTomlKey } = await import("../src/onboard/steps/ingress.js");
const { OpenVikingContextAssembler } = await import("../src/openviking/context.js");

const input = { title: "feature against main", files: [{ filename: "src/a.ts" }] };

const stub = (head: MemoryRead, ctx: MemoryRead): ContextAssembler => ({
  pinnedHead: async () => head,
  contextBlock: async () => ctx,
});

describe("seedReviewMemory", () => {
  it("carries the pinned head and the context block when memory answers", async () => {
    const r = await seedReviewMemory(
      {
        assembler: stub(
          { status: "read", text: "ALWAYS-CHECK-MIGRATIONS" },
          { status: "read", text: "LESSON-ABOUT-RETRIES" },
        ),
      },
      input,
    );
    expect(r.used).toBe(true);
    expect(r.notice).toBeNull();
    expect(r.memory.head).toContain("ALWAYS-CHECK-MIGRATIONS");
    expect(r.memory.block).toContain("LESSON-ABOUT-RETRIES");
  });

  it("goes memory-less with one notice when nothing is set up", async () => {
    const r = await seedReviewMemory({ assembler: null }, input);
    expect(r.used).toBe(false);
    expect(r.memory.head).toBe("");
    expect(r.notice).toMatch(/memory/i);
    const none = await seedReviewMemory(undefined, input);
    expect(none.used).toBe(false);
    expect(none.notice).toMatch(/memory/i);
  });

  it("does not fail or wait past the short timeout when memory hangs", async () => {
    const hang = new Promise<MemoryRead>(() => {});
    const t0 = Date.now();
    const r = await seedReviewMemory(
      { assembler: { pinnedHead: () => hang, contextBlock: () => hang }, timeoutMs: 100 },
      input,
    );
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.used).toBe(false);
    expect(r.notice).toMatch(/unreachable|unavailable/i);
  });

  it("never sends the search after its memory deadline when the retired list is slow", async () => {
    // A cold store answers the retired list only after its first sweep; the
    // one-shot review's deadline has passed by then, and a search sent now
    // could no longer reach the review.
    vi.useFakeTimers();
    try {
      const sent: string[] = [];
      let answerRetired!: (uris: string[]) => void;
      const assembler = new OpenVikingContextAssembler({
        client: {
          searchContext: (q: string) => {
            sent.push(q);
            return Promise.resolve({
              ok: true,
              status: 200,
              result: { rendered: "", entries: [], stats: {} },
            });
          },
        } as never,
        store: {
          pinnedSweep: async () => ({ entries: [], unread: [] }),
          retiredUris: () =>
            new Promise<string[]>((resolve) => {
              answerRetired = resolve;
            }),
        } as never,
      });
      const seeding = seedReviewMemory({ assembler, timeoutMs: 1000 }, input);
      await vi.advanceTimersByTimeAsync(1000);
      const r = await seeding;
      expect(r.memory.gaps).toContainEqual({ part: "context", reason: "timeout" });
      answerRetired([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("survives an assembler that throws, and one that reports unreadable", async () => {
    const boom: ContextAssembler = {
      pinnedHead: async () => {
        throw new Error("econnrefused");
      },
      contextBlock: async () => {
        throw new Error("econnrefused");
      },
    };
    const a = await seedReviewMemory({ assembler: boom }, input);
    expect(a.used).toBe(false);
    expect(a.notice).not.toBeNull();
    const down: MemoryRead = { status: "unreadable", reason: "connection refused" };
    const b = await seedReviewMemory({ assembler: stub(down, down) }, input);
    expect(b.used).toBe(false);
    expect(b.notice).toMatch(/connection refused/);
  });
});

describe("openReviewMemory", () => {
  it("is null when memory is switched off or has no key on this install", () => {
    const cfg = loadConfig();
    const secrets = mkdtempSync(join(tmpdir(), "rm-secrets-"));
    const base = { ...cfg, github: { ...cfg.github, secrets_dir: secrets } };
    expect(
      openReviewMemory({ ...base, openviking: { ...cfg.openviking, enabled: false } }),
    ).toBeNull();
    expect(openReviewMemory(base)).toBeNull(); // no key file
    writeFileSync(join(secrets, "openviking_reviewer_key"), "k\n");
    expect(openReviewMemory(base)?.assembler).not.toBeNull();
  });

  // MUTATION: read OV_REVIEWER_KEY_SECRET in openReviewMemory again — this fails.
  it("reads the reviewer key under the configured [openviking] reviewer_key_file", () => {
    const cfg = loadConfig();
    const secrets = mkdtempSync(join(tmpdir(), "rm-secrets-"));
    const named = {
      ...cfg,
      github: { ...cfg.github, secrets_dir: secrets },
      openviking: { ...cfg.openviking, reviewer_key_file: "ov_rev" },
    };
    writeFileSync(join(secrets, "openviking_reviewer_key"), "k\n");
    expect(openReviewMemory(named)).toBeNull(); // only the default name holds a key
    writeFileSync(join(secrets, "ov_rev"), "k\n");
    expect(openReviewMemory(named)?.assembler).not.toBeNull();
  });
});

// A review the home starts runs on this machine, outside the compose network
// where the config's `[openviking] host` (the stack's service name) resolves.
// The home holds a memory forward open for it and names its loopback
// listener in QCR_REVIEW_MEMORY_URL (src/home/memory.ts `reviewMemoryHold`).
describe("where a review reaches memory", () => {
  // MUTATION: drop the QCR_REVIEW_MEMORY_URL read in openReviewMemoryAt — a
  // review the home starts asks memory:1933, which only the stack's own
  // network resolves, and goes without memory: this fails.
  it("at the forward its starter holds open, else at the config's host and port", async () => {
    const secrets = mkdtempSync(join(tmpdir(), "rm-secrets-"));
    writeFileSync(join(secrets, "openviking_reviewer_key"), "k\n");
    const fixture = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "config.toml");
    const withSecrets = setTomlKey(
      readFileSync(fixture, "utf8"),
      "github",
      "secrets_dir",
      secrets,
    )!;
    const path = join(secrets, "config.toml");
    writeFileSync(path, setTomlKey(withSecrets, "openviking", "host", "memory")!);
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: unknown) => {
      asked.push(String(url));
      return new Response("{}", { status: 503 });
    });
    try {
      expect(REVIEW_MEMORY_URL_ENV).toBe("QCR_REVIEW_MEMORY_URL");
      const held = await seedReviewMemory(
        openReviewMemoryAt(path, { [REVIEW_MEMORY_URL_ENV]: "http://127.0.0.1:19333" }),
        input,
      );
      expect(held.used).toBe(false); // the stub answers 503: unavailable, said once
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.filter((u) => !u.startsWith("http://127.0.0.1:19333/"))).toEqual([]);
      asked.length = 0;
      await seedReviewMemory(openReviewMemoryAt(path, {}), input);
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.filter((u) => !u.startsWith("http://memory:1933/"))).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
