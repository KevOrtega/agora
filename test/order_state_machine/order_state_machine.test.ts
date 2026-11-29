import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../database/slow_timeouts.js";
import type { PGlite } from "@electric-sql/pglite";
import type { SqlClient } from "../../src/modules/database/index.js";
import {
  IdempotencyConflictError,
  InvalidOrderInputError,
  InvalidTransitionError,
  ORDER_STATUSES,
  OrderNotFoundError,
  TRANSITIONS,
  createOrderStateMachine,
  eventsFrom,
  nextStatus,
} from "../../src/modules/order_state_machine/index.js";
import type { OrderStatus } from "../../src/modules/order_state_machine/index.js";
import { CHECK, INTEGRITY, NIL_UUID, expectPgError, freshDb } from "../database/helpers.js";
import { insertBusiness, insertCustomer } from "../database/fixtures.js";
import { createClient } from "../database/pglite_client.js";

let db: PGlite;
let client: SqlClient;
let customerId: string;
let businessId: string;
let keyCounter = 0;

beforeEach(async () => {
  db = await freshDb();
  client = createClient(db);
  customerId = await insertCustomer(db);
  businessId = await insertBusiness(db);
});
afterEach(async () => { await db.close(); });

async function insertOrder(status: OrderStatus, paymentMode = "prepaid"): Promise<string> {
  const res = await db.query<{ id: string }>(
    "INSERT INTO orders (customer_id, business_id, payment_mode, status) VALUES ($1, $2, $3, $4) RETURNING id",
    [customerId, businessId, paymentMode, status],
  );
  return res.rows[0]!.id;
}

function key(): string {
  keyCounter += 1;
  return `test-key-${keyCounter}`;
}

async function statusOf(orderId: string): Promise<string> {
  return (await db.query<{ status: string }>("SELECT status FROM orders WHERE id = $1", [orderId])).rows[0]!.status;
}

describe("transition table", () => {
  it("only uses known statuses and has no duplicate (from, event) pair", () => {
    const seen = new Set<string>();
    for (const t of TRANSITIONS) {
      expect(ORDER_STATUSES).toContain(t.from);
      expect(ORDER_STATUSES).toContain(t.to);
      expect(t.from).not.toBe(t.to);
      const k = `${t.from}|${t.event}`;
      expect(seen.has(k)).toBe(false);
      seen.add(k);
    }
  });

  it("cancelled and not_delivered are terminal", () => {
    expect(eventsFrom("cancelled")).toEqual([]);
    expect(eventsFrom("not_delivered")).toEqual([]);
  });

  it("every status except the initial one is reachable", () => {
    const reachable = new Set<string>(["pending_quote"]);
    for (let i = 0; i < ORDER_STATUSES.length; i++) {
      for (const t of TRANSITIONS) if (reachable.has(t.from)) reachable.add(t.to);
    }
    expect([...reachable].sort()).toEqual([...ORDER_STATUSES].sort());
  });
});

describe("every declared transition", () => {
  it.each(TRANSITIONS.map((t) => [`${t.from} --${t.event}--> ${t.to}`, t] as const))("%s", async (_name, t) => {
    const sm = createOrderStateMachine(client);
    const orderId = await insertOrder(t.from);
    const k = key();
    const result = await sm.applyTransition({
      orderId, event: t.event, actorType: "system", actorId: "test-job", idempotencyKey: k,
    });
    expect(result).toMatchObject({ orderId, from: t.from, to: t.to, event: t.event, idempotencyKey: k, replayed: false });
    expect(result.occurredAt).toBeInstanceOf(Date);
    expect(await statusOf(orderId)).toBe(t.to);
    const history = await sm.getHistory(orderId);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      orderId, from: t.from, to: t.to, event: t.event, actorType: "system", actorId: "test-job", idempotencyKey: k,
    });
  });
});

