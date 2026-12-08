#!/usr/bin/env bun
/**
 * Fork-local tool: route hardcoded `~/.claude` paths in the LifeOS payload through getClaudeDir(),
 * so an install under CLAUDE_CONFIG_DIR (e.g. ~/.claude-max) never writes into ~/.claude.
 *
 *   bun scripts/claude-dir.ts fix            rewrite shipping .ts files in place
 *   bun scripts/claude-dir.ts check [--list] count what is still hardcoded; exit 1 while `code` > 0 or a gate fails
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { compareToBaseline, hasConfigRootLiteral, isZeroToleranceScope, parseBaseline, PRIVATE_SKILLS_SCOPE, RESOLVER_FILES } from "../LifeOS/install/LIFEOS/TOOLS/lib/ConfigRootLiteral.ts";
import { INLINE_BUILDERS, isServiceTemplate, LAUNCHD_SHELL, serviceGates, transformInlineBuilder, transformRenderer, transformShell, transformTemplate } from "./claude-dir-services";

const REPO = join(import.meta.dir, "..");
const ROOT = join(REPO, "LifeOS");
const PAYLOAD = join(ROOT, "install");
const PATHS_TS = join(PAYLOAD, "LIFEOS", "TOOLS", "Paths.ts");
const HOOKS_PATHS_TS = join(PAYLOAD, "hooks", "lib", "paths.ts");
const INTEGRITY_CHECK = join(PAYLOAD, "LIFEOS", "TOOLS", "IntegrityCheck.ts");
const BASELINE = join(PAYLOAD, "LIFEOS", "TOOLS", "config-root-literal.baseline.json");

/** Upstream's own exemptions: the resolvers, and the guards that keep the HOME-profile literal as a boundary. */
export function upstreamExempt(integrityCheckSrc = readFileSync(INTEGRITY_CHECK, "utf8")): Set<string> {
  const block = integrityCheckSrc.match(/const CONFIG_ROOT_LITERAL_EXEMPT = new Set<string>\(\[([\s\S]*?)\]\);/);
  if (!block) throw new Error("CONFIG_ROOT_LITERAL_EXEMPT not found in IntegrityCheck.ts");
  const named = [...block[1].matchAll(/^\s*'([^']+)'/gm)].map((m) => m[1]);
  return new Set([...RESOLVER_FILES, ...named]);
}

