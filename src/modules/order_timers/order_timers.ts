import type { JobQueue, Job } from "../job_queue/index.js";
import type { OrderStatus } from "../order_state_machine/index.js";
import type { Settings } from "../settings/index.js";

export const ORDER_TIMER_QUEUE = "order_timer";

export const TIMER_KINDS = [
  "inquiry_window",
  "price_change_expiry",
  "delivery_reminder",
  "cancellation_followup",
  "topup_wait",
  "rating_reminder",
] as const;
export type TimerKind = (typeof TIMER_KINDS)[number];

/** Named events handed to the handler. No message is sent here: the handler decides what to do. */
export type TimerEventName =
  | "inquiry_window_expired" // T4, D29
  | "price_change_timeout" // T17, D33
  | "delivery_reminder_due" // D34
  | "delivery_reminder_max_count_reached" // T26
  | "cancellation_followup_due" // D25
  | "cancellation_followup_max_attempts_reached" // T21
  | "topup_wait_expired" // T11, D65
  | "rating_reminder_due"; // D72

export interface TimerEvent {
  event: TimerEventName;
  orderId: string;
  kind: TimerKind;
  /** 1-based position in a repeating timer (reminders, follow-up attempts); 1 for one-shot timers. */
  step: number;
  /** Stable per occurrence: handlers use it to make their own effects idempotent. */
  idempotencyKey: string;
  /** Order status the timer belongs to (and which the order was still in when it fired). */
  status: OrderStatus;
  firedAt: Date;
}

export type TimerHandler = (event: TimerEvent) => Promise<void> | void;

export interface OrderTimersDeps {
  queue: JobQueue;
  /** Reads the current order status (the order_state_machine `getStatus`). */
  getStatus: (orderId: string) => Promise<OrderStatus>;
  /** Called on every use, so settings changed by the admin apply to timers scheduled afterwards. */
  getSettings: () => Settings;
  handler: TimerHandler;
  now?: () => Date;
  /** Runs allowed per timer job when the handler throws. Default 3. */
  maxHandlerAttempts?: number;
}

export interface ProcessSummary {
  fired: number;
  skipped: number;
  retried: number;
  failed: number;
}

export interface OrderTimers {
  /**
   * Reconciles the timers of one order with its current status: cancels the timers that belong to
   * other statuses and schedules the one for the current status. Safe to call any number of times.
   */
  syncOrder(orderId: string): Promise<void>;
  /** Claims the due timer jobs and fires each one once. */
  processDue(limit?: number): Promise<ProcessSummary>;
}

interface Payload {
  orderId: string;
  kind: TimerKind;
  step: number;
  status: OrderStatus;
}

/** The status each timer belongs to; it is cancelled when the order leaves that status. */
const KIND_STATUS: Readonly<Record<TimerKind, OrderStatus>> = {
  inquiry_window: "pending_quote",
  price_change_expiry: "price_change_pending",
  delivery_reminder: "shipped",
  cancellation_followup: "cancellation_pending",
  topup_wait: "awaiting_topup",
  rating_reminder: "delivered",
};

const STATUS_KIND = new Map<OrderStatus, TimerKind>(
  TIMER_KINDS.map((kind) => [KIND_STATUS[kind], kind] as const),
);

const MS_PER_MINUTE = 60_000;

const kindPrefix = (orderId: string, kind: TimerKind): string => `${ORDER_TIMER_QUEUE}:${orderId}:${kind}:`;
const stepKey = (orderId: string, kind: TimerKind, step: number): string => `${kindPrefix(orderId, kind)}${step}`;

function isPayload(value: Record<string, unknown>): value is Record<string, unknown> & Payload {
  return (
    typeof value.orderId === "string" &&
    typeof value.step === "number" &&
    (TIMER_KINDS as readonly unknown[]).includes(value.kind) &&
    typeof value.status === "string"
  );
}

