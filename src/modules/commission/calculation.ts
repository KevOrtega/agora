// Pure commission calculation. No I/O, no floating-point arithmetic on money.
//
// Rule (D54, RF-14): commission = max(minimum, round(productSubtotal * rate)).
// - The base is the product subtotal only; the delivery fee is never part of it.
// - Rounding: half up (ties go to the higher integer) applied once, on the exact product.
// - The rate (a JS number) is converted to an exact decimal fraction from its shortest decimal
//   representation (0.1 means exactly 1/10), then BigInt arithmetic is used, so there is no drift.
// - A zero subtotal yields zero: there is nothing to charge, so the minimum does not apply.
import { requireCommissionSettings } from "../settings/index.js";
import type { Settings } from "../settings/index.js";

export class InvalidCommissionInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidCommissionInputError";
  }
}

/** Optional per-business override; an absent field falls back to the global setting. */
export interface CommissionOverride {
  rate?: number | null;
  minAmountMinor?: number | null;
}

export interface CommissionRates {
  rate: number;
  minAmountMinor: number;
}

/** Throws MissingSettingsError when the admin has not loaded the commission settings. */
export function resolveCommissionRates(settings: Settings, override?: CommissionOverride | null): CommissionRates {
  const global = requireCommissionSettings(settings);
  const rate = override?.rate ?? global.commission_rate;
  const minAmountMinor = override?.minAmountMinor ?? global.commission_min_amount;
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 1) {
    throw new InvalidCommissionInputError("rate must be a finite number between 0 and 1");
  }
  if (!Number.isSafeInteger(minAmountMinor) || minAmountMinor < 0) {
    throw new InvalidCommissionInputError("minimum amount must be a non-negative safe integer in minor units");
  }
  return { rate, minAmountMinor };
}

/** Exact decimal fraction of a finite non-negative number, from its shortest representation. */
function toFraction(value: number): { num: bigint; den: bigint } {
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(String(value));
  if (!match) throw new InvalidCommissionInputError("rate is not a plain decimal number");
  const frac = match[2] ?? "";
  let exp = Number(match[3] ?? 0) - frac.length;
  let num = BigInt(match[1]! + frac);
  let den = 1n;
  if (exp >= 0) num *= 10n ** BigInt(exp);
  else {
    exp = -exp;
    den = 10n ** BigInt(exp);
  }
  return { num, den };
}

/** Commission in minor units for a product subtotal (delivery excluded). */
export function calculateCommission(productSubtotalMinor: number, rates: CommissionRates): number {
  if (!Number.isSafeInteger(productSubtotalMinor) || productSubtotalMinor < 0) {
    throw new InvalidCommissionInputError("productSubtotalMinor must be a non-negative safe integer in minor units");
  }
  if (productSubtotalMinor === 0) return 0;
  const { num, den } = toFraction(rates.rate);
  // Half up: floor((2 * subtotal * num + den) / (2 * den)).
  const rounded = (2n * BigInt(productSubtotalMinor) * num + den) / (2n * den);
  const result = rounded > BigInt(rates.minAmountMinor) ? rounded : BigInt(rates.minAmountMinor);
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw new InvalidCommissionInputError("commission is too large");
  return Number(result);
}

/** Convenience: settings (+ optional override) and subtotal to commission. */
export function computeOrderCommission(
  settings: Settings,
  productSubtotalMinor: number,
  override?: CommissionOverride | null,
): number {
  return calculateCommission(productSubtotalMinor, resolveCommissionRates(settings, override));
}
