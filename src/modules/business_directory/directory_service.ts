import type { SqlClient } from "../database/index.js";
import {
  BusinessNotFoundError,
  DuplicateBusinessPhoneError,
  InvalidBusinessInputError,
  InvalidStatusTransitionError,
} from "./errors.js";
import {
  validateActor,
  validateCategory,
  validateCreateStatus,
  validateName,
  validatePayOnDelivery,
  validatePhone,
  validateReason,
  validateZone,
  type AcceptsPayOnDelivery,
  type BusinessStatus,
} from "./validation.js";

export type HistoryAction =
  | "create"
  | "approve"
  | "status_change"
  | "blocklist"
  | "unblocklist"
  | "deactivate"
  | "reactivate";

export interface Business {
  id: string;
  name: string;
  category: string | null;
  zone: string | null;
  whatsappPhone: string;
  acceptsPayOnDelivery: AcceptsPayOnDelivery;
  status: BusinessStatus;
  /** Soft deactivation: the row is kept (orders and ledger reference it) but never offered. */
  deactivated: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface StatusHistoryEntry {
  id: string;
  businessId: string;
  action: HistoryAction;
  fromStatus: BusinessStatus | null;
  toStatus: BusinessStatus;
  reason: string | null;
  actor: string;
  createdAt: Date;
}

export interface CreateBusinessInput {
  name: string;
  category: string;
  zone: string;
  /** E.164, e.g. `+5491100000000`. */
  whatsappPhone: string;
  acceptsPayOnDelivery?: AcceptsPayOnDelivery;
  /** Defaults to `new`. `active` is an explicit admin load; `proposed` waits for approval (D14). */
  status?: "proposed" | "new" | "active";
  /** Admin identifier recorded in the history. */
  actor: string;
}

export interface UpdateBusinessInput {
  name?: string;
  category?: string;
  zone?: string;
  whatsappPhone?: string;
  acceptsPayOnDelivery?: AcceptsPayOnDelivery;
}

export interface BusinessDirectory {
  // Admin operations. Every state change records who did it in the history.
  createBusiness(input: CreateBusinessInput): Promise<Business>;
  updateBusiness(id: string, changes: UpdateBusinessInput): Promise<Business>;
  /** proposed|new -> active. The only way to activate a proposed business (D14). */
  approveBusiness(id: string, actor: string): Promise<Business>;
  /** Any non-blocklisted status -> blocklisted. Requires a reason (D35). */
  blocklistBusiness(id: string, actor: string, reason: string): Promise<Business>;
  /** blocklisted -> the status it had before. Requires a reason; never activates a proposed business. */
  clearBlocklist(id: string, actor: string, reason: string): Promise<Business>;
  deactivateBusiness(id: string, actor: string, reason?: string): Promise<Business>;
  reactivateBusiness(id: string, actor: string, reason?: string): Promise<Business>;
  getStatusHistory(id: string): Promise<StatusHistoryEntry[]>;

