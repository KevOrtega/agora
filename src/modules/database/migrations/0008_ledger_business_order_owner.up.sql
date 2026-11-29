-- A ledger entry that carries an order_id must reference an order that belongs to the owner of
-- the entry's account:
--   * customer_balance account: the order's customer must be the account's customer (as before);
--   * business_payable account: the order's business must be the account's business. An order
--     that has no business assigned yet is rejected too (it cannot be owed to a business).
-- Platform accounts (no owner) are not restricted. A missing order is left to the foreign key.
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

-- The check above runs when an entry is inserted. Entries are immutable and ledger_accounts
-- owners are immutable (0006), but orders stay updatable by the app role, so changing an
-- order's customer or business could silently break the invariant for existing entries.
-- Reject such a change while a ledger entry on an account of a different owner references
-- the order.
CREATE FUNCTION orders_check_owner_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.customer_id IS DISTINCT FROM OLD.customer_id AND EXISTS (
    SELECT 1 FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
    WHERE e.order_id = NEW.id AND a.customer_id IS NOT NULL AND a.customer_id <> NEW.customer_id
  ) THEN
    RAISE EXCEPTION 'cannot change the customer of order %: ledger entries reference it', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.business_id IS DISTINCT FROM OLD.business_id AND EXISTS (
    SELECT 1 FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
    WHERE e.order_id = NEW.id AND a.business_id IS NOT NULL AND a.business_id IS DISTINCT FROM NEW.business_id
  ) THEN
    RAISE EXCEPTION 'cannot change the business of order %: ledger entries reference it', NEW.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER orders_owner_change
  BEFORE UPDATE OF customer_id, business_id ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_check_owner_change();
