import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The module and MemoryTypes fix their paths at import, so the sandbox env must be set before the dynamic import.
const scratch = mkdtempSync(join(tmpdir(), "memory-proposals-test-"));
const ENV_KEYS = ["CLAUDE_CONFIG_DIR", "LIFEOS_CONFIG_DIR", "CORTEX_LEDGER_ROOT", "CLAUDE_PLUGIN_ROOT", "LIFEOS_DIR"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterAll(() => {
  for (const k of ENV_KEYS) savedEnv[k] === undefined ? delete process.env[k] : (process.env[k] = savedEnv[k]);
  rmSync(scratch, { recursive: true, force: true });
});
process.env.CLAUDE_CONFIG_DIR = join(scratch, "claude");
process.env.LIFEOS_CONFIG_DIR = join(scratch, "config");
process.env.CORTEX_LEDGER_ROOT = join(scratch, "claude");
delete process.env.CLAUDE_PLUGIN_ROOT;
delete process.env.LIFEOS_DIR;
mkdirSync(join(scratch, "config", "USER"), { recursive: true });
mkdirSync(join(scratch, "claude", "LIFEOS", "MEMORY", "OBSERVABILITY"), { recursive: true });
symlinkSync(join(scratch, "config", "USER"), join(scratch, "claude", "LIFEOS", "USER"));

const { acceptProposal, applyProposalEdit, editProposal, insertProposalEntry } = await import(
  "../LifeOS/install/LIFEOS/PULSE/lib/memory-proposals"
);

const TEMPLATE = readFileSync(join(import.meta.dir, "..", "LifeOS", "install", "USER", "PROJECTS.md"), "utf8");
const TS = "2026-12-09T00:00:00.000Z";
const ROW = "| **make-sense** | `~/ghq/github.com/yasu551/make-sense` | — | — | TS, Vite |";

const tableOf = (doc: string) => {
  const body = doc.slice(doc.indexOf("## Projects Table"), doc.indexOf("## Routing Aliases"));
  return body.split("\n").filter((l) => l.startsWith("|"));
};

describe("insertProposalEntry", () => {
  test("a projects row lands as the last row of the Projects Table", () => {
    const next = insertProposalEntry(TEMPLATE, ROW, TS, "projects");
    const rows = tableOf(next);
    expect(rows.at(-1)).toBe(ROW);
    expect(rows.length).toBe(tableOf(TEMPLATE).length + 1);
    expect(next).not.toContain("## Memory-System Proposals");
    expect(next.replace(`${ROW}\n`, "")).toBe(TEMPLATE);
  });

  test("a projects row is trimmed of the padding the reviewer adds", () => {
    const next = insertProposalEntry(TEMPLATE, `  ${ROW}  `, TS, "projects");
    expect(tableOf(next).at(-1)).toBe(ROW);
  });

  test("projects text that is not a table row still goes to the proposals section", () => {
    const next = insertProposalEntry(TEMPLATE, "make-sense deploys with wrangler", TS, "projects");
    expect(tableOf(next)).toEqual(tableOf(TEMPLATE));
    expect(next).toContain(`## Memory-System Proposals\n\n- make-sense deploys with wrangler <!-- applied: ${TS} -->`);
  });

  test("a projects row falls back to the proposals section when the file has no Projects Table", () => {
    const doc = "# Projects\n\nNothing here yet.\n";
    expect(insertProposalEntry(doc, ROW, TS, "projects")).toBe(
      `# Projects\n\nNothing here yet.\n\n## Memory-System Proposals\n\n- ${ROW} <!-- applied: ${TS} -->\n`,
    );
  });

  test("other kinds keep appending under the existing proposals section", () => {
    const doc = "# Identity\n\n## Memory-System Proposals\n\n- older <!-- applied: x -->\n";
    expect(insertProposalEntry(doc, ROW, TS, "identity")).toBe(
      `# Identity\n\n## Memory-System Proposals\n- ${ROW} <!-- applied: ${TS} -->\n\n- older <!-- applied: x -->\n`,
    );
  });
});

describe("applyProposalEdit on a sandboxed PROJECTS.md", () => {
  const projects = join(scratch, "claude", "LIFEOS", "USER", "PROJECTS.md");
  const queue = join(scratch, "pending-proposals.jsonl");
  const ROW2 = "| **novelist** | `~/ghq/github.com/yasu551/novelist` | — | — | Markdown, shell |";
  const enqueue = (id: string, edit: string) =>
    writeFileSync(
      queue,
      JSON.stringify({ id, ts: TS, status: "pending", target_file: projects, target_kind: "projects", edit, confidence: 0.6 }) + "\n",
    );

  test("the reviewer's auto-apply keeps a projects row in the proposals section", () => {
    writeFileSync(projects, TEMPLATE);
    const res = applyProposalEdit(projects, ROW, { proposalId: "auto-1", confidence: 0.9, source: "MemoryReviewer.auto-apply" });
    expect(res).toEqual({ ok: true });
    const doc = readFileSync(projects, "utf8");
    expect(tableOf(doc)).toEqual(tableOf(TEMPLATE));
    expect(doc).toMatch(new RegExp(`## Memory-System Proposals\\n\\n- ${ROW.replace(/[|*]/g, "\\$&")} <!-- applied: `));
  });

  test("--accept puts the proposal's row at the end of the Projects Table", () => {
    writeFileSync(projects, TEMPLATE);
    enqueue("accept-1", ROW);
    expect(acceptProposal("accept-1", queue)).toMatchObject({ ok: true });
    const doc = readFileSync(projects, "utf8");
    expect(tableOf(doc).at(-1)).toBe(ROW);
    expect(doc).not.toContain("## Memory-System Proposals");
  });

  test("--edit puts the edited row at the end of the Projects Table", () => {
    writeFileSync(projects, TEMPLATE);
    enqueue("edit-1", ROW);
    expect(editProposal("edit-1", ROW2, queue)).toMatchObject({ ok: true });
    const doc = readFileSync(projects, "utf8");
    expect(tableOf(doc).at(-1)).toBe(ROW2);
    expect(doc).not.toContain(ROW);
    expect(doc).not.toContain("## Memory-System Proposals");
  });
});
