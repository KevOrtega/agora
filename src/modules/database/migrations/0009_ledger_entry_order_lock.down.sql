-- Restore the version from 0008_ledger_business_order_owner (no row lock, <> for customers).
CREATE OR REPLACE FUNCTION ledger_check_entry_order_owner() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  account_customer uuid;
  account_business uuid;
  order_customer uuid;
  order_business uuid;
BEGIN
  IF NEW.order_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT customer_id, business_id INTO account_customer, account_business
  FROM ledger_accounts WHERE id = NEW.account_id;
  IF account_customer IS NULL AND account_business IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT customer_id, business_id INTO order_customer, order_business
  FROM orders WHERE id = NEW.order_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF account_customer IS NOT NULL AND order_customer <> account_customer THEN
    RAISE EXCEPTION 'order % does not belong to the customer that owns account %', NEW.order_id, NEW.account_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF account_business IS NOT NULL AND order_business IS DISTINCT FROM account_business THEN
    RAISE EXCEPTION 'order % does not belong to the business that owns account %', NEW.order_id, NEW.account_id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;
