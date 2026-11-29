import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// Every test file that creates or uses an in-process PGlite database must import `slow_timeouts`
// (its longer timeouts are scoped to the file that imports it). This guard fails when one forgets.
const testRoot = join(import.meta.dirname, "..");
const databaseDir = join(testRoot, "database");
const SELF = "slow_timeouts_guard.test.ts";

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "fixtures" ? [] : testFiles(path);
    return entry.name.endsWith(".test.ts") && entry.name !== SELF ? [path] : [];
  });
}

/** Modules that give a test a PGlite database (directly or through the shared DB test helpers). */
const USES_PGLITE = /from\s+["'](?:@electric-sql\/pglite|(?:\.\.\/)+database\/(?:helpers|fixtures|pglite_client)\.js)["']/;
const IMPORTS_SLOW_TIMEOUTS = /^import\s+["'](?:\.\.\/database\/|\.\/)slow_timeouts\.js["'];?$/m;

/** Inside test/database, `./x.js` is a database helper; rewrite it so one pattern covers every directory. */
function normalize(file: string, text: string): string {
  return file.startsWith(databaseDir) ? text.replace(/from\s+(["'])\.\//g, "from $1../database/") : text;
}

const missingSlowTimeouts = (file: string, text: string): boolean => {
  const normalized = normalize(file, text);
  return USES_PGLITE.test(normalized) && !IMPORTS_SLOW_TIMEOUTS.test(text);
};

describe("database test files use slow_timeouts", () => {
  const files = testFiles(testRoot);

  it("finds the database test files (the scan itself works)", () => {
    const using = files.filter((f) => USES_PGLITE.test(normalize(f, readFileSync(f, "utf8"))));
    expect(using.length).toBeGreaterThan(0);
  });

  it("imports slow_timeouts in every test file that uses PGlite", () => {
    const missing = files.filter((f) => missingSlowTimeouts(f, readFileSync(f, "utf8"))).map((f) => relative(testRoot, f));
    expect(missing).toEqual([]);
  });

  const inDatabase = join(databaseDir, "x.test.ts");
  const elsewhere = join(testRoot, "credit_ledger", "x.test.ts");
  it.each([
    ["helper import without slow_timeouts", inDatabase, `import { freshDb } from "./helpers.js";\n`, true],
    ["pglite import without slow_timeouts", elsewhere, `import { PGlite } from "@electric-sql/pglite";\n`, true],
    ["pglite import with slow_timeouts", inDatabase, `import "./slow_timeouts.js";\nimport { PGlite } from "@electric-sql/pglite";\n`, false],
    ["other-directory import with slow_timeouts", elsewhere, `import "../database/slow_timeouts.js";\nimport { createClient } from "../database/pglite_client.js";\n`, false],
    ["other-directory helper without slow_timeouts", elsewhere, `import { freshDb } from "../database/helpers.js";\n`, true],
    ["a root test helper import (not a database helper)", testRoot + "/x.test.ts", `import { x } from "./helpers.js";\n`, false],
  ])("detects %s", (_name, file, text, missing) => {
    expect(missingSlowTimeouts(file, text)).toBe(missing);
  });
});
