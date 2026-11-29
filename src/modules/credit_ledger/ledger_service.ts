import type { SqlClient } from "../database/index.js";
import {
  IdempotencyConflictError,
  InsufficientBalanceError,
  InvalidLedgerInputError,
  RefundAlreadyIssuedError,
  RefundExceedsDebitError,
} from "./errors.js";

export type Direction = "debit" | "credit";
export type LedgerKind = "topup" | "order_debit" | "refund" | "commission" | "payout" | "adjustment" | "payable_transfer";

export interface LedgerEntry {
  accountId: string;
  direction: Direction;
  amountMinor: number;
  orderId: string | null;
}

export interface LedgerResult {
  transactionId: string;
  idempotencyKey: string;
  kind: LedgerKind;
  /** True when the key was already applied and this call only returned the original result. */
  replayed: boolean;
  entries: LedgerEntry[];
}

export interface TopupInput {
  idempotencyKey: string;
  customerId: string;
  amountMinor: number;
}

export type DebitOrderInput = {
  idempotencyKey: string;
  customerId: string;
  orderId: string;
  commissionMinor: number;
} & (
  | {
      /** D51: the delivery fee is part of the debited total and of the business payable. */
      paymentMode: "prepaid";
      businessId: string;
      productMinor: number;
      deliveryMinor: number;
    }
  | {
      /** D21: only the commission is debited from the balance. */
      paymentMode: "pay_on_delivery";
    }
);

export interface RefundInput {
  idempotencyKey: string;
  customerId: string;
  orderId: string;
  /** Part of the refund taken back from the business payable (may leave it negative, D64). */
  businessPayableMinor: number;
  /** Required when `businessPayableMinor` is above zero. */
  businessId?: string;
  /** Part of the refund taken back from the platform commission. */
  commissionMinor: number;
}

export interface RecordCommissionInput {
  idempotencyKey: string;
  customerId: string;
  orderId: string;
  amountMinor: number;
}

export interface MoveToBusinessPayableInput {
  idempotencyKey: string;
  customerId: string;
  businessId: string;
  orderId: string;
  amountMinor: number;
}

export interface CreditLedger {
  creditTopup(input: TopupInput): Promise<LedgerResult>;
  debitOrder(input: DebitOrderInput): Promise<LedgerResult>;
  /** Refunds always go to the customer balance, never to an external payment method (D17). */
  refund(input: RefundInput): Promise<LedgerResult>;
  recordCommission(input: RecordCommissionInput): Promise<LedgerResult>;
  moveToBusinessPayable(input: MoveToBusinessPayableInput): Promise<LedgerResult>;
  /** Balances are always derived from the entries (credits minus debits). */
  getCustomerBalance(customerId: string): Promise<number>;
  getBusinessPayable(businessId: string): Promise<number>;
  getPlatformCommission(): Promise<number>;
}

type AccountType =
  | "customer_balance"
  | "business_payable"
  | "platform_commission"
  | "topup_clearing"
  // Reserved for the payout flow (business_payouts, a later task): no operation uses it yet.
  // The account type already exists in the schema (migration 0002).
  | "payout_clearing";

interface AccountRef {
  type: AccountType;
  customerId?: string;
  businessId?: string;
}

interface Leg {
  account: AccountRef;
  direction: Direction;
  amountMinor: number;
  orderId: string | null;
}

interface Plan {
  idempotencyKey: string;
  kind: LedgerKind;
  customerId: string;
  legs: Leg[];
  /** Extra domain checks run under the customer account lock, before anything is written. */
  check?: (tx: SqlClient, customerAccountId: string) => Promise<void>;
}

const IDEMPOTENCY_KEY_CONSTRAINT = "ledger_transactions_idempotency_key_key";
const SIGNED_AMOUNT_SQL =
  "COALESCE(SUM(CASE direction WHEN 'credit' THEN amount_minor ELSE -amount_minor END), 0)::text";

function requireText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new InvalidLedgerInputError(`${name} must be a non-empty string`);
  }
  return value;
}

