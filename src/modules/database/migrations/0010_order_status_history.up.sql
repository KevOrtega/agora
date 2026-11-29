-- Append-only audit trail of order status transitions (F1-1, order_state_machine). One row per
-- applied transition: from, to, event, actor, idempotency key, timestamp. The idempotency key is
-- globally unique, so a key can never be reused for a different order.
CREATE TABLE order_status_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders (id),
  from_status text NOT NULL,
  to_status text NOT NULL,
  event text NOT NULL,
  actor_type text NOT NULL,
  actor_id text,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT order_status_history_idempotency_key_key UNIQUE (idempotency_key),
  CONSTRAINT order_status_history_idempotency_key_check CHECK (idempotency_key <> ''),
  CONSTRAINT order_status_history_event_check CHECK (event <> ''),
  CONSTRAINT order_status_history_actor_type_check
    CHECK (actor_type IN ('customer', 'business', 'admin', 'agent', 'system')),
  CONSTRAINT order_status_history_from_status_check CHECK (from_status IN (
    'pending_quote', 'awaiting_customer', 'awaiting_topup', 'sent_to_business',
    'price_change_pending', 'confirmed', 'cancellation_pending', 'shipped',
    'delivered', 'under_review', 'not_delivered', 'cancelled'
  )),
  CONSTRAINT order_status_history_to_status_check CHECK (to_status IN (
    'pending_quote', 'awaiting_customer', 'awaiting_topup', 'sent_to_business',
    'price_change_pending', 'confirmed', 'cancellation_pending', 'shipped',
    'delivered', 'under_review', 'not_delivered', 'cancelled'
  )),
  CONSTRAINT order_status_history_changed_check CHECK (from_status <> to_status)
);
CREATE INDEX order_status_history_order_id_idx ON order_status_history (order_id, id);

CREATE FUNCTION order_status_history_reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'order status history is immutable (% on %)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

CREATE TRIGGER order_status_history_immutable
  BEFORE UPDATE OR DELETE ON order_status_history
  FOR EACH ROW EXECUTE FUNCTION order_status_history_reject_mutation();
CREATE TRIGGER order_status_history_no_truncate
  BEFORE TRUNCATE ON order_status_history
  FOR EACH STATEMENT EXECUTE FUNCTION order_status_history_reject_mutation();

-- Insert and read only. The identity column needs no sequence grant.
GRANT SELECT, INSERT ON order_status_history TO agora_app;