describe("full flows", () => {
  async function run(orderId: string, events: string[]) {
    const sm = createOrderStateMachine(client);
    for (const event of events) {
      await sm.applyTransition({ orderId, event, actorType: "agent", idempotencyKey: key() });
    }
    return sm;
  }

  it("happy path: quote to delivered, history is ordered", async () => {
    const orderId = await insertOrder("pending_quote");
    const sm = await run(orderId, [
      "option_ready", "customer_confirms", "business_confirms", "business_ships", "customer_confirms_delivery",
    ]);
    expect(await sm.getStatus(orderId)).toBe("delivered");
    const history = await sm.getHistory(orderId);
    expect(history.map((h) => h.to)).toEqual([
      "awaiting_customer", "sent_to_business", "confirmed", "shipped", "delivered",
    ]);
    for (let i = 1; i < history.length; i++) expect(history[i]!.from).toBe(history[i - 1]!.to);
  });

  it("T31: a price change stays in price_change_pending until the top-up is credited", async () => {
    const orderId = await insertOrder("sent_to_business");
    const sm = await run(orderId, ["business_reports_price_change", "topup_credited"]);
    expect(await sm.getStatus(orderId)).toBe("confirmed");
    expect((await sm.getHistory(orderId)).map((h) => h.to)).toEqual(["price_change_pending", "confirmed"]);
  });

  it("customer cancellation is confirmed with the business before the order is cancelled", async () => {
    const orderId = await insertOrder("confirmed");
    const sm = await run(orderId, ["customer_cancels", "business_confirms_not_shipped"]);
    expect(await sm.getStatus(orderId)).toBe("cancelled");
  });

  it("T11: a customer waiting for a top-up can cancel", async () => {
    const orderId = await insertOrder("awaiting_topup");
    const sm = await run(orderId, ["customer_cancels"]);
    expect(await sm.getStatus(orderId)).toBe("cancelled");
  });

  it("T13: the business cannot sell after confirming", async () => {
    const orderId = await insertOrder("confirmed");
    const sm = await run(orderId, ["business_cannot_sell"]);
    expect(await sm.getStatus(orderId)).toBe("cancelled");
  });

  it("dispute is resolved to not_delivered", async () => {
    const orderId = await insertOrder("shipped");
    const sm = await run(orderId, ["dispute_opened", "admin_resolves_with_refund"]);
    expect(await sm.getStatus(orderId)).toBe("not_delivered");
  });

  it("works for pay_on_delivery orders too", async () => {
    const orderId = await insertOrder("sent_to_business", "pay_on_delivery");
    const sm = await run(orderId, ["business_confirms"]);
    expect(await sm.getStatus(orderId)).toBe("confirmed");
  });
});

describe("invalid transitions", () => {
  const INVALID: Array<[OrderStatus, string]> = [
    ["pending_quote", "business_confirms"],
    ["awaiting_customer", "business_ships"],
    ["sent_to_business", "business_ships"],
    ["confirmed", "customer_confirms_delivery"],
    ["confirmed", "business_confirms_not_shipped"], // a customer cancellation must go through cancellation_pending
    ["shipped", "customer_cancels"], // CU-03 1a: shipped orders cannot be cancelled
    ["confirmed", "dispute_opened"], // T27 allows disputes only from shipped and delivered
    ["price_change_pending", "business_cannot_sell"],
    ["awaiting_topup", "business_cannot_sell"],
    ["delivered", "business_ships"],
    ["cancelled", "business_confirms"],
    ["not_delivered", "dispute_opened"],
    ["under_review", "business_ships"],
    ["pending_quote", "unknown_event"],
  ];

  it.each(INVALID)("%s rejects %s with a typed error and writes nothing", async (from, event) => {
    expect(nextStatus(from, event)).toBeUndefined();
    const sm = createOrderStateMachine(client);
    const orderId = await insertOrder(from);
    const err = await sm.applyTransition({ orderId, event, actorType: "system", idempotencyKey: key() }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidTransitionError);
    expect(err).toMatchObject({ code: "invalid_transition", from, event, orderId });
    expect(await statusOf(orderId)).toBe(from);
    expect(await sm.getHistory(orderId)).toEqual([]);
  });

  it("rejects an unknown order, an unknown actor and empty inputs", async () => {
    const sm = createOrderStateMachine(client);
    const orderId = await insertOrder("pending_quote");
    await expect(
      sm.applyTransition({ orderId: NIL_UUID, event: "option_ready", actorType: "system", idempotencyKey: key() }),
    ).rejects.toBeInstanceOf(OrderNotFoundError);
    await expect(
      sm.applyTransition({ orderId, event: "option_ready", actorType: "robot" as never, idempotencyKey: key() }),
    ).rejects.toBeInstanceOf(InvalidOrderInputError);
    await expect(
      sm.applyTransition({ orderId, event: "option_ready", actorType: "system", idempotencyKey: "" }),
    ).rejects.toBeInstanceOf(InvalidOrderInputError);
    await expect(
      sm.applyTransition({ orderId, event: "", actorType: "system", idempotencyKey: key() }),
    ).rejects.toBeInstanceOf(InvalidOrderInputError);
    expect(await statusOf(orderId)).toBe("pending_quote");
  });
});

