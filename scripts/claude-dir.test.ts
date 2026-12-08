import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { baselineGate, classifyLine, copyDrift, dropUnusedHomedir, ensureImport, isSkipped, transform, upstreamExempt } from "./claude-dir";
import { serviceGates, transformInlineBuilder, transformRenderer, transformShell, transformTemplate } from "./claude-dir-services";

const ROOT = join(import.meta.dir, "..", "LifeOS", "install");
const at = (rel: string) => join(ROOT, rel);

const scratch = mkdtempSync(join(tmpdir(), "claude-dir-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const put = (rel: string, body: string) => {
  const p = join(scratch, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, body);
  return p;
};

describe("transform", () => {
  test("rewrites join and template forms and adds the import", () => {
    const src = [
      `import { homedir } from "os";`,
      `const A = join(homedir(), ".claude");`,
      `const B = join(process.env.HOME ?? homedir(), ".claude", "LIFEOS", "USER");`,
      "const C = `${homedir()}/.claude/settings.json`;",
      `const D = join(homedir(), ".claude/.env");`,
    ].join("\n");
    const { out, changes } = transform(src, at("LIFEOS/PULSE/modules/x.ts"));
    expect(changes).toBe(4);
    expect(out).toContain(`const A = getClaudeDir();`);
    expect(out).toContain(`const B = join(getClaudeDir(), "LIFEOS", "USER");`);
    expect(out).toContain("const C = `${getClaudeDir()}/settings.json`;");
    expect(out).toContain(`const D = join(getClaudeDir(), ".env");`);
    expect(out).toContain(`import { getClaudeDir } from "../../TOOLS/Paths.ts";`);
    expect(out).not.toContain("homedir");
    expect(transform(out, at("LIFEOS/PULSE/modules/x.ts")).changes).toBe(0);
  });

  test("keeps the original quote, so a template-literal argument still interpolates", () => {
    const src = "const S = join(homedir(), `.claude/skills/${NAME}`);\nconst T = join(homedir(), '.claude/x');";
    const { out } = transform(src, at("LIFEOS/PULSE/checks/x.ts"));
    expect(out).toContain("join(getClaudeDir(), `skills/${NAME}`)");
    expect(out).toContain(`join(getClaudeDir(), 'x')`);
  });

  test("rewrites a join split over several lines", () => {
    const src = `const P = join(\n  homedir(),\n  ".claude", "LIFEOS", "USER",\n);`;
    const { out, changes, sites } = transform(src, at("LIFEOS/PULSE/x.ts"));
    expect(changes).toBe(1);
    expect(sites).toEqual([0]);
    expect(out).toContain(`const P = join(getClaudeDir(), "LIFEOS", "USER",\n);`);
  });

  test("a local declared as the home just above is rewritten, and dropped once unused", () => {
    const src = [
      `import { homedir } from "node:os";`,
      `function f() {`,
      `  const home = process.env.HOME || process.env.USERPROFILE || homedir();`,
      `  return join(home, ".claude", "LIFEOS");`,
      `}`,
    ].join("\n");
    const { out, changes } = transform(src, at("LIFEOS/PULSE/x.ts"));
    expect(changes).toBe(1);
    expect(out).toContain(`  return join(getClaudeDir(), "LIFEOS");`);
    expect(out).not.toMatch(/\bhome\b|homedir/);
  });

  test("a local still used elsewhere is kept", () => {
    const src = `const home = homedir();\nconst root = join(home, ".claude");\nconst la = join(home, "Library");`;
    const { out } = transform(src, at("LIFEOS/WORKFLOWS/x.ts"));
    expect(out).toContain(`const home = homedir();`);
    expect(out).toContain(`const root = getClaudeDir();`);
  });

  test("leaves CLAUDE_CONFIG_DIR lines, comments, injected homes and far-off locals alone", () => {
    const src = [
      `const A = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");`,
      `// see join(homedir(), ".claude")`,
      `const B = join(home, ".claude");`,
      `function g(home: string) { return join(home, ".claude"); }`,
    ].join("\n");
    expect(transform(src, at("LIFEOS/TOOLS/x.ts"))).toEqual({ out: src, changes: 0, sites: [] });
  });

  test("a parenthesised home expression is rewritten too", () => {
    const { out } = transform(`const p = join((process.env.HOME ?? homedir()), ".claude/LIFEOS/TOOLS/Inference.ts");`, at("LIFEOS/WORKFLOWS/x.ts"));
    expect(out).toContain(`const p = join(getClaudeDir(), "LIFEOS/TOOLS/Inference.ts");`);
  });

  test("a parameter that shadows a nearby home local is left alone", () => {
    const src = `const home = homedir();\nexport function forUser(home: string) {\n  return join(home, ".claude", "settings.json");\n}`;
    expect(transform(src, at("LIFEOS/PULSE/x.ts")).changes).toBe(0);
  });

  test("HOME is rewritten only when it is the home directory", () => {
    const isHome = `const HOME = homedir();\nconst P = join(HOME, ".claude", "LIFEOS");`;
    expect(transform(isHome, at("LIFEOS/TOOLS/x.ts")).changes).toBe(1);
    const isRoot = `const HOME = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");\nconst P = join(HOME, ".claude");`;
    expect(transform(isRoot, at("LIFEOS/TOOLS/x.ts")).changes).toBe(0);
  });
});

describe("imports", () => {
  test("extends an existing import from the hooks paths module", () => {
    const out = ensureImport(`import { getLifeosDir } from "./lib/paths";\nx();`, at("hooks/X.hook.ts"));
    expect(out).toContain(`import { getLifeosDir, getClaudeDir } from "./lib/paths";`);
  });

  test("does not import twice, even from a multi-line import", () => {
    const one = `import { getClaudeDir } from "./Paths";\nx();`;
    expect(ensureImport(one, at("LIFEOS/TOOLS/x.ts"))).toBe(one);
    const multi = `import {\n  getClaudeDir,\n  lifeosPath\n} from "./Paths";\nx();`;
    expect(ensureImport(multi, at("LIFEOS/TOOLS/x.ts"))).toBe(multi);
  });

  test("follows the file's semicolon style and goes after a shebang when there are no imports", () => {
    expect(ensureImport(`import { a } from "./a"\nx()`, at("LIFEOS/PULSE/x.ts"))).toContain(`import { getClaudeDir } from "../TOOLS/Paths.ts"\nx()`);
    expect(ensureImport(`#!/usr/bin/env bun\nx();`, at("LIFEOS/PULSE/x.ts"))).toBe(`#!/usr/bin/env bun\nimport { getClaudeDir } from "../TOOLS/Paths.ts";\nx();`);
  });

  test("drops homedir from an os import only when nothing else uses it", () => {
    expect(dropUnusedHomedir(`import { homedir, tmpdir } from "node:os";\ntmpdir();`)).toBe(`import { tmpdir } from "node:os";\ntmpdir();`);
    expect(dropUnusedHomedir(`import { homedir } from "os";\nx();`)).toBe(`x();`);
    const used = `import { homedir } from "os";\nhomedir();`;
    expect(dropUnusedHomedir(used)).toBe(used);
  });
});

describe("skip list", () => {
  test("comes from upstream's exemptions and keeps the guards and resolvers out of fix", () => {
    const exempt = upstreamExempt();
    for (const f of ["hooks/lib/system-file-guard-core.ts", "hooks/lib/texting-guard-core.ts", "LIFEOS/TOOLS/Paths.ts", "LIFEOS/TOOLS/LifeosConfig.ts"]) {
      expect(exempt.has(f)).toBe(true);
      expect(isSkipped(at(f))).toBe(true);
    }
    expect(isSkipped(at("skills/LifeOS/Tools/InstallEngine.ts"))).toBe(true);
    expect(isSkipped(at("LIFEOS/PULSE/pulse.ts"))).toBe(false);
  });

  test("fails loudly when IntegrityCheck no longer declares the list", () => {
    expect(() => upstreamExempt("const X = 1;")).toThrow(/CONFIG_ROOT_LITERAL_EXEMPT/);
  });
});

describe("classifyLine", () => {
  test("sorts references fix leaves into categories", () => {
    expect(classifyLine(`const a = join(home, ".claude");`, "a.ts")).toBe("code-kept");
    expect(classifyLine(`const a = join(homedir(), ".claude");`, "a.ts")).toBe("code-kept");
    expect(classifyLine(`const a = "~/.claude/x";`, "a.ts")).toBe("ts-string");
    expect(classifyLine(`<string>$HOME/.claude/x</string>`, "a.plist")).toBe("template");
    expect(classifyLine("run `~/.claude/x`", "a.md")).toBe("markdown");
  });

  test("ignores comments, CLAUDE_CONFIG_DIR lines and look-alike names", () => {
    expect(classifyLine(`// join(homedir(), ".claude")`, "a.ts")).toBeNull();
    expect(classifyLine(`process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")`, "a.ts")).toBeNull();
    expect(classifyLine(`const a = join(root, ".claude-plugin");`, "a.ts")).toBeNull();
    expect(classifyLine(`const a = "~/.claude.json";`, "a.ts")).toBeNull();
    expect(classifyLine(`const a = getClaudeDir();`, "a.ts")).toBeNull();
  });
});

describe("service transforms", () => {
  const plist = [
    `<string>{{HOME}}/.claude/LIFEOS/X.ts</string>`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    `    <key>HOME</key>`,
    `    <string>{{HOME}}</string>`,
    `  </dict>`,
  ].join("\n");

  test("template: HOME-rooted paths become CLAUDE_DIR and the env key is added once", () => {
    const { out, changes } = transformTemplate(plist, "a.plist.template");
    expect(changes).toBe(2);
    expect(out).toContain(`<string>{{CLAUDE_DIR}}/LIFEOS/X.ts</string>`);
    expect(out).toContain(`<dict>\n    <key>CLAUDE_CONFIG_DIR</key>\n    <string>{{CLAUDE_DIR}}</string>\n    <key>HOME</key>`);
    expect(out).not.toContain("{{HOME}}/.claude");
    expect(transformTemplate(out, "a.plist.template")).toEqual({ out, changes: 0 });
  });

  test("template: __HOME__ paths become __CLAUDE_DIR__, a bare root too; .service gets no env key", () => {
    const sed = transformTemplate(plist.replaceAll("{{HOME}}", "__HOME__"), "a.plist").out;
    expect(sed).toContain(`<string>__CLAUDE_DIR__/LIFEOS/X.ts</string>`);
    expect(sed).toContain(`<key>CLAUDE_CONFIG_DIR</key>\n    <string>__CLAUDE_DIR__</string>`);
    expect(transformTemplate(`<string>__HOME__/.claude</string>`, "a.service").out).toBe(`<string>__CLAUDE_DIR__</string>`);
    const unit = `ExecStart={{HOME}}/.claude/LIFEOS/PULSE/run`;
    expect(transformTemplate(unit, "x/PULSE/com.lifeos.pulse.service").out).toBe(`ExecStart={{CLAUDE_DIR}}/LIFEOS/PULSE/run`);
  });

  test("template: a bare .claude-max sibling is not rewritten", () => {
    expect(transformTemplate(`<string>{{HOME}}/.claude-max</string>`, "a.service").changes).toBe(0);
  });

  test("renderer: each HOME spelling gets a CLAUDE_DIR substitution in front, once", () => {
    const src = [
      `// plist`,
      `a.replace(/\\{\\{HOME\\}\\}/g, HOME);`,
      `b.replaceAll("{{HOME}}", HOME);`,
      `c.split("__HOME__").join(HOME);`,
      `d.replace(/__HOME__/g, HOME);`,
    ].join("\n");
    const { out, changes } = transformRenderer(src);
    expect(changes).toBe(4);
    expect(out).toContain(`a.replace(/\\{\\{CLAUDE_DIR\\}\\}/g, () => getClaudeDir()).replace(/\\{\\{HOME\\}\\}/g, HOME);`);
    expect(out).toContain(`b.replaceAll("{{CLAUDE_DIR}}", () => getClaudeDir()).replaceAll("{{HOME}}", HOME);`);
    expect(out).toContain(`c.split("__CLAUDE_DIR__").join(getClaudeDir()).split("__HOME__").join(HOME);`);
    expect(out).toContain(`d.replace(/__CLAUDE_DIR__/g, () => getClaudeDir()).replace(/__HOME__/g, HOME);`);
    expect(transformRenderer(out).changes).toBe(0);
  });

  test("renderer: the root goes through the same XML escaper as its HOME neighbour", () => {
    const { out } = transformRenderer(`// plist\nt.replaceAll("{{HOME}}", xml(HOME)).replaceAll("{{X}}", () => esc(y));`);
    expect(out).toContain(`.replaceAll("{{CLAUDE_DIR}}", () => xml(getClaudeDir())).replaceAll("{{HOME}}", xml(HOME))`);
  });

  test("EXTRA_ENV templates and their renderers are left to upstream, which emits the key itself", () => {
    const t = `<key>EnvironmentVariables</key><dict><key>HOME</key><string>{{HOME}}</string>{{EXTRA_ENV}}</dict>`;
    expect(transformTemplate(t, "a.plist.template").changes).toBe(0);
    expect(transformRenderer(`// plist\nx.replaceAll("{{EXTRA_ENV}}", e).replaceAll("{{HOME}}", HOME);`).changes).toBe(0);
  });

  test("renderer: files that do not render plists are left alone", () => {
    expect(transformRenderer(`x.replaceAll("{{HOME}}", HOME);`).changes).toBe(0);
  });

  test("shell: root paths default to ~/.claude and sed fills __CLAUDE_DIR__", () => {
    const src = [
      `# $HOME/.claude stays in comments`,
      `PULSE_DIR="$HOME/.claude/LIFEOS/PULSE"`,
      `mkdir -p "$HOME_DIR/.claude/LIFEOS/PULSE/logs"`,
      `sed "s|__HOME__|$HOME|g" a > b`,
      `sed -e "s|__HOME__|$HOME|g" -e "s|__BUN_PATH__|$BUN_PATH|g" a > b`,
      `echo "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"`,
    ].join("\n");
    const { out, changes } = transformShell(src);
    expect(changes).toBe(4);
    expect(out).toContain(`PULSE_DIR="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/LIFEOS/PULSE"`);
    expect(out).toContain(`mkdir -p "\${CLAUDE_CONFIG_DIR:-$HOME_DIR/.claude}/LIFEOS/PULSE/logs"`);
    expect(out).toContain(`sed -e "s|__CLAUDE_DIR__|\${CLAUDE_CONFIG_DIR:-$HOME/.claude}|g" -e "s|__HOME__|$HOME|g" a > b`);
    expect(out).toContain(`sed -e "s|__CLAUDE_DIR__|\${CLAUDE_CONFIG_DIR:-$HOME/.claude}|g" -e "s|__HOME__|$HOME|g" -e "s|__BUN_PATH__|$BUN_PATH|g" a > b`);
    expect(out.split("\n")[0]).toBe(`# $HOME/.claude stays in comments`);
    expect(transformShell(out).changes).toBe(0);
  });

  test("inline builder: env key added once, escaped like its neighbours", () => {
    const src = "const p = `\n  <key>EnvironmentVariables</key>\n  <dict>\n    <key>HOME</key><string>${x(HOME)}</string>\n  </dict>`;";
    const { out, changes } = transformInlineBuilder(src);
    expect(changes).toBe(1);
    expect(out).toContain("<dict>\n    <key>CLAUDE_CONFIG_DIR</key><string>${x(getClaudeDir())}</string>\n    <key>HOME</key>");
    expect(transformInlineBuilder(out).changes).toBe(0);
  });
});

describe("gates", () => {
  const dict = (inner: string) => `<key>EnvironmentVariables</key><dict>${inner}</dict>`;

  test("serviceGates passes a complete template, renderer and builder", () => {
    const t = put("ok/com.lifeos.ok.plist.template", `<string>{{CLAUDE_DIR}}/x</string>${dict("<key>CLAUDE_CONFIG_DIR</key><string>{{CLAUDE_DIR}}</string>")}`);
    const r = put("ok/Install.ts", `const T = "com.lifeos.ok.plist.template";\nt.replaceAll("{{CLAUDE_DIR}}", c).replaceAll("{{HOME}}", h);`);
    const b = put("ok/Builder.ts", "`<key>CLAUDE_CONFIG_DIR</key>`");
    expect(serviceGates([t], [r], [b], scratch)).toEqual([]);
  });

  test("serviceGates names each way the launchd path can fall back to ~/.claude", () => {
    const leak = put("bad/com.lifeos.leak.plist.template", `<string>{{HOME}}/.claude/x</string>${dict("")}`);
    const noDict = put("bad/com.lifeos.nodict.plist.template", `<string>{{CLAUDE_DIR}}/x</string>`);
    const dup = put("bad/com.lifeos.dup.plist.template", dict("<key>CLAUDE_CONFIG_DIR</key><string>{{CLAUDE_DIR}}</string>{{EXTRA_ENV}}"));
    const dupR = put("bad/InstallDup.ts", `"com.lifeos.dup.plist.template"; extra.push(["CLAUDE_CONFIG_DIR", r]); t.replaceAll("{{HOME}}", h);`);
    const stale = put("bad/InstallNoDict.ts", `"com.lifeos.nodict.plist.template"; const CLAUDE_DIR = 1; t.replaceAll("{{HOME}}", h);`);
    const builder = put("bad/Builder.ts", "`<key>PATH</key>`");
    const fails = serviceGates([leak, noDict, dup], [dupR, stale], [builder], scratch).join("\n");
    expect(fails).toContain("com.lifeos.leak.plist.template: renders a /.claude path");
    expect(fails).toContain("com.lifeos.leak.plist.template: EnvironmentVariables has no CLAUDE_CONFIG_DIR");
    expect(fails).toContain("com.lifeos.nodict.plist.template: no EnvironmentVariables dict");
    expect(fails).toContain("InstallNoDict.ts: renders com.lifeos.nodict.plist.template without filling CLAUDE_DIR");
    expect(fails).toContain("com.lifeos.dup.plist.template: CLAUDE_CONFIG_DIR in the template and in its renderer's EXTRA_ENV duplicates the key");
    expect(fails).toContain("Builder.ts: inline plist has no CLAUDE_CONFIG_DIR");
  });

  test("copyDrift reports a differing twin and ignores SKILL.md and one-sided files", () => {
    put("drift/root/Tools/A.ts", "a");
    put("drift/root/Tools/B.ts", "b");
    put("drift/nested/Tools/A.ts", "a");
    put("drift/nested/Tools/B.ts", "changed");
    put("drift/nested/Tools/OnlyHere.ts", "x");
    put("drift/root/SKILL.md", "1");
    put("drift/nested/SKILL.md", "2");
    expect(copyDrift(join(scratch, "drift/root"), join(scratch, "drift/nested"))).toEqual(["Tools/B.ts differs from its twin"]);
  });

  test("baselineGate blocks zero-tolerance literals, new literals and ceilings left too high", () => {
    const payload = join(scratch, "payload");
    put("payload/hooks/a.ts", `const r = join(homedir(), ".claude");`);
    put("payload/hooks/exempt.ts", `const r = join(homedir(), ".claude");`);
    put("payload/LIFEOS/X/over.ts", `const r = join(homedir(), ".claude");`);
    put("payload/LIFEOS/X/high.ts", `const r = join(homedir(), ".claude");`);
    const baseline = put("baseline.json", JSON.stringify({ privateSkills: 5, files: { "LIFEOS/X/high.ts": 3 } }));
    expect(baselineGate(payload, baseline, new Set(["hooks/exempt.ts"]))).toEqual([
      "hooks/a.ts:1: config-root literal in zero-tolerance scope",
      "baseline: LIFEOS/X/over.ts has 1 literal(s), ceiling 0",
      "baseline: LIFEOS/X/high.ts ceiling 3 can drop to 1",
    ]);
  });
});
