# database module

Versioned SQL migrations live in `migrations/` as `NNNN_name.up.sql` / `NNNN_name.down.sql`.
Never edit a migration that has been applied: add a new one.

## Migration runner (`migrator.ts`)

- The whole run (`migrateUp` / `migrateDown`) is one transaction that first takes the
  transaction-level advisory lock `pg_advisory_xact_lock(MIGRATION_LOCK_KEY)`. Concurrent
  runners wait for each other; a failing migration applies nothing from that run.
- `schema_migrations.checksum` stores a SHA-256 of each migration's up and down scripts (line
  endings normalized). If an applied migration changed, the runner fails with
  `MigrationChecksumError` before doing anything. Rows with a NULL checksum (databases migrated
  before checksums existed) are backfilled from the current files.

## Roles and grants (for the deploy task, F0-10)

Two kinds of database roles are used:

1. **Migration/owner role**: owns the tables and runs the migrations. It is used only by the
   migration step of the deploy, never by the running app.
2. **Application login role**: used by the app at runtime. It must **not** own any table, so it
   cannot `ALTER` tables or `DISABLE TRIGGER` (the ledger immutability, balance and
   same-transaction triggers). It is a member of the group role `agora_app`.

Migration `0005_app_role_grants` creates the group role `agora_app` (`NOLOGIN`, idempotent) and
grants it the least privileges the app needs: `SELECT, INSERT, UPDATE` on the business tables,
`SELECT, INSERT` only on `ledger_accounts`, `ledger_transactions` and `ledger_entries`, and
nothing on `schema_migrations`. Creating the login role is deployment-specific and holds a
credential, so it is **not** in a migration. F0-10 should run, as an administrator and with the
password taken from the secret store (placeholders below, never commit a real value):

```sql
CREATE ROLE <app_login_role> LOGIN PASSWORD '<from the secret store>' IN ROLE agora_app;
```

Rules for later migrations: a new table needs its own `GRANT ... TO agora_app` in the migration
that creates it, and the app's database connection must use the application login role, not the
owner. The migration user needs `CREATEROLE` (or the role must exist beforehand) the first time
`0005` runs. `test/database/hardening.test.ts` checks the grants with `SET ROLE agora_app`.
