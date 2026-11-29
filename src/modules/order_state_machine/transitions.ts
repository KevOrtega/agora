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

// The single declaration of the order lifecycle, aligned with ADR-01 section 6 (T1-T31). Money
// movements (debit, refund, commission) are NOT done here: callers drive the ledger and then apply
// the matching event. Event names follow the ADR. Where the ADR picks the target by balance
// (T7/T8) the two outcomes have distinct events, so (from, event) maps to exactly one target.
//
// Not declared because they are not status changes (the history requires from != to): T1/T2 order
// creation (the order is inserted already in pending_quote or awaiting_customer) and the
// same-status events T4, T6, T21, T24, T26 and T30 (timers, reminders, escalations, partial top-ups).
export const TRANSITIONS: readonly Transition[] = [
  { event: "option_ready", from: "pending_quote", to: "awaiting_customer" }, // T3
  { event: "no_business_available", from: "pending_quote", to: "cancelled" }, // T5
  { event: "customer_confirms", from: "awaiting_customer", to: "sent_to_business" }, // T7: balance covers the total
  { event: "customer_confirms_without_balance", from: "awaiting_customer", to: "awaiting_topup" }, // T8
  { event: "customer_declines", from: "awaiting_customer", to: "cancelled" }, // T9
  { event: "customer_cancels", from: "awaiting_customer", to: "cancelled" }, // T9
  { event: "topup_credited", from: "awaiting_topup", to: "sent_to_business" }, // T10: balance now sufficient
  { event: "customer_cancels", from: "awaiting_topup", to: "cancelled" }, // T11
  { event: "topup_wait_expired", from: "awaiting_topup", to: "cancelled" }, // T11, D65
  { event: "business_confirms", from: "sent_to_business", to: "confirmed" }, // T12
  { event: "business_cannot_sell", from: "sent_to_business", to: "cancelled" }, // T13: immediate refund
  { event: "business_cannot_sell", from: "confirmed", to: "cancelled" }, // T13
  { event: "business_reports_price_change", from: "sent_to_business", to: "price_change_pending" }, // T14
  { event: "customer_accepts_new_price", from: "price_change_pending", to: "confirmed" }, // T15
  { event: "topup_credited", from: "price_change_pending", to: "confirmed" }, // T31: accepted, balance now covers the difference
  { event: "customer_rejects_new_price", from: "price_change_pending", to: "cancellation_pending" }, // T16
  { event: "customer_cancels", from: "price_change_pending", to: "cancellation_pending" }, // T16
  { event: "price_change_timeout", from: "price_change_pending", to: "cancelled" }, // T17: immediate refund
  { event: "customer_cancels", from: "sent_to_business", to: "cancellation_pending" }, // T18
  { event: "customer_cancels", from: "confirmed", to: "cancellation_pending" }, // T18
  { event: "business_confirms_not_shipped", from: "cancellation_pending", to: "cancelled" }, // T19: refund after this
  { event: "business_reports_shipped", from: "cancellation_pending", to: "shipped" }, // T20
  { event: "business_ships", from: "confirmed", to: "shipped" }, // T22
  { event: "customer_confirms_delivery", from: "shipped", to: "delivered" }, // T23
  { event: "business_confirms_not_delivered", from: "confirmed", to: "not_delivered" }, // T25
  { event: "business_confirms_not_delivered", from: "shipped", to: "not_delivered" }, // T25
  { event: "dispute_opened", from: "shipped", to: "under_review" }, // T27
  { event: "dispute_opened", from: "delivered", to: "under_review" }, // T27
  { event: "admin_resolves_with_refund", from: "under_review", to: "not_delivered" }, // T28
  { event: "admin_resolves_without_refund", from: "under_review", to: "delivered" }, // T29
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
