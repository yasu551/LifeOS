/**
 * The launchd path: service templates, the code that renders them, and the plists built inline.
 * launchd starts a job with only the plist's environment, so a job without CLAUDE_CONFIG_DIR resolves ~/.claude
 * (getClaudeDir() and any headless `claude` alike) whatever its paths say.
 */
import { readFileSync } from "node:fs";
import { basename, relative } from "node:path";

const ENV_KEY = "CLAUDE_CONFIG_DIR";
const ENV_KEY_XML = `<key>${ENV_KEY}</key>`;
const CLAUDE_DIR_TOKEN = /\{\{CLAUDE_DIR\}\}|__CLAUDE_DIR__/;
const CLAUDE_DIR_IN_CODE = /\{\{CLAUDE_DIR\}\}|\\\{\\\{CLAUDE_DIR\\\}\\\}|__CLAUDE_DIR__/;
const HOME_IN_CODE = /\{\{HOME\}\}|\\\{\\\{HOME\\\}\\\}|__HOME__/;
const ENV_DICT = /<key>EnvironmentVariables<\/key>/;
/** The XML escapers the renderers already wrap their values in. */
const ESCAPER = String.raw`\b(x|xml|esc|escapeXml|xmlEscape)\(`;

export const isServiceTemplate = (f: string) =>
  /\.plist(\.template)?$/.test(f) || /\/PULSE\/com\.lifeos\.pulse\.service$/.test(f);

/** Shell scripts on the launchd path, rewritten as a whole (the rest of the payload's .sh is not in this pass). */
export const LAUNCHD_SHELL = [/\/LIFEOS\/PULSE\/manage\.sh$/, /\/LIFEOS\/PULSE\/manage-deriver\.sh$/, /\/LIFEOS\/PULSE\/MenuBar\/install\.sh$/];

/** Plists assembled in code rather than from a template. Workflows' schedule*.ts already bake the root env upstream. */
export const INLINE_BUILDERS = [/\/PULSE\/Conduit\/InstallConduit\.ts$/, /\/PULSE\/Conduit\/InstallConduitInsight\.ts$/, /\/PULSE\/HerdrBridge\/manage\.ts$/];

