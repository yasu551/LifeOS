import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRootWriteDenies, rebaseConfigRootRules } from "../LifeOS/Tools/lib/env-expand";
import { expandEnvHomeReferences, rebaseConfigRootRules as mergeCopy, unrebaseConfigRootRules } from "../LifeOS/install/LIFEOS/TOOLS/MergeSettings";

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
      expect(t.permissions.deny).toEqual([...before.permissions.deny, ...defaultRootWriteDenies(HOME)]);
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
    expect(s.permissions.deny).toEqual(["Bash(x)", "Bash(x)", { a: 1 }, ...defaultRootWriteDenies(HOME)]);
  });

  test("denies writes into the default root under any other root, and only there", () => {
    const denies = defaultRootWriteDenies(HOME);
    for (const root of [`${HOME}/.claude-max`, "/srv/cfg", HOME]) {
      const deny = rebased(root).permissions.deny;
      expect(denies.filter((r) => !deny.includes(r))).toEqual([]);
    }
    expect(denies).toContain("Edit(~/.claude/**)");
    expect(denies).toContain("Bash(sort *~/.claude/*)");
    expect(denies).toContain("Bash(find *$HOME/.claude)");
    expect(denies).toContain("Bash(yq *${HOME}/.claude/*)");
    expect(denies).toContain(`Bash(tee *${HOME}/.claude/*)`);
    expect(rebased(`${HOME}/.claude`).permissions.deny).not.toContain("Edit(~/.claude/**)");
    expect(rebased(`${HOME}/.claude/profiles/work`).permissions.deny).not.toContain("Edit(~/.claude/**)");
  });

  test("the write denies catch writes into the default root and leave the install's own root alone", () => {
    // A model of the documented Bash rule matching: `*` matches any text, and a rule matches the whole command.
    const bashDenies = strings(rebased(`${HOME}/.claude-max`).permissions.deny)
      .filter((r) => r.startsWith("Bash("))
      .map((r) => new RegExp("^" + r.slice(5, -1).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$"));
    const denied = (cmd: string) => bashDenies.some((re) => re.test(cmd));
    for (const cmd of ["cp x ~/.claude/settings.json", "tee $HOME/.claude/CLAUDE.md", "mv a /Users/u/.claude", "mkdir -p ~/.claude/LIFEOS/MEMORY", "sed -i s/a/b/ ${HOME}/.claude/x", "ln -s a ~/.claude/hooks/x", "touch ~/.claude/x", "chmod 600 /Users/u/.claude/.env"])
      expect([cmd, denied(cmd)]).toEqual([cmd, true]);
    for (const cmd of ["sort -o ~/.claude/x y", "uniq y $HOME/.claude/x", "yq -i .a=1 ~/.claude/x.yaml", "xxd -r y ~/.claude/x", "say -o ~/.claude/x.aiff hi", "tree -o ~/.claude/x", "find ~/.claude/x -delete"])
      expect([cmd, denied(cmd)]).toEqual([cmd, true]);
    for (const cmd of ["cp x ~/.claude-max/settings.json", "mkdir -p ~/.claude-max/LIFEOS", "tee /Users/u/.claude-max/x", "cp x ./.claude/settings.json", "cp x ~/.claude.json", "touch ~/.claude-maxx"])
      expect([cmd, denied(cmd)]).toEqual([cmd, false]);
  });

  test("WRITE_COMMANDS covers every command the shipped allow list runs unscoped that can write a file", () => {
    // Classifying a new unscoped allow here is the point: a write command must join WRITE_COMMANDS.
    const READS_ONLY = ["basename", "bat", "cat", "cd", "cmp", "column", "comm", "cut", "date", "diff", "dig", "dirname", "disown", "egrep", "expr", "eza", "false", "fd", "fgrep", "file", "grep", "groups", "head", "hexdump", "host", "htop", "id", "jq", "less", "ls", "lsof", "md5", "md5sum", "more", "nslookup", "od", "paste", "pbcopy", "pbpaste", "ping", "ps", "pwd", "readlink", "realpath", "rg", "seq", "sha256sum", "shasum", "sleep", "stat", "tail", "test", "top", "tr", "true", "type", "uname", "uptime", "wait", "wc", "which", "whoami", "whois"];
    // echo/printf write only through redirects (Edit covers them); the rest write without naming the path or run code: known gaps.
    const NOT_COVERED = ["awk", "bun", "echo", "git", "interceptor", "launchctl", "printf"];
    const writes = new Set(defaultRootWriteDenies(HOME).filter((r) => r.startsWith("Bash(")).map((r) => r.slice(5).split(" ")[0]));
    const unscoped = [...new Set(strings(template().permissions.allow).filter((r) => r.startsWith("Bash(")).map((r) => r.slice(5).split(/[ :)]/)[0]))];
    expect(unscoped.filter((c) => !writes.has(c) && !READS_ONLY.includes(c) && !NOT_COVERED.includes(c))).toEqual([]);
    expect([...writes].filter((c) => !unscoped.includes(c))).toEqual([]);
  });

  test("the MergeSettings copy is the same code as the installer's", () => {
    const body = (file: string) => {
      const src = readFileSync(file, "utf8");
      return src.slice(src.indexOf("const DEFAULT_ROOT"), src.indexOf("\n}\n", src.indexOf("export function rebaseConfigRootRules")))
        .replace(/^\/\*\*.*\*\/$/gm, "");
    };
    expect(body(join(LIFEOS, "install", "LIFEOS", "TOOLS", "MergeSettings.ts"))).toBe(body(join(LIFEOS, "Tools", "lib", "env-expand.ts")));
    for (const root of [`${HOME}/.claude`, `${HOME}/.claude-max`, "/srv/cfg", HOME]) expect(rebased(root, mergeCopy)).toEqual(rebased(root));
  });
});

