/**
 * env-expand — the write-time transforms for the payload's settings: `env` values and the rules naming ~/.claude.
 *
 * The harness injects env values verbatim with no shell expansion, so InstallSettings
 * expands them when it writes settings.json, and Uninstall applies the same transform
 * to recognise the values it placed. Side-effect free so both can import it.
 */

/** Expand a LEADING $HOME / ${HOME} / ~ path segment. Mid-string refs are left alone. */
export function expandLeadingHome(value: string, home: string): string {
  if (!home) return value;
  if (value === "$HOME" || value === "${HOME}" || value === "~") return home;
  if (value.startsWith("$HOME/")) return home + value.slice("$HOME".length);
  if (value.startsWith("${HOME}/")) return home + value.slice("${HOME}".length);
  if (value.startsWith("~/")) return home + value.slice(1);
  return value;
}

/**
 * The template writes the default config root as `$HOME/.claude`. A value under it is
 * rebased onto the actual config root first (so `--config-root <dir>` moves LIFEOS_DIR
 * with the settings), then any remaining leading home reference is expanded.
 */
export function expandEnvValue(value: string, home: string, configRoot: string): string {
  const m = value.match(/^(?:\$HOME|\$\{HOME\}|~)\/\.claude(?=\/|$)/);
  if (m && configRoot) return configRoot.replace(/\/+$/, "") + value.slice(m[0].length);
  return expandLeadingHome(value, home);
}

const DEFAULT_ROOT = "~/.claude";
// Every command the shipped allow list runs unscoped (`Bash(<cmd>:*)`) that can write a file it is given; a test pins this against that list.
const WRITE_COMMANDS = ["chmod", "cp", "find", "ln", "mkdir", "mv", "say", "sed", "sort", "tee", "touch", "tree", "uniq", "xxd", "yq"];

/** Deny rules for writes into the default root: Edit (built-in edits and redirect targets) plus each write command, in every spelling of the path. */
export function defaultRootWriteDenies(home: string): string[] {
  const spellings = [DEFAULT_ROOT, "$HOME/.claude", "${HOME}/.claude", ...(home ? [home.replace(/\/+$/, "") + "/.claude"] : [])];
  return ["Edit(~/.claude/**)", ...WRITE_COMMANDS.flatMap((c) => spellings.flatMap((p) => [`Bash(${c} *${p}/*)`, `Bash(${c} *${p})`]))];
}

/** How rules naming ~/.claude read under configRoot; null when configRoot is ~/.claude itself. */
export function configRootRewriter(home: string, configRoot: string) {
  const root = configRoot.replace(/\/+$/, "") || "/";
  const h = home.replace(/\/+$/, "");
  const rootAsTilde = home !== "" && root.startsWith(h + "/") ? "~" + root.slice(h.length) : null;
  if (rootAsTilde === DEFAULT_ROOT) return null;
  // A root at or above home would turn `Edit(~/.claude/**)` into the whole home, so its allow rules are dropped instead.
  const tooBroad = root === "/" || (h !== "" && (root === h || h.startsWith(root + "/")));
  const insideSuffix = rootAsTilde?.startsWith(DEFAULT_ROOT + "/") ? rootAsTilde.slice(DEFAULT_ROOT.length) : null;
  // A root inside ~/.claude still starts with it; skip what is already moved so a second pass changes nothing.
  const alreadyMoved = insideSuffix ? `(?!${insideSuffix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[^\\w.-]|$))` : "";
  // Excludes look-alikes such as ~/.claude-max and ~/.claude.json.
  const pattern = String.raw`(?<![\w.~/-])~/\.claude` + alreadyMoved + String.raw`(?![\w-]|\.\w)`;
  return {
    tooBroad,
    insideDefaultRoot: insideSuffix !== null,
    workRootDenies: defaultRootWriteDenies(h),
    namesDefaultRoot: (s: string) => new RegExp(pattern).test(s),
    // Read/Edit outside home need `//abs`: a single `/` anchors at the settings file's directory.
    replaceRoot: (s: string) => s.replace(new RegExp(pattern, "g"), () => rootAsTilde ?? (/^(Read|Edit)\(/.test(s) ? "/" + root : root)),
    restoreRoot: (s: string) => {
      const spelled = rootAsTilde ?? (/^(Read|Edit)\(/.test(s) ? "/" + root : root);
      return s.replace(new RegExp("(?<![\\w.~/-])" + spelled.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + String.raw`(?![\w-]|\.\w)`, "g"), () => DEFAULT_ROOT);
    },
  };
}

/** Rewrites rules naming ~/.claude for configRoot: allow moves, deny keeps and gains the moved copy, plus the write denies unless the root is inside ~/.claude. */
export function rebaseConfigRootRules(settings: Record<string, unknown>, home: string, configRoot: string): void {
  const rw = configRootRewriter(home, configRoot);
  if (!rw) return;
  const replaceAll = (list: unknown[]) => {
    if (rw.tooBroad) return list.filter((x) => typeof x !== "string" || !rw.namesDefaultRoot(x));
    // A moved rule can land on one the overlay already carries in its moved form; keep one.
    const out: unknown[] = [];
    const movedHere = new Set<unknown>();
    for (const x of list) {
      const moved = typeof x === "string" ? rw.replaceRoot(x) : x;
      if (moved !== x) movedHere.add(moved);
      if (out.includes(moved) && (movedHere.has(moved) || movedHere.has(x))) continue;
      out.push(moved);
    }
    return out;
  };
  const keepAndAdd = (list: unknown[], unmoved: string[] = []) => {
    if (rw.tooBroad) return list;
    const out: unknown[] = [];
    for (const x of list) {
      out.push(x);
      const moved = typeof x === "string" && !unmoved.includes(x) ? rw.replaceRoot(x) : x;
      if (moved !== x && !list.includes(moved) && !out.includes(moved)) out.push(moved);
    }
    return out;
  };
  const perms = settings.permissions as Record<string, unknown> | undefined;
  if (perms && typeof perms === "object") {
    if (Array.isArray(perms.allow)) perms.allow = replaceAll(perms.allow);
    if (Array.isArray(perms.ask)) perms.ask = keepAndAdd(perms.ask);
    // Moving a write deny would deny this install's own root.
    if (Array.isArray(perms.deny)) perms.deny = keepAndAdd(perms.deny, rw.workRootDenies);
    // The unscoped write allows (cp:*, tee:*, ...) would reach the default root this install does not own.
    if (!rw.insideDefaultRoot) {
      if (perms.deny === undefined) perms.deny = [];
      if (Array.isArray(perms.deny)) for (const rule of rw.workRootDenies) if (!perms.deny.includes(rule)) perms.deny.push(rule);
    }
  }
  const auto = settings.autoMode as Record<string, unknown> | undefined;
  if (auto && typeof auto === "object") {
    for (const k of ["allow", "environment"]) if (Array.isArray(auto[k])) auto[k] = replaceAll(auto[k] as unknown[]);
    if (Array.isArray(auto.hard_deny)) auto.hard_deny = keepAndAdd(auto.hard_deny);
  }
}