function requireAmount(value: unknown, name: string, allowZero = false): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || (value === 0 && !allowZero)) {
    throw new InvalidLedgerInputError(
      `${name} must be a${allowZero ? " non-negative" : " positive"} safe integer in minor units`,
    );
  }
  return value;
}

function sum(...amounts: number[]): number {
  const total = amounts.reduce((a, b) => a + b, 0);
  if (!Number.isSafeInteger(total)) throw new InvalidLedgerInputError("total amount is too large");
  return total;
}

/** Drops zero amounts: entries must be positive. */
function nonZero(legs: Leg[]): Leg[] {
  return legs.filter((l) => l.amountMinor > 0);
}

function customerAccount(customerId: string): AccountRef {
  return { type: "customer_balance", customerId };
}

function businessAccount(businessId: string): AccountRef {
  return { type: "business_payable", businessId };
}

const COMMISSION_ACCOUNT: AccountRef = { type: "platform_commission" };
const TOPUP_CLEARING_ACCOUNT: AccountRef = { type: "topup_clearing" };

async function ensureAccount(tx: SqlClient, ref: AccountRef): Promise<string> {
  const params = [ref.type, ref.customerId ?? null, ref.businessId ?? null];
  await tx.query(
    "INSERT INTO ledger_accounts (account_type, customer_id, business_id) VALUES ($1, $2::uuid, $3::uuid) ON CONFLICT DO NOTHING",
    params,
  );
  const res = await tx.query<{ id: string }>(
    "SELECT id FROM ledger_accounts WHERE account_type = $1 AND customer_id IS NOT DISTINCT FROM $2::uuid AND business_id IS NOT DISTINCT FROM $3::uuid",
    params,
  );
  return res.rows[0]!.id;
}

async function derivedBalance(tx: SqlClient, accountId: string): Promise<number> {
  const res = await tx.query<{ balance: string }>(
    `SELECT ${SIGNED_AMOUNT_SQL} AS balance FROM ledger_entries WHERE account_id = $1`,
    [accountId],
  );
  return Number(res.rows[0]!.balance);
}

function canonical(kind: string, entries: LedgerEntry[]): string {
  const rows = entries
    .map((e) => `${e.accountId}|${e.direction}|${e.amountMinor}|${e.orderId ?? ""}`)
    .sort();
  return `${kind}\n${rows.join("\n")}`;
}

async function loadEntries(tx: SqlClient, transactionId: string): Promise<LedgerEntry[]> {
  const res = await tx.query<{
    account_id: string;
    direction: Direction;
    amount_minor: string;
    order_id: string | null;
  }>(
    "SELECT account_id, direction, amount_minor::text AS amount_minor, order_id FROM ledger_entries WHERE transaction_id = $1 ORDER BY id",
    [transactionId],
  );
  return res.rows.map((r) => ({
    accountId: r.account_id,
    direction: r.direction,
    amountMinor: Number(r.amount_minor),
    orderId: r.order_id,
  }));
}

