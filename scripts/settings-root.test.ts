import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rebaseConfigRootRules } from "../LifeOS/Tools/lib/env-expand";
import { expandEnvHomeReferences, rebaseConfigRootRules as mergeCopy } from "../LifeOS/install/LIFEOS/TOOLS/MergeSettings";

const LIFEOS = join(import.meta.dir, "..", "LifeOS");
const TEMPLATE = join(LIFEOS, "install", "settings.system.json");
const HOME = "/Users/u";
const template = () => JSON.parse(readFileSync(TEMPLATE, "utf8"));
const rebased = (root: string, fn = rebaseConfigRootRules) => { const t = template(); fn(t, HOME, root); return t; };
const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []);
const allowSide = (t: any) => [...strings(t.permissions.allow), ...strings(t.autoMode.allow), ...strings(t.autoMode.environment)];
const namesDefaultRoot = (s: string) => s.includes("~/.claude/") || s.includes("~/.claude)") || s.endsWith("~/.claude");
const again = (t: unknown, root: string) => { const c = JSON.parse(JSON.stringify(t)); rebaseConfigRootRules(c, HOME, root); return c; };

const scratch = mkdtempSync(join(tmpdir(), "settings-root-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("rebaseConfigRootRules", () => {
  test("is the identity under the default root, trailing slash included", () => {
    expect(rebased(`${HOME}/.claude`)).toEqual(template());
    expect(rebased(`${HOME}/.claude/`)).toEqual(template());
  });

  test("moves every allow-side rule off the default root and keeps the counts", () => {
    const t = rebased(`${HOME}/.claude-max`);
    const before = template();
    expect(allowSide(t).filter(namesDefaultRoot)).toEqual([]);
    expect(t.permissions.allow).toContain("Edit(~/.claude-max/**)");
    expect(t.permissions.allow).toContain("Bash(bun ~/.claude-max/:*)");
    expect(t.permissions.allow).toHaveLength(before.permissions.allow.length);
    expect(t.autoMode.allow).toHaveLength(before.autoMode.allow.length);
    expect(t.autoMode.environment).toHaveLength(before.autoMode.environment.length);
  });

  test("keeps deny-side rules and adds the moved copy", () => {
    const t = rebased(`${HOME}/.claude-max`);
    expect(t.permissions.deny).toContain("Bash(cat ~/.claude/.env)");
    expect(t.permissions.deny).toContain("Bash(cat ~/.claude-max/.env)");
    expect(t.permissions.deny).toContain("Bash(rm -rf ~/.claude)");
    expect(t.permissions.deny).toContain("Bash(rm -rf ~/.claude-max)");
    expect(t.permissions.ask).toContain("Read(~/.claude/.env)");
    expect(t.permissions.ask).toContain("Read(~/.claude-max/.env)");
    expect(t.autoMode.hard_deny).toContain("Bash(rm -rf ~/.claude*)");
    expect(t.autoMode.hard_deny).toContain("Bash(rm -rf ~/.claude-max*)");
  });

  test("uses //abs for Read/Edit and /abs elsewhere outside home", () => {
    const t = rebased("/srv/cfg");
    expect(t.permissions.allow).toContain("Edit(//srv/cfg/**)");
    expect(t.permissions.allow).toContain("Bash(bun /srv/cfg/:*)");
    expect(t.permissions.deny).toContain("Bash(cat /srv/cfg/.env)");
    expect(t.permissions.ask).toContain("Read(//srv/cfg/.env)");
  });

  test("drops allow-side rules instead of widening them to a root at or above home", () => {
    for (const root of [HOME, `${HOME}/`, "/Users", "/"]) {
      const t = rebased(root);
      const before = template();
      expect(allowSide(t).filter(namesDefaultRoot)).toEqual([]);
      expect(t.permissions.allow).not.toContain("Edit(~/**)");
      expect(strings(t.permissions.allow).some((s) => s.startsWith("Edit(//"))).toBe(before.permissions.allow.some((s: string) => s.startsWith("Edit(//")));
      expect(t.permissions.allow.length).toBeLessThan(before.permissions.allow.length);
      expect(t.permissions.deny).toEqual(before.permissions.deny);
      expect(t.autoMode.hard_deny).toEqual(before.autoMode.hard_deny);
    }
  });

  test("is idempotent for every kind of root, including one inside ~/.claude", () => {
    for (const root of [`${HOME}/.claude-max`, `${HOME}/.claude/profiles/work`, "/srv/cfg", HOME]) {
      const once = rebased(root);
      expect(again(once, root)).toEqual(once);
    }
    const nested = rebased(`${HOME}/.claude/profiles/work`);
    expect(nested.permissions.allow).toContain("Edit(~/.claude/profiles/work/**)");
    expect(nested.permissions.deny).toContain("Bash(cat ~/.claude/profiles/work/.env)");
  });

  test("a root inside ~/.claude still moves rules whose path only starts with the root's name", () => {
    const s = { permissions: { allow: ["Edit(~/.claude/xyz/**)", "Edit(~/.claude/x.y)", "Edit(~/.claude/x/**)"], deny: ["Read(~/.claude/xyz/secret)"] } };
    rebaseConfigRootRules(s, HOME, `${HOME}/.claude/x`);
    expect(s.permissions.allow).toEqual(["Edit(~/.claude/x/xyz/**)", "Edit(~/.claude/x/x.y)", "Edit(~/.claude/x/**)"]);
    expect(s.permissions.deny).toEqual(["Read(~/.claude/xyz/secret)", "Read(~/.claude/x/xyz/secret)"]);
    const pro = rebased(`${HOME}/.claude/pro`);
    expect(pro.permissions.deny).toContain("Edit(~/.claude/pro/projects/**/memory/**)");
  });

  test("passes non-strings through and keeps unrelated duplicates", () => {
    const s = { permissions: { allow: [1, null, "Edit(~/.claude/x)"], deny: ["Bash(x)", "Bash(x)", { a: 1 }] } };
    rebaseConfigRootRules(s, HOME, `${HOME}/.claude-max`);
    expect(s.permissions.allow).toEqual([1, null, "Edit(~/.claude-max/x)"]);
    expect(s.permissions.deny).toEqual(["Bash(x)", "Bash(x)", { a: 1 }]);
  });

  test("the MergeSettings copy is the same code as the installer's", () => {
    const body = (file: string) => {
      const src = readFileSync(file, "utf8");
      return src.slice(src.indexOf("const DEFAULT_ROOT"), src.indexOf("\n}\n", src.indexOf("export function rebaseConfigRootRules")))
        .replace(/^\/\*\*.*\*\/$/m, "");
    };
    expect(body(join(LIFEOS, "install", "LIFEOS", "TOOLS", "MergeSettings.ts"))).toBe(body(join(LIFEOS, "Tools", "lib", "env-expand.ts")));
    for (const root of [`${HOME}/.claude`, `${HOME}/.claude-max`, "/srv/cfg", HOME]) expect(rebased(root, mergeCopy)).toEqual(rebased(root));
  });
});

