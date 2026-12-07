import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageCopy } from "../../src/cutover/index.ts";

test("the stage copy never enters a restore's aside folder, readable or not", async () => {
  const base = mkdtempSync(join(tmpdir(), "legacy-walk-"));
  const from = join(base, "legacy");
  const aside = join(from, "data", ".pre-restore-20261207-152933");
  try {
    for (const dir of [join(from, "data", "kernel"), join(aside, "kernel")]) {
      mkdirSync(dir, { recursive: true });
      const db = new Database(join(dir, "kernel.db"));
      db.run("create table jobs (id text)");
      db.close();
    }
    // A JSON state file the map names, in the live data and in the aside copy.
    for (const dir of [join(from, "data", "updates"), join(aside, "updates")]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "state.json"), "{}");
    }
    chmodSync(aside, 0o000);
    const to = join(base, "stage");
    const before = process.umask();
    await stageCopy({ from, to, now: new Date() });
    // The copy's private mask ends with the copy: the test worker's next fixture (a Postgres data directory for Docker) is not 0700.
    expect(process.umask()).toBe(before);
    expect(existsSync(join(to, "data", "kernel", "kernel.db"))).toBe(true);
    expect(existsSync(join(to, "data", "updates", "state.json"))).toBe(true);
    expect(existsSync(join(to, "data", ".pre-restore-20261207-152933"))).toBe(false);
  } finally {
    chmodSync(aside, 0o700);
    rmSync(base, { recursive: true, force: true });
  }
});
