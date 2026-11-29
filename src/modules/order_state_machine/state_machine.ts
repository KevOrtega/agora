import type { SqlClient } from "../database/index.js";
import {
  IdempotencyConflictError,
  InvalidOrderInputError,
  InvalidTransitionError,
  OrderNotFoundError,
} from "./errors.js";
import { ACTOR_TYPES, isOrderStatus, nextStatus } from "./transitions.js";
import type { ActorType, OrderStatus } from "./transitions.js";

export interface ApplyTransitionInput {
  orderId: string;
  event: string;
  actorType: ActorType;
  /** Optional identifier of the actor (customer id, admin user, job name...). */
  actorId?: string;
  /** Unique per event occurrence; replaying the same key and event is a no-op. */
  idempotencyKey: string;
}

export interface TransitionResult {
  orderId: string;
  from: OrderStatus;
  to: OrderStatus;
  event: string;
  idempotencyKey: string;
  /** True when the key was already applied and nothing new was written. */
  replayed: boolean;
  occurredAt: Date;
}

export interface HistoryEntry {
  id: string;
  orderId: string;
  from: OrderStatus;
  to: OrderStatus;
  event: string;
  actorType: ActorType;
  actorId: string | null;
  idempotencyKey: string;
  occurredAt: Date;
}

export interface OrderStateMachine {
  /** Validates and applies one transition atomically (order row lock + history row). */
  applyTransition(input: ApplyTransitionInput): Promise<TransitionResult>;
  getStatus(orderId: string): Promise<OrderStatus>;
  getHistory(orderId: string): Promise<HistoryEntry[]>;
}

interface HistoryRow {
  id: string;
  order_id: string;
  from_status: OrderStatus;
  to_status: OrderStatus;
  event: string;
  actor_type: ActorType;
  actor_id: string | null;
  idempotency_key: string;
  created_at: Date | string;
}

const HISTORY_COLUMNS =
  "id::text AS id, order_id, from_status, to_status, event, actor_type, actor_id, idempotency_key, created_at";
const KEY_CONSTRAINT = "order_status_history_idempotency_key_key";
const UNIQUE_VIOLATION = "23505";

function toResult(row: HistoryRow, replayed: boolean): TransitionResult {
  return {
    orderId: row.order_id,
    from: row.from_status,
    to: row.to_status,
    event: row.event,
    idempotencyKey: row.idempotency_key,
    replayed,
    occurredAt: new Date(row.created_at),
  };
}

function validate(input: ApplyTransitionInput): void {
  if (typeof input.orderId !== "string" || input.orderId === "") throw new InvalidOrderInputError("orderId is required");
  if (typeof input.event !== "string" || input.event === "") throw new InvalidOrderInputError("event is required");
  if (typeof input.idempotencyKey !== "string" || input.idempotencyKey === "") {
    throw new InvalidOrderInputError("idempotencyKey is required");
  }
  if (!(ACTOR_TYPES as readonly string[]).includes(input.actorType)) {
    throw new InvalidOrderInputError(`unknown actorType "${String(input.actorType)}"`);
  }
}

export function createOrderStateMachine(db: SqlClient): OrderStateMachine {
  return {
    async applyTransition(input) {
      validate(input);
      try {
        return await db.transaction(async (tx) => {
          // Lock the order first: concurrent transitions of one order (including replays of the
          // same key) queue here and then see the status and history left by the winner.
          const order = await tx.query<{ status: string }>(
            "SELECT status FROM orders WHERE id = $1 FOR UPDATE",
            [input.orderId],
          );
          const current = order.rows[0]?.status;
          if (current === undefined) throw new OrderNotFoundError(input.orderId);
          if (!isOrderStatus(current)) throw new InvalidOrderInputError(`order has unknown status "${current}"`);

          const used = await tx.query<HistoryRow>(
            `SELECT ${HISTORY_COLUMNS} FROM order_status_history WHERE idempotency_key = $1`,
            [input.idempotencyKey],
          );
          const prior = used.rows[0];
          if (prior) {
            if (prior.order_id !== input.orderId || prior.event !== input.event) {
              throw new IdempotencyConflictError(input.idempotencyKey);
            }
            return toResult(prior, true);
          }

          const to = nextStatus(current, input.event);
          if (to === undefined) throw new InvalidTransitionError(input.orderId, current, input.event);

          await tx.query("UPDATE orders SET status = $2 WHERE id = $1", [input.orderId, to]);
          const inserted = await tx.query<HistoryRow>(
            `INSERT INTO order_status_history
               (order_id, from_status, to_status, event, actor_type, actor_id, idempotency_key)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING ${HISTORY_COLUMNS}`,
            [input.orderId, current, to, input.event, input.actorType, input.actorId ?? null, input.idempotencyKey],
          );
          return toResult(inserted.rows[0]!, false);
        });
      } catch (e) {
        // The same key used for a different order races on the unique index, not on the order lock.
        const err = e as { code?: string; constraint?: string };
        if (err.code === UNIQUE_VIOLATION && err.constraint === KEY_CONSTRAINT) {
          throw new IdempotencyConflictError(input.idempotencyKey);
        }
        throw e;
      }
    },

    async getStatus(orderId) {
      const res = await db.query<{ status: string }>("SELECT status FROM orders WHERE id = $1", [orderId]);
      const status = res.rows[0]?.status;
      if (status === undefined) throw new OrderNotFoundError(orderId);
      if (!isOrderStatus(status)) throw new InvalidOrderInputError(`order has unknown status "${status}"`);
      return status;
    },

    async getHistory(orderId) {
      const res = await db.query<HistoryRow>(
        `SELECT ${HISTORY_COLUMNS} FROM order_status_history WHERE order_id = $1 ORDER BY id`,
        [orderId],
      );
      return res.rows.map((r) => ({
        id: r.id,
        orderId: r.order_id,
        from: r.from_status,
        to: r.to_status,
        event: r.event,
        actorType: r.actor_type,
        actorId: r.actor_id,
        idempotencyKey: r.idempotency_key,
        occurredAt: new Date(r.created_at),
      }));
    },
  };
}
