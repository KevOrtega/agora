import type { SqlClient } from "../database/index.js";
import {
  MessagingError,
  SERVICE_WINDOW_MS,
  canonicalize,
  type MessagingProvider,
  type OutboundMessage,
  type SendRequest,
  type SendResult,
} from "../../integrations/whatsapp/index.js";

interface OutboundRow {
  fingerprint: string;
  status: "pending" | "sent" | "failed";
  provider_message_id: string | null;
}

export interface OutboundServiceOptions {
  db: SqlClient;
  provider: MessagingProvider;
  /** Injectable clock; defaults to the system clock. */
  now?: () => Date;
}

/**
 * Outbound sending with an audit row per logical message, keyed by the caller's idempotency key.
 * The key must be stable across retries: a retry with the same key and payload never sends twice
 * (a sent row short-circuits; an unfinished row is re-sent with the same key, which the provider dedupes).
 */
export class WhatsAppOutboundService {
  private readonly db: SqlClient;
  private readonly provider: MessagingProvider;
  private readonly now: () => Date;

  constructor(options: OutboundServiceOptions) {
    this.db = options.db;
    this.provider = options.provider;
    this.now = options.now ?? (() => new Date());
  }

  /** Free text: only inside the 24h window opened by the recipient's last inbound message. */
  sendText(idempotencyKey: string, to: string, body: string): Promise<SendResult> {
    return this.send({ idempotencyKey, to, message: { type: "text", body } });
  }

  sendTemplate(
    idempotencyKey: string,
    to: string,
    template: Omit<Extract<OutboundMessage, { type: "template" }>, "type">,
  ): Promise<SendResult> {
    return this.send({ idempotencyKey, to, message: { type: "template", ...template } });
  }

  async send(request: SendRequest): Promise<SendResult> {
    const fingerprint = canonicalize({ to: request.to, message: request.message });
    const existing = await this.find(request.idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new MessagingError(
          "idempotency_conflict",
          "Idempotency key was already used with a different payload",
        );
      }
      if (existing.status === "sent" && existing.provider_message_id) {
        return { providerMessageId: existing.provider_message_id, status: "accepted" };
      }
    } else {
      if (request.message.type === "text" && !(await this.insideWindow(request.to))) {
        throw new MessagingError(
          "outside_window",
          "Free text is not allowed outside the 24-hour service window; use a template",
        );
      }
      const at = this.now();
      await this.db.query(
        `INSERT INTO whatsapp_outbound_messages
           (idempotency_key, to_number, message, fingerprint, status, created_at, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, 'pending', $5, $5)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [request.idempotencyKey, request.to, JSON.stringify(request.message), fingerprint, at],
      );
    }

    await this.db.query(
      "UPDATE whatsapp_outbound_messages SET attempts = attempts + 1, updated_at = $2 WHERE idempotency_key = $1",
      [request.idempotencyKey, this.now()],
    );
    try {
      const result = await this.provider.send(request);
      await this.db.query(
        `UPDATE whatsapp_outbound_messages
           SET status = 'sent', provider_message_id = $2, last_error_kind = NULL, updated_at = $3
         WHERE idempotency_key = $1`,
        [request.idempotencyKey, result.providerMessageId, this.now()],
      );
      return result;
    } catch (error) {
      if (error instanceof MessagingError) {
        await this.db.query(
          `UPDATE whatsapp_outbound_messages
             SET status = $2, last_error_kind = $3, updated_at = $4
           WHERE idempotency_key = $1`,
          [request.idempotencyKey, error.retryable ? "pending" : "failed", error.kind, this.now()],
        );
      }
      throw error;
    }
  }

  private async find(key: string): Promise<OutboundRow | undefined> {
    const res = await this.db.query<OutboundRow>(
      "SELECT fingerprint, status, provider_message_id FROM whatsapp_outbound_messages WHERE idempotency_key = $1",
      [key],
    );
    return res.rows[0];
  }

  private async insideWindow(to: string): Promise<boolean> {
    const res = await this.db.query<{ last: Date | string | null }>(
      "SELECT max(received_at) AS last FROM whatsapp_inbound_messages WHERE from_number = $1",
      [to],
    );
    const last = res.rows[0]?.last;
    if (!last) return false;
    return this.now().getTime() - new Date(last).getTime() <= SERVICE_WINDOW_MS;
  }
}
