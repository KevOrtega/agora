-- Least-privilege application role. The migration user owns the tables; the application
-- connects as a login role that is a MEMBER of agora_app (created by the deploy task, F0-10,
-- with a password from the secret store; see src/modules/database/README.md). agora_app owns
-- nothing, so it cannot ALTER tables or DISABLE the immutability triggers, and it has no
-- UPDATE/DELETE/TRUNCATE on the ledger. Roles are cluster-wide: creation is idempotent.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agora_app') THEN
    CREATE ROLE agora_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END;
$$;

GRANT USAGE ON SCHEMA public TO agora_app;

GRANT SELECT, INSERT, UPDATE ON customers, businesses, products, orders TO agora_app;

-- Append-only ledger: insert and read, never update, delete or truncate.
GRANT SELECT, INSERT ON ledger_accounts, ledger_transactions, ledger_entries TO agora_app;

-- schema_migrations is deliberately not granted: only the migration user touches it.
-- New tables need their own GRANT in the migration that creates them.