async function execute(db: SqlClient, plan: Plan): Promise<LedgerResult> {
  const legs = nonZero(plan.legs);
  if (legs.length === 0) throw new InvalidLedgerInputError("operation moves no amount");

  return db.transaction(async (tx) => {
    const accountIds = new Map<AccountRef, string>();
    for (const leg of legs) {
      if (!accountIds.has(leg.account)) accountIds.set(leg.account, await ensureAccount(tx, leg.account));
    }
    const customerAccountId = await ensureAccount(tx, customerAccount(plan.customerId));

    // Every operation touches one customer, so locking that account row serializes concurrent
    // operations of the same customer (retries and overdrawing debits alike).
    await tx.query("SELECT id FROM ledger_accounts WHERE id = $1 FOR UPDATE", [customerAccountId]);

    const planned: LedgerEntry[] = legs.map((l) => ({
      accountId: accountIds.get(l.account)!,
      direction: l.direction,
      amountMinor: l.amountMinor,
      orderId: l.orderId,
    }));

    const existing = await tx.query<{ id: string; kind: LedgerKind }>(
      "SELECT id, kind FROM ledger_transactions WHERE idempotency_key = $1",
      [plan.idempotencyKey],
    );
    if (existing.rows.length > 0) {
      const found = existing.rows[0]!;
      const entries = await loadEntries(tx, found.id);
      if (canonical(found.kind, entries) !== canonical(plan.kind, planned)) {
        throw new IdempotencyConflictError(plan.idempotencyKey);
      }
      return { transactionId: found.id, idempotencyKey: plan.idempotencyKey, kind: found.kind, replayed: true, entries };
    }

    const required = planned
      .filter((e) => e.accountId === customerAccountId && e.direction === "debit")
      .reduce((a, e) => a + e.amountMinor, 0);
    if (required > 0) {
      const balance = await derivedBalance(tx, customerAccountId);
      if (balance < required) throw new InsufficientBalanceError(balance, required);
    }
    await plan.check?.(tx, customerAccountId);

    const header = await tx.query<{ id: string }>(
      "INSERT INTO ledger_transactions (idempotency_key, kind) VALUES ($1, $2) RETURNING id",
      [plan.idempotencyKey, plan.kind],
    );
    const transactionId = header.rows[0]!.id;
    const params: unknown[] = [transactionId];
    const values = planned.map((e) => {
      params.push(e.accountId, e.orderId, e.direction, e.amountMinor);
      const n = params.length;
      return `($1, $${n - 3}, $${n - 2}::uuid, $${n - 1}, $${n})`;
    });
    await tx.query(
      `INSERT INTO ledger_entries (transaction_id, account_id, order_id, direction, amount_minor) VALUES ${values.join(", ")}`,
      params,
    );
    return { transactionId, idempotencyKey: plan.idempotencyKey, kind: plan.kind, replayed: false, entries: planned };
  });
}

/** Runs a plan; a concurrent writer that won the key race makes the retry return its result. */
async function run(db: SqlClient, plan: Plan): Promise<LedgerResult> {
  try {
    return await execute(db, plan);
  } catch (error) {
    const e = error as { code?: string; constraint?: string };
    if (e.code === "23505" && e.constraint === IDEMPOTENCY_KEY_CONSTRAINT) return execute(db, plan);
    throw error;
  }
}

