import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dlopen, FFIType } from "bun:ffi";

// A launch pulls an image and later starts its container; until then no container names the image, and the updater's image
// sweep (core/src/updater/images.ts) must not remove it. The sweep takes this lock around each removal and keeps the images
// while a marker is here, so publishing a marker and a removal exclude each other: either the sweep removes the image first
// and the launcher pulls it again, or the marker is here and the sweep waits. The lock is a file both processes hold with
// flock(2), so it is released when either dies; the markers a dead launcher leaves behind are swept on its next start.
const LOCK_EX = 2;
const LOCK_NB = 4;
const ATTEMPT_MS = 20;
const WAIT_MS = 5_000;
// A launch that fails between pulling and its containers exists may not reach `done`: the marker then goes on its own. Each pull
// refreshes it, and it covers a `docker save`'s own 30-minute limit; until it goes, the sweep only defers cleanup.
const MARKER_MS = 35 * 60_000;

const openLibc = () => dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
let libc: ReturnType<typeof openLibc> | null = null;

const lockFile = (state: string) => join(state, "preparing.lock");
const markerDir = (state: string) => join(state, "preparing");

function publish(state: string, marker: string): boolean {
  libc ??= openLibc();
  const fd = openSync(lockFile(state), "a", 0o600);
  if (libc.symbols.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    closeSync(fd);
    return false;
  }
  try {
    writeFileSync(marker, "");
    return true;
  } finally {
    closeSync(fd);
  }
}

/**
 * Holds an image the launcher is about to pull, until the caller removes this marker once the generation's containers exist.
 * `null` when the sweep held the lock for the whole wait: the launch should answer busy and be tried again.
 */
export async function beginPreparing(state: string): Promise<{ done(): void; touch(): void } | null> {
  mkdirSync(markerDir(state), { recursive: true, mode: 0o700 });
  const marker = join(markerDir(state), `${randomBytes(8).toString("hex")}.prep`);
  for (const end = Date.now() + WAIT_MS; Date.now() < end; await Bun.sleep(ATTEMPT_MS)) {
    if (!publish(state, marker)) continue;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => rmSync(marker, { force: true }), MARKER_MS);
      timer.unref();
    };
    arm();
    return { done: () => { clearTimeout(timer); rmSync(marker, { force: true }); }, touch: arm };
  }
  return null;
}

/** Markers a launcher that died mid-launch left: no launch survives a launcher start. */
export function scrubPreparing(state: string): void {
  rmSync(markerDir(state), { recursive: true, force: true });
}
