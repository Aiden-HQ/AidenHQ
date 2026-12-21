import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoInstructions } from "../../image/runner/agent.ts";

test("a repo's kernel note names its own instruction files, and only those it has", () => {
  const root = mkdtempSync(join(tmpdir(), "instr-"));
  try {
    const bare = join(root, "bare");
    mkdirSync(bare);
    expect(repoInstructions("acme/bare", bare)).toBeUndefined();
    const agents = join(root, "agents");
    mkdirSync(agents);
    writeFileSync(join(agents, "AGENTS.md"), "rules");
    expect(repoInstructions("acme/agents", agents)).toBe(`\`acme/agents\` at ${agents} has its own instructions: read ${agents}/AGENTS.md first; a nested AGENTS.md applies to its folder.`);
    const both = join(root, "both");
    mkdirSync(both);
    writeFileSync(join(both, "AGENTS.md"), "rules");
    writeFileSync(join(both, "CLAUDE.md"), "rules");
    expect(repoInstructions("acme/both", both)).toContain(`${both}/AGENTS.md and ${both}/CLAUDE.md`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
