import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import "../database/slow_timeouts.js";
import type { PGlite } from "@electric-sql/pglite";
import { createApp } from "../../src/app.js";
import { MessagingError, MockMessagingProvider } from "../../src/integrations/whatsapp/index.js";
import {
  WhatsAppOutboundService,
  createWebhookHandler,
  signBody,
  type InboundMessageEvent,
} from "../../src/modules/whatsapp_gateway/index.js";
import { createClient } from "../database/pglite_client.js";
import { freshDb } from "../database/helpers.js";

const SECRET = "fictitious-webhook-secret";
const PHONE = "+5491100000001";
const TEMPLATE = {
  name: "order_update",
  category: "utility" as const,
  languageCode: "es_AR",
  parameters: { order_reference: "ORD-TEST-1", status: "confirmed" },
};

function payload(id: string, from = PHONE.slice(1), text = "hello"): string {
  return JSON.stringify({
    entry: [{ changes: [{ value: { messages: [{ id, from, type: "text", text: { body: text } }] } }] }],
  });
}

describe("whatsapp gateway (mock provider)", () => {
  let db: PGlite;
  let clock = new Date("2030-01-01T10:00:00Z");
  const provider = new MockMessagingProvider({ now: () => clock });
  const events: InboundMessageEvent[] = [];
  let failHandler = false;
  let server: ReturnType<typeof createApp>;
  let base = "";
  let outbound: WhatsAppOutboundService;

  beforeAll(async () => {
    db = await freshDb();
    const client = createClient(db);
    const now = () => clock;
    const webhook = createWebhookHandler({
      db: client,
      provider,
      appSecret: SECRET,
      now,
      onMessage: (e) => {
        if (failHandler) throw new Error("handler failed");
        events.push(e);
      },
    });
    outbound = new WhatsAppOutboundService({ db: client, provider, now });
    server = createApp({ routes: [webhook] });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.close();
  });

  function post(body: string, signature: string | null = signBody(body, SECRET)) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (signature) headers["x-hub-signature-256"] = signature;
    return fetch(`${base}/webhooks/whatsapp`, { method: "POST", headers, body });
  }

  it("rejects a missing or invalid signature and records nothing", async () => {
    const body = payload("wamid.test.bad");
    expect((await post(body, null)).status).toBe(401);
    expect((await post(body, signBody(body, "another-secret"))).status).toBe(401);
    expect((await post(body, "sha256=zz")).status).toBe(401);
    expect(events).toHaveLength(0);
    const rows = await db.query("SELECT 1 FROM whatsapp_inbound_messages");
    expect(rows.rows).toHaveLength(0);
  });

  it("rejects non-POST methods and bad payloads", async () => {
    expect((await fetch(`${base}/webhooks/whatsapp`)).status).toBe(405);
    expect((await post("not json")).status).toBe(400);
  });

  it("turns a valid delivery into a normalized event and persists it", async () => {
    const res = await post(payload("wamid.test.1"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 1, duplicates: 0 });
    expect(events).toEqual([
      {
        type: "whatsapp.message_received",
        providerMessageId: "wamid.test.1",
        from: PHONE,
        text: "hello",
        receivedAt: clock,
      },
    ]);
    const rows = await db.query<{ from_number: string }>("SELECT from_number FROM whatsapp_inbound_messages");
    expect(rows.rows).toEqual([{ from_number: PHONE }]);
  });

  it("deduplicates redelivery by provider message id", async () => {
    const res = await post(payload("wamid.test.1"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 0, duplicates: 1 });
    expect(events).toHaveLength(1);
  });

  it("does not record a message whose handler failed, so redelivery can succeed", async () => {
    failHandler = true;
    expect((await post(payload("wamid.test.2"))).status).toBe(500);
    failHandler = false;
    const res = await post(payload("wamid.test.2"));
    expect(await res.json()).toEqual({ accepted: 1, duplicates: 0 });
  });

  it("sends free text inside the 24h window and rejects it outside", async () => {
    // Window opened by the inbound message at the current clock.
    const sent = await outbound.sendText("key-text-1", PHONE, "reply");
    expect(sent.status).toBe("accepted");

    clock = new Date(clock.getTime() + 24 * 60 * 60 * 1000 + 1000);
    await expect(outbound.sendText("key-text-2", PHONE, "late")).rejects.toMatchObject({
      kind: "outside_window",
    });
    await expect(outbound.sendText("key-text-3", "+5491100000002", "stranger")).rejects.toMatchObject({
      kind: "outside_window",
    });
    const stored = await db.query("SELECT 1 FROM whatsapp_outbound_messages WHERE idempotency_key = 'key-text-2'");
    expect(stored.rows).toHaveLength(0);
  });

  it("sends templates outside the window and audits them", async () => {
    const result = await outbound.sendTemplate("key-tpl-1", PHONE, TEMPLATE);
    expect(result.providerMessageId).toMatch(/^wamid\.mock\./);
    const row = await db.query<{ status: string; provider_message_id: string; attempts: number }>(
      "SELECT status, provider_message_id, attempts FROM whatsapp_outbound_messages WHERE idempotency_key = 'key-tpl-1'",
    );
    expect(row.rows[0]).toEqual({ status: "sent", provider_message_id: result.providerMessageId, attempts: 1 });
  });

  it("returns the same result for a retry with the same key and does not send twice", async () => {
    const before = provider.listOutbound().length;
    const again = await outbound.sendTemplate("key-tpl-1", PHONE, TEMPLATE);
    const first = await outbound.sendTemplate("key-tpl-1", PHONE, TEMPLATE);
    expect(again).toEqual(first);
    expect(provider.listOutbound()).toHaveLength(before);
  });

  it("rejects the same key with a different payload", async () => {
    await expect(
      outbound.sendTemplate("key-tpl-1", PHONE, {
        ...TEMPLATE,
        parameters: { order_reference: "ORD-TEST-2", status: "confirmed" },
      }),
    ).rejects.toMatchObject({ kind: "idempotency_conflict" });
  });

  it("retries a transient failure with the same key and sends once", async () => {
    const before = provider.listOutbound().length;
    provider.simulateTransientFailure(1);
    const err = await outbound.sendTemplate("key-tpl-2", PHONE, TEMPLATE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MessagingError);
    expect((err as MessagingError).retryable).toBe(true);
    const pending = await db.query<{ status: string }>(
      "SELECT status FROM whatsapp_outbound_messages WHERE idempotency_key = 'key-tpl-2'",
    );
    expect(pending.rows[0]!.status).toBe("pending");

    const ok = await outbound.sendTemplate("key-tpl-2", PHONE, TEMPLATE);
    expect(ok.status).toBe("accepted");
    expect(provider.listOutbound()).toHaveLength(before + 1);
  });

  it("recovers from a lost response without a duplicate send", async () => {
    const before = provider.listOutbound().length;
    provider.simulateLostResponse(1);
    await expect(outbound.sendTemplate("key-tpl-3", PHONE, TEMPLATE)).rejects.toMatchObject({ kind: "timeout" });
    const ok = await outbound.sendTemplate("key-tpl-3", PHONE, TEMPLATE);
    expect(ok.status).toBe("accepted");
    expect(provider.listOutbound()).toHaveLength(before + 1);
  });

  it("marks permanent failures as failed", async () => {
    await expect(
      outbound.sendTemplate("key-tpl-4", PHONE, { ...TEMPLATE, name: "not_approved" }),
    ).rejects.toMatchObject({ kind: "unknown_template" });
    const row = await db.query<{ status: string; last_error_kind: string }>(
      "SELECT status, last_error_kind FROM whatsapp_outbound_messages WHERE idempotency_key = 'key-tpl-4'",
    );
    expect(row.rows[0]).toEqual({ status: "failed", last_error_kind: "unknown_template" });
  });
});
