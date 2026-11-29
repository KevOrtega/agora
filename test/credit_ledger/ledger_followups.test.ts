import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../database/slow_timeouts.js";
import { PGlite } from "@electric-sql/pglite";
import { IdempotencyConflictError, createCreditLedger, type CreditLedger } from "../../src/modules/credit_ledger/index.js";
import type { SqlClient } from "../../src/modules/database/index.js";
import { createClient } from "../database/pglite_client.js";
import { insertBusiness, insertCustomer } from "../database/fixtures.js";
import { INTEGRITY, expectPgError, freshDb } from "../database/helpers.js";

// Fictitious amounts in minor units.
const TOPUP = 10_000;
const PRODUCT = 3_000;
const DELIVERY = 500;
const COMMISSION = 300;
const TOTAL = PRODUCT + DELIVERY + COMMISSION;

let db: PGlite;
let ledger: CreditLedger;
let customerId: string;
let businessId: string;

beforeEach(async () => {
  db = await freshDb();
  ledger = createCreditLedger(createClient(db));
  customerId = await insertCustomer(db);
  businessId = await insertBusiness(db);
});
afterEach(async () => {
  await db.close();
});

async function insertOrder(): Promise<string> {
  const res = await db.query<{ id: string }>(
    "INSERT INTO orders (customer_id, business_id, payment_mode, status) VALUES ($1, $2, 'prepaid', 'confirmed') RETURNING id",
    [customerId, businessId],
  );
  return res.rows[0]!.id;
}

describe("moveToBusinessPayable entry kind (F0-3b, QA m2)", () => {
  it("AG-LED-04b move_to_business_payable_has_its_own_entry_kind", async () => {
    const orderId = await insertOrder();
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    await ledger.debitOrder({
      idempotencyKey: "k-debit",
      customerId,
      orderId,
      paymentMode: "prepaid",
      businessId,
      productMinor: PRODUCT,
      deliveryMinor: DELIVERY,
      commissionMinor: COMMISSION,
    });
    const input = { idempotencyKey: "k-move", customerId, businessId, orderId, amountMinor: PRODUCT };
    const first = await ledger.moveToBusinessPayable(input);
    expect(first.kind).toBe("payable_transfer");

    const kinds = await db.query<{ idempotency_key: string; kind: string }>(
      "SELECT idempotency_key, kind FROM ledger_transactions ORDER BY idempotency_key",
    );
    expect(kinds.rows).toEqual([
      { idempotency_key: "k-debit", kind: "order_debit" },
      { idempotency_key: "k-move", kind: "payable_transfer" },
      { idempotency_key: "k-topup", kind: "topup" },
    ]);

    // Idempotency behaves as for the other kinds: same payload replays, a different one conflicts.
    const replay = await ledger.moveToBusinessPayable(input);
    expect(replay).toMatchObject({ replayed: true, kind: "payable_transfer", transactionId: first.transactionId });
    await expect(ledger.moveToBusinessPayable({ ...input, amountMinor: PRODUCT + 1 })).rejects.toBeInstanceOf(
      IdempotencyConflictError,
    );
    expect(await ledger.getBusinessPayable(businessId)).toBe(PRODUCT + PRODUCT + DELIVERY);
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP - TOTAL - PRODUCT);
  });
});

describe("credit ledger row lock as the application role (F0-3b, QA m1)", () => {
  interface Recorded {
    tx: number;
    sql: string;
  }

  /** Records every statement run inside a transaction together with its transaction number. */
  function recordingClient(log: Recorded[], onBalanceRead: (tx: SqlClient) => Promise<void>): SqlClient {
    const inner = createClient(db);
    let txCount = 0;
    return {
      query: inner.query,
      exec: inner.exec,
      transaction: (fn) =>
        inner.transaction(async (tx) => {
          const n = ++txCount;
          return fn({
            ...tx,
            async query(sql, params) {
              log.push({ tx: n, sql });
              if (/FROM ledger_entries WHERE account_id/.test(sql)) await onBalanceRead(tx);
              return tx.query(sql, params);
            },
          });
        }),
    };
  }

  // Residual: PGlite is a single-connection engine, so two sessions cannot block each other and a
  // true race (two connections contending for one row lock) cannot be reproduced without a
  // multi-connection PostgreSQL, which CI deliberately does not provide. This test instead proves,
  // as agora_app, that the lock is taken before the balance read inside the same transaction and
  // is really held on the row; PostgreSQL's FOR UPDATE semantics then serialize competing debits.
  it("AG-LED-07b debit_takes_the_account_row_lock_before_reading_the_balance_as_agora_app", async () => {
    const orderId = await insertOrder();
    const log: Recorded[] = [];
    let lockedAtBalanceRead: string | undefined;
    const appLedger = createCreditLedger(
      recordingClient(log, async (tx) => {
        // A row lock taken by SELECT ... FOR UPDATE shows up as a non-zero xmax on the row.
        const res = await tx.query<{ locked: string }>(
          "SELECT COUNT(*)::text AS locked FROM ledger_accounts WHERE customer_id = $1 AND xmax::text <> '0'",
          [customerId],
        );
        lockedAtBalanceRead = res.rows[0]!.locked;
      }),
    );
    await db.exec("SET ROLE agora_app");
    try {
      await appLedger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
      log.length = 0;
      await appLedger.debitOrder({
        idempotencyKey: "k-debit",
        customerId,
        orderId,
        paymentMode: "prepaid",
        businessId,
        productMinor: PRODUCT,
        deliveryMinor: DELIVERY,
        commissionMinor: COMMISSION,
      });
    } finally {
      await db.exec("RESET ROLE");
    }
    const lockAt = log.findIndex((r) => /FROM ledger_accounts WHERE id = .* FOR UPDATE/.test(r.sql));
    const balanceAt = log.findIndex((r) => /FROM ledger_entries WHERE account_id/.test(r.sql));
    const insertAt = log.findIndex((r) => /^INSERT INTO ledger_entries/.test(r.sql));
    expect(lockAt).toBeGreaterThanOrEqual(0);
    expect(lockAt).toBeLessThan(balanceAt);
    expect(balanceAt).toBeLessThan(insertAt);
    expect(new Set([log[lockAt]!.tx, log[balanceAt]!.tx, log[insertAt]!.tx]).size).toBe(1);
    expect(lockedAtBalanceRead).toBe("1");
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP - TOTAL);
  });

  it("agora_app can take the row lock but cannot update accounts", async () => {
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    await db.exec("SET ROLE agora_app");
    try {
      const locked = await db.query("SELECT id FROM ledger_accounts WHERE customer_id = $1 FOR UPDATE", [customerId]);
      expect(locked.rows).toHaveLength(1);
      await expectPgError(db.exec("UPDATE ledger_accounts SET created_at = now()"), { code: INTEGRITY });
    } finally {
      await db.exec("RESET ROLE");
    }
  });
});
