import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Busy, withLock, withLockWait } from "../../src/updater/index.ts";

// A person's command typed while the kernel's settings push or a minute loop holds the lock waits its turn; a lock held past the wait is still Busy.
const held = (dir: string) => {
  let free!: () => void;
  let taken!: () => void;
  const ready = new Promise<void>((r) => (taken = r));
  const run = withLock(dir, async () => {
    taken();
    await new Promise<void>((r) => (free = r));
  });
  return { ready, free: () => free(), run };
};

test("withLockWait takes the lock once the holder lets go, and runs its work once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lockwait-"));
  try {
    const h = held(dir);
    await h.ready;
    let runs = 0;
    const waiting = withLockWait(dir, async () => ++runs, 30_000);
    await Bun.sleep(700);
    expect(runs).toBe(0);
    h.free();
    await h.run;
    expect(await waiting).toBe(1);
    expect(runs).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("withLockWait gives up with Busy when the lock stays held past the wait", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lockwait-"));
  const h = held(dir);
  try {
    await h.ready;
    let runs = 0;
    await expect(withLockWait(dir, async () => ++runs, 300)).rejects.toBeInstanceOf(Busy);
    expect(runs).toBe(0);
  } finally {
    h.free();
    await h.run;
    rmSync(dir, { recursive: true, force: true });
  }
});
