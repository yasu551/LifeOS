import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { insertProposalEntry } from "../LifeOS/install/LIFEOS/PULSE/lib/memory-proposals";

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