describe("idempotency", () => {
  it("replaying the same key and event is a no-op returning the same result", async () => {
    const sm = createOrderStateMachine(client);
    const orderId = await insertOrder("pending_quote");
    const k = key();
    const first = await sm.applyTransition({ orderId, event: "option_ready", actorType: "agent", idempotencyKey: k });
    const again = await sm.applyTransition({ orderId, event: "option_ready", actorType: "agent", idempotencyKey: k });
    expect(first.replayed).toBe(false);
    expect(again).toEqual({ ...first, replayed: true });
    expect(await sm.getHistory(orderId)).toHaveLength(1);
  });

  it("a replay still succeeds after the order has moved on", async () => {
    const sm = createOrderStateMachine(client);
    const orderId = await insertOrder("pending_quote");
    const k = key();
    await sm.applyTransition({ orderId, event: "option_ready", actorType: "agent", idempotencyKey: k });
    await sm.applyTransition({ orderId, event: "customer_confirms", actorType: "customer", idempotencyKey: key() });
    const again = await sm.applyTransition({ orderId, event: "option_ready", actorType: "agent", idempotencyKey: k });
    expect(again).toMatchObject({ replayed: true, from: "pending_quote", to: "awaiting_customer" });
    expect(await statusOf(orderId)).toBe("sent_to_business");
    expect(await sm.getHistory(orderId)).toHaveLength(2);
  });

  it("a different event with a used key is rejected and writes nothing", async () => {
    const sm = createOrderStateMachine(client);
    const orderId = await insertOrder("pending_quote");
    const k = key();
    await sm.applyTransition({ orderId, event: "option_ready", actorType: "agent", idempotencyKey: k });
    await expect(
      sm.applyTransition({ orderId, event: "customer_confirms", actorType: "customer", idempotencyKey: k }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(await statusOf(orderId)).toBe("awaiting_customer");
    expect(await sm.getHistory(orderId)).toHaveLength(1);
  });

  it("a used key is rejected for another order even with the same event", async () => {
    const sm = createOrderStateMachine(client);
    const a = await insertOrder("pending_quote");
    const b = await insertOrder("pending_quote");
    const k = key();
    await sm.applyTransition({ orderId: a, event: "option_ready", actorType: "agent", idempotencyKey: k });
    await expect(
      sm.applyTransition({ orderId: b, event: "option_ready", actorType: "agent", idempotencyKey: k }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(await statusOf(b)).toBe("pending_quote");
  });

  it("the unique index maps to a conflict error when it is the one that fires", async () => {
    // Simulates the race of the same key on two different orders: the lookup sees nothing, the
    // insert hits the unique index.
    const a = await insertOrder("pending_quote");
    const b = await insertOrder("pending_quote");
    const k = key();
    await createOrderStateMachine(client).applyTransition({ orderId: a, event: "option_ready", actorType: "agent", idempotencyKey: k });
    const blind: SqlClient = {
      ...client,
      transaction: (fn) =>
        client.transaction((tx) =>
          fn({
            ...tx,
            query: (sql, params) =>
              sql.includes("FROM order_status_history WHERE idempotency_key")
                ? Promise.resolve({ rows: [] as never[] })
                : tx.query(sql, params),
          }),
        ),
    };
    await expect(
      createOrderStateMachine(blind).applyTransition({ orderId: b, event: "option_ready", actorType: "agent", idempotencyKey: k }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(await statusOf(b)).toBe("pending_quote");
  });
});

describe("atomicity and concurrency", () => {
  it("rolls back the status change when the history insert fails", async () => {
    const orderId = await insertOrder("pending_quote");
    const failing: SqlClient = {
      ...client,
      transaction: (fn) =>
        client.transaction((tx) =>
          fn({
            ...tx,
            query: (sql, params) =>
              sql.includes("INSERT INTO order_status_history")
                ? Promise.reject(new Error("simulated failure"))
                : tx.query(sql, params),
          }),
        ),
    };
    await expect(
      createOrderStateMachine(failing).applyTransition({ orderId, event: "option_ready", actorType: "agent", idempotencyKey: key() }),
    ).rejects.toThrow("simulated failure");
    expect(await statusOf(orderId)).toBe("pending_quote");
    expect(await createOrderStateMachine(client).getHistory(orderId)).toEqual([]);
  });

  // Residual: PGlite is a single-connection engine, so two real sessions racing on one order
  // cannot be reproduced. The tests below assert the contract instead: the order row is locked
  // with FOR UPDATE before anything is read or written, inside one transaction, and concurrent
  // calls resolve to exactly one winner. PostgreSQL's row lock then serializes real sessions.
  it("locks the order row (FOR UPDATE) before the key lookup, update and history insert", async () => {
    const orderId = await insertOrder("pending_quote");
    const statements: string[] = [];
    let transactions = 0;
    const recording: SqlClient = {
      ...client,
      transaction: (fn) => {
        transactions += 1;
        return client.transaction((tx) =>
          fn({
            ...tx,
            query: (sql, params) => {
              statements.push(sql.replace(/\s+/g, " ").trim());
              return tx.query(sql, params);
            },
          }),
        );
      },
    };
    await createOrderStateMachine(recording).applyTransition({ orderId, event: "option_ready", actorType: "agent", idempotencyKey: key() });
    expect(transactions).toBe(1);
    expect(statements).toHaveLength(4);
    expect(statements[0]).toMatch(/^SELECT status FROM orders WHERE id = \$1 FOR UPDATE$/);
    expect(statements[1]).toMatch(/FROM order_status_history WHERE idempotency_key/);
    expect(statements[2]).toMatch(/^UPDATE orders SET status/);
    expect(statements[3]).toMatch(/^INSERT INTO order_status_history/);
  });

  it("of two concurrent different events, exactly one wins", async () => {
    const sm = createOrderStateMachine(client);
    const orderId = await insertOrder("awaiting_customer");
    const results = await Promise.allSettled([
      sm.applyTransition({ orderId, event: "customer_confirms", actorType: "customer", idempotencyKey: key() }),
      sm.applyTransition({ orderId, event: "customer_declines", actorType: "customer", idempotencyKey: key() }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(InvalidTransitionError);
    expect(await sm.getHistory(orderId)).toHaveLength(1);
  });

  it("of two concurrent calls with the same key and event, one applies and one replays", async () => {
    const sm = createOrderStateMachine(client);
    const orderId = await insertOrder("sent_to_business");
    const k = key();
    const results = await Promise.all([
      sm.applyTransition({ orderId, event: "business_confirms", actorType: "business", idempotencyKey: k }),
      sm.applyTransition({ orderId, event: "business_confirms", actorType: "business", idempotencyKey: k }),
    ]);
    expect(results.map((r) => r.replayed).sort()).toEqual([false, true]);
    expect(await sm.getHistory(orderId)).toHaveLength(1);
  });
});

describe("migration 0010 constraints", () => {
  it("history rows are immutable and cannot be deleted or truncated", async () => {
    const sm = createOrderStateMachine(client);
    const orderId = await insertOrder("pending_quote");
    await sm.applyTransition({ orderId, event: "option_ready", actorType: "agent", idempotencyKey: key() });
    await expectPgError(db.query("UPDATE order_status_history SET event = 'x'"), { code: INTEGRITY });
    await expectPgError(db.query("DELETE FROM order_status_history"), { code: INTEGRITY });
    await expectPgError(db.query("TRUNCATE order_status_history"), { code: INTEGRITY });
  });

  it("rejects unknown statuses, no-op rows and unknown actors", async () => {
    const orderId = await insertOrder("pending_quote");
    const insert = (from: string, to: string, actor: string) =>
      db.query(
        "INSERT INTO order_status_history (order_id, from_status, to_status, event, actor_type, idempotency_key) VALUES ($1, $2, $3, 'e', $4, $5)",
        [orderId, from, to, actor, key()],
      );
    await expectPgError(insert("pending_quote", "bogus", "system"), { code: CHECK, constraint: "order_status_history_to_status_check" });
    await expectPgError(insert("bogus", "confirmed", "system"), { code: CHECK, constraint: "order_status_history_from_status_check" });
    await expectPgError(insert("confirmed", "confirmed", "system"), { code: CHECK, constraint: "order_status_history_changed_check" });
    await expectPgError(insert("pending_quote", "confirmed", "robot"), { code: CHECK, constraint: "order_status_history_actor_type_check" });
  });

  it("agora_app can read and insert history but not update, delete or truncate", async () => {
    const orderId = await insertOrder("pending_quote");
    await db.exec("SET ROLE agora_app");
    try {
      const sm = createOrderStateMachine(client);
      await sm.applyTransition({ orderId, event: "option_ready", actorType: "agent", idempotencyKey: key() });
      expect(await sm.getHistory(orderId)).toHaveLength(1);
      await expect(db.query("UPDATE order_status_history SET event = 'x'")).rejects.toThrow(/permission denied/);
      await expect(db.query("DELETE FROM order_status_history")).rejects.toThrow(/permission denied/);
      await expect(db.query("TRUNCATE order_status_history")).rejects.toThrow(/permission denied/);
    } finally {
      await db.exec("RESET ROLE");
    }
  });
});
