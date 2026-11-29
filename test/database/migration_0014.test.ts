import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./slow_timeouts.js";
import { PGlite } from "@electric-sql/pglite";
import { loadMigrations, migrateDown, migrateUp } from "../../src/modules/database/index.js";
import { createClient } from "./pglite_client.js";

// Migration 0014 (F1-6): jobs table. Behavior is covered in test/job_queue.
let db: PGlite;
beforeEach(() => { db = new PGlite(); });
afterEach(async () => { await db.close(); });

async function jobsExists(): Promise<boolean> {
  const res = await db.query("SELECT 1 FROM pg_class WHERE relname = 'jobs'");
  return res.rows.length > 0;
}

describe("migration 0014", () => {
  it("up creates the table; down drops it; up again works", async () => {
    const client = createClient(db);
    const migrations = (await loadMigrations()).filter((m) => m.version <= "0014"); // later ones have their own tests
    await migrateUp(client, migrations);
    expect(await jobsExists()).toBe(true);
    expect(await migrateDown(client, migrations, 1)).toEqual(["0014"]);
    expect(await jobsExists()).toBe(false);
    await migrateUp(client, migrations);
    expect(await jobsExists()).toBe(true);
  });

  it("grants the app role select, insert and update only", async () => {
    const migrations = (await loadMigrations()).filter((m) => m.version <= "0014"); // later ones have their own tests
    await migrateUp(createClient(db), migrations);
    const res = await db.query<{ privilege_type: string }>(
      "SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = 'agora_app' AND table_name = 'jobs'",
    );
    expect(res.rows.map((r) => r.privilege_type).sort()).toEqual(["INSERT", "SELECT", "UPDATE"]);
  });
});
