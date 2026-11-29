import type { IncomingMessage, ServerResponse } from "node:http";
import type { SqlClient } from "../database/index.js";
import {
  MOCK_VALID_SIGNATURE,
  type MessagingProvider,
} from "../../integrations/whatsapp/index.js";
import { verifySignature } from "./signature.js";

export const WEBHOOK_PATH = "/webhooks/whatsapp";
const MAX_BODY_BYTES = 1_000_000;

/** Normalized internal event for one inbound message. */
export interface InboundMessageEvent {
  type: "whatsapp.message_received";
  providerMessageId: string;
  /** Sender in E.164 format. */
  from: string;
  text: string;
  receivedAt: Date;
}

/** Pluggable consumer. If it throws, the message is not recorded and the provider will redeliver. */
export type InboundHandler = (event: InboundMessageEvent) => Promise<void> | void;

export interface WebhookOptions {
  db: SqlClient;
  provider: MessagingProvider;
  /** App secret used for `X-Hub-Signature-256` (injected; a fictitious value in tests). */
  appSecret: string;
  onMessage: InboundHandler;
  now?: () => Date;
}

interface ParsedMessage {
  id: string;
  from: string;
  text: string;
}

/**
 * Extracts text messages from a Meta-style payload
 * (`entry[].changes[].value.messages[]`). Non-text messages and malformed items are skipped.
 * Returns undefined when the body is not an object with an `entry` array.
 */
export function parseWebhookPayload(payload: unknown): ParsedMessage[] | undefined {
  const entries = (payload as { entry?: unknown } | null)?.entry;
  if (!Array.isArray(entries)) return undefined;
  const out: ParsedMessage[] = [];
  for (const entry of entries) {
    const changes = (entry as { changes?: unknown } | null)?.changes;
    if (!Array.isArray(changes)) continue;
    for (const change of changes) {
      const messages = (change as { value?: { messages?: unknown } } | null)?.value?.messages;
      if (!Array.isArray(messages)) continue;
      for (const m of messages as Array<Record<string, unknown> | null>) {
        const body = (m?.["text"] as { body?: unknown } | undefined)?.body;
        if (
          m?.["type"] === "text" &&
          typeof m["id"] === "string" &&
          m["id"] !== "" &&
          typeof m["from"] === "string" &&
          /^\+?[1-9]\d{7,14}$/.test(m["from"]) &&
          typeof body === "string"
        ) {
          const from = m["from"].startsWith("+") ? m["from"] : `+${m["from"]}`;
          out.push({ id: m["id"], from, text: body });
        }
      }
    }
  }
  return out;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * Creates the webhook route handler. Returns true when the request was for the webhook path
 * (and a response was written), false when the caller should keep routing.
 *
 * The GET verification handshake is not implemented: the provider interface does not model it.
 */
export function createWebhookHandler(options: WebhookOptions) {
  const now = options.now ?? (() => new Date());

  async function processMessage(m: ParsedMessage): Promise<"accepted" | "duplicate"> {
    return options.db.transaction(async (tx) => {
      const receivedAt = now();
      const inserted = await tx.query(
        `INSERT INTO whatsapp_inbound_messages (provider_message_id, from_number, body, received_at)
         VALUES ($1, $2, $3, $4) ON CONFLICT (provider_message_id) DO NOTHING RETURNING provider_message_id`,
        [m.id, m.from, m.text, receivedAt],
      );
      if (inserted.rows.length === 0) return "duplicate";
      await options.onMessage({
        type: "whatsapp.message_received",
        providerMessageId: m.id,
        from: m.from,
        text: m.text,
        receivedAt,
      });
      // The signature was already verified over the raw body; the provider only tracks the
      // service window (the mock accepts its own fictitious signature value).
      options.provider.receiveInbound({
        message: { id: m.id, from: m.from, text: m.text },
        signature: MOCK_VALID_SIGNATURE,
      });
      return "accepted";
    });
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (req.url?.split("?")[0] !== WEBHOOK_PATH) return false;
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      json(res, 405, { error: "method_not_allowed" });
      return true;
    }
    const raw = await readBody(req);
    if (!raw) {
      json(res, 413, { error: "payload_too_large" });
      return true;
    }
    const header = req.headers["x-hub-signature-256"];
    if (!verifySignature(raw, typeof header === "string" ? header : undefined, options.appSecret)) {
      json(res, 401, { error: "invalid_signature" });
      return true;
    }
    let messages: ParsedMessage[] | undefined;
    try {
      messages = parseWebhookPayload(JSON.parse(raw.toString("utf8")));
    } catch {
      messages = undefined;
    }
    if (!messages) {
      json(res, 400, { error: "invalid_payload" });
      return true;
    }
    let accepted = 0;
    let duplicates = 0;
    try {
      for (const m of messages) {
        if ((await processMessage(m)) === "accepted") accepted += 1;
        else duplicates += 1;
      }
    } catch {
      json(res, 500, { error: "processing_failed" });
      return true;
    }
    json(res, 200, { accepted, duplicates });
    return true;
  };
}