describe("expandEnvHomeReferences", () => {
  test("rebases values under $HOME/.claude onto the config root and expands the rest", () => {
    const s = { env: { A: "$HOME/.claude/LIFEOS", B: "${HOME}/.claude", C: "~/.claude/x", D: "$HOME/.claude-max/x", E: "$HOME/Projects", F: "1" } };
    expandEnvHomeReferences(s, HOME, `${HOME}/.claude-max/`);
    expect(s.env).toEqual({ A: `${HOME}/.claude-max/LIFEOS`, B: `${HOME}/.claude-max`, C: `${HOME}/.claude-max/x`, D: `${HOME}/.claude-max/x`, E: `${HOME}/Projects`, F: "1" });
  });
});

describe("the settings CLIs under a non-default root", () => {
  let n = 0;
  const read = (f: string) => JSON.parse(readFileSync(f, "utf8"));
  const write = (f: string, v: unknown) => writeFileSync(f, JSON.stringify(v, null, 2) + "\n");
  const edit = (f: string, fn: (s: any) => void) => { const s = read(f); fn(s); write(f, s); };
  /** A fresh HOME holding a work root and a Max root, each with both settings layers. */
  const setup = (rootName = ".claude-max") => {
    const home = join(scratch, `h${n++}`);
    const root = join(home, rootName);
    const userPath = (r: string) => join(r, "LIFEOS", "USER", "CONFIG", "settings.user.json");
    for (const r of [root, join(home, ".claude")]) {
      mkdirSync(join(r, "LIFEOS", "USER", "CONFIG"), { recursive: true });
      mkdirSync(join(r, "LIFEOS", "MEMORY", "STATE"), { recursive: true });
      copyFileSync(TEMPLATE, join(r, "settings.system.json"));
      writeFileSync(userPath(r), "{}\n");
    }
    const run = (args: string[], configDir = root) =>
      Bun.spawnSync(["bun", ...args], { env: { HOME: home, PATH: process.env.PATH ?? "", CLAUDE_CONFIG_DIR: configDir }, stdout: "pipe", stderr: "pipe" });
    const merge = (r = root, configDir = root) =>
      run([join(LIFEOS, "install", "LIFEOS", "TOOLS", "MergeSettings.ts"), "--system", join(r, "settings.system.json"), "--user", userPath(r), "--output", join(r, "settings.json")], configDir);
    return { home, root, work: join(home, ".claude"), settings: join(root, "settings.json"), user: userPath(root), snapshot: join(root, "LIFEOS", "MEMORY", "STATE", "settings-merge-snapshot.json"), run, merge };
  };
  const mergesCleanly = (res: ReturnType<typeof Bun.spawnSync>) => {
    expect(res.stderr.toString()).not.toContain("refusing");
    expect(res.exitCode).toBe(0);
  };

  test("InstallSettings writes the moved rules and Uninstall recognises all of them", () => {
    const { home, run } = setup();
    const fresh = join(home, "fresh");
    mkdirSync(fresh, { recursive: true });
    expect(run([join(LIFEOS, "Tools", "InstallSettings.ts"), "--config-root", fresh, "--skill-root", LIFEOS, "--apply"], fresh).exitCode).toBe(0);
    const s = read(join(fresh, "settings.json"));
    expect(s.permissions.allow).toContain("Edit(~/fresh/**)");
    expect(s.env.LIFEOS_DIR).toBe(join(fresh, "LIFEOS"));
    const plan = JSON.parse(run([join(LIFEOS, "Tools", "Uninstall.ts"), "--config-root", fresh, "--skill-root", LIFEOS, "--home", home, "--purge-user"], fresh).stdout.toString());
    expect(plan.settings.removeAllow).toBe(s.permissions.allow.length);
    expect(plan.settings.removeKeys).toContain("autoMode");
    expect(plan.settings.keepModified).toEqual([]);
  });

  test("MergeSettings survives hand edits to permissions and autoMode, backporting only the edits", () => {
    const { settings, user, merge } = setup();
    mergesCleanly(merge());
    edit(settings, (s) => {
      s.permissions.allow.push("Bash(foo:*)");
      s.permissions.deny.push("Bash(bar:*)");
      s.autoMode.hard_deny.push("Bash(zzz*)");
    });
    mergesCleanly(merge());
    expect(read(user)).toEqual({
      permissions: { allow: { __merge: "append", values: ["Bash(foo:*)"] }, deny: { __merge: "append", values: ["Bash(bar:*)"] } },
      autoMode: { hard_deny: { __merge: "append", values: ["Bash(zzz*)"] } },
    });
    const out = read(settings);
    expect(out.permissions.allow).toContain("Bash(foo:*)");
    expect(new Set(out.permissions.allow).size).toBe(out.permissions.allow.length);
    expect(allowSide(out).filter(namesDefaultRoot)).toEqual([]);
    mergesCleanly(merge());
    expect(read(settings)).toEqual(out);
  });

  test("an overlay already carrying a moved rule leaves no duplicate and hand edits still merge", () => {
    const { settings, user, merge } = setup();
    write(user, { permissions: { allow: { __merge: "append", values: ["Edit(~/.claude-max/**)"] } } });
    mergesCleanly(merge());
    const allow = read(settings).permissions.allow as string[];
    expect(allow.filter((r) => r === "Edit(~/.claude-max/**)")).toHaveLength(1);
    edit(settings, (s) => s.permissions.allow.push("Bash(foo:*)"));
    mergesCleanly(merge());
    mergesCleanly(merge());
    expect(read(settings).permissions.allow).toContain("Bash(foo:*)");
  });

  test("a snapshot written before the move, plus a hand edit, migrates instead of refusing", () => {
    const { home, settings, snapshot, merge } = setup();
    const old = template();
    for (const [k, v] of Object.entries(old.env as Record<string, string>)) old.env[k] = v.replace(/^\$HOME/, home);
    write(settings, old);
    write(snapshot, old);
    edit(settings, (s) => s.permissions.allow.push("Bash(foo:*)"));
    mergesCleanly(merge());
    mergesCleanly(merge());
    const out = read(settings);
    expect(out.permissions.allow).toContain("Bash(foo:*)");
    expect(allowSide(out).filter(namesDefaultRoot)).toEqual([]);
    expect(out.env.LIFEOS_DIR).toBe(join(home, ".claude-max", "LIFEOS"));
  });

  test("an unnormalised CLAUDE_CONFIG_DIR still backports hand edits", () => {
    const { home, root, settings, run } = setup();
    const odd = `${home}//.claude-max/.`;
    const merge = () => run([join(LIFEOS, "install", "LIFEOS", "TOOLS", "MergeSettings.ts"), "--system", join(root, "settings.system.json"), "--user", join(root, "LIFEOS", "USER", "CONFIG", "settings.user.json"), "--output", settings], odd);
    mergesCleanly(merge());
    edit(settings, (s) => s.permissions.allow.push("Bash(foo:*)"));
    mergesCleanly(merge());
    mergesCleanly(merge());
  });

  test("MergeSettings takes the root from --output, not from CLAUDE_CONFIG_DIR", () => {
    const { root, work, merge } = setup();
    mergesCleanly(merge(work, root));
    const out = read(join(work, "settings.json"));
    expect(out.env.LIFEOS_DIR).toBe(join(work, "LIFEOS"));
    expect(out.permissions.allow).toContain("Edit(~/.claude/**)");
    expect(out.permissions.allow).not.toContain("Edit(~/.claude-max/**)");
  });
});
