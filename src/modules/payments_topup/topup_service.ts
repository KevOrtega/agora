import type { SqlClient } from "../database/index.js";
import type { CreditLedger } from "../credit_ledger/index.js";
import type { RawNotification, TopupProvider } from "../../integrations/mercadopago/index.js";
import { InvalidTopupInputError, TopupMismatchError, TopupNotFoundError } from "./errors.js";

export type TopupRecordStatus = "pending" | "approved" | "rejected";

export interface Topup {
  id: string;
  customerId: string;
  orderId: string | null;
  amountMinor: number;
  externalReference: string;
  providerPaymentId: string | null;
  status: TopupRecordStatus;
  rejectionReason: string | null;
}

export interface CreateTopupInput {
  /** Unique per intended top-up; retrying with the same key returns the same top-up. */
  idempotencyKey: string;
  customerId: string;
  /** Any positive amount in centavos; there is no minimum (D16). */
  amountMinor: number;
  orderId?: string;
}

export interface OrderShortfallInput {
  customerId: string;
  orderId: string;
  orderTotalMinor: number;
  customerBalanceMinor: number;
}

export interface NotificationOutcome {
  topup: Topup;
  /** True when this notification credited the balance for the first time. */
  credited: boolean;
  /** True when nothing changed (duplicate, late or still-pending notification). */
  ignored: boolean;
}

export interface PaymentsTopupDeps {
  db: SqlClient;
  provider: TopupProvider;
  ledger: CreditLedger;
}

/**
 * Balance top-ups. Deliberately has no withdraw or refund operation: balance is not withdrawable
 * or refundable to an external payment method (D17).
 */
export interface PaymentsTopup {
  createTopup(input: CreateTopupInput): Promise<Topup>;
  /** D18: tops up exactly the shortfall when confirming an order; returns null when the balance covers the total. */
  createTopupForOrderShortfall(input: OrderShortfallInput): Promise<Topup | null>;
  /** Verifies a provider notification and credits the ledger once on approval. Safe to call repeatedly. */
  handleNotification(raw: RawNotification): Promise<NotificationOutcome>;
  getTopup(id: string): Promise<Topup | null>;
}

interface Row {
  id: string;
  customer_id: string;
  order_id: string | null;
  amount_minor: string;
  external_reference: string;
  provider_payment_id: string | null;
  status: TopupRecordStatus;
  rejection_reason: string | null;
}

const COLUMNS =
  "id, customer_id, order_id, amount_minor::text AS amount_minor, external_reference, provider_payment_id, status, rejection_reason";

function toTopup(row: Row): Topup {
  return {
    id: row.id,
    customerId: row.customer_id,
    orderId: row.order_id,
    amountMinor: Number(row.amount_minor),
    externalReference: row.external_reference,
    providerPaymentId: row.provider_payment_id,
    status: row.status,
    rejectionReason: row.rejection_reason,
  };
}

function requireText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new InvalidTopupInputError(`${name} must be a non-empty string`);
  }
  return value;
}

function requireAmount(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new InvalidTopupInputError(`${name} must be a positive safe integer in minor units`);
  }
  return value;
}

