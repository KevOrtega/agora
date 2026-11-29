import { execFile } from "node:child_process";
import { describe, expect, it } from "vitest";

// Runs fixtures through a real vitest process with the real setup file, so removing the assertions from
// `test/setup-network-guard.ts` (per test or after the last hook) makes these tests fail.
const config = "test/fixtures/network-guard/vitest.config.ts";

function runFixture(name: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["node_modules/vitest/vitest.mjs", "run", "--config", config, name],
      { timeout: 55_000 },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({ code, output: `${stdout}\n${stderr}` });
      },
    );
  });
}

describe("setup file assertions", () => {
  it("passes a fixture that makes no attempt (the harness itself works)", async () => {
    const result = await runFixture("clean.fixture.ts");
    expect(result.output).toContain("1 passed");
    expect(result.code).toBe(0);
  });

  it("fails a test whose blocked attempt was swallowed (afterEach assertion)", async () => {
    const result = await runFixture("swallowed.fixture.ts");
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("Network access was attempted during the test: fetch -> example.invalid");
  });

  it("fails on an attempt made after the last afterEach (afterAll assertion)", async () => {
    const result = await runFixture("after-last-hook.fixture.ts");
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("Network access was attempted during the test: fetch -> example.invalid");
  });
});