describe("unrebaseConfigRootRules", () => {
  test("gives back the template for every root, too broad ones included", () => {
    for (const root of [`${HOME}/.claude`, `${HOME}/.claude-max`, `${HOME}/.claude/profiles/work`, "/srv/cfg"]) {
      const t = rebased(root);
      unrebaseConfigRootRules(t, HOME, root);
      expect(t).toEqual(template());
    }
    for (const root of [HOME, "/"]) {
      const t = rebased(root);
      t.permissions.allow.push(`Read(/${HOME}/notes/**)`, "Bash(cat /etc/hosts)");
      unrebaseConfigRootRules(t, HOME, root);
      expect(t.permissions.deny).toEqual(template().permissions.deny);
      expect(t.permissions.allow).toContain(`Read(/${HOME}/notes/**)`);
      expect(t.permissions.allow).toContain("Bash(cat /etc/hosts)");
    }
  });

  test("leaves a rule alone when the root only appears inside another path, and keeps the dotted end", () => {
    const t = rebased("/srv/cfg");
    t.permissions.allow.push("Bash(cat /mnt/srv/cfg/*)");
    t.permissions.deny.push("Bash(rm -rf /mnt/srv/cfg)");
    t.autoMode.environment.push("Everything the user keeps in ~/.claude.");
    const max = rebased(`${HOME}/.claude-max`);
    max.permissions.allow.push("Bash(ls ~/.claude.)");
    rebaseConfigRootRules(t, HOME, "/srv/cfg");
    unrebaseConfigRootRules(t, HOME, "/srv/cfg");
    unrebaseConfigRootRules(max, HOME, `${HOME}/.claude-max`);
    expect(t.permissions.allow).toContain("Bash(cat /mnt/srv/cfg/*)");
    expect(t.permissions.deny).toContain("Bash(rm -rf /mnt/srv/cfg)");
    expect(t.autoMode.environment).toContain("Everything the user keeps in ~/.claude.");
    expect(max.permissions.allow).toContain("Bash(ls ~/.claude.)");
  });

  test("treats /.claude as the default root when home is /", () => {
    const t = template();
    rebaseConfigRootRules(t, "/", "/.claude");
    expect(t).toEqual(template());
  });

  test("keeps a user's own write deny at a root inside ~/.claude", () => {
    const root = `${HOME}/.claude/profiles/work`;
    const t = rebased(root);
    t.permissions.deny.push("Bash(cp *~/.claude/*)");
    unrebaseConfigRootRules(t, HOME, root);
    expect(t.permissions.deny).toContain("Bash(cp *~/.claude/*)");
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
    expect(s.permissions.deny).toContain("Edit(~/.claude/**)");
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

  test("InstallSettings recognises an unnormalised spelling of the default root", () => {
    const { home, work, run } = setup();
    rmSync(join(work, "settings.json"), { force: true });
    expect(run([join(LIFEOS, "Tools", "InstallSettings.ts"), "--config-root", `${home}//.claude/.`, "--skill-root", LIFEOS, "--apply"], work).exitCode).toBe(0);
    const s = read(join(work, "settings.json"));
    expect(s.permissions.allow).toContain("Edit(~/.claude/**)");
    expect(s.permissions.deny).not.toContain("Edit(~/.claude/**)");
  });

  test("deleting one of the root's write denies by hand does not stop the merge", () => {
    const { settings, user, merge } = setup();
    mergesCleanly(merge());
    edit(settings, (s) => { s.permissions.deny = s.permissions.deny.filter((r: string) => r !== "Bash(cp *~/.claude/*)"); });
    mergesCleanly(merge());
    mergesCleanly(merge());
    expect(read(user)).toEqual({});
    expect(read(settings).permissions.deny).toContain("Bash(cp *~/.claude/*)");
  });

  test("a pinned array in a shared overlay carries none of the Max root's rules into the work install", () => {
    const { root, work, settings, user, merge } = setup();
    mergesCleanly(merge());
    const dropped = template().permissions.deny[0];
    edit(settings, (s) => {
      s.permissions.deny = s.permissions.deny.filter((r: string) => r !== dropped);
      s.permissions.allow = s.permissions.allow.filter((r: string) => r !== "Bash(cat:*)");
    });
    mergesCleanly(merge());
    const overlay = read(user);
    expect(Array.isArray(overlay.permissions.deny)).toBe(true);
    expect([...strings(overlay.permissions.deny), ...strings(overlay.permissions.allow)].filter((r) => r.includes(".claude-max"))).toEqual([]);
    expect(strings(overlay.permissions.deny).filter((r) => defaultRootWriteDenies(join(root, "..")).includes(r))).toEqual([]);
    expect(overlay.permissions.allow).toContain("Edit(~/.claude/**)");
    const maxOut = read(settings);
    expect(maxOut.permissions.deny).not.toContain(dropped);
    expect(maxOut.permissions.allow).not.toContain("Bash(cat:*)");
    expect(maxOut.permissions.deny).toContain("Edit(~/.claude/**)");
    expect(maxOut.permissions.allow).toContain("Edit(~/.claude-max/**)");
    mergesCleanly(merge());
    expect(read(settings)).toEqual(maxOut);
    copyFileSync(user, join(work, "LIFEOS", "USER", "CONFIG", "settings.user.json"));
    mergesCleanly(merge(work, work));
    const workOut = read(join(work, "settings.json"));
    expect(workOut.permissions.deny).not.toContain("Edit(~/.claude/**)");
    expect(workOut.permissions.allow).toContain("Edit(~/.claude/**)");
    expect(strings(workOut.permissions.deny).filter((r) => r.includes(".claude-max"))).toEqual([]);
  });

  test("deleting only the original of a deny the root copies does not stop the merge", () => {
    const { settings, user, merge } = setup();
    mergesCleanly(merge());
    edit(settings, (s) => { s.permissions.deny = s.permissions.deny.filter((r: string) => r !== "Bash(cat ~/.claude/.env)"); });
    mergesCleanly(merge());
    expect(read(user)).toEqual({});
    expect(read(settings).permissions.deny).toContain("Bash(cat ~/.claude/.env)");
  });

  test("a rule put back by hand after a pin is never silently dropped, at the default root and at Max", () => {
    for (const which of ["work", "max"] as const) {
      const s0 = setup();
      const r = which === "work" ? s0.work : s0.root;
      const out = join(r, "settings.json");
      const merge = () => s0.merge(r, r);
      mergesCleanly(merge());
      edit(out, (s) => { s.permissions.deny = s.permissions.deny.filter((x: string) => !/^Bash\(rm -rf ~\/\.claude(-max)?\)$/.test(x)); });
      mergesCleanly(merge());
      expect(read(out).permissions.deny).not.toContain("Bash(rm -rf ~/.claude)");
      edit(out, (s) => s.permissions.deny.push("Bash(rm -rf ~/.claude)"));
      merge();
      merge();
      expect(read(out).permissions.deny).toContain("Bash(rm -rf ~/.claude)");
    }
  });

  test("a user's own write deny at a root inside ~/.claude is backported and kept", () => {
    const { settings, user, merge } = setup(".claude/profiles/work");
    mergesCleanly(merge());
    edit(settings, (s) => s.permissions.deny.push("Bash(cp *~/.claude/*)"));
    mergesCleanly(merge());
    mergesCleanly(merge());
    expect(read(user).permissions.deny).toEqual({ __merge: "append", values: ["Bash(cp *~/.claude/*)"] });
    expect(read(settings).permissions.deny).toContain("Bash(cp *~/.claude/*)");
  });

  test("a hand-added allow rule in its ~/.claude form merges without refusing", () => {
    const { settings, merge } = setup();
    mergesCleanly(merge());
    edit(settings, (s) => {
      s.permissions.allow.push("Edit(~/.claude/**)");
      s.autoMode.allow.push(template().autoMode.allow.find((r: string) => namesDefaultRoot(r)));
    });
    mergesCleanly(merge());
    mergesCleanly(merge());
  });

  test("a write deny the user puts in ask or hard_deny is kept, and ask still gains the moved copy", () => {
    const { settings, user, merge } = setup();
    write(user, { permissions: { ask: { __merge: "append", values: ["Edit(~/.claude/**)"] } } });
    mergesCleanly(merge());
    expect(read(settings).permissions.ask).toContain("Edit(~/.claude-max/**)");
    edit(settings, (s) => {
      s.autoMode.hard_deny.push("Bash(cp *~/.claude/*)");
      s.permissions.ask.push("Bash(foo:*)");
    });
    mergesCleanly(merge());
    mergesCleanly(merge());
    expect(read(user).permissions.ask).toEqual({ __merge: "append", values: ["Edit(~/.claude/**)", "Bash(foo:*)"] });
    expect(read(settings).autoMode.hard_deny).toContain("Bash(cp *~/.claude/*)");
  });

  test("a write deny carried by the overlay survives a pin, for the work install too", () => {
    const { work, settings, user, merge } = setup();
    write(user, { permissions: { deny: { __merge: "append", values: ["Bash(cp *~/.claude/*)"] } } });
    mergesCleanly(merge());
    edit(settings, (s) => { s.permissions.deny = s.permissions.deny.filter((r: string) => r !== template().permissions.deny[0]); });
    mergesCleanly(merge());
    const overlay = read(user);
    expect(Array.isArray(overlay.permissions.deny)).toBe(true);
    expect(overlay.permissions.deny).toContain("Bash(cp *~/.claude/*)");
    expect(overlay.permissions.deny).not.toContain("Bash(mv *~/.claude/*)");
    copyFileSync(user, join(work, "LIFEOS", "USER", "CONFIG", "settings.user.json"));
    mergesCleanly(merge(work, work));
    expect(read(join(work, "settings.json")).permissions.deny).toContain("Bash(cp *~/.claude/*)");
  });

  test("a rule naming ~/.claude glued to a flag stays in that form through a backport", () => {
    const { settings, user, merge } = setup();
    write(user, { permissions: { allow: { __merge: "append", values: ["Bash(curl -o~/.claude/f *)"] }, deny: { __merge: "append", values: ["Bash(tar -C~/.claude x)"] } } });
    mergesCleanly(merge());
    edit(settings, (s) => { s.permissions.allow.push("Bash(foo:*)"); s.permissions.deny.push("Bash(bar:*)"); });
    mergesCleanly(merge());
    expect(JSON.stringify(read(user))).not.toContain(".claude-max");
    expect(read(user).permissions.allow.values).toContain("Bash(curl -o~/.claude/f *)");
  });

  test("an overlay write deny also deleted from settings.json stays an append, not a pin", () => {
    const { settings, user, merge } = setup();
    mergesCleanly(merge());
    write(user, { permissions: { deny: { __merge: "append", values: ["Bash(cp *~/.claude/*)"] } } });
    edit(settings, (s) => { s.permissions.deny = s.permissions.deny.filter((r: string) => r !== "Bash(cp *~/.claude/*)"); });
    mergesCleanly(merge());
    expect(read(user)).toEqual({ permissions: { deny: { __merge: "append", values: ["Bash(cp *~/.claude/*)"] } } });
    expect(read(settings).permissions.deny).toContain("Bash(cp *~/.claude/*)");
  });

  test("an overlay write deny deleted from settings.json alongside another deny edit stays in the overlay", () => {
    const { work, settings, user, merge } = setup();
    write(user, { permissions: { deny: { __merge: "append", values: ["Bash(cp *~/.claude/*)"] } } });
    mergesCleanly(merge());
    edit(settings, (s) => { s.permissions.deny = [...s.permissions.deny.filter((r: string) => r !== "Bash(cp *~/.claude/*)"), "Bash(bar:*)"]; });
    mergesCleanly(merge());
    expect(read(user).permissions.deny.__merge).toBe("append");
    expect(read(user).permissions.deny.values.toSorted()).toEqual(["Bash(bar:*)", "Bash(cp *~/.claude/*)"]);
    copyFileSync(user, join(work, "LIFEOS", "USER", "CONFIG", "settings.user.json"));
    mergesCleanly(merge(work, work));
    expect(read(join(work, "settings.json")).permissions.deny).toContain("Bash(cp *~/.claude/*)");
  });

  test("a hand-added deny on writes into the install's own root is kept", () => {
    const { settings, user, merge } = setup();
    mergesCleanly(merge());
    edit(settings, (s) => s.permissions.deny.push("Bash(cp *~/.claude-max/*)"));
    mergesCleanly(merge());
    mergesCleanly(merge());
    expect(read(user).permissions.deny).toEqual({ __merge: "append", values: ["Bash(cp *~/.claude-max/*)"] });
    expect(read(settings).permissions.deny).toContain("Bash(cp *~/.claude-max/*)");
  });

  test("SettingsBackport without a snapshot skips before reading a malformed overlay", () => {
    const { root, settings, user, run } = setup();
    write(settings, template());
    write(user, { permissions: { allow: { __merge: "bogus" } } });
    expect(run([join(LIFEOS, "install", "LIFEOS", "TOOLS", "SettingsBackport.ts")], root).exitCode).toBe(0);
  });

  test("rules from the overlay and hand edits reach the overlay in their ~/.claude form only", () => {
    const { settings, user, merge } = setup();
    write(user, { permissions: { allow: { __merge: "append", values: ["Bash(ls ~/.claude/notes)"] }, deny: { __merge: "append", values: ["Bash(rm ~/.claude/notes)"] } } });
    mergesCleanly(merge());
    edit(settings, (s) => {
      s.permissions.allow.push("Bash(foo:*)");
      s.permissions.deny = s.permissions.deny.filter((x: string) => x !== template().permissions.deny[0]);
    });
    mergesCleanly(merge());
    mergesCleanly(merge());
    const overlay = JSON.stringify(read(user));
    expect(overlay).not.toContain(".claude-max");
    expect(overlay).toContain("Bash(ls ~/.claude/notes)");
    expect(overlay).toContain("Bash(rm ~/.claude/notes)");
    const out = read(settings);
    expect(out.permissions.allow).toContain("Bash(ls ~/.claude-max/notes)");
    expect(out.permissions.deny).toContain("Bash(rm ~/.claude/notes)");
    expect(out.permissions.deny).toContain("Bash(rm ~/.claude-max/notes)");
  });

  test("MergeSettings takes the root from --output, not from CLAUDE_CONFIG_DIR", () => {
    const { root, work, merge } = setup();
    mergesCleanly(merge(work, root));
    const out = read(join(work, "settings.json"));
    expect(out.env.LIFEOS_DIR).toBe(join(work, "LIFEOS"));
    expect(out.permissions.allow).toContain("Edit(~/.claude/**)");
    expect(out.permissions.allow).not.toContain("Edit(~/.claude-max/**)");
    expect(out.permissions.deny).not.toContain("Edit(~/.claude/**)");
    mergesCleanly(merge());
    expect(read(join(root, "settings.json")).permissions.deny).toContain("Edit(~/.claude/**)");
  });
});
