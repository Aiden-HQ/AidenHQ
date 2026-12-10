import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Busy, withLock } from "../../src/updater/index.ts";
import { withLockWait } from "../../src/updater/state.ts";

// A person's command typed while the kernel's settings push or a minute loop holds the lock waits its turn; a lock held past the wait is still Busy.
test("withLockWait takes the lock once the holder lets go, and runs its work once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lockwait-"));
  try {
    const held = withLock(dir, () => Bun.sleep(700));
    let runs = 0;
    const got = await withLockWait(dir, async () => ++runs, 5_000);
    await held;
    expect(got).toBe(1);
    expect(runs).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("withLockWait gives up with Busy when the lock stays held past the wait", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lockwait-"));
  try {
    const held = withLock(dir, () => Bun.sleep(1_500));
    await expect(withLockWait(dir, async () => 1, 600)).rejects.toBeInstanceOf(Busy);
    await held;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
