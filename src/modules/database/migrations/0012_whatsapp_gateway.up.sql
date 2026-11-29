-- WhatsApp gateway audit records (F1-2): every accepted inbound message and every outbound send.
CREATE TABLE whatsapp_inbound_messages (
  provider_message_id text PRIMARY KEY,
  from_number         text NOT NULL CHECK (from_number ~ '^\+[1-9][0-9]{7,14}$'),
  body                text NOT NULL,
  received_at         timestamptz NOT NULL
);

CREATE INDEX whatsapp_inbound_from_received_idx ON whatsapp_inbound_messages (from_number, received_at DESC);

CREATE TABLE whatsapp_outbound_messages (
  idempotency_key     text PRIMARY KEY,
  to_number           text NOT NULL,
  message             jsonb NOT NULL,
  fingerprint         text NOT NULL,
  status              text NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  provider_message_id text,
  last_error_kind     text,
  attempts            integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at          timestamptz NOT NULL,
  updated_at          timestamptz NOT NULL,
  CHECK (status <> 'sent' OR provider_message_id IS NOT NULL)
);

GRANT SELECT, INSERT ON whatsapp_inbound_messages TO agora_app;
GRANT SELECT, INSERT, UPDATE ON whatsapp_outbound_messages TO agora_app;