export function transformTemplate(src: string, file: string): { out: string; changes: number } {
  let changes = 0;
  const sub = (re: RegExp, to: string) => (s: string) => s.replace(re, () => (changes++, to));
  let out = sub(/\{\{HOME\}\}\/\.claude(?=[\/<"\s]|$)/gm, "{{CLAUDE_DIR}}")(src);
  out = sub(/__HOME__\/\.claude(?=[\/<"\s]|$)/gm, "__CLAUDE_DIR__")(out);
  // {{EXTRA_ENV}} templates get CLAUDE_CONFIG_DIR from their renderer whenever it is set; a second key would duplicate it.
  if (file.endsWith(".service") || out.includes("{{EXTRA_ENV}}") || out.includes(ENV_KEY_XML)) return { out, changes };
  const placeholder = /__HOME__|__CLAUDE_DIR__/.test(out) ? "__CLAUDE_DIR__" : "{{CLAUDE_DIR}}";
  out = out.replace(/(<key>EnvironmentVariables<\/key>\s*<dict>)(\s*)/, (_m, head: string, ws: string) => {
    changes++;
    const indent = ws.includes("\n") ? ws : `\n${ws}`;
    return `${head}${indent}${ENV_KEY_XML}\n${indent.replace(/^\n/, "")}<string>${placeholder}</string>${indent}`;
  });
  return { out, changes };
}

/** `getClaudeDir()` wrapped in the escaper the neighbouring HOME value uses, so both reach the plist alike. */
const rootValue = (escaper: string | undefined) => (escaper ? `${escaper}(getClaudeDir())` : "getClaudeDir()");

/** Insert a {{CLAUDE_DIR}} substitution in front of each {{HOME}} one, in the spellings the installers use. */
export function transformRenderer(src: string): { out: string; changes: number } {
  if (!src.includes("plist") || src.includes("{{EXTRA_ENV}}") || CLAUDE_DIR_IN_CODE.test(src)) return { out: src, changes: 0 };
  let changes = 0;
  // A function replacement keeps `$` in a path from being read as a replacement pattern.
  const lines = src.split("\n").map((line) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return line;
    return line
      .replace(new RegExp(String.raw`\.replace\(\/\\\{\\\{HOME\\\}\\\}\/g,(?=\s*(?:\(\)\s*=>\s*)?(?:${ESCAPER})?)`, "g"), (m, esc?: string) =>
        (changes++, `.replace(/\\{\\{CLAUDE_DIR\\}\\}/g, () => ${rootValue(esc)})${m}`))
      .replace(new RegExp(String.raw`\.replace\(\/__HOME__\/g,(?=\s*(?:\(\)\s*=>\s*)?(?:${ESCAPER})?)`, "g"), (m, esc?: string) =>
        (changes++, `.replace(/__CLAUDE_DIR__/g, () => ${rootValue(esc)})${m}`))
      .replace(new RegExp(String.raw`\.replaceAll\((["'])(\{\{HOME\}\}|__HOME__)\1,(?=\s*(?:\(\)\s*=>\s*)?(?:${ESCAPER})?)`, "g"), (m, q: string, tok: string, esc?: string) =>
        (changes++, `.replaceAll(${q}${tok.replace("HOME", "CLAUDE_DIR")}${q}, () => ${rootValue(esc)})${m}`))
      .replace(new RegExp(String.raw`\.split\((["'])(\{\{HOME\}\}|__HOME__)\1\)(?=\.join\((?:${ESCAPER})?)`, "g"), (m, q: string, tok: string, esc?: string) =>
        (changes++, `.split(${q}${tok.replace("HOME", "CLAUDE_DIR")}${q}).join(${rootValue(esc)})${m}`));
  });
  return { out: lines.join("\n"), changes };
}

/** Root-relative paths in the launchd shell scripts follow CLAUDE_CONFIG_DIR; their sed renderers fill __CLAUDE_DIR__. */
export function transformShell(src: string): { out: string; changes: number } {
  let changes = 0;
  const lines = src.split("\n").map((line) => {
    if (/^\s*#/.test(line) || line.includes(ENV_KEY)) return line;
    // Paths first: the sed rewrite below emits `$HOME/.claude` inside its default, which must not be rewritten again.
    let next = line.replace(/(\$\{?(?:HOME|HOME_DIR)\}?)\/\.claude(?=[\/"\s]|$)/g, (_m, v: string) => (changes++, `\${${ENV_KEY}:-${v}/.claude}`));
    next = next.replace(/\bsed (-e )?"s\|__HOME__\|(\$\{?\w+\}?)\|g"/g, (_m, _e, v: string) =>
      (changes++, `sed -e "s|__CLAUDE_DIR__|\${${ENV_KEY}:-${v}/.claude}|g" -e "s|__HOME__|${v}|g"`));
    return next;
  });
  return { out: lines.join("\n"), changes };
}

export function transformInlineBuilder(src: string): { out: string; changes: number } {
  if (src.includes(ENV_KEY_XML)) return { out: src, changes: 0 };
  let changes = 0;
  const out = src.replace(/(<key>EnvironmentVariables<\/key>\n\s*<dict>\n)(\s*)([\s\S]*?<\/dict>)/, (_m, head: string, inner: string, body: string) => {
    changes++;
    const esc = body.match(new RegExp(String.raw`\$\{${ESCAPER}`))?.[1];
    return `${head}${inner}${ENV_KEY_XML}<string>\${${rootValue(esc)}}</string>\n${inner}${body}`;
  });
  return { out, changes };
}

function stripXmlComments(s: string): string {
  return s.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, " "));
}

function codeOnly(s: string): string {
  return s.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*|#)/.test(l)).join("\n");
}

/** Code files that name the template (by file name or launchd label) and fill a HOME placeholder. */
function renderersOf(template: string, code: Map<string, string>): Array<[string, string]> {
  const name = basename(template);
  const label = name.replace(/\.(plist|service)(\.template)?$/, "");
  return [...code].filter(([f, s]) => f !== template && (s.includes(name) || s.includes(`"${label}`) || s.includes(`'${label}`)) && HOME_IN_CODE.test(s));
}

function templateFailures(t: string, raw: string, renderers: Array<[string, string]>): string[] {
  const fails: string[] = [];
  const rendered = stripXmlComments(raw).replace(new RegExp(CLAUDE_DIR_TOKEN, "g"), "/scratch/cfg").replace(/\{\{HOME\}\}|__HOME__/g, "/scratch/home");
  if (/\/\.claude(?![\w-])/.test(rendered)) fails.push(`${t}: renders a /.claude path`);
  if (!t.includes(".plist")) return fails;
  const hasDict = ENV_DICT.test(raw), hasKey = raw.includes(ENV_KEY_XML);
  const rendererAddsKey = raw.includes("{{EXTRA_ENV}}") && renderers.some(([, s]) => s.includes(ENV_KEY));
  if (!hasDict) fails.push(`${t}: no EnvironmentVariables dict, so the job runs without ${ENV_KEY}`);
  else if (!hasKey && !rendererAddsKey) fails.push(`${t}: EnvironmentVariables has no ${ENV_KEY}`);
  if (hasKey && rendererAddsKey) fails.push(`${t}: ${ENV_KEY} in the template and in its renderer's EXTRA_ENV duplicates the key`);
  return fails;
}

/**
 * Gates for the launchd path. Returns one message per failure.
 *  - each template, rendered with a scratch root, names no /.claude path and (for plists) carries CLAUDE_CONFIG_DIR exactly once
 *  - every template carrying a CLAUDE_DIR placeholder has a renderer, and each of its renderers fills CLAUDE_DIR
 *  - each inline builder writes CLAUDE_CONFIG_DIR
 */
export function serviceGates(templates: string[], code: string[], builders: string[], repo: string): string[] {
  const fails: string[] = [];
  const codeText = new Map(code.map((f) => [f, codeOnly(readFileSync(f, "utf8"))]));
  for (const t of templates) {
    const raw = readFileSync(t, "utf8");
    const renderers = renderersOf(t, codeText);
    fails.push(...templateFailures(relative(repo, t), raw, renderers));
    if (!CLAUDE_DIR_TOKEN.test(raw)) continue;
    if (renderers.length === 0) fails.push(`${relative(repo, t)}: no renderer found for its CLAUDE_DIR placeholder`);
    for (const [f, s] of renderers) if (!CLAUDE_DIR_IN_CODE.test(s)) fails.push(`${relative(repo, f)}: renders ${basename(t)} without filling CLAUDE_DIR`);
  }
  for (const b of builders) if (!readFileSync(b, "utf8").includes(ENV_KEY_XML)) fails.push(`${relative(repo, b)}: inline plist has no ${ENV_KEY}`);
  return fails;
}
