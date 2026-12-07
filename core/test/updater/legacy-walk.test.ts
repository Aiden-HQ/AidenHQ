import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteFiles, stateFiles } from "../../src/cutover/legacy.ts";

test("the legacy walks never enter a restore's aside folder, readable or not", () => {
  const root = mkdtempSync(join(tmpdir(), "legacy-walk-"));
  const aside = join(root, "data", ".pre-restore-20261207-152933");
  try {
    const header = Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(84)]);
    for (const dir of [join(root, "data", "kernel"), join(aside, "kernel")]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "kernel.db"), header);
      writeFileSync(join(dir, "state.json"), "{}");
    }
    chmodSync(aside, 0o000);
    expect(sqliteFiles(root)).toEqual(["data/kernel/kernel.db"]);
    expect(stateFiles(root)).toEqual(["data/kernel/state.json"]);
  } finally {
    chmodSync(aside, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});
