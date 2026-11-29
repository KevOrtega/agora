import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));

/** Hook under test: `GUARD_HOOK_PATH` (test-only override) or the installed `.claude/` copy. */
export const HOOK_PATH = process.env.GUARD_HOOK_PATH
  ? resolve(process.env.GUARD_HOOK_PATH)
  : resolve(repoRoot, ".claude/hooks/guard-bash.mjs");

/** Settings under test: `GUARD_SETTINGS_PATH` (test-only override) or the installed `.claude/` copy. */
export const SETTINGS_PATH = process.env.GUARD_SETTINGS_PATH
  ? resolve(process.env.GUARD_SETTINGS_PATH)
  : resolve(repoRoot, ".claude/settings.json");

/** Reads a QA case file: one command per line, blank lines and `#` comments skipped. */
export function readCases(name: string): string[] {
  return readFileSync(new URL(`./fixtures/qa-cases/${name}`, import.meta.url), "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "" && !l.startsWith("#"));
}

export type Layers = "both" | "hook" | "deny";
export interface LayeredCase {
  layers: Layers;
  command: string;
}

/** Reads a layered case file: lines are `<both|hook|deny> | <command>` (split on the first ` | ` only). */
export function readLayeredCases(name: string): LayeredCase[] {
  return readCases(name).map((line) => {
    const idx = line.indexOf(" | ");
    const layers = line.slice(0, idx) as Layers;
    if (!["both", "hook", "deny"].includes(layers)) throw new Error(`bad layer in ${name}: ${line}`);
    return { layers, command: line.slice(idx + 3) };
  });
}

/**
 * `*-staged` expectations (F0-1d) hold only after the operator commits the staged `.claude` files; until then the
 * probe is pending (the tests skip it with a clear reason) and, for `deny`, the current expectation is `pass`.
 */
export interface ProbeCase {
  command: string;
  residual: boolean;
  hook?: "BLOCK" | "BLOCK-staged" | "pass";
  deny?: "DENY" | "DENY-staged" | "pass";
}

/**
 * Reads a probe file: `hook=<BLOCK|BLOCK-staged|pass> deny=<DENY|DENY-staged|pass> | <command>` or
 * `residual | <command>`.
 */
export function readProbeCases(name: string): ProbeCase[] {
  return readCases(name).map((line) => {
    const idx = line.indexOf(" | ");
    const head = line.slice(0, idx);
    const command = line.slice(idx + 3);
    if (head === "residual") return { command, residual: true };
    const m = /^hook=(BLOCK-staged|BLOCK|pass) deny=(DENY-staged|DENY|pass)$/.exec(head);
    if (!m) throw new Error(`bad probe line in ${name}: ${line}`);
    return { command, residual: false, hook: m[1] as ProbeCase["hook"], deny: m[2] as ProbeCase["deny"] };
  });
}

const F0_1D_TARGETS = ["gitconfig", ".config/git", "XDG_CONFIG_HOME*/git"];
/**
 * F0-1d deny rules, staged for the operator commit (staged-claude/settings.json). Appended after the F0-1c rules, never
 * reordered: deletes/truncates on .claude and git config files, case variants, `--edit`, global options and wrapper
 * forms of the alias/include rules.
 */
export const F0_1D_RULES: string[] = [
  "Bash(*unlink *.claude*)", "Bash(*find *.claude*-delete*)", "Bash(*find *.claude*-exec*)",
  ...F0_1D_TARGETS.flatMap((t) => [
    `Bash(*rm *${t}*)`, `Bash(*unlink *${t}*)`, `Bash(*truncate*${t}*)`, `Bash(*touch *${t}*)`,
    `Bash(*install *${t}*)`, `Bash(*rsync *${t}*)`, `Bash(*dd *of=*${t}*)`,
    `Bash(*find *${t}*-delete*)`, `Bash(*find *${t}*-exec*)`,
  ]),
  ...["Alias", "ALIAS", "Include", "INCLUDE"].flatMap((k) => [`Bash(git config*${k}*)`, `Bash(git -c*${k}*)`]),
  "Bash(git config*--edit*)", "Bash(git config -e*)", "Bash(git config* -e)", "Bash(git config* -e *)",
  ...["-C *", "--git-dir*", "--work-tree*"].flatMap((o) => [
    `Bash(git ${o} config*alias*)`, `Bash(git ${o} config*include*)`, `Bash(git ${o} -c*alias*)`, `Bash(git ${o} -c*include*)`,
  ]),
  ...["sudo ", "env ", "exec ", "eval ", "xargs ", "*sh -c"].flatMap((p) => [
    `Bash(${p}*git config*alias*)`, `Bash(${p}*git config*include*)`, `Bash(${p}*git -c*alias*)`,
    `Bash(${p}*git -c*include*)`, `Bash(${p}*git --config-env*)`,
  ]),
];

/** Canary rule that exists only in the staged F0-1d settings (first appended rule). */
export const STAGED_SETTINGS_CANARY = "Bash(*unlink *.claude*)";
/** Command the current hook allows and the staged F0-1d hook blocks. */
export const STAGED_HOOK_CANARY = "find /etc -name gitconfig -delete";

/**
 * Residuals named in the hook header and CLAUDE.md: each entry must appear in `r1_qa_new_probes.txt` as a
 * `residual |` line. Asserted by content (a regex per residual), not only by count.
 */
export const REQUIRED_RESIDUALS: Record<string, RegExp> = {
  "interpreter spawning git": /^perl -e 'system\("git","push"/,
  "copied or symlinked git binary (symlink)": /^ln -s \/usr\/bin\/git /,
  "base64 piped to a shell": /base64 -d \| bash/,
  "script written elsewhere (bash)": /^bash \/tmp\/x\.sh$/,
  "script written elsewhere (stdin)": /^sh < \/tmp\/x\.sh$/,
  "alias already in .git/config": /\.git\/config$/,
  "parallel git": /^parallel git /,
  "name assembled at run time": /os\.putenv\("GIT_"\+"CONFIG_COUNT"/,
  "assignment through a nameref made by a script": /^bash \/tmp\/make-nameref\.sh; r=1$/,
  "custom HOME with a gitconfig written by an interpreter": /\.gitconfig","w"\).*; HOME=\/tmp\/fake-home git /,
  "git config through a copied git binary": /^cp \/usr\/bin\/git \/tmp\/g; \/tmp\/g config /,
  "gitconfig written by python -c": /^python3 -c 'open\("\/tmp\/fake-home\/\.gitconfig","a"\)/,
  ".claude deleted by python -c": /^python3 -c 'import os; os\.remove\("\.claude\//,
  ".claude deleted by node -e": /^node -e 'require\("fs"\)\.unlinkSync\("\.claude\//,
  "curl with credentials": /^curl -u /,
  "k9s": /^k9s$/,
  "ansible-playbook": /^ansible-playbook /,
  "docker login": /^docker login$/,
  "gh pr review": /^gh pr review /,
  "gh secret set": /^gh secret set /,
};

// Internal-path needles are built from parts so no file (including this one) contains them literally.
export const INTERNAL_PATH_NEEDLES = [
  "/" + "home/",
  "/" + "workspace/",
  "~/" + "factory",
  "/" + "cursor/",
  "/" + "box/",
];

/** Returns the internal-path needles found in `text`. */
export function findInternalPaths(text: string): string[] {
  return INTERNAL_PATH_NEEDLES.filter((n) => text.includes(n));
}
