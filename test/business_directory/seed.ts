// Test-only seed helper. Fictitious shop names and numbers only (D43: a fake ice-cream shop).
import type { BusinessDirectory, Business, CreateBusinessInput } from "../../src/modules/business_directory/index.js";

export const TEST_ACTOR = "test-admin";
export const TEST_ZONE = "test-zone";

let counter = 0;

/** Creates an ice-cream shop with a unique fictitious number, active by default. */
export async function seedIceCreamShop(
  directory: BusinessDirectory,
  overrides: Partial<CreateBusinessInput> = {},
): Promise<Business> {
  counter += 1;
  return directory.createBusiness({
    name: `Test Ice Cream Shop ${counter}`,
    category: "ice_cream",
    zone: TEST_ZONE,
    whatsappPhone: `+549110000${String(counter).padStart(4, "0")}`,
    status: "active",
    actor: TEST_ACTOR,
    ...overrides,
  });
}
