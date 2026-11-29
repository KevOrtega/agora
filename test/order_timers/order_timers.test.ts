import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../database/slow_timeouts.js";
import type { PGlite } from "@electric-sql/pglite";
import { createJobQueue } from "../../src/modules/job_queue/index.js";
import type { JobQueue } from "../../src/modules/job_queue/index.js";
import { createOrderStateMachine } from "../../src/modules/order_state_machine/index.js";
import type { OrderStateMachine, OrderStatus } from "../../src/modules/order_state_machine/index.js";
import { createOrderTimers } from "../../src/modules/order_timers/index.js";
import type { OrderTimers, TimerEvent } from "../../src/modules/order_timers/index.js";
import { loadSettings } from "../../src/modules/settings/index.js";
import { freshDb } from "../database/helpers.js";
import { insertBusiness, insertCustomer } from "../database/fixtures.js";
import { createClient } from "../database/pglite_client.js";

// Simulated clock; every duration below is derived from the settings object, never hardcoded.
const T0 = new Date("2030-01-01T00:00:00.000Z");
const MIN = 60_000;

let db: PGlite;
let clock: Date;
let queue: JobQueue;
let machine: OrderStateMachine;
let timers: OrderTimers;
let events: TimerEvent[];
let handlerFailures: number;
let customerId: string;
let businessId: string;
let keyCounter = 0;
let settings = loadSettings();

function build(overrides: Record<string, unknown> = {}): void {
  settings = loadSettings(overrides);
  const client = createClient(db);
  queue = createJobQueue(client, { now: () => clock });
  machine = createOrderStateMachine(client);
  timers = createOrderTimers({
    queue,
    getStatus: (id) => machine.getStatus(id),
    getSettings: () => settings,
    now: () => clock,
    handler: (event) => {
      if (handlerFailures > 0) {
        handlerFailures -= 1;
        throw new Error("handler down");
      }
      events.push(event);
    },
  });
}

beforeEach(async () => {
  db = await freshDb();
  clock = new Date(T0);
  events = [];
  handlerFailures = 0;
  customerId = await insertCustomer(db);
  businessId = await insertBusiness(db);
  build();
});
afterEach(async () => { await db.close(); });

async function insertOrder(status: OrderStatus): Promise<string> {
  const res = await db.query<{ id: string }>(
    "INSERT INTO orders (customer_id, business_id, payment_mode, status) VALUES ($1, $2, 'prepaid', $3) RETURNING id",
    [customerId, businessId, status],
  );
  return res.rows[0]!.id;
}

async function move(orderId: string, event: string): Promise<void> {
  keyCounter += 1;
  await machine.applyTransition({ orderId, event, actorType: "system", idempotencyKey: `test-key-${keyCounter}` });
}

const advanceMinutes = (m: number): void => { clock = new Date(clock.getTime() + m * MIN); };
const names = (): string[] => events.map((e) => e.event);

async function pendingJobs(): Promise<number> {
  const res = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM jobs WHERE status = 'pending'");
  return res.rows[0]!.n;
}

describe("one-shot timers", () => {
  const cases: Array<{ name: string; status: OrderStatus; event: string; minutes: () => number }> = [
    { name: "inquiry window", status: "pending_quote", event: "inquiry_window_expired", minutes: () => settings.inquiry_window_minutes },
    { name: "price change expiry", status: "price_change_pending", event: "price_change_timeout", minutes: () => settings.price_change_timeout_minutes },
    { name: "top-up wait", status: "awaiting_topup", event: "topup_wait_expired", minutes: () => settings.topup_wait_minutes },
    { name: "rating reminder", status: "delivered", event: "rating_reminder_due", minutes: () => settings.rating_reminder_after_minutes },
  ];

  for (const c of cases) {
    it(`${c.name}: fires once, exactly when the setting says`, async () => {
      const orderId = await insertOrder(c.status);
      await timers.syncOrder(orderId);
      advanceMinutes(c.minutes() - 1);
      expect(await timers.processDue()).toMatchObject({ fired: 0 });
      advanceMinutes(1);
      expect(await timers.processDue()).toMatchObject({ fired: 1 });
      expect(events).toMatchObject([{ event: c.event, orderId, step: 1, status: c.status }]);
      advanceMinutes(c.minutes() * 10);
      expect(await timers.processDue()).toMatchObject({ fired: 0 });
      await timers.syncOrder(orderId); // re-sync after firing does not schedule it again
      advanceMinutes(c.minutes());
      await timers.processDue();
      expect(events).toHaveLength(1);
    });
  }

  it("uses overridden settings instead of fixed numbers", async () => {
    build({ inquiry_window_minutes: 7, rating_reminder_after_minutes: 3 });
    const a = await insertOrder("pending_quote");
    const b = await insertOrder("delivered");
    await timers.syncOrder(a);
    await timers.syncOrder(b);
    advanceMinutes(3);
    await timers.processDue();
    expect(names()).toEqual(["rating_reminder_due"]);
    advanceMinutes(4);
    await timers.processDue();
    expect(names()).toEqual(["rating_reminder_due", "inquiry_window_expired"]);
  });
});

