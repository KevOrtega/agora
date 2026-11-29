import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../database/slow_timeouts.js";
import { PGlite } from "@electric-sql/pglite";
import {
  IdempotencyConflictError,
  InsufficientBalanceError,
  RefundAlreadyIssuedError,
  createCreditLedger,
  type CreditLedger,
} from "../../src/modules/credit_ledger/index.js";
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

async function insertOrder(mode = "prepaid"): Promise<string> {
  const res = await db.query<{ id: string }>(
    "INSERT INTO orders (customer_id, business_id, payment_mode, status) VALUES ($1, $2, $3, 'confirmed') RETURNING id",
    [customerId, businessId, mode],
  );
  return res.rows[0]!.id;
}

function prepaid(key: string, orderId: string, overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: key,
    customerId,
    orderId,
    paymentMode: "prepaid" as const,
    businessId,
    productMinor: PRODUCT,
    deliveryMinor: DELIVERY,
    commissionMinor: COMMISSION,
    ...overrides,
  };
}

async function entryCount(): Promise<number> {
  const r = await db.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM ledger_entries");
  return Number(r.rows[0]!.n);
}

describe("credit ledger service", () => {
  it("AG-LED-01 ledger_every_transaction_is_balanced", async () => {
    const orderId = await insertOrder();
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    await ledger.debitOrder(prepaid("k-debit", orderId));
    await ledger.refund({
      idempotencyKey: "k-refund",
      customerId,
      orderId,
      businessPayableMinor: PRODUCT + DELIVERY,
      businessId,
      commissionMinor: COMMISSION,
    });
    const res = await db.query<{ debits: string; credits: string }>(
      `SELECT COALESCE(SUM(amount_minor) FILTER (WHERE direction = 'debit'), 0)::text AS debits,
              COALESCE(SUM(amount_minor) FILTER (WHERE direction = 'credit'), 0)::text AS credits
       FROM ledger_entries GROUP BY transaction_id`,
    );
    expect(res.rows).toHaveLength(3);
    for (const row of res.rows) expect(row.debits).toBe(row.credits);
  });

  it("AG-LED-02 balance_is_derived_from_ledger_entries", async () => {
    const orderId = await insertOrder();
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    await ledger.debitOrder(prepaid("k-debit", orderId));
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP - TOTAL);
    expect(await ledger.getBusinessPayable(businessId)).toBe(PRODUCT + DELIVERY);
    expect(await ledger.getPlatformCommission()).toBe(COMMISSION);
    const cols = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'ledger_accounts'",
    );
    expect(cols.rows.map((c) => c.column_name).filter((c) => /balance|amount/.test(c))).toEqual([]);
  });

  it("AG-LED-03 ledger_entries_are_immutable", async () => {
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    await expectPgError(db.query("UPDATE ledger_entries SET amount_minor = 1"), { code: INTEGRITY });
    await expectPgError(db.query("DELETE FROM ledger_entries"), { code: INTEGRITY });
    await expectPgError(db.query("UPDATE ledger_transactions SET kind = 'adjustment'"), { code: INTEGRITY });
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP);
  });

  it("AG-LED-04 prepaid_order_debit_splits_into_payable_and_commission", async () => {
    const orderId = await insertOrder();
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    const result = await ledger.debitOrder(prepaid("k-debit", orderId));
    expect(result.replayed).toBe(false);
    expect(result.entries).toHaveLength(3);
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP - TOTAL);
    expect(await ledger.getBusinessPayable(businessId)).toBe(PRODUCT + DELIVERY);
    expect(await ledger.getPlatformCommission()).toBe(COMMISSION);
  });

  it("AG-LED-04 pay_on_delivery_debits_only_the_commission", async () => {
    const orderId = await insertOrder("pay_on_delivery");
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    await ledger.debitOrder({
      idempotencyKey: "k-debit",
      customerId,
      orderId,
      paymentMode: "pay_on_delivery",
      commissionMinor: COMMISSION,
    });
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP - COMMISSION);
    expect(await ledger.getBusinessPayable(businessId)).toBe(0);
    expect(await ledger.getPlatformCommission()).toBe(COMMISSION);
  });

  it("AG-LED-04 record_commission_and_move_to_business_payable", async () => {
    const orderId = await insertOrder();
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    await ledger.recordCommission({ idempotencyKey: "k-comm", customerId, orderId, amountMinor: COMMISSION });
    await ledger.moveToBusinessPayable({
      idempotencyKey: "k-pay",
      customerId,
      businessId,
      orderId,
      amountMinor: PRODUCT,
    });
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP - COMMISSION - PRODUCT);
    expect(await ledger.getPlatformCommission()).toBe(COMMISSION);
    expect(await ledger.getBusinessPayable(businessId)).toBe(PRODUCT);
  });

  it("AG-LED-06 insufficient_balance_is_rejected_without_partial_entries", async () => {
    const orderId = await insertOrder();
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOTAL - 1 });
    const before = await entryCount();
    const error = await ledger.debitOrder(prepaid("k-debit", orderId)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InsufficientBalanceError);
    expect((error as InsufficientBalanceError).shortfallMinor).toBe(1);
    expect(await entryCount()).toBe(before);
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOTAL - 1);
    const headers = await db.query("SELECT 1 FROM ledger_transactions WHERE idempotency_key = 'k-debit'");
    expect(headers.rows).toHaveLength(0);
  });

  it("AG-LED-07 concurrent_orders_cannot_overdraw_customer_balance", async () => {
    const orderA = await insertOrder();
    const orderB = await insertOrder();
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOTAL + 100 });
    const results = await Promise.allSettled([
      ledger.debitOrder(prepaid("k-debit-a", orderA)),
      ledger.debitOrder(prepaid("k-debit-b", orderB)),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(InsufficientBalanceError);
    expect(await ledger.getCustomerBalance(customerId)).toBe(100);
  });

  it("AG-LED-12 refunds_always_credit_customer_balance", async () => {
    const orderId = await insertOrder();
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    await ledger.debitOrder(prepaid("k-debit", orderId));
    const result = await ledger.refund({
      idempotencyKey: "k-refund",
      customerId,
      orderId,
      businessPayableMinor: PRODUCT + DELIVERY,
      businessId,
      commissionMinor: COMMISSION,
    });
    const credits = result.entries.filter((e) => e.direction === "credit");
    expect(credits).toHaveLength(1);
    const account = await db.query<{ account_type: string }>(
      "SELECT account_type FROM ledger_accounts WHERE id = $1",
      [credits[0]!.accountId],
    );
    expect(account.rows[0]!.account_type).toBe("customer_balance");
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP);
    expect(await ledger.getBusinessPayable(businessId)).toBe(0);
    expect(await ledger.getPlatformCommission()).toBe(0);
  });

  it("AG-LED-08 business_payable_may_go_negative_after_refund (D64)", async () => {
    const orderId = await insertOrder();
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    await ledger.debitOrder(prepaid("k-debit", orderId));
    // Simulates a payout that already took the business payable to zero.
    await db.query(
      `WITH t AS (INSERT INTO ledger_transactions (idempotency_key, kind) VALUES ('k-payout', 'payout') RETURNING id),
            acc AS (SELECT id FROM ledger_accounts WHERE account_type = 'business_payable' AND business_id = $1),
            clr AS (INSERT INTO ledger_accounts (account_type) VALUES ('payout_clearing') RETURNING id)
       INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_minor)
       SELECT t.id, acc.id, 'debit', ${PRODUCT + DELIVERY} FROM t, acc
       UNION ALL SELECT t.id, clr.id, 'credit', ${PRODUCT + DELIVERY} FROM t, clr`,
      [businessId],
    );
    expect(await ledger.getBusinessPayable(businessId)).toBe(0);
    await ledger.refund({
      idempotencyKey: "k-refund",
      customerId,
      orderId,
      businessPayableMinor: PRODUCT + DELIVERY,
      businessId,
      commissionMinor: COMMISSION,
    });
    expect(await ledger.getBusinessPayable(businessId)).toBe(-(PRODUCT + DELIVERY));
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP);
  });

  it("AG-IDEM-03 topup_replay_credits_once", async () => {
    const first = await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    const before = await entryCount();
    const second = await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    expect(second.replayed).toBe(true);
    expect(second.transactionId).toBe(first.transactionId);
    expect(second.entries).toEqual(first.entries);
    expect(await entryCount()).toBe(before);
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP);
  });

  it("AG-IDEM-04 order_confirmation_retry_debits_once (double debit)", async () => {
    const orderId = await insertOrder();
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    const first = await ledger.debitOrder(prepaid("k-debit", orderId));
    const second = await ledger.debitOrder(prepaid("k-debit", orderId));
    expect(second.replayed).toBe(true);
    expect(second.transactionId).toBe(first.transactionId);
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP - TOTAL);
  });

  it("AG-IDEM-02 concurrent_retries_with_same_key_apply_once", async () => {
    const orderId = await insertOrder();
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    const results = await Promise.all([
      ledger.debitOrder(prepaid("k-debit", orderId)),
      ledger.debitOrder(prepaid("k-debit", orderId)),
      ledger.debitOrder(prepaid("k-debit", orderId)),
    ]);
    expect(new Set(results.map((r) => r.transactionId)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP - TOTAL);
  });

  it("AG-IDEM-08 refund_retry_credits_once (double refund, same key)", async () => {
    const orderId = await insertOrder();
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    await ledger.debitOrder(prepaid("k-debit", orderId));
    const refund = {
      idempotencyKey: "k-refund",
      customerId,
      orderId,
      businessPayableMinor: PRODUCT + DELIVERY,
      businessId,
      commissionMinor: COMMISSION,
    };
    const first = await ledger.refund(refund);
    const second = await ledger.refund(refund);
    expect(second.replayed).toBe(true);
    expect(second.transactionId).toBe(first.transactionId);
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP);
  });

  it("AG-LED-09 competing_refund_triggers_refund_once (double refund, different keys)", async () => {
    const orderId = await insertOrder();
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    await ledger.debitOrder(prepaid("k-debit", orderId));
    const refund = (key: string) =>
      ledger.refund({
        idempotencyKey: key,
        customerId,
        orderId,
        businessPayableMinor: PRODUCT + DELIVERY,
        businessId,
        commissionMinor: COMMISSION,
      });
    const results = await Promise.allSettled([refund("k-refund-timer"), refund("k-refund-cancel")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(RefundAlreadyIssuedError);
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP);
  });

  it("AG-IDEM-10 idempotency_key_reuse_with_different_payload_is_rejected", async () => {
    const orderId = await insertOrder();
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    await ledger.debitOrder(prepaid("k-debit", orderId));
    const before = await entryCount();

    await expect(ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP + 1 })).rejects.toBeInstanceOf(
      IdempotencyConflictError,
    );
    await expect(
      ledger.debitOrder(prepaid("k-debit", orderId, { productMinor: PRODUCT + 1 })),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    const otherOrder = await insertOrder();
    await expect(ledger.debitOrder(prepaid("k-debit", otherOrder))).rejects.toBeInstanceOf(IdempotencyConflictError);
    // A key of another kind of operation is also a conflict.
    await expect(
      ledger.recordCommission({ idempotencyKey: "k-debit", customerId, orderId, amountMinor: COMMISSION }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    expect(await entryCount()).toBe(before);
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP - TOTAL);
  });

  it("AG-LED-18 customer_balance_is_only_changed_by_entries", async () => {
    await ledger.creditTopup({ idempotencyKey: "k-topup", customerId, amountMinor: TOPUP });
    expect("withdraw" in ledger).toBe(false);
    expect(await ledger.getCustomerBalance(customerId)).toBe(TOPUP);
  });

  it("rejects non-positive and non-integer amounts", async () => {
    for (const amountMinor of [0, -5, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(ledger.creditTopup({ idempotencyKey: "k-bad", customerId, amountMinor })).rejects.toMatchObject({
        code: "invalid_input",
      });
    }
    expect(await entryCount()).toBe(0);
  });
});
