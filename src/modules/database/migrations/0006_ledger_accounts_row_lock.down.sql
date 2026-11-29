REVOKE UPDATE (created_at) ON ledger_accounts FROM agora_app;
DROP TRIGGER ledger_accounts_immutable ON ledger_accounts;
DROP FUNCTION ledger_accounts_reject_update();
