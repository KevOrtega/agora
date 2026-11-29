DROP TRIGGER ledger_entries_order_owner ON ledger_entries;
DROP FUNCTION ledger_check_entry_order_owner();
DROP TRIGGER orders_set_updated_at ON orders;
DROP TRIGGER products_set_updated_at ON products;
DROP TRIGGER businesses_set_updated_at ON businesses;
DROP TRIGGER customers_set_updated_at ON customers;
DROP FUNCTION set_updated_at();
