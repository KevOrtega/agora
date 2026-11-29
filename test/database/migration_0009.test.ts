import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./slow_timeouts.js";
import { PGlite } from "@electric-sql/pglite";
import { loadMigrations, migrateDown, migrateUp } from "../../src/modules/database/index.js";
import { createClient } from "./pglite_client.js";

// Migration 0009 (F0-12): the ledger-entry insert trigger locks the order row with FOR SHARE and
// compares customers with IS DISTINCT FROM. Ownership behavior is covered in hardening.test.ts.
//
// Residual: PGlite is a single-connection engine, so a second session that blocks on the share lock
// (or an UPDATE of the order that waits for it) cannot be reproduced here, and a lock held by the
// same session never conflicts with itself. The test therefore asserts that the lock clause is
// present in the installed function definition (and absent again after down); PostgreSQL's
// FOR SHARE vs UPDATE conflict then serializes concurrent owner changes.
let db: PGlite;
beforeEach(() => { db = new PGlite(); });
afterEach(async () => { await db.close(); });

async function triggerDefinition(): Promise<string> {
  const res = await db.query<{ def: string }>(
    "SELECT pg_get_functiondef('ledger_check_entry_order_owner'::regproc) AS def",
  );
  return res.rows[0]!.def;
}

describe("migration 0009", () => {
  it("locks the order row with FOR SHARE and uses IS DISTINCT FROM for customers", async () => {
    await migrateUp(createClient(db), await loadMigrations());
    const def = await triggerDefinition();
    expect(def).toMatch(/FROM orders WHERE id = NEW\.order_id FOR SHARE/);
    expect(def).toMatch(/order_customer IS DISTINCT FROM account_customer/);
    expect(def).not.toMatch(/order_customer <> account_customer/);
  });

  it("down restores the 0008 version without the lock", async () => {
    const client = createClient(db);
    const migrations = await loadMigrations();
    await migrateUp(client, migrations);
    const toRevert = migrations.filter((m) => m.version >= "0009").map((m) => m.version).reverse();
    expect(await migrateDown(client, migrations, toRevert.length)).toEqual(toRevert);
    const def = await triggerDefinition();
    expect(def).not.toMatch(/FOR SHARE/);
    expect(def).toMatch(/order_customer <> account_customer/);
  });

  it("up -> down -> up keeps the lock clause", async () => {
    const client = createClient(db);
    const migrations = await loadMigrations();
    await migrateUp(client, migrations);
    await migrateDown(client, migrations, 1);
    await migrateUp(client, migrations);
    expect(await triggerDefinition()).toMatch(/FOR SHARE/);
  });
});