export function createOrderTimers(deps: OrderTimersDeps): OrderTimers {
  const now = deps.now ?? (() => new Date());
  const maxHandlerAttempts = deps.maxHandlerAttempts ?? 3;
  const { queue } = deps;

  /** Delay in minutes before a step of `kind` fires, read from settings at scheduling time. */
  function delayMinutes(kind: TimerKind): number {
    const s = deps.getSettings();
    switch (kind) {
      case "inquiry_window":
        return s.inquiry_window_minutes;
      case "price_change_expiry":
        return s.price_change_timeout_minutes;
      case "delivery_reminder":
        return s.delivery_reminder_interval_minutes;
      case "cancellation_followup":
        // The first attempt is one retry interval after the cancellation starts, then every interval.
        return s.cancellation_followup_retry_minutes;
      case "topup_wait":
        return s.topup_wait_minutes;
      case "rating_reminder":
        return s.rating_reminder_after_minutes;
    }
  }

  async function scheduleStep(orderId: string, kind: TimerKind, step: number, from: Date): Promise<void> {
    const runAt = new Date(from.getTime() + delayMinutes(kind) * MS_PER_MINUTE);
    const payload: Payload = { orderId, kind, step, status: KIND_STATUS[kind] };
    await queue.schedule({
      queue: ORDER_TIMER_QUEUE,
      dedupeKey: stepKey(orderId, kind, step),
      runAt,
      payload: { ...payload },
      maxAttempts: maxHandlerAttempts,
    });
  }

  /** Event for this step and, for repeating timers, whether another step follows. */
  function describe(kind: TimerKind, step: number): { event: TimerEventName; next: boolean } {
    const s = deps.getSettings();
    switch (kind) {
      case "inquiry_window":
        return { event: "inquiry_window_expired", next: false };
      case "price_change_expiry":
        return { event: "price_change_timeout", next: false };
      case "topup_wait":
        return { event: "topup_wait_expired", next: false };
      case "rating_reminder":
        return { event: "rating_reminder_due", next: false };
      case "delivery_reminder":
        // Steps 1..max are reminders; one more step closes the reminders (T26).
        return step > s.delivery_reminder_max_count
          ? { event: "delivery_reminder_max_count_reached", next: false }
          : { event: "delivery_reminder_due", next: true };
      case "cancellation_followup":
        return step > s.cancellation_followup_max_attempts
          ? { event: "cancellation_followup_max_attempts_reached", next: false }
          : { event: "cancellation_followup_due", next: true };
    }
  }

  async function fire(job: Job): Promise<"fired" | "skipped"> {
    if (!isPayload(job.payload)) throw new Error(`job ${job.dedupeKey} has an invalid payload`);
    const { orderId, kind, step, status } = job.payload;
    // Safety net for a state change that raced with the claim: the order must still be in the
    // status the timer belongs to.
    if ((await deps.getStatus(orderId)) !== status) return "skipped";
    const { event, next } = describe(kind, step);
    const firedAt = now();
    await deps.handler({ event, orderId, kind, step, idempotencyKey: job.dedupeKey, status, firedAt });
    // Scheduling the next step is idempotent (same key), so a retry after a handler or queue
    // failure cannot create a second chain.
    if (next) await scheduleStep(orderId, kind, step + 1, firedAt);
    return "fired";
  }

  return {
    async syncOrder(orderId) {
      const status = await deps.getStatus(orderId);
      const wanted = STATUS_KIND.get(status);
      for (const kind of TIMER_KINDS) {
        if (kind !== wanted) await queue.cancelByKeyPrefix(kindPrefix(orderId, kind));
      }
      if (wanted !== undefined) await scheduleStep(orderId, wanted, 1, now());
    },

    async processDue(limit = 10) {
      const summary: ProcessSummary = { fired: 0, skipped: 0, retried: 0, failed: 0 };
      const jobs = await queue.claimDue({ queue: ORDER_TIMER_QUEUE, limit });
      for (const job of jobs) {
        try {
          const outcome = await fire(job);
          await queue.complete(job.id);
          summary[outcome] += 1;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const result = await queue.fail(job.id, message);
          if (result === "failed") summary.failed += 1;
          else if (result === "pending") summary.retried += 1;
        }
      }
      return summary;
    },
  };
}
