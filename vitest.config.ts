import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./test/setup-network-guard.ts"],
    // In-process PGlite databases are slow to start when many test files run in parallel.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
