import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../database/slow_timeouts.js";
import { PGlite } from "@electric-sql/pglite";
import { loadMigrations, migrateDown, migrateUp } from "../../src/modules/database/index.js";
import { createCreditLedger, IdempotencyConflictError } from "../../src/modules/credit_ledger/index.js";
import type { CreditLedger } from "../../src/modules/credit_ledger/index.js";
import { MissingSettingsError, loadSettings } from "../../src/modules/settings/index.js";
import {
  InvalidCommissionInputError,
  calculateCommission,
  clearBusinessOverride,
  computeOrderCommission,
  createCommissionService,
  getBusinessOverride,
  setBusinessOverride,
} from "../../src/modules/commission/index.js";
import type { CommissionService } from "../../src/modules/commission/index.js";
import { CHECK, expectPgError, freshDb } from "../database/helpers.js";
import { insertBusiness, insertCustomer } from "../database/fixtures.js";
import { createClient } from "../database/pglite_client.js";

// Fictitious test parameters only; the module itself has no built-in figures (D54).
const settings = loadSettings({ commission_rate: 0.1, commission_min_amount: 50 });

describe("calculation", () => {
  it("applies the rate to the product subtotal", () => {
    expect(computeOrderCommission(settings, 10_000)).toBe(1_000);
  });

  it("applies the minimum when the rate yields less", () => {
    expect(computeOrderCommission(settings, 200)).toBe(50); // 20 < 50
    expect(computeOrderCommission(settings, 500)).toBe(50); // exactly the minimum
    expect(computeOrderCommission(settings, 501)).toBe(50); // 50.1 rounds to 50
    expect(computeOrderCommission(settings, 600)).toBe(60);
  });

  it("returns zero for a zero subtotal (minimum does not apply)", () => {
    expect(computeOrderCommission(settings, 0)).toBe(0);
  });

  it("rounds half up on the exact product", () => {
    const r = { rate: 0.5, minAmountMinor: 0 };
    expect(calculateCommission(1, r)).toBe(1); // 0.5 -> 1
    expect(calculateCommission(2, r)).toBe(1);
    expect(calculateCommission(3, r)).toBe(2); // 1.5 -> 2
    const tenth = { rate: 0.1, minAmountMinor: 0 };
    expect(calculateCommission(4, tenth)).toBe(0); // 0.4
    expect(calculateCommission(5, tenth)).toBe(1); // 0.5 -> 1
    expect(calculateCommission(14, tenth)).toBe(1); // 1.4
    expect(calculateCommission(15, tenth)).toBe(2); // 1.5 -> 2
  });

  it("has no floating-point drift", () => {
    // 1.005 * 100 style cases: 0.07 * 50 = 3.5 exactly -> 4 (float math gives 3.5000000000000004 or 3.4999...)
    expect(calculateCommission(50, { rate: 0.07, minAmountMinor: 0 })).toBe(4);
    expect(calculateCommission(5, { rate: 0.29, minAmountMinor: 0 })).toBe(1); // 1.45
    expect(calculateCommission(250, { rate: 0.0001, minAmountMinor: 0 })).toBe(0); // 0.025
    expect(calculateCommission(5_000, { rate: 1e-4, minAmountMinor: 0 })).toBe(1); // 0.5 -> 1
    expect(calculateCommission(3, { rate: 1, minAmountMinor: 0 })).toBe(3);
    expect(calculateCommission(Number.MAX_SAFE_INTEGER, { rate: 1, minAmountMinor: 0 })).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("a rate of zero leaves only the minimum", () => {
    expect(calculateCommission(1_000, { rate: 0, minAmountMinor: 30 })).toBe(30);
  });

  it("override replaces the rate and/or the minimum independently", () => {
    expect(computeOrderCommission(settings, 10_000, { rate: 0.05 })).toBe(500);
    expect(computeOrderCommission(settings, 200, { minAmountMinor: 80 })).toBe(80);
    expect(computeOrderCommission(settings, 10_000, { rate: 0.2, minAmountMinor: 0 })).toBe(2_000);
    expect(computeOrderCommission(settings, 200, { rate: null, minAmountMinor: null })).toBe(50);
    expect(computeOrderCommission(settings, 10_000, { rate: 0, minAmountMinor: 0 })).toBe(0);
  });

  it("fails clearly when admin settings are missing", () => {
    expect(() => computeOrderCommission(loadSettings(), 100)).toThrow(MissingSettingsError);
    expect(() => computeOrderCommission(loadSettings({ commission_rate: 0.1 }), 100)).toThrow(/commission_min_amount/);
  });

  it("rejects invalid amounts", () => {
    const r = { rate: 0.1, minAmountMinor: 0 };
    for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => calculateCommission(bad, r)).toThrow(InvalidCommissionInputError);
    }
    expect(() => computeOrderCommission(settings, 100, { rate: 1.5 })).toThrow(InvalidCommissionInputError);
    expect(() => computeOrderCommission(settings, 100, { minAmountMinor: -1 })).toThrow(InvalidCommissionInputError);
  });
});

