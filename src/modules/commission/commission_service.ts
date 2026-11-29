import type { SqlClient } from "../database/index.js";
import type { CreditLedger, LedgerResult } from "../credit_ledger/index.js";
import type { Settings } from "../settings/index.js";
import { InvalidCommissionInputError, computeOrderCommission } from "./calculation.js";
import { getBusinessOverride } from "./overrides.js";

export interface PostCommissionInput {
  orderId: string;
  customerId: string;
  businessId: string;
  /** Product subtotal in minor units, excluding the delivery fee. */
  productSubtotalMinor: number;
  /** Current settings; must have the admin-loaded commission values (else MissingSettingsError). */
  settings: Settings;
}

export interface PostCommissionResult {
  commissionMinor: number;
  /** Null when the commission is zero: the ledger accepts no zero-amount entries. */
  ledger: LedgerResult | null;
}

export interface CommissionService {
  /**
   * Computes the commission and posts it to platform_commission through the ledger.
   * Idempotent by order: the key is `commission:<orderId>`, so a replay returns the original
   * ledger result (`replayed: true`). A replay with a different amount (changed settings or
   * override) is rejected by the ledger with IdempotencyConflictError.
   */
  postOrderCommission(input: PostCommissionInput): Promise<PostCommissionResult>;
}

export function commissionIdempotencyKey(orderId: string): string {
  return `commission:${orderId}`;
}

export function createCommissionService(db: SqlClient, ledger: CreditLedger): CommissionService {
  return {
    async postOrderCommission(input) {
      if (typeof input.orderId !== "string" || input.orderId.length === 0) {
        throw new InvalidCommissionInputError("orderId must be a non-empty string");
      }
      if (typeof input.businessId !== "string" || input.businessId.length === 0) {
        throw new InvalidCommissionInputError("businessId must be a non-empty string");
      }
      const override = await getBusinessOverride(db, input.businessId);
      const commissionMinor = computeOrderCommission(input.settings, input.productSubtotalMinor, override);
      if (commissionMinor === 0) return { commissionMinor, ledger: null };
      const result = await ledger.recordCommission({
        idempotencyKey: commissionIdempotencyKey(input.orderId),
        customerId: input.customerId,
        orderId: input.orderId,
        amountMinor: commissionMinor,
      });
      return { commissionMinor, ledger: result };
    },
  };
}
