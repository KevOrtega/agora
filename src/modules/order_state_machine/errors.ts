export type OrderStateErrorCode =
  | "invalid_input"
  | "order_not_found"
  | "invalid_transition"
  | "idempotency_conflict";

/** Base class for every domain error raised by the order state machine. */
export class OrderStateError extends Error {
  constructor(
    readonly code: OrderStateErrorCode,
    message: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidOrderInputError extends OrderStateError {
  constructor(message: string) {
    super("invalid_input", message);
  }
}

export class OrderNotFoundError extends OrderStateError {
  constructor(readonly orderId: string) {
    super("order_not_found", `order ${orderId} not found`);
  }
}

/** The event is not declared for the order's current status. Nothing was written. */
export class InvalidTransitionError extends OrderStateError {
  constructor(
    readonly orderId: string,
    readonly from: string,
    readonly event: string,
  ) {
    super("invalid_transition", `event "${event}" is not allowed from status "${from}" (order ${orderId})`);
  }
}

/** The idempotency key was already used for a different event or order. Nothing was written. */
export class IdempotencyConflictError extends OrderStateError {
  constructor(readonly idempotencyKey: string) {
    super("idempotency_conflict", `idempotency key "${idempotencyKey}" was already used for a different event or order`);
  }
}
