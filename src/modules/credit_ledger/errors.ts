export type LedgerErrorCode =
  | "invalid_input"
  | "insufficient_balance"
  | "idempotency_conflict"
  | "refund_already_issued"
  | "refund_exceeds_debit";

/** Base class for every domain error raised by the credit ledger. */
export class LedgerError extends Error {
  constructor(
    readonly code: LedgerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidLedgerInputError extends LedgerError {
  constructor(message: string) {
    super("invalid_input", message);
  }
}

/** The customer balance cannot cover the debit. Nothing was written. */
export class InsufficientBalanceError extends LedgerError {
  constructor(
    readonly balanceMinor: number,
    readonly requiredMinor: number,
  ) {
    super(
      "insufficient_balance",
      `insufficient customer balance (balance ${balanceMinor}, required ${requiredMinor})`,
    );
  }

  get shortfallMinor(): number {
    return this.requiredMinor - this.balanceMinor;
  }
}

/** The idempotency key was already used for a different operation. Nothing was written. */
export class IdempotencyConflictError extends LedgerError {
  constructor(readonly idempotencyKey: string) {
    super("idempotency_conflict", `idempotency key "${idempotencyKey}" was used with a different payload`);
  }
}

/** The order already has a refund (V1 only has full refunds, one per order). */
export class RefundAlreadyIssuedError extends LedgerError {
  constructor(readonly orderId: string) {
    super("refund_already_issued", `order ${orderId} was already refunded`);
  }
}

/** The refund is larger than what was debited from the customer for the order. */
export class RefundExceedsDebitError extends LedgerError {
  constructor(readonly orderId: string) {
    super("refund_exceeds_debit", `refund for order ${orderId} exceeds the amount debited for it`);
  }
}
