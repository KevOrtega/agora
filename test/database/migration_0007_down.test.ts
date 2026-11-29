import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./slow_timeouts.js";
import { PGlite } from "@electric-sql/pglite";
import { appliedVersions, loadMigrations, migrateDown, migrateUp } from "../../src/modules/database/index.js";
import { createClient } from "./pglite_client.js";
import { CHECK, expectPgError } from "./helpers.js";
import { insertAccount, insertTransfer } from "./fixtures.js";

// Migration 0007 (F0-3b) added the 'payable_transfer' ledger transaction kind.
let db: PGlite;
beforeEach(() => { db = new PGlite(); accounts = undefined; });
afterEach(async () => { await db.close(); });

const TEST_AMOUNT = 1;

// Ledger transactions must balance, so each one is a two-entry transfer between two platform accounts.
// Platform accounts are singletons, so they are created once per database.
let accounts: Promise<[string, string]> | undefined;
async function insertKind(kind: string) {
  accounts ??= Promise.all([insertAccount(db, "topup_clearing"), insertAccount(db, "platform_commission")]);
  const [from, to] = await accounts;
  return insertTransfer(db, `key-${kind}`, kind, from, to, TEST_AMOUNT);
}

async function upTo0007() {
  const client = createClient(db);
  const upTo = (await loadMigrations()).filter((m) => m.version <= "0007");
  await migrateUp(client, upTo);
  return { client, upTo };
}

describe("migration 0007 down", () => {
  it("fails while payable_transfer transactions exist and leaves 0007 applied", async () => {
    const { client, upTo } = await upTo0007();
    await insertKind("payable_transfer");
    await expectPgError(migrateDown(client, upTo, 1), { code: CHECK });
    expect(await appliedVersions(client)).toContain("0007");
  });

  it("succeeds without payable_transfer rows and then rejects that kind", async () => {
    const { client, upTo } = await upTo0007();
    await insertKind("topup");
    expect(await migrateDown(client, upTo, 1)).toEqual(["0007"]);
    expect(await appliedVersions(client)).not.toContain("0007");
    await expectPgError(insertKind("payable_transfer"), { code: CHECK, constraint: "ledger_transactions_kind_check" });
    await insertKind("adjustment");
  });
});