const EXEMPT = upstreamExempt();
// The installer resolves --config-root itself, and DashboardTemplate is a standalone app copied out of the payload.
const SKIP_DIRS = [/\/LifeOS\/Tools\//, /\/skills\/LifeOS\/Tools\//, /\/skills\/Telos\/DashboardTemplate\//];
export const isSkipped = (f: string) => EXEMPT.has(relative(PAYLOAD, f)) || SKIP_DIRS.some((r) => r.test(f));

const BARE_HOME = String.raw`(?:os\.)?homedir\(\)|HOME\(\)|process\.env\.HOME!?(?:\s*(?:\?\?|\|\|)\s*(?:process\.env\.USERPROFILE\s*(?:\?\?|\|\|)\s*)?(?:(?:os\.)?homedir\(\)|"[^"]*"|'[^']*'))?`;
const GLOBAL_HOME = String.raw`${BARE_HOME}|\(\s*(?:${BARE_HOME})\s*\)`;
const HOME_EXPR = String.raw`${GLOBAL_HOME}|\b[A-Za-z_]\w*\b`;
const Q = `["'\`]`;
const JOIN_RE = new RegExp(String.raw`\b(join|resolve)\(\s*(${HOME_EXPR})\s*,\s*(${Q})\.claude(\/[^"'\`\n]*)?\3\s*(,|\))`, "g");
const TEMPLATE_RE = new RegExp(String.raw`\$\{\s*(${HOME_EXPR})\s*\}\/\.claude(?=[\/\`])`, "g");
const IS_GLOBAL_HOME = new RegExp(String.raw`^(?:${GLOBAL_HOME})$`);
const DECL_WINDOW = 10;

const isComment = (line: string) => /^\s*(\/\/|\*|\/\*)/.test(line);
const consultsEnv = (line: string) => /CLAUDE_CONFIG_DIR|CLAUDE_PLUGIN_ROOT/.test(line);
const lineOf = (text: string, offset: number) => text.slice(0, offset).split("\n").length - 1;

/** `const HOME = …` at module level names the home directory, not a root that already ends in .claude. */
function homeConstIsHome(src: string): boolean {
  const m = src.match(/\bconst HOME\s*=\s*([^;\n]+)/);
  return !!m && !m[1].includes(".claude");
}

/** A local like `const home = process.env.HOME ?? homedir()` declared a few lines above the use. */
function declaredAsHomeNearby(name: string, lines: string[], at: number): boolean {
  const decl = new RegExp(String.raw`\b(?:const|let)\s+${name}\s*=\s*(.+?);?\s*$`);
  const param = new RegExp(String.raw`[(,]\s*${name}\s*[:?,)=]`);
  for (let i = at; i >= Math.max(0, at - DECL_WINDOW); i--) {
    const m = lines[i].match(decl);
    if (m) return IS_GLOBAL_HOME.test(m[1].trim());
    if (/\bfunction\b|=>/.test(lines[i]) && param.test(lines[i])) return false;
  }
  return false;
}

/** Rewrite one file's source. A site whose first line is a comment or already consults CLAUDE_CONFIG_DIR is left alone. */
export function transform(src: string, file: string): { out: string; changes: number; sites: number[] } {
  const lines = src.split("\n");
  const homeOk = homeConstIsHome(src);
  const sites: number[] = [];
  const locals = new Set<string>();
  const usable = (h: string, line: number) => {
    if (consultsEnv(lines[line]) || isComment(lines[line])) return false;
    if (IS_GLOBAL_HOME.test(h) || (h === "HOME" && homeOk)) return true;
    if (!declaredAsHomeNearby(h, lines, line)) return false;
    locals.add(h);
    return true;
  };
  // Template literals stay on one line, so this pass keeps `src`'s line numbers for the join pass below.
  const templated = src.replace(TEMPLATE_RE, (all, h: string, offset: number) => {
    const line = lineOf(src, offset);
    if (!usable(h, line)) return all;
    sites.push(line);
    return "${getClaudeDir()}";
  });
  let out = templated.replace(JOIN_RE, (all, fn: string, h: string, q: string, rest: string | undefined, tail: string, offset: number) => {
    const line = lineOf(templated, offset);
    if (!usable(h, line)) return all;
    sites.push(line);
    const sub = rest ? rest.slice(1) : "";
    if (!sub && tail === ")") return "getClaudeDir()";
    return `${fn}(getClaudeDir()${sub ? `, ${q}${sub}${q}` : ""}${tail === "," ? "," : ")"}`;
  });
  if (sites.length > 0) out = dropUnusedHomedir(dropUnusedLocals(ensureImport(out, file), locals));
  return { out, changes: sites.length, sites };
}

/** Remove `const home = …` declarations whose only uses were the rewritten sites. */
export function dropUnusedLocals(src: string, names: Set<string>): string {
  for (const name of names) {
    const decl = new RegExp(String.raw`^[ \t]*(?:const|let)\s+${name}\s*=\s*(?:${GLOBAL_HOME})\s*;?[ \t]*\n`, "gm");
    const rest = src.replace(decl, "");
    if (!new RegExp(String.raw`\b${name}\b`).test(rest)) src = rest;
  }
  return src;
}

/** Remove `homedir` from an os import once nothing else in the file uses it. */
export function dropUnusedHomedir(src: string): string {
  const m = src.match(/^import\s*\{([^}]*)\}\s*from\s*(["'])(?:node:)?os\2;?[ \t]*\n?/m);
  if (!m || !/\bhomedir\b/.test(m[1])) return src;
  if (/\bhomedir\b/.test(src.replace(m[0], ""))) return src;
  const names = m[1].split(",").map((s) => s.trim()).filter((s) => s && s !== "homedir");
  if (names.length === 0) return src.replace(m[0], "");
  return src.replace(m[0], m[0].replace(`{${m[1]}}`, `{ ${names.join(", ")} }`));
}

export function ensureImport(src: string, file: string): string {
  const braces = [...src.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from/g)];
  if (braces.some((m) => /\bgetClaudeDir\b/.test(m[1])) || /function getClaudeDir\b|const getClaudeDir\b/.test(src)) return src;
  // Extend an existing import from LIFEOS/TOOLS/Paths or hooks/lib/paths (which re-exports it); other paths.ts modules differ.
  for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*(["'])(\.[^"']*)\2(;?)/g)) {
    const target = join(dirname(file), m[3].endsWith(".ts") ? m[3] : `${m[3]}.ts`);
    if (target !== PATHS_TS && target !== HOOKS_PATHS_TS) continue;
    const names = m[1];
    return src.replace(m[0], m[0].replace(`{${names}}`, `{${names.replace(/[\s,]*$/, "")}, getClaudeDir }`));
  }
  let rel = relative(dirname(file), PATHS_TS).split(sep).join("/");
  if (!rel.startsWith(".")) rel = `./${rel}`;
  const imports = [...src.matchAll(/^import[\s\S]*?from\s*["'][^"']+["'](;?)[ \t]*$/gm)];
  const semi = imports.length === 0 || imports[imports.length - 1][1] === ";" ? ";" : "";
  const stmt = `import { getClaudeDir } from "${rel}"${semi}`;
  if (imports.length === 0) {
    const shebang = src.startsWith("#!") ? src.indexOf("\n") + 1 : 0;
    return src.slice(0, shebang) + stmt + "\n" + src.slice(shebang);
  }
  const last = imports[imports.length - 1];
  const at = last.index! + last[0].length;
  return src.slice(0, at) + "\n" + stmt + src.slice(at);
}

function walk(dir: string, exts: string[] | "all", acc: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, exts, acc);
    else if (exts === "all" || exts.some((x) => e.name.endsWith(x))) acc.push(p);
  }
  return acc;
}

const isTest = (f: string) => /\.test\.ts$|\/__tests__\/|\/tests?\//.test(f);

type Category = "code" | "code-kept" | "ts-string" | "install-rewritten" | "template" | "markdown";
const CATEGORIES: Record<Category, string> = {
  code: "TS code `fix` would still rewrite (must be 0)",
  "code-kept": "TS code building a .claude path that `fix` leaves: injected home params, the resolvers and guards upstream exempts, the installer",
  "ts-string": "TS string literals naming ~/.claude or $HOME/.claude (review: often expandPath defaults)",
  "install-rewritten": "hooks.json: InstallHooks' rewriteHookRoots repoints $HOME/.claude at install (do not edit)",
  template: "sh/plist/json/yaml/toml templates naming ~/.claude or $HOME/.claude (XML comments excluded)",
  markdown: "Markdown naming ~/.claude (model-facing instructions)",
};

/** Categories for lines `transform` does not rewrite. */
export function classifyLine(line: string, file: string): Exclude<Category, "code"> | null {
  if (file.endsWith(".md")) return /(~|\$HOME|\$\{HOME\})\/\.claude(?![\w-]|\.\w)/.test(line) ? "markdown" : null;
  if (!file.endsWith(".ts")) return /(~|\$HOME|\$\{HOME\})\/\.claude(?![\w-]|\.\w)|\/\.claude\//.test(line) ? "template" : null;
  if (isComment(line) || consultsEnv(line)) return null;
  if (new RegExp(String.raw`\b(join|resolve)\([^,]+,\s*${Q}\.claude(?![\w-]|\.\w)`).test(line) || /\$\{[^}]+\}\/\.claude\//.test(line)) return "code-kept";
  if (/["'`](~|\$HOME|\$\{HOME\})\/\.claude(?![\w-]|\.\w)/.test(line)) return "ts-string";
  return null;
}

function fix(): void {
  let files = 0, sites = 0;
  for (const f of walk(ROOT, [".ts"])) {
    if (isTest(f) || isSkipped(f)) continue;
    const src = readFileSync(f, "utf8");
    const { out, changes } = transform(src, f);
    if (changes === 0) continue;
    writeFileSync(f, out);
    files++; sites += changes;
    console.log(`${changes}\t${relative(REPO, f)}`);
  }
  console.log(`rewrote ${sites} site(s) in ${files} file(s)`);
  fixServices();
}

function apply(f: string, fn: (src: string) => { out: string; changes: number }, withImport: boolean): number {
  const src = readFileSync(f, "utf8");
  const { out, changes } = fn(src);
  if (changes === 0) return 0;
  writeFileSync(f, withImport ? ensureImport(out, f) : out);
  console.log(`${changes}\t${relative(REPO, f)}`);
  return changes;
}

function fixServices(): void {
  let sites = 0;
  for (const f of walk(ROOT, [".plist", ".template", ".service", ".sh", ".ts"])) {
    if (isTest(f) || isSkipped(f)) continue;
    if (isServiceTemplate(f)) sites += apply(f, (s) => transformTemplate(s, f), false);
    else if (LAUNCHD_SHELL.some((r) => r.test(f))) sites += apply(f, transformShell, false);
    else if (INLINE_BUILDERS.some((r) => r.test(f))) sites += apply(f, transformInlineBuilder, true);
    else if (f.endsWith(".ts")) sites += apply(f, transformRenderer, true);
  }
  console.log(`launchd path: rewrote ${sites} site(s)`);
}

/** The LifeOS skill ships twice (`root` and the nested install copy); a file present in both must match. */
export function copyDrift(root: string, nested: string): string[] {
  const out: string[] = [];
  for (const f of walk(nested, "all")) {
    if (f === join(nested, "SKILL.md")) continue; // upstream adds an "installed copy" note to this one on purpose
    const twin = join(root, relative(nested, f));
    let a: string, b: string;
    try { a = readFileSync(f, "utf8"); b = readFileSync(twin, "utf8"); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; throw e; }
    if (a !== b) out.push(`${relative(nested, f)} differs from its twin`);
  }
  return out;
}

/** Upstream's /ic lane, run on this tree: zero-tolerance scopes clean, and the baseline lowered to what is left. */
export function baselineGate(payload: string, baselineFile: string, exempt: Set<string>): string[] {
  const fails: string[] = [];
  const counts: Record<string, number> = {};
  for (const f of walk(payload, [".ts"])) {
    const rel = relative(payload, f);
    if (rel.endsWith(".test.ts") || exempt.has(rel) || !/^(LIFEOS|skills|hooks)\//.test(rel)) continue;
    readFileSync(f, "utf8").split("\n").forEach((line, i) => {
      if (!hasConfigRootLiteral(line)) return;
      if (isZeroToleranceScope(rel)) fails.push(`${rel}:${i + 1}: config-root literal in zero-tolerance scope`);
      else counts[rel] = (counts[rel] ?? 0) + 1;
    });
  }
  const v = compareToBaseline(counts, parseBaseline(JSON.parse(readFileSync(baselineFile, "utf8"))));
  for (const o of v.over) fails.push(`baseline: ${o.scope} has ${o.count} literal(s), ceiling ${o.ceiling}`);
  // The private aggregate also budgets skills/_* and contained subsystems this public tree does not ship; it is left as is.
  for (const s of v.shrinkable) if (s.scope !== PRIVATE_SKILLS_SCOPE) fails.push(`baseline: ${s.scope} ceiling ${s.ceiling} can drop to ${s.count}`);
  return fails;
}

function check(list: boolean): number {
  const found: Record<Category, string[]> = { code: [], "code-kept": [], "ts-string": [], "install-rewritten": [], template: [], markdown: [] };
  for (const f of walk(ROOT, [".ts", ".md", ".sh", ".plist", ".template", ".service", ".json", ".yaml", ".yml", ".toml"])) {
    if (isTest(f)) continue;
    let text = readFileSync(f, "utf8");
    if (/\.(plist|template)$/.test(f)) text = text.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, " "));
    const codeSites = f.endsWith(".ts") && !isSkipped(f) ? new Set(transform(text, f).sites) : new Set<number>();
    text.split("\n").forEach((line, i) => {
      let c: Category | null = codeSites.has(i) ? "code" : classifyLine(line, f);
      if (c === "template" && f.endsWith("/hooks/hooks.json")) c = "install-rewritten";
      if (c) found[c].push(`${relative(REPO, f)}:${i + 1}: ${line.trim().slice(0, 140)}`);
    });
  }
  for (const c of Object.keys(CATEGORIES) as Category[]) {
    const files = new Set(found[c].map((s) => s.split(":")[0])).size;
    console.log(`${c.padEnd(19)} ${String(found[c].length).padStart(5)} line(s) in ${String(files).padStart(4)} file(s)  ${CATEGORIES[c]}`);
    if (list) for (const s of found[c]) console.log(`  ${s}`);
  }
  const all = walk(ROOT, [".plist", ".template", ".service", ".sh", ".ts"]).filter((f) => !isTest(f));
  const gates = [
    ...serviceGates(all.filter(isServiceTemplate), all.filter((f) => /\.(ts|sh)$/.test(f)), all.filter((f) => INLINE_BUILDERS.some((r) => r.test(f))), REPO),
    ...copyDrift(ROOT, join(PAYLOAD, "skills", "LifeOS")),
    ...baselineGate(PAYLOAD, BASELINE, EXEMPT),
  ];
  console.log(`gates              ${String(gates.length).padStart(5)} failure(s)  launchd path, the two skill copies match, upstream's config-root baseline`);
  for (const g of gates) console.log(`  ${g}`);
  return found.code.length > 0 || gates.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  const [mode, flag] = process.argv.slice(2);
  if (mode === "fix") fix();
  else if (mode === "check") process.exit(check(flag === "--list"));
  else { console.error("usage: bun scripts/claude-dir.ts fix | check [--list]"); process.exit(64); }
}
