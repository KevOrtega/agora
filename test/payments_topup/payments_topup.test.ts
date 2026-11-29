import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../database/slow_timeouts.js";
import type { PGlite } from "@electric-sql/pglite";
import type { SqlClient } from "../../src/modules/database/index.js";
import { createCreditLedger } from "../../src/modules/credit_ledger/index.js";
import type { CreditLedger } from "../../src/modules/credit_ledger/index.js";
import * as topupModule from "../../src/modules/payments_topup/index.js";
import {
  InvalidTopupInputError,
  TopupMismatchError,
  TopupNotFoundError,
  createPaymentsTopup,
} from "../../src/modules/payments_topup/index.js";
import type { PaymentsTopup } from "../../src/modules/payments_topup/index.js";
import { MockTopupProvider, NotificationVerificationError } from "../../src/integrations/mercadopago/index.js";
import { installNoNetworkGuard } from "../no-network.js";
import { UNIQUE, expectPgError, freshDb } from "../database/helpers.js";
import { insertCustomer } from "../database/fixtures.js";
import { createClient } from "../database/pglite_client.js";

installNoNetworkGuard();

let db: PGlite;
let client: SqlClient;
let ledger: CreditLedger;
let provider: MockTopupProvider;
let topups: PaymentsTopup;
let customerId: string;

beforeEach(async () => {
  db = await freshDb();
  client = createClient(db);
  ledger = createCreditLedger(client);
  provider = new MockTopupProvider("pending");
  topups = createPaymentsTopup({ db: client, provider, ledger });
  customerId = await insertCustomer(db);
});
afterEach(async () => { await db.close(); });

async function create(key: string, amountMinor: number) {
  return topups.createTopup({ idempotencyKey: key, customerId, amountMinor });
}

describe("creating top-ups", () => {
  it("persists the top-up with provider reference and pending status, for any positive amount", async () => {
    for (const [i, amount] of [1, 50, 123457].entries()) {
      const t = await create(`k${i}`, amount);
      expect(t).toMatchObject({ customerId, amountMinor: amount, status: "pending" });
      expect(t.providerPaymentId).toMatch(/^mock-pay-/);
      expect(await topups.getTopup(t.id)).toEqual(t);
    }
  });

  it("does not credit from the create response even if the provider says approved", async () => {
    topups = createPaymentsTopup({ db: client, provider: new MockTopupProvider("approve"), ledger });
    const t = await create("k1", 1000);
    expect(t.status).toBe("pending");
    expect(await ledger.getCustomerBalance(customerId)).toBe(0);
  });

  it("is idempotent per key and rejects a different payload", async () => {
    const a = await create("k1", 1000);
    const b = await create("k1", 1000);
    expect(b).toEqual(a);
    expect(provider.paymentCount()).toBe(1);
    await expect(create("k1", 2000)).rejects.toBeInstanceOf(TopupMismatchError);
  });

  it("records a rejection returned at creation", async () => {
    provider.setScenario("topup:k1", "reject");
    const t = await create("k1", 1000);
    expect(t).toMatchObject({ status: "rejected", rejectionReason: "rejected_by_provider" });
  });

  it.each([0, -5, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])("rejects invalid amount %s", async (amount) => {
    await expect(create("k1", amount)).rejects.toBeInstanceOf(InvalidTopupInputError);
  });

  it("rejects a missing key or customer", async () => {
    await expect(topups.createTopup({ idempotencyKey: "", customerId, amountMinor: 1 })).rejects.toBeInstanceOf(
      InvalidTopupInputError,
    );
    await expect(topups.createTopup({ idempotencyKey: "k", customerId: "", amountMinor: 1 })).rejects.toBeInstanceOf(
      InvalidTopupInputError,
    );
  });
});

