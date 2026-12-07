import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { StateStore } from "../src/state.js";
import { applyInterpretation, createWebhookServer, type Interpretation } from "../src/webhook.js";

const cfg = parseConfig(readFileSync(resolve(process.cwd(), "tests/fixtures/config.toml"), "utf8"));

describe("webhook receiver, polling shape", () => {
  // MUTATION: drop the empty-secret early refusal in createWebhookServer — the
  // oversized body is buffered first and the answer is 413, so this fails.
  it("refuses a POST to the disabled route before it buffers the body", async () => {
    const store = new StateStore(":memory:");
    const server = createWebhookServer({
      cfg,
      store,
      secret: "",
      onInterpretation: async () => {},
      log: () => {},
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(`http://127.0.0.1:${port}/webhook`, {
        method: "POST",
        headers: { "x-github-delivery": "d-poll", "x-github-event": "ping" },
        body: Buffer.alloc(11 * 1024 * 1024),
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ ok: false, reason: "webhooks-disabled" });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      store.close();
    }
  });
});

describe("applyInterpretation, late and replayed deliveries", () => {
  // MUTATION: drop the closed-state return in the "trigger" case of
  // applyInterpretation — the row takes the older head and title and this fails.
  it("a trigger delayed past the close leaves the closed PR's snapshot alone", async () => {
    const store = new StateStore(":memory:");
    store.upsertPr({
      number: 7,
      state: "closed",
      head_sha: "final-head",
      title: "final title",
      author: "alice",
      trigger_ts: null,
      stale_recheck: 0,
      migration_gate: 0,
    });
    await applyInterpretation({ cfg, store }, {
      kind: "trigger",
      pr: 7,
      source: "label",
      meta: { head_sha: "older-head", title: "older title", author: "alice" },
    } as Interpretation);
    expect(store.getPr(7)).toMatchObject({
      state: "closed",
      head_sha: "final-head",
      title: "final title",
    });
    store.close();
  });

  // MUTATION: call deps.onSecurityAck directly instead of through ackOnce in
  // the "security_requested" case — the replay acknowledges twice, this fails.
  it("a replayed review-request delivery acknowledges its comment once", async () => {
    const store = new StateStore(":memory:");
    store.upsertPr({
      number: 9,
      state: "tracked",
      head_sha: "h9",
      title: "t",
      author: "alice",
      trigger_ts: null,
      stale_recheck: 0,
      migration_gate: 0,
    });
    const guid = "g-ack-1";
    expect(store.acceptWebhookDelivery(guid, "issue_comment", "created", "{}")).toBe(true);
    const onSecurityAck = vi.fn();
    const i = {
      kind: "security_requested",
      pr: 9,
      by: "maya-dev",
      source: "comment",
      comment_id: 6001,
    } as Interpretation;
    await applyInterpretation({ cfg, store, deliveryGuid: guid, onSecurityAck }, i);
    // The inbox replays the same delivery (the first attempt was interrupted).
    await applyInterpretation({ cfg, store, deliveryGuid: guid, onSecurityAck }, i);
    expect(onSecurityAck).toHaveBeenCalledOnce();
    store.close();
  });
});
