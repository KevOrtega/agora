export const ORDER_STATUSES = [
  "pending_quote",
  "awaiting_customer",
  "awaiting_topup",
  "sent_to_business",
  "price_change_pending",
  "confirmed",
  "cancellation_pending",
  "shipped",
  "delivered",
  "under_review",
  "not_delivered",
  "cancelled",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ACTOR_TYPES = ["customer", "business", "admin", "agent", "system"] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

/** One declared transition: `event` moves an order from `from` to `to`. */
export interface Transition {
  readonly event: string;
  readonly from: OrderStatus;
  readonly to: OrderStatus;
}

// The single declaration of the order lifecycle. Money movements (debit, refund, commission) are
// NOT done here: callers drive the ledger and then apply the matching event. Use cases (CU-xx)
// and decisions (Dnn) refer to the project context documents.
export const TRANSITIONS: readonly Transition[] = [
  // CU-01 / CU-02: quote, customer choice, payment.
  { event: "quote_ready", from: "pending_quote", to: "awaiting_customer" },
  { event: "no_business_found", from: "pending_quote", to: "cancelled" }, // D31
  { event: "customer_confirmed", from: "awaiting_customer", to: "sent_to_business" }, // D1: debit at order time
  { event: "customer_declined", from: "awaiting_customer", to: "cancelled" },
  // CU-06 / D17 / D65: insufficient balance, wait for a top-up.
  { event: "topup_required", from: "awaiting_customer", to: "awaiting_topup" },
  { event: "topup_credited", from: "awaiting_topup", to: "sent_to_business" },
  { event: "topup_timeout", from: "awaiting_topup", to: "cancelled" }, // D65
  // CU-01 / CU-08 / CU-09: business answer.
  { event: "business_confirmed", from: "sent_to_business", to: "confirmed" },
  { event: "business_cannot_sell", from: "sent_to_business", to: "cancelled" }, // CU-08: immediate refund
  { event: "business_unresponsive", from: "sent_to_business", to: "cancelled" }, // CU-09 / D31
  // CU-04: price change.
  { event: "business_price_changed", from: "sent_to_business", to: "price_change_pending" },
  { event: "customer_accepted_price", from: "price_change_pending", to: "confirmed" },
  { event: "price_topup_required", from: "price_change_pending", to: "awaiting_topup" }, // T31
  { event: "price_topup_credited", from: "awaiting_topup", to: "confirmed" },
  { event: "price_change_timeout", from: "price_change_pending", to: "cancelled" }, // D33: immediate refund
  // CU-03: customer cancellation is confirmed with the business first (D3, D4, D25).
  { event: "customer_cancel_requested", from: "sent_to_business", to: "cancellation_pending" },
  { event: "customer_cancel_requested", from: "price_change_pending", to: "cancellation_pending" },
  { event: "customer_cancel_requested", from: "confirmed", to: "cancellation_pending" },
  { event: "cancellation_confirmed", from: "cancellation_pending", to: "cancelled" }, // refund after this
  { event: "cancellation_rejected", from: "cancellation_pending", to: "confirmed" },
  { event: "business_reports_shipped", from: "cancellation_pending", to: "shipped" },
  // Delivery.
  { event: "business_shipped", from: "confirmed", to: "shipped" },
  { event: "customer_confirmed_delivery", from: "shipped", to: "delivered" },
  // CU-05: non-delivery, only confirmed by the business (D34).
  { event: "business_confirmed_not_delivered", from: "confirmed", to: "not_delivered" },
  { event: "business_confirmed_not_delivered", from: "shipped", to: "not_delivered" },
  // CU-12 / D36: dispute.
  { event: "dispute_opened", from: "confirmed", to: "under_review" },
  { event: "dispute_opened", from: "shipped", to: "under_review" },
  { event: "dispute_opened", from: "delivered", to: "under_review" },
  { event: "dispute_resolved_delivered", from: "under_review", to: "delivered" },
  { event: "dispute_resolved_not_delivered", from: "under_review", to: "not_delivered" },
];

const BY_KEY = new Map<string, OrderStatus>(TRANSITIONS.map((t) => [`${t.from}|${t.event}`, t.to]));

export const ORDER_EVENTS: readonly string[] = [...new Set(TRANSITIONS.map((t) => t.event))];

export function isOrderStatus(value: unknown): value is OrderStatus {
  return typeof value === "string" && (ORDER_STATUSES as readonly string[]).includes(value);
}

/** Target status of `event` from `from`, or undefined when the transition is not declared. */
export function nextStatus(from: OrderStatus, event: string): OrderStatus | undefined {
  return BY_KEY.get(`${from}|${event}`);
}

/** Events accepted from `from`. */
export function eventsFrom(from: OrderStatus): string[] {
  return TRANSITIONS.filter((t) => t.from === from).map((t) => t.event);
}