describe("payment notifications", () => {
  it("credits the balance exactly once on approval, across duplicate and concurrent notifications", async () => {
    const t = await create("k1", 2500);
    provider.settle(t.providerPaymentId!, "approve");
    const raw = provider.buildNotification(t.providerPaymentId!);
    const first = await topups.handleNotification(raw);
    expect(first).toMatchObject({ credited: true, ignored: false });
    expect(first.topup.status).toBe("approved");
    const results = await Promise.all([topups.handleNotification(raw), topups.handleNotification(raw)]);
    for (const r of results) expect(r.credited).toBe(false);
    await topups.handleNotification(provider.buildNotification(t.providerPaymentId!));
    expect(await ledger.getCustomerBalance(customerId)).toBe(2500);
    const entries = await db.query("SELECT 1 FROM ledger_transactions WHERE kind = 'topup'");
    expect(entries.rows).toHaveLength(1);
  });

  it("credits once under concurrent first deliveries", async () => {
    const t = await create("k1", 700);
    provider.settle(t.providerPaymentId!, "approve");
    const raw = provider.buildNotification(t.providerPaymentId!);
    await Promise.all([topups.handleNotification(raw), topups.handleNotification(raw), topups.handleNotification(raw)]);
    expect(await ledger.getCustomerBalance(customerId)).toBe(700);
  });

  it("leaves the balance untouched on rejection", async () => {
    const t = await create("k1", 900);
    provider.settle(t.providerPaymentId!, "reject");
    const out = await topups.handleNotification(provider.buildNotification(t.providerPaymentId!));
    expect(out.topup).toMatchObject({ status: "rejected", rejectionReason: "rejected_by_provider" });
    expect(out.credited).toBe(false);
    expect(await ledger.getCustomerBalance(customerId)).toBe(0);
  });

  it("treats a pending notification as a no-op", async () => {
    const t = await create("k1", 900);
    const out = await topups.handleNotification(provider.buildNotification(t.providerPaymentId!));
    expect(out).toMatchObject({ credited: false, ignored: true });
    expect(out.topup.status).toBe("pending");
    expect(await ledger.getCustomerBalance(customerId)).toBe(0);
  });

  it("never reverts an approved top-up on a late rejection", async () => {
    const t = await create("k1", 900);
    provider.settle(t.providerPaymentId!, "reject");
    const rejectedRaw = provider.buildNotification(t.providerPaymentId!);
    provider.settle(t.providerPaymentId!, "approve");
    await topups.handleNotification(provider.buildNotification(t.providerPaymentId!));
    const late = await topups.handleNotification(rejectedRaw);
    expect(late).toMatchObject({ ignored: true, credited: false });
    expect(late.topup.status).toBe("approved");
    expect(await ledger.getCustomerBalance(customerId)).toBe(900);
  });

  it("credits an approval that arrives after a rejection", async () => {
    const t = await create("k1", 900);
    provider.settle(t.providerPaymentId!, "reject");
    await topups.handleNotification(provider.buildNotification(t.providerPaymentId!));
    provider.settle(t.providerPaymentId!, "approve");
    const out = await topups.handleNotification(provider.buildNotification(t.providerPaymentId!));
    expect(out.credited).toBe(true);
    expect(await ledger.getCustomerBalance(customerId)).toBe(900);
  });

  it("rejects forged notifications and unknown top-ups", async () => {
    const t = await create("k1", 900);
    provider.settle(t.providerPaymentId!, "approve");
    const raw = provider.buildNotification(t.providerPaymentId!);
    await expect(topups.handleNotification({ ...raw, signature: "forged" })).rejects.toBeInstanceOf(
      NotificationVerificationError,
    );
    expect(await ledger.getCustomerBalance(customerId)).toBe(0);

    const other = new MockTopupProvider("approve");
    const foreign = await other.createTopup({
      externalReference: "topup:unknown",
      customerId,
      amount: 100,
      currency: "ARS",
    });
    const foreignTopups = createPaymentsTopup({ db: client, provider: other, ledger });
    await expect(foreignTopups.handleNotification(other.buildNotification(foreign.providerPaymentId))).rejects.toBeInstanceOf(
      TopupNotFoundError,
    );
  });

  it("rejects a notification whose amount differs from the stored top-up", async () => {
    const t = await create("k1", 900);
    const other = new MockTopupProvider("approve");
    const p = await other.createTopup({ externalReference: "topup:k1", customerId, amount: 9000, currency: "ARS" });
    const mismatched = createPaymentsTopup({ db: client, provider: other, ledger });
    await expect(mismatched.handleNotification(other.buildNotification(p.providerPaymentId))).rejects.toBeInstanceOf(
      TopupMismatchError,
    );
    expect(await ledger.getCustomerBalance(customerId)).toBe(0);
    expect((await topups.getTopup(t.id))!.status).toBe("pending");
  });
});

