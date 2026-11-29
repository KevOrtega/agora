// covers AG-SEC-01
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoPath = (path: string): string => fileURLToPath(new URL(`../${path}`, import.meta.url));
const read = (path: string): string => readFileSync(repoPath(path), "utf8");

const workflow = read(".github/workflows/secret-scan.yml");
const config = read(".gitleaks.toml");
const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };

/** Every gitleaks invocation in the workflow, with line continuations joined. */
const invocations = (text: string): string[] =>
  text.replace(/\\\n\s*/g, " ").match(/gitleaks (?:git|dir) [^\n]*/g) ?? [];

const EXPECTED_CONFIG_LINES = ["[extend]", "useDefault = true"];

/**
 * Strict checker for a gitleaks TOML config: the non-comment, non-blank lines must be exactly
 * `[extend]` and `useDefault = true`, in order. Any other form (allowlists, dotted keys, inline
 * tables, disabledRules, rule overrides) is reported, so none can hide a real token.
 */
export function findConfigViolations(toml: string): string[] {
  const lines = toml
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
  const violations: string[] = [];
  lines.forEach((line, i) => {
    if (line !== EXPECTED_CONFIG_LINES[i]) {
      violations.push(`unexpected line ${i + 1}: "${line}" (expected "${EXPECTED_CONFIG_LINES[i] ?? "end of config"}")`);
    }
  });
  for (let i = lines.length; i < EXPECTED_CONFIG_LINES.length; i++) {
    violations.push(`missing line ${i + 1}: "${EXPECTED_CONFIG_LINES[i]}"`);
  }
  return violations;
}

/** Removes a trailing YAML comment (a `#` at line start or after whitespace, outside quotes). */
function stripYamlComment(line: string): string {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote !== "") {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i);
    }
  }
  return line;
}

