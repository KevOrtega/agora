import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./slow_timeouts.js";
import { PGlite } from "@electric-sql/pglite";
import { loadMigrations, migrateDown, migrateUp } from "../../src/modules/database/index.js";
import { createClient } from "./pglite_client.js";

// Migration 0015 (F1-7): topups. Behavior is covered in test/payments_topup.
let db: PGlite;
beforeEach(() => { db = new PGlite(); });
afterEach(async () => { await db.close(); });

async function exists(name: string, catalog: "pg_class" | "pg_proc"): Promise<boolean> {
  const col = catalog === "pg_class" ? "relname" : "proname";
  return (await db.query(`SELECT 1 FROM ${catalog} WHERE ${col} = $1`, [name])).rows.length > 0;
}

describe("migration 0015", () => {
  it("up creates the table; down drops it and its function; up again works", async () => {
    const client = createClient(db);
    const migrations = await loadMigrations();
    await migrateUp(client, migrations);
    expect(await exists("topups", "pg_class")).toBe(true);
    expect(await migrateDown(client, migrations, 1)).toEqual(["0015"]);
    expect(await exists("topups", "pg_class")).toBe(false);
    expect(await exists("topups_guard_update", "pg_proc")).toBe(false);
    await migrateUp(client, migrations);
    expect(await exists("topups", "pg_class")).toBe(true);
  });
});