  // Read API. Lists only return businesses that can receive orders.
  listActiveByCategory(category: string, zone?: string): Promise<Business[]>;
  /** Returns the business in any state (callers check `status` / `deactivated`), or null. */
  getById(id: string): Promise<Business | null>;
  getByWhatsappPhone(phone: string): Promise<Business | null>;
}

interface BusinessRow {
  id: string;
  name: string;
  category: string | null;
  zone: string | null;
  whatsapp_phone: string;
  accepts_pay_on_delivery: AcceptsPayOnDelivery;
  status: BusinessStatus;
  deactivated_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface HistoryRow {
  id: string;
  business_id: string;
  action: HistoryAction;
  from_status: BusinessStatus | null;
  to_status: BusinessStatus;
  reason: string | null;
  actor: string;
  created_at: Date;
}

const COLUMNS =
  "id, name, category, zone, whatsapp_phone, accepts_pay_on_delivery, status, deactivated_at, created_at, updated_at";

function toBusiness(row: BusinessRow): Business {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    zone: row.zone,
    whatsappPhone: row.whatsapp_phone,
    acceptsPayOnDelivery: row.accepts_pay_on_delivery,
    status: row.status,
    deactivated: row.deactivated_at !== null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isDuplicatePhone(error: unknown): boolean {
  const e = error as { code?: string; constraint?: string };
  return e?.code === "23505" && e.constraint === "businesses_whatsapp_phone_key";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validId(id: unknown): string {
  if (typeof id !== "string" || !UUID.test(id)) throw new InvalidBusinessInputError("id must be a UUID");
  return id;
}

export function createBusinessDirectory(db: SqlClient): BusinessDirectory {
  async function addHistory(
    tx: SqlClient,
    businessId: string,
    action: HistoryAction,
    fromStatus: BusinessStatus | null,
    toStatus: BusinessStatus,
    actor: string,
    reason: string | null,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO business_status_history (business_id, action, from_status, to_status, reason, actor)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [businessId, action, fromStatus, toStatus, reason, actor],
    );
  }

  /** Locks and returns the row so concurrent admin actions on one business serialize. */
  async function lockBusiness(tx: SqlClient, id: string): Promise<BusinessRow> {
    const res = await tx.query<BusinessRow>(`SELECT ${COLUMNS} FROM businesses WHERE id = $1 FOR UPDATE`, [id]);
    const row = res.rows[0];
    if (!row) throw new BusinessNotFoundError(id);
    return row;
  }

  async function changeStatus(
    id: string,
    actorInput: string,
    action: HistoryAction,
    reasonInput: string | undefined,
    reasonRequired: boolean,
    decide: (row: BusinessRow, tx: SqlClient) => Promise<BusinessStatus>,
  ): Promise<Business> {
    validId(id);
    const actor = validateActor(actorInput);
    const reason = reasonRequired || reasonInput !== undefined ? validateReason(reasonInput) : null;
    return db.transaction(async (tx) => {
      const row = await lockBusiness(tx, id);
      const next = await decide(row, tx);
      const res = await tx.query<BusinessRow>(
        `UPDATE businesses SET status = $2, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
        [id, next],
      );
      await addHistory(tx, id, action, row.status, next, actor, reason);
      return toBusiness(res.rows[0]!);
    });
  }

  async function setDeactivated(
    id: string,
    actorInput: string,
    reasonInput: string | undefined,
    deactivate: boolean,
  ): Promise<Business> {
    validId(id);
    const actor = validateActor(actorInput);
    const reason = reasonInput !== undefined ? validateReason(reasonInput) : null;
    return db.transaction(async (tx) => {
      const row = await lockBusiness(tx, id);
      if ((row.deactivated_at !== null) === deactivate) {
        throw new InvalidStatusTransitionError(
          deactivate ? "business is already deactivated" : "business is not deactivated",
        );
      }
      const res = await tx.query<BusinessRow>(
        `UPDATE businesses SET deactivated_at = ${deactivate ? "now()" : "NULL"}, updated_at = now()
         WHERE id = $1 RETURNING ${COLUMNS}`,
        [id],
      );
      await addHistory(tx, id, deactivate ? "deactivate" : "reactivate", row.status, row.status, actor, reason);
      return toBusiness(res.rows[0]!);
    });
  }

  return {
    async createBusiness(input) {
      const name = validateName(input.name);
      const category = validateCategory(input.category);
      const zone = validateZone(input.zone);
      const phone = validatePhone(input.whatsappPhone);
      const pod = validatePayOnDelivery(input.acceptsPayOnDelivery ?? "unknown");
      const status = validateCreateStatus(input.status ?? "new");
      const actor = validateActor(input.actor);
      try {
        return await db.transaction(async (tx) => {
          const res = await tx.query<BusinessRow>(
            `INSERT INTO businesses (name, category, zone, whatsapp_phone, accepts_pay_on_delivery, status, source)
             VALUES ($1, $2, $3, $4, $5, $6, 'manual') RETURNING ${COLUMNS}`,
            [name, category, zone, phone, pod, status],
          );
          const row = res.rows[0]!;
          await addHistory(tx, row.id, "create", null, status, actor, null);
          return toBusiness(row);
        });
      } catch (error) {
        if (isDuplicatePhone(error)) throw new DuplicateBusinessPhoneError();
        throw error;
      }
    },

    async updateBusiness(id, changes) {
      validId(id);
      const sets: string[] = [];
      const params: unknown[] = [id];
      const add = (column: string, value: unknown) => {
        params.push(value);
        sets.push(`${column} = $${params.length}`);
      };
      if (changes.name !== undefined) add("name", validateName(changes.name));
      if (changes.category !== undefined) add("category", validateCategory(changes.category));
      if (changes.zone !== undefined) add("zone", validateZone(changes.zone));
      if (changes.whatsappPhone !== undefined) add("whatsapp_phone", validatePhone(changes.whatsappPhone));
      if (changes.acceptsPayOnDelivery !== undefined) {
        add("accepts_pay_on_delivery", validatePayOnDelivery(changes.acceptsPayOnDelivery));
      }
      if (sets.length === 0) throw new InvalidBusinessInputError("no changes given");
      try {
        const res = await db.query<BusinessRow>(
          `UPDATE businesses SET ${sets.join(", ")}, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
          params,
        );
        if (!res.rows[0]) throw new BusinessNotFoundError(id);
        return toBusiness(res.rows[0]);
      } catch (error) {
        if (isDuplicatePhone(error)) throw new DuplicateBusinessPhoneError();
        throw error;
      }
    },

    approveBusiness(id, actor) {
      return changeStatus(id, actor, "approve", undefined, false, async (row) => {
        if (row.status !== "proposed" && row.status !== "new") {
          throw new InvalidStatusTransitionError(`cannot approve a business with status ${row.status}`);
        }
        return "active";
      });
    },

    blocklistBusiness(id, actor, reason) {
      return changeStatus(id, actor, "blocklist", reason, true, async (row) => {
        if (row.status === "blocklisted") throw new InvalidStatusTransitionError("business is already blocklisted");
        return "blocklisted";
      });
    },

    clearBlocklist(id, actor, reason) {
      return changeStatus(id, actor, "unblocklist", reason, true, async (row, tx) => {
        if (row.status !== "blocklisted") throw new InvalidStatusTransitionError("business is not blocklisted");
        const prev = await tx.query<{ from_status: BusinessStatus | null }>(
          `SELECT from_status FROM business_status_history
           WHERE business_id = $1 AND action = 'blocklist' ORDER BY created_at DESC, id DESC LIMIT 1`,
          [row.id],
        );
        // A blocklisted row without history (legacy data) goes back to `new`: never straight to active.
        return prev.rows[0]?.from_status ?? "new";
      });
    },

    deactivateBusiness: (id, actor, reason) => setDeactivated(id, actor, reason, true),
    reactivateBusiness: (id, actor, reason) => setDeactivated(id, actor, reason, false),

    async getStatusHistory(id) {
      validId(id);
      const res = await db.query<HistoryRow>(
        `SELECT id, business_id, action, from_status, to_status, reason, actor, created_at
         FROM business_status_history WHERE business_id = $1 ORDER BY created_at, id`,
        [id],
      );
      return res.rows.map((r) => ({
        id: r.id,
        businessId: r.business_id,
        action: r.action,
        fromStatus: r.from_status,
        toStatus: r.to_status,
        reason: r.reason,
        actor: r.actor,
        createdAt: r.created_at,
      }));
    },

    async listActiveByCategory(category, zone) {
      const params: unknown[] = [validateCategory(category)];
      let zoneClause = "";
      if (zone !== undefined) {
        params.push(validateZone(zone));
        zoneClause = "AND lower(zone) = lower($2)";
      }
      const res = await db.query<BusinessRow>(
        `SELECT ${COLUMNS} FROM businesses
         WHERE status = 'active' AND deactivated_at IS NULL AND category = $1 ${zoneClause}
         ORDER BY name, id`,
        params,
      );
      return res.rows.map(toBusiness);
    },

    async getById(id) {
      validId(id);
      const res = await db.query<BusinessRow>(`SELECT ${COLUMNS} FROM businesses WHERE id = $1`, [id]);
      return res.rows[0] ? toBusiness(res.rows[0]) : null;
    },

    async getByWhatsappPhone(phone) {
      const res = await db.query<BusinessRow>(`SELECT ${COLUMNS} FROM businesses WHERE whatsapp_phone = $1`, [
        validatePhone(phone),
      ]);
      return res.rows[0] ? toBusiness(res.rows[0]) : null;
    },
  };
}
