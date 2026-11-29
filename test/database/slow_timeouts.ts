import { vi } from "vitest";

// In-process PGlite databases are slow to start when many test files run in parallel, so the
// suites that use them get a long timeout. Import this module for its side effect from every
// test file that creates a PGlite instance; all other tests keep the default Vitest timeouts.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