const indentOf = (line: string): number => line.length - line.trimStart().length;
const unquote = (value: string): string => value.trim().replace(/^(["'])(.*)\1$/, "$2");

// A major-version tag (v4, v4.1, v4.1.7) or a full commit SHA pin.
const ALLOWED_CHECKOUT_REF = /^(?:v4(?:\.\d+){0,2}|[0-9a-f]{40})$/;

/**
 * Checks every `actions/checkout` step of a workflow: it must be pinned to v4 (a tag or a commit SHA) and set
 * `persist-credentials: false` inside its own step. Comments, quoted values and key order inside the step are
 * tolerated. A step starts at its `- ` item and ends at the next non-blank line whose indentation is not deeper
 * than that dash, so the boundary does not depend on what the next line looks like.
 */
export function findCheckoutViolations(yaml: string): string[] {
  const code = yaml.split(/\r?\n/).map((l) => stripYamlComment(l).trimEnd());
  const violations: string[] = [];
  let found = 0;
  code.forEach((line, i) => {
    const m = /^(\s*)(-\s+)?["']?uses["']?:\s*(\S.*)$/.exec(line);
    if (!m) return;
    const [name = "", ref = ""] = unquote(m[3]!).split("@");
    if (name !== "actions/checkout") return;
    found++;
    if (!ALLOWED_CHECKOUT_REF.test(ref)) {
      violations.push(`checkout step ${found}: expected actions/checkout pinned to v4 or a commit SHA, got "${unquote(m[3]!)}"`);
    }
    // Find the `- ` item that opens this step (the nearest less-indented line above, unless `uses` opens it).
    let start = i;
    let dashIndent = m[2] !== undefined ? m[1]!.length : indentOf(line) - 1;
    if (m[2] === undefined) {
      for (let j = i - 1; j >= 0; j--) {
        if (code[j]!.trim() === "" || indentOf(code[j]!) >= indentOf(line)) continue;
        if (/^\s*-\s/.test(code[j]!)) {
          start = j;
          dashIndent = indentOf(code[j]!);
        }
        break;
      }
    }
    let end = code.length;
    for (let j = i + 1; j < code.length; j++) {
      if (code[j]!.trim() !== "" && indentOf(code[j]!) <= dashIndent) {
        end = j;
        break;
      }
    }
    const step = code.slice(start, end).join("\n");
    if (!/^\s*(?:-\s+)?["']?persist-credentials["']?:\s*["']?false["']?\s*$/m.test(step)) {
      violations.push(`checkout step ${found}: missing "persist-credentials: false"`);
    }
  });
  if (found === 0) violations.push("no actions/checkout step found");
  return violations;
}

const ciWorkflow = read(".github/workflows/ci.yml");

const workflowGit = invocations(workflow).filter((i) => i.startsWith("gitleaks git"));
const scripts = pkg.scripts["secret-scan"] ?? "";

describe("secret scan workflow", () => {
  it("runs on pull requests and on pushes to any branch", () => {
    expect(workflow).toMatch(/^on:\s*\n\s+pull_request:/m);
    expect(workflow).toMatch(/push:\s*\n\s+branches: \['\*\*'\]/);
  });

  it("checks out the full history without persisting credentials", () => {
    expect(workflow).toMatch(/fetch-depth: 0/);
    expect(workflow).toMatch(/persist-credentials: false/);
    expect(workflow).toContain("actions/checkout@v4");
  });

  it("pins the gitleaks version and verifies a SHA-256 checksum", () => {
    expect(workflow).toMatch(/GITLEAKS_VERSION: \d+\.\d+\.\d+/);
    expect(workflow).toMatch(/GITLEAKS_SHA256: [0-9a-f]{64}\b/);
    expect(workflow).toContain("sha256sum -c");
  });

  it("every gitleaks invocation redacts and ignores gitleaks:allow comments", () => {
    const all = invocations(workflow);
    expect(all.length).toBeGreaterThanOrEqual(4);
    for (const inv of all) {
      expect(inv).toContain("--redact");
      expect(inv).toContain("--no-banner");
      expect(inv).toContain("--ignore-gitleaks-allow");
      expect(inv).toContain("--config .gitleaks.toml");
    }
  });

  it("every gitleaks git invocation scans merge commits with -m", () => {
    expect(workflowGit).toHaveLength(3);
    for (const inv of workflowGit) expect(inv).toMatch(/--log-opts "-m[ "]/);
    expect(scripts).toMatch(/--log-opts "-m[ "]/);
    expect(scripts).toContain("--ignore-gitleaks-allow");
    expect(scripts).toContain("--config .gitleaks.toml");
  });

  it("scans the PR commit range and the full history on push", () => {
    const pr = workflowGit.filter((i) => i.includes("pull_request.base.sha"));
    expect(pr).toHaveLength(1);
    expect(pr[0]).toContain("github.event.pull_request.head.sha");
    expect(pr[0]).toContain("--exit-code 1");
    const full = workflowGit.filter((i) => i.includes("--exit-code 1") && i.includes("--all --full-history"));
    expect(full).toHaveLength(1);
    expect(workflow).toContain("if: github.event_name == 'push'");
  });

  it("has self-tests that require exactly exit code 42, before the real scans", () => {
    const selfTests = invocations(workflow).filter((i) => i.includes("--exit-code 42"));
    expect(selfTests).toHaveLength(2);
    expect(workflow.match(/-ne 42/g)).toHaveLength(2);
    const lastSelfTest = workflow.lastIndexOf("Merge self-test passed");
    expect(lastSelfTest).toBeGreaterThan(-1);
    expect(lastSelfTest).toBeLessThan(workflow.indexOf("Scan pull request commits"));
    expect(lastSelfTest).toBeLessThan(workflow.indexOf("Scan full history"));
    expect(workflow).toContain("--no-ff --no-commit");
  });

  it("rejects .gitleaksignore files before scanning", () => {
    expect(workflow).toContain("-name .gitleaksignore");
    expect(workflow.indexOf("-name .gitleaksignore")).toBeLessThan(workflow.indexOf("Self-test"));
  });

  it("uses no secrets, tokens, report artifacts or the gitleaks action", () => {
    expect(workflow).not.toContain("secrets.");
    expect(workflow).not.toContain("gitleaks-action");
    expect(workflow).not.toContain("upload-artifact");
    expect(workflow).toMatch(/permissions:\s*\n\s+contents: read/);
  });

  it("does not track any .gitleaksignore file", () => {
    const files = execFileSync("git", ["ls-files"], { cwd: repoPath("."), encoding: "utf8" }).split("\n");
    expect(files.filter((f) => f === ".gitleaksignore" || f.endsWith("/.gitleaksignore"))).toEqual([]);
  });
});

describe("ci workflow checkout", () => {
  it("uses actions/checkout@v4 with persist-credentials: false", () => {
    expect(findCheckoutViolations(ciWorkflow)).toEqual([]);
  });

  it("also accepts the secret-scan workflow checkout", () => {
    expect(findCheckoutViolations(workflow)).toEqual([]);
  });

  const sha = "0123456789abcdef0123456789abcdef01234567";
  it.each([
    ["trailing comments", `steps:\n  - uses: actions/checkout@v4 # pinned\n    with: # opts\n      persist-credentials: false # keep\n`],
    ["comment lines inside the step", "steps:\n  - uses: actions/checkout@v4\n    # note\n    with:\n      # note\n      persist-credentials: false\n  - run: npm ci"],
    ["quoted uses and value", `steps:\n  - uses: "actions/checkout@v4"\n    with:\n      persist-credentials: 'false'`],
    ["quoted key", `steps:\n  - uses: actions/checkout@v4\n    with:\n      "persist-credentials": false`],
    ["SHA pin with version comment", `steps:\n  - uses: actions/checkout@${sha} # v4.1.7\n    with:\n      persist-credentials: false`],
    ["patch version tag", "steps:\n  - uses: actions/checkout@v4.2.0\n    with:\n      persist-credentials: false"],
    ["with before uses (name opens the step)", "steps:\n  - name: Checkout\n    with:\n      persist-credentials: false\n    uses: actions/checkout@v4\n  - run: npm ci"],
    ["next step is a comment-indented item", "steps:\n  - uses: actions/checkout@v4\n    with:\n      persist-credentials: false\n  # next\n  - run: npm ci"],
  ])("accepts %s", (_name, yaml) => {
    expect(findCheckoutViolations(yaml)).toEqual([]);
  });

  it.each([
    ["missing persist-credentials", "steps:\n  - uses: actions/checkout@v4\n  - run: npm ci"],
    ["persist-credentials only in a comment", "steps:\n  - uses: actions/checkout@v4\n    # persist-credentials: false\n  - run: npm ci"],
    ["persist-credentials only in the previous step", "steps:\n  - name: x\n    with:\n      persist-credentials: false\n  - uses: actions/checkout@v4\n  - run: npm ci"],
    ["SHA that is too short", "steps:\n  - uses: actions/checkout@0123abc\n    with:\n      persist-credentials: false"],
    ["version v40", "steps:\n  - uses: actions/checkout@v40\n    with:\n      persist-credentials: false"],
    [
      "persist-credentials: true",
      "steps:\n  - uses: actions/checkout@v4\n    with:\n      persist-credentials: true\n  - run: npm ci",
    ],
    [
      "persist-credentials only in a later step",
      "steps:\n  - uses: actions/checkout@v4\n  - uses: actions/other@v1\n    with:\n      persist-credentials: false",
    ],
    [
      "wrong version",
      "steps:\n  - uses: actions/checkout@v3\n    with:\n      persist-credentials: false",
    ],
    ["unpinned version", "steps:\n  - uses: actions/checkout\n    with:\n      persist-credentials: false"],
    ["no checkout step", "steps:\n  - run: npm ci"],
  ])("rejects %s", (_name, yaml) => {
    expect(findCheckoutViolations(yaml).length).toBeGreaterThan(0);
  });
});

describe(".gitleaks.toml", () => {
  it("contains exactly [extend] and useDefault = true (no allowlists, overrides or disabled rules)", () => {
    expect(findConfigViolations(config)).toEqual([]);
  });

  it("accepts the real config with extra comments and blank lines", () => {
    expect(findConfigViolations(`# extra\n\n${config}\n  # more\n\n`)).toEqual([]);
    expect(findConfigViolations("# header\n\n  [extend]  \n# note\n\nuseDefault = true\n\n")).toEqual([]);
  });

  it("ignores commented-out allowlist forms", () => {
    expect(findConfigViolations(`# [allowlist]\n# regexes = ['.*']\n${config}`)).toEqual([]);
  });

  const base = "[extend]\nuseDefault = true";
  it.each([
    ["root dotted allowlist.paths", `allowlist.paths = ["test/"]\n${base}`],
    ["root dotted allowlist.paths after extend", `${base}\nallowlist.paths = ["test/"]`],
    ["extend.disabledRules", `${base}\nextend.disabledRules = ["github-pat"]`],
    ["one-line extend inline table", `extend = { useDefault = true, disabledRules = ["github-pat"] }`],
    ["[[rules]] overriding github-pat", `${base}\n[[rules]]\nid = 'github-pat'\nregex = '''weak'''`],
    ["[allowlist]", `${base}\n[allowlist]\nregexes = ['.*']`],
    ["regexes", `${base}\nregexes = ['.*']`],
    ["stopwords", `${base}\nstopwords = ['fake']`],
    ["commits", `${base}\ncommits = ['abc123']`],
    ["paths", `${base}\npaths = ['test/fixture.txt']`],
    ["regexTarget", `${base}\nregexTarget = 'line'`],
    ["[[allowlists]]", `${base}\n[[allowlists]]\nregexes = ['x']`],
    ["[[rules.allowlists]]", `${base}\n[[rules]]\nid = 'x'\n[[rules.allowlists]]\nstopwords = ['x']`],
    ["[extend] disabledRules", `${base}\ndisabledRules = ['github-pat']`],
    ["missing useDefault", "[extend]"],
    ["empty config", ""],
    ["reordered lines", "useDefault = true\n[extend]"],
  ])("rejects %s", (_name, toml) => {
    expect(findConfigViolations(toml).length).toBeGreaterThan(0);
  });
});

// Local-only: needs the gitleaks binary on PATH (CI's lint-and-test job has none, so it skips there).
const hasGitleaks = spawnSync("gitleaks", ["version"], { stdio: "ignore" }).status === 0;

describe("merge commit scanning (needs gitleaks on PATH)", () => {
  it.skipIf(!hasGitleaks)("finds a secret present only in a merge commit, and only with -m", () => {
    const dir = mkdtempSync(join(tmpdir(), "merge-canary-"));
    try {
      const repo = join(dir, "repo");
      mkdirSync(repo);
      const git = (...args: string[]): void => {
        execFileSync(
          "git",
          ["-C", repo, "-c", "user.name=selftest", "-c", "user.email=selftest@example.invalid", "-c", "commit.gpgsign=false", ...args],
          { stdio: "ignore" },
        );
      };
      const write = (name: string, content: string): void => writeFileSync(join(repo, name), content);

      git("init", "-q", "-b", "main");
      write("base.txt", "base\n");
      git("add", "base.txt");
      git("commit", "-q", "-m", "base");
      git("checkout", "-q", "-b", "side");
      write("side.txt", "side\n");
      git("add", "side.txt");
      git("commit", "-q", "-m", "side");
      git("checkout", "-q", "main");
      write("main.txt", "main\n");
      git("add", "main.txt");
      git("commit", "-q", "-m", "main");
      git("merge", "-q", "--no-ff", "--no-commit", "side");
      // Built at runtime so no token-shaped literal ever exists in the repo.
      const suffix = randomBytes(64).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 36);
      write("merge-only.txt", `github_token = "${["ghp", suffix].join("_")}"\n`);
      git("add", "merge-only.txt");
      git("commit", "-q", "-m", "merge");

      const logOpts = /--log-opts "([^"]*)"|--log-opts \\"([^"\\]*)\\"/.exec(scripts);
      const repoLogOpts = logOpts?.[1] ?? logOpts?.[2] ?? "";
      expect(repoLogOpts).toMatch(/^-m /);

      const scan = (opts: string): number | null =>
        spawnSync(
          "gitleaks",
          [
            "git", repo, "--redact", "--no-banner", "--ignore-gitleaks-allow", "--exit-code", "42",
            "--config", repoPath(".gitleaks.toml"), "--log-opts", opts,
          ],
          { stdio: "ignore" },
        ).status;

      expect(scan("--all --full-history")).toBe(0); // without -m the merge-only secret is missed
      expect(scan(repoLogOpts)).toBe(42);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
