import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./test/setup-network-guard.ts"],
    // No global timeouts: PGlite suites raise theirs via test/database/slow_timeouts.ts.
  },
});
