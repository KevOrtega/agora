import { InvalidBusinessInputError } from "./errors.js";

export const BUSINESS_STATUSES = ["proposed", "new", "active", "blocklisted"] as const;
export type BusinessStatus = (typeof BUSINESS_STATUSES)[number];

export const PAY_ON_DELIVERY_VALUES = ["unknown", "yes", "no"] as const;
export type AcceptsPayOnDelivery = (typeof PAY_ON_DELIVERY_VALUES)[number];

/** Statuses an admin may pick when loading a business by hand (blocklisting has its own action). */
export const CREATE_STATUSES = ["proposed", "new", "active"] as const;

const E164 = /^\+[1-9]\d{7,14}$/;
const CATEGORY = /^[a-z][a-z0-9_]{0,49}$/;
const MAX_TEXT = 200;

function text(value: unknown, field: string, max = MAX_TEXT): string {
  if (typeof value !== "string") throw new InvalidBusinessInputError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed === "") throw new InvalidBusinessInputError(`${field} must not be empty`);
  if (trimmed.length > max) throw new InvalidBusinessInputError(`${field} must be at most ${max} characters`);
  return trimmed;
}

export function validateName(value: unknown): string {
  return text(value, "name");
}

export function validateZone(value: unknown): string {
  return text(value, "zone");
}

export function validateReason(value: unknown): string {
  return text(value, "reason", 1000);
}

export function validateActor(value: unknown): string {
  return text(value, "actor", 100);
}

/** Categories are stored as lowercase snake_case slugs (e.g. `ice_cream`). */
export function validateCategory(value: unknown): string {
  const category = text(value, "category", 50).toLowerCase();
  if (!CATEGORY.test(category)) {
    throw new InvalidBusinessInputError("category must be a lowercase slug (letters, digits, underscores)");
  }
  return category;
}

export function validatePhone(value: unknown): string {
  const phone = text(value, "whatsappPhone", 20);
  if (!E164.test(phone)) throw new InvalidBusinessInputError("whatsappPhone must be in E.164 format (+<country><number>)");
  return phone;
}

export function validatePayOnDelivery(value: unknown): AcceptsPayOnDelivery {
  if (!(PAY_ON_DELIVERY_VALUES as readonly unknown[]).includes(value)) {
    throw new InvalidBusinessInputError(`acceptsPayOnDelivery must be one of ${PAY_ON_DELIVERY_VALUES.join(", ")}`);
  }
  return value as AcceptsPayOnDelivery;
}

export function validateCreateStatus(value: unknown): (typeof CREATE_STATUSES)[number] {
  if (!(CREATE_STATUSES as readonly unknown[]).includes(value)) {
    throw new InvalidBusinessInputError(`status must be one of ${CREATE_STATUSES.join(", ")} when creating`);
  }
  return value as (typeof CREATE_STATUSES)[number];
}
