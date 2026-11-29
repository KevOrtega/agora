-- Customer balance top-ups (F1-7, payments_topup). One row per top-up requested through the
-- payment provider. The balance itself lives only in the ledger; this table tracks the provider
-- payment and its status. Balance is not withdrawable or refundable (D17): no DELETE grant.
CREATE TABLE topups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES customers (id),
  order_id uuid REFERENCES orders (id),
  amount_minor bigint NOT NULL,
  currency text NOT NULL DEFAULT 'ARS',
  external_reference text NOT NULL,
  provider_payment_id text,
  status text NOT NULL DEFAULT 'pending',
  rejection_reason text,
  credited_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT topups_external_reference_key UNIQUE (external_reference),
  CONSTRAINT topups_provider_payment_id_key UNIQUE (provider_payment_id),
  CONSTRAINT topups_external_reference_check CHECK (external_reference <> ''),
  CONSTRAINT topups_amount_check CHECK (amount_minor > 0),
  CONSTRAINT topups_currency_check CHECK (currency = 'ARS'),
  CONSTRAINT topups_status_check CHECK (status IN ('pending', 'approved', 'rejected')),
  CONSTRAINT topups_credited_check CHECK ((status = 'approved') = (credited_at IS NOT NULL))
);
CREATE INDEX topups_customer_id_idx ON topups (customer_id, created_at);

-- Identity fields are immutable and an approved (credited) top-up never changes status.
CREATE FUNCTION topups_guard_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id
     OR NEW.customer_id <> OLD.customer_id
     OR NEW.amount_minor <> OLD.amount_minor
     OR NEW.currency <> OLD.currency
     OR NEW.external_reference <> OLD.external_reference
     OR NEW.order_id IS DISTINCT FROM OLD.order_id THEN
    RAISE EXCEPTION 'top-up identity fields are immutable'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status = 'approved' AND NEW.status <> 'approved' THEN
    RAISE EXCEPTION 'an approved top-up cannot change status'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER topups_guard_update
  BEFORE UPDATE ON topups
  FOR EACH ROW EXECUTE FUNCTION topups_guard_update();

-- No DELETE or TRUNCATE for the application role.
GRANT SELECT, INSERT, UPDATE ON topups TO agora_app;
