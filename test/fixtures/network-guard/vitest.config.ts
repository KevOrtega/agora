import { defineConfig } from "vitest/config";

// Used only by test/network-guard-setup.test.ts to run the fixtures with the real setup file.
export default defineConfig({
  root: import.meta.dirname,
  test: {
    include: ["*.fixture.ts"],
    setupFiles: ["../../setup-network-guard.ts"],
  },
});
