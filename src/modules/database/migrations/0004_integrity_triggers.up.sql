-- updated_at is maintained by the database, not by callers: every UPDATE of a row refreshes it.
-- clock_timestamp() (not now()) so that several updates inside one transaction still advance it.
CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE TRIGGER customers_set_updated_at
  BEFORE UPDATE ON customers
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER businesses_set_updated_at
  BEFORE UPDATE ON businesses
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER products_set_updated_at
  BEFORE UPDATE ON products
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER orders_set_updated_at
  BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- A ledger entry that carries an order_id must reference an order of the customer that owns
-- the entry's account. Accounts without a customer owner (business payable, platform
-- accounts) are not restricted here. A missing order is left to the foreign key.
CREATE FUNCTION ledger_check_entry_order_owner() RETURNS trigger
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

CREATE TRIGGER ledger_entries_order_owner
  BEFORE INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_check_entry_order_owner();
