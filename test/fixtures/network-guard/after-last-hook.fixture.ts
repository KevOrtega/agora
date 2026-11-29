import { afterAll, it } from "vitest";

it("passes on its own", () => undefined);

afterAll(async () => {
  try {
    await fetch("https://example.invalid/");
  } catch {
    // swallowed on purpose
  }
});
