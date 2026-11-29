-- PostgreSQL requires the UPDATE privilege for SELECT ... FOR UPDATE (the per-account row lock
-- used by the credit ledger). Grant agora_app UPDATE on a single column only, and reject every
-- real UPDATE of ledger_accounts with a trigger, so accounts stay immutable for the app role.
-- Row locks do not fire UPDATE triggers, so FOR UPDATE keeps working.
CREATE FUNCTION ledger_accounts_reject_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger accounts are immutable (% on %)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

CREATE TRIGGER ledger_accounts_immutable
  BEFORE UPDATE ON ledger_accounts
  FOR EACH ROW EXECUTE FUNCTION ledger_accounts_reject_update();

GRANT UPDATE (created_at) ON ledger_accounts TO agora_app;
