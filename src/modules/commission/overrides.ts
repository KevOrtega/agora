import type { SqlClient } from "../database/index.js";
import { InvalidCommissionInputError } from "./calculation.js";
import type { CommissionOverride } from "./calculation.js";

interface Row {
  rate: string | null;
  min_amount: string | null;
}

/** Returns the override of a business, or null when it has none. */
export async function getBusinessOverride(db: SqlClient, businessId: string): Promise<CommissionOverride | null> {
  const res = await db.query<Row>(
    "SELECT commission_rate::text AS rate, commission_min_amount_minor::text AS min_amount FROM business_commission_overrides WHERE business_id = $1::uuid",
    [businessId],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    rate: row.rate === null ? null : Number(row.rate),
    minAmountMinor: row.min_amount === null ? null : Number(row.min_amount),
  };
}

/** Creates or replaces the override of a business. At least one field must be set. */
export async function setBusinessOverride(db: SqlClient, businessId: string, override: CommissionOverride): Promise<void> {
  const rate = override.rate ?? null;
  const min = override.minAmountMinor ?? null;
  if (rate === null && min === null) throw new InvalidCommissionInputError("an override needs a rate or a minimum");
  if (rate !== null && (!Number.isFinite(rate) || rate < 0 || rate > 1)) {
    throw new InvalidCommissionInputError("rate must be a finite number between 0 and 1");
  }
  if (min !== null && (!Number.isSafeInteger(min) || min < 0)) {
    throw new InvalidCommissionInputError("minimum amount must be a non-negative safe integer in minor units");
  }
  await db.query(
    `INSERT INTO business_commission_overrides (business_id, commission_rate, commission_min_amount_minor)
     VALUES ($1::uuid, $2::numeric, $3::bigint)
     ON CONFLICT (business_id) DO UPDATE SET
       commission_rate = EXCLUDED.commission_rate,
       commission_min_amount_minor = EXCLUDED.commission_min_amount_minor,
       updated_at = now()`,
    [businessId, rate === null ? null : String(rate), min === null ? null : String(min)],
  );
}

export async function clearBusinessOverride(db: SqlClient, businessId: string): Promise<void> {
  await db.query("DELETE FROM business_commission_overrides WHERE business_id = $1::uuid", [businessId]);
}
