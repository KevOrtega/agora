import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SqlClient } from "./sql_client.js";

export interface Migration {
  version: string;
  name: string;
  up: string;
  down: string;
}

export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("./migrations/", import.meta.url));

/** Arbitrary constant key of the PostgreSQL advisory lock that serializes migration runs. */
export const MIGRATION_LOCK_KEY = 727_463_001;

const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.(up|down)\.sql$/;

/** Thrown when an already applied migration no longer matches the checksum stored when it ran. */
export class MigrationChecksumError extends Error {
  readonly version: string;
  constructor(version: string, name: string, expected: string, actual: string) {
    super(
      `Applied migration ${version}_${name} was modified after it ran ` +
        `(stored checksum ${expected}, current ${actual}). ` +
        "Never edit an applied migration; add a new one instead.",
    );
    this.name = "MigrationChecksumError";
    this.version = version;
  }
}

/** SHA-256 of the up and down scripts (line endings normalized), hex encoded. */
export function migrationChecksum(m: Pick<Migration, "up" | "down">): string {
  const normalize = (s: string) => s.replace(/\r\n/g, "\n");
  return createHash("sha256").update(normalize(m.up)).update("\0").update(normalize(m.down)).digest("hex");
}

/** Loads `NNNN_name.up.sql` / `NNNN_name.down.sql` pairs, sorted by version. */
export async function loadMigrations(dir: string = DEFAULT_MIGRATIONS_DIR): Promise<Migration[]> {
  const files = (await readdir(dir)).sort();
  const byVersion = new Map<string, Partial<Migration>>();
  for (const file of files) {
    const match = FILE_PATTERN.exec(file);
    if (!match) continue;
    const [, version, name, direction] = match as unknown as [string, string, string, "up" | "down"];
    const entry = byVersion.get(version) ?? { version, name };
    entry[direction] = await readFile(join(dir, file), "utf8");
    byVersion.set(version, entry);
  }
  return [...byVersion.values()].map((m) => {
    if (m.up === undefined || m.down === undefined) {
      throw new Error(`Migration ${m.version}_${m.name} must have both up and down files`);
    }
    return m as Migration;
  });
}

const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY,
  name text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  checksum text
)`;

// Databases bootstrapped before checksums existed get the column here; migration 0003 declares it too.
const ADD_CHECKSUM_SQL = "ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum text";

async function ensureBookkeeping(db: SqlClient): Promise<void> {
  await db.exec(CREATE_TABLE_SQL);
  await db.exec(ADD_CHECKSUM_SQL);
}

export async function appliedVersions(db: SqlClient): Promise<string[]> {
  await ensureBookkeeping(db);
  const res = await db.query<{ version: string }>(
    "SELECT version FROM schema_migrations ORDER BY version",
  );
  return res.rows.map((r) => r.version);
}

/**
 * Takes the migration advisory lock, then checks the checksum of every applied migration.
 * Rows recorded before checksums existed (NULL) are backfilled from the current files.
 * Must run inside the transaction that holds the lock.
 */
async function lockAndVerify(tx: SqlClient, migrations: Migration[]): Promise<Set<string>> {
  // Transaction-level lock: released automatically on commit or rollback, and safe with
  // connection pools (no session state). Taken before touching the bookkeeping table.
  await tx.exec(`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`);
  await ensureBookkeeping(tx);
  const rows = await tx.query<{ version: string; checksum: string | null }>(
    "SELECT version, checksum FROM schema_migrations ORDER BY version",
  );
  const byVersion = new Map(migrations.map((m) => [m.version, m]));
  for (const row of rows.rows) {
    const m = byVersion.get(row.version);
    if (m === undefined) continue;
    const actual = migrationChecksum(m);
    if (row.checksum === null) {
      await tx.query("UPDATE schema_migrations SET checksum = $1 WHERE version = $2", [actual, m.version]);
    } else if (row.checksum !== actual) {
      throw new MigrationChecksumError(m.version, m.name, row.checksum, actual);
    }
  }
  return new Set(rows.rows.map((r) => r.version));
}

/**
 * Applies all pending migrations in order. The whole run is one transaction guarded by an
 * advisory lock, so concurrent runners wait for each other and a failure applies nothing.
 * Fails with `MigrationChecksumError` if an applied migration changed. Returns applied versions.
 */
export async function migrateUp(db: SqlClient, migrations: Migration[]): Promise<string[]> {
  return db.transaction(async (tx) => {
    const done = await lockAndVerify(tx, migrations);
    const applied: string[] = [];
    for (const m of migrations) {
      if (done.has(m.version)) continue;
      await tx.exec(m.up);
      await tx.query("INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)", [
        m.version,
        m.name,
        migrationChecksum(m),
      ]);
      applied.push(m.version);
    }
    return applied;
  });
}

/**
 * Rolls back applied migrations in reverse order (same lock and checksum checks as `migrateUp`).
 * Without `steps`, rolls back all of them and then drops the bookkeeping table too.
 * Returns rolled back versions.
 */
export async function migrateDown(
  db: SqlClient,
  migrations: Migration[],
  steps: number = Number.POSITIVE_INFINITY,
): Promise<string[]> {
  return db.transaction(async (tx) => {
    const done = await lockAndVerify(tx, migrations);
    const rolledBack: string[] = [];
    for (const m of [...migrations].reverse()) {
      if (rolledBack.length >= steps) break;
      if (!done.has(m.version)) continue;
      await tx.exec(m.down);
      await tx.query("DELETE FROM schema_migrations WHERE version = $1", [m.version]);
      rolledBack.push(m.version);
    }
    const remaining = await tx.query("SELECT 1 FROM schema_migrations LIMIT 1");
    if (remaining.rows.length === 0) {
      await tx.exec("DROP TABLE schema_migrations");
    }
    return rolledBack;
  });
}
