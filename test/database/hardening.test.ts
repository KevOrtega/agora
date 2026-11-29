import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "./slow_timeouts.js";
import { PGlite } from "@electric-sql/pglite";
import { insertAccount, insertBusiness, insertCustomer } from "./fixtures.js";
import { loadMigrations, migrateDown, migrateUp } from "../../src/modules/database/index.js";
import { createClient } from "./pglite_client.js";
import { FK, INTEGRITY, NIL_UUID, expectPgError, freshDb } from "./helpers.js";

let db: PGlite;
beforeEach(async () => { db = await freshDb(); });
afterEach(async () => { await db.close(); });

const INSUFFICIENT_PRIVILEGE = "42501";

describe("updated_at trigger (F0-2b criterion 2)", () => {
  async function stamps(table: string, id: string) {
    const r = await db.query<{ created: number; updated: number }>(
      `SELECT extract(epoch FROM created_at)::float8 AS created, extract(epoch FROM updated_at)::float8 AS updated FROM ${table} WHERE id = $1`,
      [id],
    );
    return r.rows[0]!;
  }

  it("refreshes updated_at on update, even if the caller sets an old value", async () => {
    const customer = await insertCustomer(db);
    const business = await insertBusiness(db);
    const product = (await db.query<{ id: string }>(
      "INSERT INTO products (business_id, name) VALUES ($1, 'Test Product') RETURNING id", [business],
    )).rows[0]!.id;
    const order = (await db.query<{ id: string }>(
      "INSERT INTO orders (customer_id, payment_mode, status) VALUES ($1, 'prepaid', 'pending_quote') RETURNING id", [customer],
    )).rows[0]!.id;
    const cases: [string, string, string, string][] = [
      ["customers", customer, "display_name", "Other Name"],
      ["businesses", business, "name", "Other Shop"],
      ["products", product, "name", "Other Product"],
      ["orders", order, "status", "cancelled"],
    ];
    for (const [table, id, column, value] of cases) {
      const before = await stamps(table, id);
      await db.query(`UPDATE ${table} SET ${column} = $2, updated_at = '2000-01-01T00:00:00Z' WHERE id = $1`, [id, value]);
      const after = await stamps(table, id);
      expect(after.updated, table).toBeGreaterThan(before.updated);
      expect(after.created, table).toBe(before.created);
    }
  });
});