export function createCreditLedger(db: SqlClient): CreditLedger {
  return {
    async creditTopup(input) {
      const key = requireText(input.idempotencyKey, "idempotencyKey");
      const customerId = requireText(input.customerId, "customerId");
      const amount = requireAmount(input.amountMinor, "amountMinor");
      return run(db, {
        idempotencyKey: key,
        kind: "topup",
        customerId,
        legs: [
          { account: TOPUP_CLEARING_ACCOUNT, direction: "debit", amountMinor: amount, orderId: null },
          { account: customerAccount(customerId), direction: "credit", amountMinor: amount, orderId: null },
        ],
      });
    },

    async debitOrder(input) {
      const key = requireText(input.idempotencyKey, "idempotencyKey");
      const customerId = requireText(input.customerId, "customerId");
      const orderId = requireText(input.orderId, "orderId");
      const commission = requireAmount(input.commissionMinor, "commissionMinor", true);
      const legs: Leg[] = [];
      let total: number;
      if (input.paymentMode === "prepaid") {
        const businessId = requireText(input.businessId, "businessId");
        const product = requireAmount(input.productMinor, "productMinor", true);
        const delivery = requireAmount(input.deliveryMinor, "deliveryMinor", true);
        const payable = sum(product, delivery);
        total = sum(payable, commission);
        legs.push({ account: businessAccount(businessId), direction: "credit", amountMinor: payable, orderId });
      } else if (input.paymentMode === "pay_on_delivery") {
        total = commission;
      } else {
        throw new InvalidLedgerInputError("paymentMode must be prepaid or pay_on_delivery");
      }
      legs.push(
        { account: COMMISSION_ACCOUNT, direction: "credit", amountMinor: commission, orderId },
        { account: customerAccount(customerId), direction: "debit", amountMinor: total, orderId },
      );
      return run(db, { idempotencyKey: key, kind: "order_debit", customerId, legs });
    },

    async refund(input) {
      const key = requireText(input.idempotencyKey, "idempotencyKey");
      const customerId = requireText(input.customerId, "customerId");
      const orderId = requireText(input.orderId, "orderId");
      const payable = requireAmount(input.businessPayableMinor, "businessPayableMinor", true);
      const commission = requireAmount(input.commissionMinor, "commissionMinor", true);
      const legs: Leg[] = [];
      if (payable > 0) {
        const businessId = requireText(input.businessId, "businessId");
        legs.push({ account: businessAccount(businessId), direction: "debit", amountMinor: payable, orderId });
      }
      const total = sum(payable, commission);
      legs.push(
        { account: COMMISSION_ACCOUNT, direction: "debit", amountMinor: commission, orderId },
        { account: customerAccount(customerId), direction: "credit", amountMinor: total, orderId },
      );
      return run(db, {
        idempotencyKey: key,
        kind: "refund",
        customerId,
        legs,
        async check(tx, customerAccountId) {
          const refunded = await tx.query(
            "SELECT 1 FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id WHERE t.kind = 'refund' AND e.order_id = $1 LIMIT 1",
            [orderId],
          );
          if (refunded.rows.length > 0) throw new RefundAlreadyIssuedError(orderId);
          const debited = await tx.query<{ total: string }>(
            "SELECT COALESCE(SUM(amount_minor), 0)::text AS total FROM ledger_entries WHERE account_id = $1 AND order_id = $2 AND direction = 'debit'",
            [customerAccountId, orderId],
          );
          if (total > Number(debited.rows[0]!.total)) throw new RefundExceedsDebitError(orderId);
        },
      });
    },

    async recordCommission(input) {
      const key = requireText(input.idempotencyKey, "idempotencyKey");
      const customerId = requireText(input.customerId, "customerId");
      const orderId = requireText(input.orderId, "orderId");
      const amount = requireAmount(input.amountMinor, "amountMinor");
      return run(db, {
        idempotencyKey: key,
        kind: "commission",
        customerId,
        legs: [
          { account: customerAccount(customerId), direction: "debit", amountMinor: amount, orderId },
          { account: COMMISSION_ACCOUNT, direction: "credit", amountMinor: amount, orderId },
        ],
      });
    },

    async moveToBusinessPayable(input) {
      const key = requireText(input.idempotencyKey, "idempotencyKey");
      const customerId = requireText(input.customerId, "customerId");
      const businessId = requireText(input.businessId, "businessId");
      const orderId = requireText(input.orderId, "orderId");
      const amount = requireAmount(input.amountMinor, "amountMinor");
      return run(db, {
        idempotencyKey: key,
        kind: "payable_transfer",
        customerId,
        legs: [
          { account: customerAccount(customerId), direction: "debit", amountMinor: amount, orderId },
          { account: businessAccount(businessId), direction: "credit", amountMinor: amount, orderId },
        ],
      });
    },

    async getCustomerBalance(customerId) {
      return balanceOf(db, "customer_balance", customerId, null);
    },
    async getBusinessPayable(businessId) {
      return balanceOf(db, "business_payable", null, businessId);
    },
    async getPlatformCommission() {
      return balanceOf(db, "platform_commission", null, null);
    },
  };
}

async function balanceOf(
  db: SqlClient,
  type: AccountType,
  customerId: string | null,
  businessId: string | null,
): Promise<number> {
  const res = await db.query<{ balance: string }>(
    `SELECT ${SIGNED_AMOUNT_SQL} AS balance FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
     WHERE a.account_type = $1 AND a.customer_id IS NOT DISTINCT FROM $2::uuid AND a.business_id IS NOT DISTINCT FROM $3::uuid`,
    [type, customerId, businessId],
  );
  return Number(res.rows[0]!.balance);
}