describe("persistence and ledger posting", () => {
  let db: PGlite;
  let ledger: CreditLedger;
  let service: CommissionService;
  let customerId: string;
  let businessId: string;

  beforeEach(async () => {
    db = await freshDb();
    const client = createClient(db);
    ledger = createCreditLedger(client);
    service = createCommissionService(client, ledger);
    customerId = await insertCustomer(db);
    businessId = await insertBusiness(db);
    await ledger.creditTopup({ idempotencyKey: "topup-1", customerId, amountMinor: 100_000 });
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

  const post = (orderId: string, productSubtotalMinor: number) =>
    service.postOrderCommission({ orderId, customerId, businessId, productSubtotalMinor, settings });

  it("posts the commission to platform_commission", async () => {
    const orderId = await insertOrder();
    const res = await post(orderId, 10_000);
    expect(res.commissionMinor).toBe(1_000);
    expect(res.ledger?.kind).toBe("commission");
    expect(res.ledger?.replayed).toBe(false);
    expect(await ledger.getPlatformCommission()).toBe(1_000);
    expect(await ledger.getCustomerBalance(customerId)).toBe(99_000);
  });

  it("is idempotent by order: replay is a no-op", async () => {
    const orderId = await insertOrder();
    const first = await post(orderId, 10_000);
    const second = await post(orderId, 10_000);
    expect(second.ledger?.replayed).toBe(true);
    expect(second.ledger?.transactionId).toBe(first.ledger?.transactionId);
    expect(await ledger.getPlatformCommission()).toBe(1_000);
    expect(await ledger.getCustomerBalance(customerId)).toBe(99_000);
  });

  it("a replay with a different amount is a conflict, not a second posting", async () => {
    const orderId = await insertOrder();
    await post(orderId, 10_000);
    await expect(post(orderId, 20_000)).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(await ledger.getPlatformCommission()).toBe(1_000);
  });

  it("different orders post independently", async () => {
    await post(await insertOrder(), 10_000);
    await post(await insertOrder(), 10_000);
    expect(await ledger.getPlatformCommission()).toBe(2_000);
  });

  it("zero subtotal posts nothing", async () => {
    const res = await post(await insertOrder(), 0);
    expect(res).toEqual({ commissionMinor: 0, ledger: null });
    expect(await ledger.getPlatformCommission()).toBe(0);
  });

  it("uses the business override when present", async () => {
    await setBusinessOverride(createClient(db), businessId, { rate: 0.2 });
    const res = await post(await insertOrder(), 10_000);
    expect(res.commissionMinor).toBe(2_000);
    expect(await ledger.getPlatformCommission()).toBe(2_000);
  });

  it("the override minimum applies", async () => {
    await setBusinessOverride(createClient(db), businessId, { minAmountMinor: 700 });
    const res = await post(await insertOrder(), 1_000);
    expect(res.commissionMinor).toBe(700);
  });

  it("fails with missing settings and posts nothing", async () => {
    const orderId = await insertOrder();
    await expect(
      service.postOrderCommission({ orderId, customerId, businessId, productSubtotalMinor: 100, settings: loadSettings() }),
    ).rejects.toBeInstanceOf(MissingSettingsError);
    expect(await ledger.getPlatformCommission()).toBe(0);
  });

  it("override store: get, replace, clear", async () => {
    const client = createClient(db);
    expect(await getBusinessOverride(client, businessId)).toBeNull();
    await setBusinessOverride(client, businessId, { rate: 0.125, minAmountMinor: 40 });
    expect(await getBusinessOverride(client, businessId)).toEqual({ rate: 0.125, minAmountMinor: 40 });
    await setBusinessOverride(client, businessId, { minAmountMinor: 10 });
    expect(await getBusinessOverride(client, businessId)).toEqual({ rate: null, minAmountMinor: 10 });
    await clearBusinessOverride(client, businessId);
    expect(await getBusinessOverride(client, businessId)).toBeNull();
    await expect(setBusinessOverride(client, businessId, {})).rejects.toBeInstanceOf(InvalidCommissionInputError);
  });

  it("table constraints reject invalid rows", async () => {
    await expectPgError(
      db.query("INSERT INTO business_commission_overrides (business_id, commission_rate) VALUES ($1, 1.5)", [businessId]),
      { code: CHECK, constraint: "business_commission_overrides_rate_check" },
    );
    await expectPgError(
      db.query("INSERT INTO business_commission_overrides (business_id, commission_min_amount_minor) VALUES ($1, -1)", [businessId]),
      { code: CHECK, constraint: "business_commission_overrides_min_check" },
    );
    await expectPgError(db.query("INSERT INTO business_commission_overrides (business_id) VALUES ($1)", [businessId]), {
      code: CHECK,
      constraint: "business_commission_overrides_not_empty_check",
    });
  });
});

describe("migration 0013", () => {
  it("up -> down -> up", async () => {
    const db = new PGlite();
    try {
      const client = createClient(db);
      const migrations = (await loadMigrations()).filter((m) => m.version <= "0013"); // later ones have their own tests
      await migrateUp(client, migrations);
      const exists = async () =>
        (await db.query("SELECT 1 FROM pg_class WHERE relname = 'business_commission_overrides'")).rows.length > 0;
      expect(await exists()).toBe(true);
      expect(await migrateDown(client, migrations, 1)).toEqual(["0013"]);
      expect(await exists()).toBe(false);
      await migrateUp(client, migrations);
      expect(await exists()).toBe(true);
    } finally {
      await db.close();
    }
  });
});