describe("ledger entry order ownership (F0-2b criterion 4)", () => {
  async function setup() {
    const owner = await insertCustomer(db);
    const other = await insertCustomer(db);
    const account = await insertAccount(db, "customer_balance", { customerId: owner });
    const orderOf = async (customerId: string) =>
      (await db.query<{ id: string }>(
        "INSERT INTO orders (customer_id, payment_mode, status) VALUES ($1, 'prepaid', 'pending_quote') RETURNING id",
        [customerId],
      )).rows[0]!.id;
    return { account, ownOrder: await orderOf(owner), otherOrder: await orderOf(other) };
  }

  async function insertEntry(account: string, orderId: string | null) {
    const counter = await insertAccount(db, "topup_clearing").catch(
      async () => (await db.query<{ id: string }>("SELECT id FROM ledger_accounts WHERE account_type = 'topup_clearing'")).rows[0]!.id,
    );
    return db.transaction(async (tx) => {
      const t = await tx.query<{ id: string }>(
        "INSERT INTO ledger_transactions (idempotency_key, kind) VALUES (gen_random_uuid()::text, 'adjustment') RETURNING id",
      );
      const id = t.rows[0]!.id;
      await tx.query(
        "INSERT INTO ledger_entries (transaction_id, account_id, order_id, direction, amount_minor) VALUES ($1, $2, $3, 'credit', 100)",
        [id, account, orderId],
      );
      await tx.query(
        "INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_minor) VALUES ($1, $2, 'debit', 100)",
        [id, counter],
      );
    });
  }

  it("accepts an entry for an order of the account owner", async () => {
    const { account, ownOrder } = await setup();
    await insertEntry(account, ownOrder);
  });

  it("accepts an entry without order", async () => {
    const { account } = await setup();
    await insertEntry(account, null);
  });

  it("rejects an entry whose order belongs to another customer", async () => {
    const { account, otherOrder } = await setup();
    await expectPgError(insertEntry(account, otherOrder), {
      code: INTEGRITY,
      message: /does not belong to the customer/,
    });
  });

  it.each(["platform_commission", "topup_clearing", "payout_clearing"])(
    "order_id on a %s entry is accepted, and a foreign order on the customer side is rejected",
    async (type) => {
      const { account, ownOrder, otherOrder } = await setup();
      const platform = await insertAccount(db, type);
      const link = (platformOrder: string | null, customerOrder: string | null) =>
        db.transaction(async (tx) => {
          const t = await tx.query<{ id: string }>(
            "INSERT INTO ledger_transactions (idempotency_key, kind) VALUES (gen_random_uuid()::text, 'adjustment') RETURNING id",
          );
          const id = t.rows[0]!.id;
          await tx.query(
            "INSERT INTO ledger_entries (transaction_id, account_id, order_id, direction, amount_minor) VALUES ($1, $2, $3, 'credit', 100)",
            [id, platform, platformOrder],
          );
          await tx.query(
            "INSERT INTO ledger_entries (transaction_id, account_id, order_id, direction, amount_minor) VALUES ($1, $2, $3, 'debit', 100)",
            [id, account, customerOrder],
          );
        });
      await link(ownOrder, ownOrder);
      await link(otherOrder, null);
      await expectPgError(link(ownOrder, otherOrder), { code: INTEGRITY, message: /does not belong to the customer/ });
    },
  );

  describe("business_payable accounts (F0-2d)", () => {
    async function orderFor(customerId: string, businessId: string | null) {
      return (await db.query<{ id: string }>(
        "INSERT INTO orders (customer_id, business_id, payment_mode, status) VALUES ($1, $2, 'prepaid', 'confirmed') RETURNING id",
        [customerId, businessId],
      )).rows[0]!.id;
    }

    async function setupBusiness() {
      const customer = await insertCustomer(db);
      const business = await insertBusiness(db);
      const otherBusiness = await insertBusiness(db);
      const payable = await insertAccount(db, "business_payable", { businessId: business });
      return { customer, business, otherBusiness, payable };
    }

    it("accepts an entry for an order of the account's business", async () => {
      const { customer, business, payable } = await setupBusiness();
      await insertEntry(payable, await orderFor(customer, business));
    });

    it("accepts an entry without order", async () => {
      const { payable } = await setupBusiness();
      await insertEntry(payable, null);
    });

    it("rejects an entry whose order belongs to another business", async () => {
      const { customer, otherBusiness, payable } = await setupBusiness();
      await expectPgError(insertEntry(payable, await orderFor(customer, otherBusiness)), {
        code: INTEGRITY,
        message: /does not belong to the business/,
      });
    });

    it("rejects an entry whose order has no business assigned", async () => {
      const { customer, payable } = await setupBusiness();
      await expectPgError(insertEntry(payable, await orderFor(customer, null)), {
        code: INTEGRITY,
        message: /does not belong to the business/,
      });
    });

    it("still leaves a nonexistent order to the foreign key", async () => {
      const { payable } = await setupBusiness();
      await expectPgError(insertEntry(payable, NIL_UUID), { code: FK });
    });
  });

  describe("changing the owner of an order that has entries (F0-2d)", () => {
    async function withEntries() {
      const customer = await insertCustomer(db);
      const business = await insertBusiness(db);
      const payable = await insertAccount(db, "business_payable", { businessId: business });
      const balance = await insertAccount(db, "customer_balance", { customerId: customer });
      const order = (await db.query<{ id: string }>(
        "INSERT INTO orders (customer_id, business_id, payment_mode, status) VALUES ($1, $2, 'prepaid', 'confirmed') RETURNING id",
        [customer, business],
      )).rows[0]!.id;
      await db.transaction(async (tx) => {
        const t = await tx.query<{ id: string }>(
          "INSERT INTO ledger_transactions (idempotency_key, kind) VALUES (gen_random_uuid()::text, 'adjustment') RETURNING id",
        );
        await tx.query(
          "INSERT INTO ledger_entries (transaction_id, account_id, order_id, direction, amount_minor) VALUES ($1, $2, $4, 'credit', 100), ($1, $3, $4, 'debit', 100)",
          [t.rows[0]!.id, payable, balance, order],
        );
      });
      return { order, payable, balance };
    }

    it("rejects changing the business or the customer of an order referenced by entries", async () => {
      const { order } = await withEntries();
      const otherBusiness = await insertBusiness(db);
      const otherCustomer = await insertCustomer(db);
      await expectPgError(db.query("UPDATE orders SET business_id = $2 WHERE id = $1", [order, otherBusiness]), {
        code: INTEGRITY,
        message: /cannot change the business/,
      });
      await expectPgError(db.query("UPDATE orders SET business_id = NULL WHERE id = $1", [order]), {
        code: INTEGRITY,
        message: /cannot change the business/,
      });
      await expectPgError(db.query("UPDATE orders SET customer_id = $2 WHERE id = $1", [order, otherCustomer]), {
        code: INTEGRITY,
        message: /cannot change the customer/,
      });
    });

    it("allows other updates, and owner changes on orders without entries", async () => {
      const { order } = await withEntries();
      await db.query("UPDATE orders SET status = 'delivered' WHERE id = $1", [order]);
      const customer = await insertCustomer(db);
      const free = (await db.query<{ id: string }>(
        "INSERT INTO orders (customer_id, payment_mode, status) VALUES ($1, 'prepaid', 'pending_quote') RETURNING id", [customer],
      )).rows[0]!.id;
      const business = await insertBusiness(db);
      await db.query("UPDATE orders SET business_id = $2 WHERE id = $1", [free, business]);
    });

    it("allows assigning the business when only customer-side entries exist", async () => {
      const customer = await insertCustomer(db);
      const balance = await insertAccount(db, "customer_balance", { customerId: customer });
      const order = (await db.query<{ id: string }>(
        "INSERT INTO orders (customer_id, payment_mode, status) VALUES ($1, 'prepaid', 'pending_quote') RETURNING id", [customer],
      )).rows[0]!.id;
      await insertEntry(balance, order);
      await db.query("UPDATE orders SET business_id = $2 WHERE id = $1", [order, await insertBusiness(db)]);
    });

    it("keeps ledger account owners immutable for every role (0006 trigger)", async () => {
      const { payable } = await withEntries();
      const other = await insertBusiness(db);
      await expectPgError(db.query("UPDATE ledger_accounts SET business_id = $2 WHERE id = $1", [payable, other]), {
        code: INTEGRITY,
        message: /immutable/,
      });
    });
  });
});

