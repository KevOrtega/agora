import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./slow_timeouts.js";
import { PGlite } from "@electric-sql/pglite";
import {
  MigrationChecksumError,
  appliedVersions,
  loadMigrations,
  migrateDown,
  migrateUp,
  migrationChecksum,
} from "../../src/modules/database/index.js";
import type { Migration } from "../../src/modules/database/index.js";
import { createClient } from "./pglite_client.js";

const APP_TABLES = [
  "business_commission_overrides", "business_status_history", "businesses", "customers", "jobs", "ledger_accounts", "ledger_entries", "ledger_transactions",
  "order_status_history", "orders", "products", "schema_migrations", "topups",
  "whatsapp_inbound_messages", "whatsapp_outbound_messages",
];

async function objects(db: PGlite) {
  const q = async (sql: string) => (await db.query<{ n: string }>(sql)).rows.map((r) => r.n);
  return {
    tables: await q("SELECT table_name AS n FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1"),
    functions: await q("SELECT p.proname AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = 'public'"),
    triggers: await q("SELECT tgname AS n FROM pg_trigger WHERE NOT tgisinternal"),
    types: await q("SELECT t.typname AS n FROM pg_type t JOIN pg_namespace s ON s.oid = t.typnamespace WHERE s.nspname = 'public' AND t.typtype IN ('e','d') "),
  };
}

// Every test starts from its own empty database, so the file does not depend on test order.
describe("migrations (covers F0-2 criterion 2)", () => {
  let db: PGlite;
  beforeEach(() => { db = new PGlite(); });
  afterEach(async () => { await db.close(); });

  it("every migration has up and down, versions are ordered", async () => {
    const migrations = await loadMigrations();
    expect(migrations.length).toBeGreaterThan(0);
    const versions = migrations.map((m) => m.version);
    expect(versions).toEqual([...versions].sort());
    for (const m of migrations) {
      expect(m.up.trim()).not.toBe("");
      expect(m.down.trim()).not.toBe("");
    }
  });

  it("up on an empty database creates all expected tables and records versions in order", async () => {
    const client = createClient(db);
    const migrations = await loadMigrations();
    const applied = await migrateUp(client, migrations);
    expect(applied).toEqual(migrations.map((m) => m.version));
    expect((await objects(db)).tables).toEqual(APP_TABLES);
    expect(await appliedVersions(client)).toEqual(migrations.map((m) => m.version));
  });

  it("re-running up is a no-op", async () => {
    const client = createClient(db);
    const migrations = await loadMigrations();
    await migrateUp(client, migrations);
    expect(await migrateUp(client, migrations)).toEqual([]);
  });

  it("down removes all application objects", async () => {
    const client = createClient(db);
    const migrations = await loadMigrations();
    await migrateUp(client, migrations);
    const rolledBack = await migrateDown(client, migrations);
    expect(rolledBack).toEqual(migrations.map((m) => m.version).reverse());
    expect(await objects(db)).toEqual({ tables: [], functions: [], triggers: [], types: [] });
  });

  it("up -> down -> up works again", async () => {
    const client = createClient(db);
    const migrations = await loadMigrations();
    await migrateUp(client, migrations);
    expect((await objects(db)).tables).toEqual(APP_TABLES);
    await migrateDown(client, migrations);
    await migrateUp(client, migrations);
    expect((await objects(db)).tables).toEqual(APP_TABLES);
  });

  it("partial down (steps) rolls back only the latest migration", async () => {
    const client = createClient(db);
    const migrations = await loadMigrations();
    await migrateUp(client, migrations);
    const last = migrations[migrations.length - 1]!;
    expect(await migrateDown(client, migrations, 1)).toEqual([last.version]);
    expect(await appliedVersions(client)).not.toContain(last.version);
  });
});

describe("migration checksums and advisory lock (F0-2b criterion 1)", () => {
  let db: PGlite;
  beforeEach(() => { db = new PGlite(); });
  afterEach(async () => { await db.close(); });

  it("stores a checksum per applied migration", async () => {
    const migrations = await loadMigrations();
    await migrateUp(createClient(db), migrations);
    const rows = await db.query<{ version: string; checksum: string }>(
      "SELECT version, checksum FROM schema_migrations ORDER BY version",
    );
    expect(rows.rows).toEqual(migrations.map((m) => ({ version: m.version, checksum: migrationChecksum(m) })));
    for (const r of rows.rows) expect(r.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it("fails with a clear error when an applied migration changed", async () => {
    const client = createClient(db);
    const migrations = await loadMigrations();
    await migrateUp(client, migrations);
    const tampered: Migration[] = migrations.map((m, i) =>
      i === 0 ? { ...m, up: `${m.up}\n-- edited after apply\n` } : m,
    );
    const first = migrations[0]!;
    await expect(migrateUp(client, tampered)).rejects.toThrow(MigrationChecksumError);
    await expect(migrateUp(client, tampered)).rejects.toThrow(
      new RegExp(`${first.version}_${first.name} was modified after it ran`),
    );
    await expect(migrateDown(client, tampered)).rejects.toThrow(MigrationChecksumError);
    // Nothing was rolled back by the failed run.
    expect(await appliedVersions(client)).toEqual(migrations.map((m) => m.version));
  });

  it("ignores line-ending differences", async () => {
    const client = createClient(db);
    const migrations = await loadMigrations();
    await migrateUp(client, migrations);
    const crlf = migrations.map((m) => ({ ...m, up: m.up.replace(/\n/g, "\r\n") }));
    expect(await migrateUp(client, crlf)).toEqual([]);
  });

  it("backfills a missing checksum on databases migrated before checksums existed", async () => {
    const client = createClient(db);
    const migrations = await loadMigrations();
    await migrateUp(client, migrations);
    await db.exec("UPDATE schema_migrations SET checksum = NULL");
    expect(await migrateUp(client, migrations)).toEqual([]);
    const rows = await db.query<{ checksum: string | null }>("SELECT checksum FROM schema_migrations");
    expect(rows.rows.every((r) => r.checksum !== null)).toBe(true);
  });

  it("holds the advisory lock while migrations run", async () => {
    const probe: Migration = {
      version: "9999",
      name: "lock_probe",
      up: `DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted
        ) THEN
          RAISE EXCEPTION 'advisory lock not held';
        END IF;
      END $$;`,
      down: "SELECT 1;",
    };
    expect(await migrateUp(createClient(db), [probe])).toEqual(["9999"]);
  });

  it("known limitation: statements that cannot run in a transaction fail and apply nothing", async () => {
    const client = createClient(db);
    const concurrent: Migration[] = [
      { version: "0001", name: "t", up: "CREATE TABLE t2 (id int);", down: "DROP TABLE t2;" },
      {
        version: "0002",
        name: "concurrent_index",
        up: "CREATE INDEX CONCURRENTLY t2_id_idx ON t2 (id);",
        down: "DROP INDEX t2_id_idx;",
      },
    ];
    await expect(migrateUp(client, concurrent)).rejects.toThrow(/transaction block/);
    expect((await objects(db)).tables).not.toContain("t2");
  });

  it("a failing migration applies nothing from the run", async () => {
    const client = createClient(db);
    const bad: Migration = { version: "0002", name: "bad", up: "SELECT * FROM missing_table;", down: "SELECT 1;" };
    const ok: Migration = { version: "0001", name: "ok", up: "CREATE TABLE t1 (id int);", down: "DROP TABLE t1;" };
    await expect(migrateUp(client, [ok, bad])).rejects.toThrow();
    expect((await objects(db)).tables).not.toContain("t1");
  });
});