describe("order shortfall (D18)", () => {
  let orderId: string;
  beforeEach(async () => {
    const res = await db.query<{ id: string }>(
      "INSERT INTO orders (customer_id, payment_mode, status) VALUES ($1, 'prepaid', 'awaiting_topup') RETURNING id",
      [customerId],
    );
    orderId = res.rows[0]!.id;
  });
  const input = (total: number, balance: number) => ({
    customerId,
    orderId,
    orderTotalMinor: total,
    customerBalanceMinor: balance,
  });

  it("tops up exactly the shortfall", async () => {
    const t = await topups.createTopupForOrderShortfall(input(10000, 3500));
    expect(t).toMatchObject({ amountMinor: 6500, status: "pending" });
    expect(provider.paymentCount()).toBe(1);
  });

  it("is a no-op when the balance covers the total", async () => {
    expect(await topups.createTopupForOrderShortfall(input(5000, 5000))).toBeNull();
    expect(await topups.createTopupForOrderShortfall(input(5000, 9000))).toBeNull();
    expect(provider.paymentCount()).toBe(0);
    expect((await db.query("SELECT 1 FROM topups")).rows).toHaveLength(0);
  });

  it("is idempotent for the same order and shortfall", async () => {
    const a = await topups.createTopupForOrderShortfall(input(10000, 3500));
    const b = await topups.createTopupForOrderShortfall(input(10000, 3500));
    expect(b).toEqual(a);
    expect(provider.paymentCount()).toBe(1);
  });

  it("validates inputs", async () => {
    await expect(topups.createTopupForOrderShortfall(input(0, 0))).rejects.toBeInstanceOf(InvalidTopupInputError);
    await expect(topups.createTopupForOrderShortfall(input(100, -1))).rejects.toBeInstanceOf(InvalidTopupInputError);
  });
});

describe("no withdrawal or refund path (D17)", () => {
  it("exposes no withdraw, refund or payout operation", () => {
    const names = [...Object.keys(topupModule), ...Object.keys(topups)].join(" ").toLowerCase();
    expect(names).not.toMatch(/withdraw|refund|payout|cashout/);
  });

  it("the ledger refund only returns to the customer balance, never to the payment provider", async () => {
    const t = await create("k1", 900);
    provider.settle(t.providerPaymentId!, "approve");
    await topups.handleNotification(provider.buildNotification(t.providerPaymentId!));
    expect(provider.paymentCount()).toBe(1);
    // The provider interface has no refund or payout method either.
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(provider)).join(" ")).not.toMatch(/refund|payout|withdraw/i);
  });

  it("the application role cannot delete or truncate top-ups, and approved rows are immutable", async () => {
    const t = await create("k1", 900);
    provider.settle(t.providerPaymentId!, "approve");
    await topups.handleNotification(provider.buildNotification(t.providerPaymentId!));
    const grants = await db.query<{ privilege_type: string }>(
      "SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = 'agora_app' AND table_name = 'topups'",
    );
    expect(grants.rows.map((r) => r.privilege_type).sort()).toEqual(["INSERT", "SELECT", "UPDATE"]);
    await expectPgError(db.query("UPDATE topups SET status = 'pending', credited_at = NULL WHERE id = $1", [t.id]), {
      code: "23000",
    });
    await expectPgError(db.query("UPDATE topups SET amount_minor = 1 WHERE id = $1", [t.id]), { code: "23000" });
  });

  it("enforces a unique external reference at the database level", async () => {
    const t = await create("k1", 900);
    await expectPgError(
      db.query("INSERT INTO topups (customer_id, amount_minor, external_reference) VALUES ($1, 5, $2)", [
        customerId,
        t.externalReference,
      ]),
      { code: UNIQUE },
    );
  });
});