describe("delivery reminders", () => {
  it("fires up to the max count at the interval, then closes with one final event", async () => {
    build({ delivery_reminder_interval_minutes: 5, delivery_reminder_max_count: 3 });
    const orderId = await insertOrder("shipped");
    await timers.syncOrder(orderId);
    for (let i = 0; i < 10; i += 1) {
      advanceMinutes(settings.delivery_reminder_interval_minutes);
      await timers.processDue();
    }
    expect(names()).toEqual([
      "delivery_reminder_due",
      "delivery_reminder_due",
      "delivery_reminder_due",
      "delivery_reminder_max_count_reached",
    ]);
    expect(events.map((e) => e.step)).toEqual([1, 2, 3, 4]);
    expect(await pendingJobs()).toBe(0);
  });

  it("does not fire a second reminder before the interval has passed again", async () => {
    const orderId = await insertOrder("shipped");
    await timers.syncOrder(orderId);
    advanceMinutes(settings.delivery_reminder_interval_minutes);
    await timers.processDue();
    await timers.processDue();
    expect(events).toHaveLength(1);
    advanceMinutes(settings.delivery_reminder_interval_minutes - 1);
    await timers.processDue();
    expect(events).toHaveLength(1);
  });

  it("stops the chain when the order leaves shipped", async () => {
    const orderId = await insertOrder("shipped");
    await timers.syncOrder(orderId);
    advanceMinutes(settings.delivery_reminder_interval_minutes);
    await timers.processDue();
    await move(orderId, "customer_confirms_delivery");
    await timers.syncOrder(orderId);
    advanceMinutes(settings.delivery_reminder_interval_minutes * 3);
    await timers.processDue();
    expect(names()).toEqual(["delivery_reminder_due"]);
  });
});

describe("cancellation follow-up", () => {
  it("retries up to the max attempts, then escalates once", async () => {
    build({ cancellation_followup_retry_minutes: 4, cancellation_followup_max_attempts: 2 });
    const orderId = await insertOrder("cancellation_pending");
    await timers.syncOrder(orderId);
    for (let i = 0; i < 6; i += 1) {
      advanceMinutes(settings.cancellation_followup_retry_minutes);
      await timers.processDue();
    }
    expect(names()).toEqual([
      "cancellation_followup_due",
      "cancellation_followup_due",
      "cancellation_followup_max_attempts_reached",
    ]);
  });

  it("stops when the business answers and the order leaves cancellation_pending", async () => {
    const orderId = await insertOrder("cancellation_pending");
    await timers.syncOrder(orderId);
    advanceMinutes(settings.cancellation_followup_retry_minutes);
    await timers.processDue();
    await move(orderId, "business_confirms_not_shipped");
    await timers.syncOrder(orderId);
    advanceMinutes(settings.cancellation_followup_retry_minutes * 20);
    await timers.processDue();
    expect(events).toHaveLength(1);
  });
});

