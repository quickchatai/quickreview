import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { RuntimeSession, SessionSpec } from "@quickchatai/pi-quickreview/src/engine/port.js";
import { resumeUnderOwnId } from "../src/botworker.js";

const spec = {} as SessionSpec;
const jsonl = (id: string): string => {
  const f = join(mkdtempSync(join(tmpdir(), "resume-id-")), "s.jsonl");
  writeFileSync(f, `${JSON.stringify({ type: "session", id })}\n`);
  return f;
};
const runtimeOf = (id: string) => {
  const dispose = vi.fn(async () => {});
  return {
    dispose,
    runtime: { resume: async () => ({ id, dispose }) as unknown as RuntimeSession },
  };
};

describe("resumeUnderOwnId", () => {
  // MUTATION: drop the id comparison in resumeUnderOwnId — the second case fails.
  it("returns a session that kept the JSONL's id", async () => {
    const { runtime } = runtimeOf("abc");
    expect((await resumeUnderOwnId(runtime, jsonl("abc"), spec)).id).toBe("abc");
  });

  it("disposes and refuses a session that came back under another id", async () => {
    const { runtime, dispose } = runtimeOf("other");
    await expect(resumeUnderOwnId(runtime, jsonl("abc"), spec)).rejects.toThrow(
      "the resumed session id other is not the JSONL's abc",
    );
    expect(dispose).toHaveBeenCalledOnce();
  });
});
