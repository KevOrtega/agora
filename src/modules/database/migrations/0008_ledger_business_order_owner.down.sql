DROP TRIGGER orders_owner_change ON orders;
DROP FUNCTION orders_check_owner_change();

-- Restore the customer-only version from 0004_integrity_triggers.
CREATE OR REPLACE FUNCTION ledger_check_entry_order_owner() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  account_customer uuid;
  order_customer uuid;
BEGIN
  IF NEW.order_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT customer_id INTO account_customer FROM ledger_accounts WHERE id = NEW.account_id;
  IF account_customer IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT customer_id INTO order_customer FROM orders WHERE id = NEW.order_id;
  IF FOUND AND order_customer <> account_customer THEN
    RAISE EXCEPTION 'order % does not belong to the customer that owns account %', NEW.order_id, NEW.account_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