describe("cancellation on state change", () => {
  it("cancels the inquiry window when the order leaves pending_quote, and starts the next timer", async () => {
    const orderId = await insertOrder("pending_quote");
    await timers.syncOrder(orderId);
    await move(orderId, "option_ready");
    await timers.syncOrder(orderId);
    advanceMinutes(settings.inquiry_window_minutes * 10);
    expect(await timers.processDue()).toMatchObject({ fired: 0 });
    expect(await pendingJobs()).toBe(0);
  });

  it("cancels the top-up wait when the top-up is credited", async () => {
    const orderId = await insertOrder("awaiting_topup");
    await timers.syncOrder(orderId);
    await move(orderId, "topup_credited");
    await timers.syncOrder(orderId);
    advanceMinutes(settings.topup_wait_minutes * 2);
    await timers.processDue();
    expect(events).toEqual([]);
  });

  it("price change: the timer follows the order into price_change_pending and is cancelled on acceptance", async () => {
    const orderId = await insertOrder("sent_to_business");
    await timers.syncOrder(orderId);
    expect(await pendingJobs()).toBe(0);
    await move(orderId, "business_reports_price_change");
    await timers.syncOrder(orderId);
    expect(await pendingJobs()).toBe(1);
    advanceMinutes(settings.price_change_timeout_minutes - 1);
    await move(orderId, "customer_accepts_new_price");
    await timers.syncOrder(orderId);
    advanceMinutes(5);
    await timers.processDue();
    expect(events).toEqual([]);
  });

  it("a timer that was already claimed does not fire if the order has moved on (race safety net)", async () => {
    const orderId = await insertOrder("awaiting_topup");
    await timers.syncOrder(orderId);
    advanceMinutes(settings.topup_wait_minutes);
    await move(orderId, "topup_credited"); // no syncOrder: the job is still pending and due
    expect(await timers.processDue()).toMatchObject({ fired: 0, skipped: 1 });
    expect(events).toEqual([]);
    expect(await pendingJobs()).toBe(0);
  });

  it("re-entering a state after a cancellation schedules the timer again", async () => {
    const orderId = await insertOrder("awaiting_customer");
    await timers.syncOrder(orderId);
    await move(orderId, "customer_confirms_without_balance"); // awaiting_topup
    await timers.syncOrder(orderId);
    await timers.syncOrder(orderId);
    expect(await pendingJobs()).toBe(1);
  });
});

describe("idempotency", () => {
  it("syncing the same order many times keeps a single pending timer", async () => {
    const orderId = await insertOrder("awaiting_topup");
    await timers.syncOrder(orderId);
    await timers.syncOrder(orderId);
    await timers.syncOrder(orderId);
    expect(await pendingJobs()).toBe(1);
  });

  it("firing twice (two processDue runs, two workers) delivers the event once", async () => {
    const orderId = await insertOrder("pending_quote");
    await timers.syncOrder(orderId);
    advanceMinutes(settings.inquiry_window_minutes);
    const [a, b] = [await timers.processDue(), await timers.processDue()];
    expect(a.fired + b.fired).toBe(1);
    expect(events).toHaveLength(1);
  });

  it("every event carries a stable idempotency key", async () => {
    const orderId = await insertOrder("shipped");
    await timers.syncOrder(orderId);
    advanceMinutes(settings.delivery_reminder_interval_minutes);
    await timers.processDue();
    advanceMinutes(settings.delivery_reminder_interval_minutes);
    await timers.processDue();
    const keys = events.map((e) => e.idempotencyKey);
    expect(new Set(keys).size).toBe(2);
    expect(keys[0]).toContain(orderId);
  });
});

describe("handler failures and retry limits", () => {
  it("retries a failing handler and delivers the event once it recovers", async () => {
    const orderId = await insertOrder("awaiting_topup");
    await timers.syncOrder(orderId);
    advanceMinutes(settings.topup_wait_minutes);
    handlerFailures = 2;
    expect(await timers.processDue()).toMatchObject({ fired: 0, retried: 1 });
    expect(await timers.processDue()).toMatchObject({ fired: 0, retried: 1 });
    expect(await timers.processDue()).toMatchObject({ fired: 1 });
    expect(names()).toEqual(["topup_wait_expired"]);
  });

  it("gives up after the attempt limit and never fires it later", async () => {
    const orderId = await insertOrder("awaiting_topup");
    await timers.syncOrder(orderId);
    advanceMinutes(settings.topup_wait_minutes);
    handlerFailures = 100;
    await timers.processDue();
    await timers.processDue();
    expect(await timers.processDue()).toMatchObject({ failed: 1 });
    handlerFailures = 0;
    advanceMinutes(settings.topup_wait_minutes);
    expect(await timers.processDue()).toMatchObject({ fired: 0, failed: 0, retried: 0 });
    expect(events).toEqual([]);
    const job = await db.query<{ status: string; last_error: string }>("SELECT status, last_error FROM jobs");
    expect(job.rows[0]).toMatchObject({ status: "failed", last_error: "handler down" });
  });

  it("a failed reminder does not duplicate the next step when retried", async () => {
    build({ delivery_reminder_interval_minutes: 5, delivery_reminder_max_count: 2 });
    const orderId = await insertOrder("shipped");
    await timers.syncOrder(orderId);
    advanceMinutes(5);
    handlerFailures = 1;
    await timers.processDue();
    await timers.processDue();
    advanceMinutes(5);
    await timers.processDue();
    advanceMinutes(5);
    await timers.processDue();
    expect(events.map((e) => e.step)).toEqual([1, 2, 3]);
  });
});
