import { it } from "vitest";

it("swallows a blocked fetch", async () => {
  try {
    await fetch("https://example.invalid/");
  } catch {
    // swallowed on purpose: only the recorded attempt can fail the test
  }
});
