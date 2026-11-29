import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

// Runs the fixtures through a real vitest process with the real setup file, so removing the assertions from
// `test/setup-network-guard.ts` (per test or after the last hook) makes these tests fail.
// One nested run covers all fixtures (one process spawn instead of one per fixture) and reports as JSON,
// so the assertions use structured results instead of the console output.
const root = resolve(import.meta.dirname, "..");
const config = join(root, "test/fixtures/network-guard/vitest.config.ts");

/** Resolves the vitest entry point through Node module resolution, independent of the working directory. */
function vitestEntry(): string {
  const pkgPath = createRequire(import.meta.url).resolve("vitest/package.json");
  const bin = (JSON.parse(readFileSync(pkgPath, "utf8")) as { bin: string | Record<string, string> }).bin;
  return join(dirname(pkgPath), typeof bin === "string" ? bin : bin["vitest"]!);
}

interface FileResult {
  name: string;
  status: string;
  message: string;
}

let byFixture: Map<string, FileResult>;

function runAllFixtures(): Promise<Map<string, FileResult>> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      process.execPath,
      [vitestEntry(), "run", "--config", config, "--reporter=json"],
      { cwd: root, timeout: 55_000, maxBuffer: 10_000_000 },
      (_error, stdout) => {
        // A failing fixture makes the nested run exit non-zero, so the exit code is not checked here:
        // the JSON report carries the per-file status.
        try {
          const report = JSON.parse(stdout.slice(stdout.indexOf("{"))) as {
            testResults: { name: string; status: string; message: string; assertionResults: { failureMessages: string[] }[] }[];
          };
          const map = new Map<string, FileResult>();
          for (const file of report.testResults) {
            const failures = file.assertionResults.flatMap((a) => a.failureMessages);
            map.set(file.name.split("/").pop()!, {
              name: file.name,
              status: file.status,
              message: [file.message, ...failures].join("\n"),
            });
          }
          resolvePromise(map);
        } catch (e) {
          reject(new Error(`nested vitest produced no JSON report: ${String(e)}\n${stdout}`));
        }
      },
    );
  });
}

describe("setup file assertions", () => {
  beforeAll(async () => {
    byFixture = await runAllFixtures();
  }, 60_000);

  const attempt = /Network access was attempted during the test:[^\n]*\bfetch\b/;

  it("passes a fixture that makes no attempt (the harness itself works)", () => {
    expect(byFixture.size).toBe(3);
    expect(byFixture.get("clean.fixture.ts")?.status).toBe("passed");
  });

  it("fails a test whose blocked attempt was swallowed (afterEach assertion)", () => {
    const result = byFixture.get("swallowed.fixture.ts");
    expect(result?.status).toBe("failed");
    expect(result?.message).toMatch(attempt);
  });

  it("fails on an attempt made after the last afterEach (afterAll assertion)", () => {
    const result = byFixture.get("after-last-hook.fixture.ts");
    expect(result?.status).toBe("failed");
    expect(result?.message).toMatch(attempt);
  });
});