export function createPaymentsTopup(deps: PaymentsTopupDeps): PaymentsTopup {
  const { db, provider, ledger } = deps;

  async function byReference(reference: string): Promise<Row | undefined> {
    const res = await db.query<Row>(`SELECT ${COLUMNS} FROM topups WHERE external_reference = $1`, [reference]);
    return res.rows[0];
  }

  async function createTopup(input: CreateTopupInput): Promise<Topup> {
    const key = requireText(input.idempotencyKey, "idempotencyKey");
    const customerId = requireText(input.customerId, "customerId");
    const amount = requireAmount(input.amountMinor, "amountMinor");
    const orderId = input.orderId === undefined ? null : requireText(input.orderId, "orderId");
    const reference = `topup:${key}`;

    await db.query(
      `INSERT INTO topups (customer_id, order_id, amount_minor, external_reference)
       VALUES ($1, $2, $3, $4) ON CONFLICT (external_reference) DO NOTHING`,
      [customerId, orderId, amount, reference],
    );
    const row = (await byReference(reference))!;
    if (row.customer_id !== customerId || Number(row.amount_minor) !== amount || row.order_id !== orderId) {
      throw new TopupMismatchError("Idempotency key was already used with a different payload");
    }
    if (row.provider_payment_id !== null) return toTopup(row);

    // The provider is idempotent per external reference, so a retry after a crash is safe.
    const payment = await provider.createTopup({
      externalReference: reference,
      customerId,
      amount,
      currency: "ARS",
    });
    // Approval is only ever applied from a verified notification, never from the create response.
    const rejected = payment.status === "rejected";
    const updated = await db.query<Row>(
      `UPDATE topups
          SET provider_payment_id = $2,
              status = CASE WHEN $3::boolean AND status = 'pending' THEN 'rejected' ELSE status END,
              rejection_reason = CASE WHEN $3::boolean AND status = 'pending' THEN $4::text ELSE rejection_reason END,
              updated_at = now()
        WHERE id = $1 AND provider_payment_id IS NULL
        RETURNING ${COLUMNS}`,
      [row.id, payment.providerPaymentId, rejected, payment.rejectionReason ?? null],
    );
    return toTopup(updated.rows[0] ?? (await byReference(reference))!);
  }

  async function createTopupForOrderShortfall(input: OrderShortfallInput): Promise<Topup | null> {
    const customerId = requireText(input.customerId, "customerId");
    const orderId = requireText(input.orderId, "orderId");
    const total = requireAmount(input.orderTotalMinor, "orderTotalMinor");
    const balance = input.customerBalanceMinor;
    if (typeof balance !== "number" || !Number.isSafeInteger(balance) || balance < 0) {
      throw new InvalidTopupInputError("customerBalanceMinor must be a non-negative safe integer in minor units");
    }
    const shortfall = total - balance;
    if (shortfall <= 0) return null;
    return createTopup({
      idempotencyKey: `order:${orderId}:shortfall:${shortfall}`,
      customerId,
      amountMinor: shortfall,
      orderId,
    });
  }

  async function handleNotification(raw: RawNotification): Promise<NotificationOutcome> {
    // Throws NotificationVerificationError for unknown or forged notifications.
    const event = await provider.verifyNotification(raw);
    const row = await byReference(event.externalReference);
    if (!row) throw new TopupNotFoundError("Notification refers to an unknown top-up");
    if (
      Number(row.amount_minor) !== event.amount ||
      event.currency !== "ARS" ||
      (row.provider_payment_id !== null && row.provider_payment_id !== event.providerPaymentId)
    ) {
      throw new TopupMismatchError("Notification does not match the stored top-up");
    }

    if (event.status === "pending") return { topup: toTopup(row), credited: false, ignored: true };

    if (event.status === "rejected") {
      const res = await db.query<Row>(
        `UPDATE topups SET status = 'rejected', rejection_reason = 'rejected_by_provider',
                provider_payment_id = COALESCE(provider_payment_id, $2), updated_at = now()
          WHERE id = $1 AND status = 'pending' RETURNING ${COLUMNS}`,
        [row.id, event.providerPaymentId],
      );
      const changed = res.rows[0];
      return {
        topup: toTopup(changed ?? (await byReference(row.external_reference))!),
        credited: false,
        ignored: !changed,
      };
    }

    if (row.status === "approved") return { topup: toTopup(row), credited: false, ignored: true };

    // The ledger call is idempotent on its own key, so concurrent duplicates and retries after a
    // crash between the two statements can never credit twice.
    const credit = await ledger.creditTopup({
      idempotencyKey: `topup:${row.id}`,
      customerId: row.customer_id,
      amountMinor: Number(row.amount_minor),
    });
    // A genuine approval wins over an earlier rejection: the money was received.
    const res = await db.query<Row>(
      `UPDATE topups SET status = 'approved', rejection_reason = NULL, credited_at = now(),
              provider_payment_id = COALESCE(provider_payment_id, $2), updated_at = now()
        WHERE id = $1 AND status <> 'approved' RETURNING ${COLUMNS}`,
      [row.id, event.providerPaymentId],
    );
    const changed = res.rows[0];
    return {
      topup: toTopup(changed ?? (await byReference(row.external_reference))!),
      credited: changed !== undefined && !credit.replayed,
      ignored: changed === undefined,
    };
  }

  async function getTopup(id: string): Promise<Topup | null> {
    const res = await db.query<Row>(`SELECT ${COLUMNS} FROM topups WHERE id = $1`, [id]);
    return res.rows[0] ? toTopup(res.rows[0]) : null;
  }

  return { createTopup, createTopupForOrderShortfall, handleNotification, getTopup };
}
