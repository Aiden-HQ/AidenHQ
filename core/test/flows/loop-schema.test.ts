import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPrompts, PROMPT_IDS, PROMPTS_DIR } from "../../src/loop/index.ts";

test("prompt rev changes with content", () => {
  const shipped = loadPrompts(PROMPTS_DIR);
  for (const id of PROMPT_IDS) {
    expect(shipped[id].text.trim().length).toBeGreaterThan(0);
    expect(shipped[id].rev).toMatch(/^[0-9a-f]{12}$/);
  }

  const dir = mkdtempSync(join(tmpdir(), "prompts-"));
  try {
    cpSync(PROMPTS_DIR, dir, { recursive: true });
    const before = loadPrompts(dir);
    expect(before.loop.rev).toBe(shipped.loop.rev);

    writeFileSync(join(dir, "loop.md"), `${readFileSync(join(dir, "loop.md"), "utf8")}\nOne more line.\n`);
    const after = loadPrompts(dir);
    expect(after.loop.rev).not.toBe(before.loop.rev);
    for (const id of PROMPT_IDS) if (id !== "loop") expect(after[id].rev).toBe(before[id].rev);

    rmSync(join(dir, "advisor.md"));
    expect(() => loadPrompts(dir)).toThrow(join(dir, "advisor.md"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
