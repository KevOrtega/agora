import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./slow_timeouts.js";
import { PGlite } from "@electric-sql/pglite";
import { loadMigrations, migrateDown, migrateUp } from "../../src/modules/database/index.js";
import { createClient } from "./pglite_client.js";

// Migration 0010 (F1-1): order_status_history. Behavior is covered in test/order_state_machine.
let db: PGlite;
beforeEach(() => { db = new PGlite(); });
afterEach(async () => { await db.close(); });

async function historyExists(): Promise<boolean> {
  const res = await db.query("SELECT 1 FROM pg_class WHERE relname = 'order_status_history'");
  return res.rows.length > 0;
}

describe("migration 0010", () => {
  it("up creates the table; down drops it and its function; up again works", async () => {
    const client = createClient(db);
    const migrations = await loadMigrations();
    await migrateUp(client, migrations);
    expect(await historyExists()).toBe(true);
    const toRevert = migrations.filter((m) => m.version >= "0010").map((m) => m.version).reverse();
    expect(await migrateDown(client, migrations, toRevert.length)).toEqual(toRevert);
    expect(await historyExists()).toBe(false);
    const fn = await db.query("SELECT 1 FROM pg_proc WHERE proname = 'order_status_history_reject_mutation'");
    expect(fn.rows).toHaveLength(0);
    await migrateUp(client, migrations);
    expect(await historyExists()).toBe(true);
  });
});
