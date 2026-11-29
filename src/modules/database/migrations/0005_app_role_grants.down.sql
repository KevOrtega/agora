-- The role itself is cluster-wide and may be shared with other databases, so it is not dropped.
REVOKE ALL ON customers, businesses, products, orders FROM agora_app;
REVOKE ALL ON ledger_accounts, ledger_transactions, ledger_entries FROM agora_app;
REVOKE USAGE ON SCHEMA public FROM agora_app;