describe("migration 0005 when the agora_app role already exists (F0-2d)", () => {
  it("is idempotent: keeps the existing role and still applies the grants", async () => {
    const pre = new PGlite();
    try {
      await pre.exec("CREATE ROLE agora_app NOLOGIN");
      const before = (await pre.query<{ oid: number }>("SELECT oid FROM pg_roles WHERE rolname = 'agora_app'")).rows[0]!.oid;
      await migrateUp(createClient(pre), await loadMigrations());
      const roles = await pre.query<{ oid: number }>("SELECT oid FROM pg_roles WHERE rolname = 'agora_app'");
      expect(roles.rows).toHaveLength(1);
      expect(roles.rows[0]!.oid).toBe(before);
      const grants = await pre.query<{ ok: boolean }>("SELECT has_table_privilege('agora_app', 'ledger_entries', 'INSERT') AS ok");
      expect(grants.rows[0]!.ok).toBe(true);
      await migrateDown(createClient(pre), await loadMigrations());
      await migrateUp(createClient(pre), await loadMigrations());
    } finally {
      await pre.close();
    }
  });
});

describe("application role cannot bypass immutability (F0-2b criterion 3)", () => {
  async function asApp<T>(fn: () => Promise<T>): Promise<T> {
    await db.exec("SET ROLE agora_app");
    try {
      return await fn();
    } finally {
      await db.exec("RESET ROLE");
    }
  }

  it("owns no tables and is not a superuser", async () => {
    const owned = await db.query("SELECT 1 FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE r.rolname = 'agora_app'");
    expect(owned.rows).toHaveLength(0);
    const role = await db.query<{ rolsuper: boolean; rolcanlogin: boolean }>(
      "SELECT rolsuper, rolcanlogin FROM pg_roles WHERE rolname = 'agora_app'",
    );
    expect(role.rows[0]).toEqual({ rolsuper: false, rolcanlogin: false });
  });

  it("cannot disable triggers, alter or drop ledger tables", async () => {
    for (const sql of [
      "ALTER TABLE ledger_entries DISABLE TRIGGER ledger_entries_immutable",
      "ALTER TABLE ledger_entries DISABLE TRIGGER ALL",
      "ALTER TABLE ledger_entries DROP CONSTRAINT ledger_entries_amount_minor_check",
      "DROP TRIGGER ledger_entries_immutable ON ledger_entries",
      "DROP TABLE ledger_entries",
      "CREATE OR REPLACE FUNCTION ledger_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END; $$",
    ]) {
      await expectPgError(asApp(() => db.exec(sql)), { code: INSUFFICIENT_PRIVILEGE });
    }
  });

  it("has no update, delete or truncate on the ledger, nor access to schema_migrations", async () => {
    const customer = await insertCustomer(db);
    await insertAccount(db, "customer_balance", { customerId: customer });
    for (const sql of [
      "UPDATE ledger_entries SET amount_minor = 1",
      "DELETE FROM ledger_entries",
      "TRUNCATE ledger_entries",
      "UPDATE ledger_accounts SET account_type = 'adjustment'",
      "SELECT * FROM schema_migrations",
    ]) {
      await expectPgError(asApp(() => db.exec(sql)), { code: INSUFFICIENT_PRIVILEGE });
    }
  });

  it("can lock a ledger account row with SELECT ... FOR UPDATE (F0-3 row lock)", async () => {
    const customer = await insertCustomer(db);
    const account = await insertAccount(db, "customer_balance", { customerId: customer });
    const rows = await asApp(() =>
      db.transaction(async (tx) => tx.query("SELECT id FROM ledger_accounts WHERE id = $1 FOR UPDATE", [account])),
    );
    expect(rows.rows).toHaveLength(1);
  });

  it("still cannot really UPDATE a ledger account", async () => {
    const customer = await insertCustomer(db);
    await insertAccount(db, "customer_balance", { customerId: customer });
    await expectPgError(asApp(() => db.exec("UPDATE ledger_accounts SET created_at = now()")), {
      code: INTEGRITY,
      message: /immutable/,
    });
  });

  it("can do its normal work", async () => {
    await asApp(async () => {
      await db.exec("INSERT INTO customers (whatsapp_phone) VALUES ('+549000009999')");
      await db.exec("UPDATE customers SET display_name = 'Test Customer'");
      await db.exec("SELECT * FROM ledger_entries");
    });
  });
});
