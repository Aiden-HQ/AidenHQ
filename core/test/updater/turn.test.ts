import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wire } from "../../src/updater/index.ts";
import { source } from "./world.ts";

// The updater's background jobs (settledJob) that take its lock take turns in this process: one at a time, first come first served, and a job
// that threw hands the turn on like any other.

test("jobs take their turns one at a time in the order they asked, and a job that threw does not hold the line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "turn-"));
  try {
    const { settledJob } = wire({ source: source(), dir, say: () => {} });
    const log: string[] = [];
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const first = settledJob(async () => {
      log.push("first in");
      await gate;
      log.push("first out");
    });
    const second = settledJob(async () => {
      log.push("second in");
      throw new Error("second broke");
    });
    const third = settledJob(async () => {
      log.push("third in");
      return 3;
    });
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    // Nothing else starts while the first holds the turn.
    expect(log).toEqual(["first in"]);
    open();
    await first;
    await expect(second).rejects.toThrow("second broke");
    expect(await third).toBe(3);
    expect(log).toEqual(["first in", "first out", "second in", "third in"]);
    // The line is empty again: a new job starts at once.
    expect(await settledJob(async () => "free")).toBe("free");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
