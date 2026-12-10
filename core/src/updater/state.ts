// The updater's durable files in /var/lib/aidenhq/updater: state.json (the truth of the upgrade run), alerts.json (what the
// owner is told, once per id) and the lock every entry holds. Each write is atomic and survives a power loss.
import { dlopen, FFIType } from "bun:ffi";
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { CutoverState } from "./decide-cutover.ts";
import { NIGHT_RETRIES, RETRY_BACKOFF_MS, Retries, UpdaterState } from "./decide.ts";

export const STATE_DIR = "/var/lib/aidenhq/updater";

/** The file operations the store makes, so a test can see their order. */
export interface Fs {
  read(path: string): string | null;
  /** Write and fsync a file. */
  write(path: string, text: string): void;
  rename(from: string, to: string): void;
  fsyncDir(dir: string): void;
}

export const nodeFs: Fs = {
  read(path) {
    try {
      return readFileSync(path, "utf8");
    } catch (e) {
      if (e instanceof Error && "code" in e && e.code === "ENOENT") return null;
      throw e;
    }
  },
  write(path, text) {
    const fd = openSync(path, "w", 0o600);
    try {
      // writeFileSync on a descriptor writes every byte (a short write is retried) before the fsync.
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  },
  rename: renameSync,
  fsyncDir(dir) {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  },
};

/** Temp file, fsync, rename, then fsync of the parent directory so the rename itself is durable. */
function writeAtomic(fs: Fs, path: string, text: string) {
  fs.write(`${path}.tmp`, text);
  fs.rename(`${path}.tmp`, path);
  fs.fsyncDir(dirname(path));
}

/** `info`: something the owner may read but nothing needs them (nothing changed, it moved, it finished); absent = an alert, which needs an action or reports a fault. */
const Alert = z.object({ id: z.string(), text: z.string(), at: z.string(), kind: z.enum(["alert", "info"]).optional(), acked: z.boolean().optional() });
export type Alert = z.infer<typeof Alert>;
const Alerts = z.array(Alert);

/** The cutover's own record, `cutover.json` beside state.json, written the same way. */
export interface CutoverStore {
  read(): Promise<CutoverState | null>;
  write(s: CutoverState): Promise<void>;
}

function readParsed<T>(fs: Fs, schema: z.ZodType<T>, path: string): T | null {
  const text = fs.read(path);
  if (text === null) return null;
  const p = schema.safeParse(JSON.parse(text));
  if (!p.success) throw new Error(`${path} is not a valid updater file: ${p.error.issues[0]?.message ?? "unknown shape"}`);
  return p.data;
}

export function cutoverStore(dir: string, fs: Fs = nodeFs): CutoverStore {
  const path = join(dir, "cutover.json");
  return {
    read: async () => readParsed(fs, CutoverState, path),
    write: async (s) => writeAtomic(fs, path, `${JSON.stringify(s, null, 2)}\n`),
  };
}

export interface StateStore {
  read(): Promise<UpdaterState | null>;
  write(s: UpdaterState): Promise<void>;
  alerts(): Promise<Alert[]>;
  /** Records an alert for the owner; an id already recorded is not added again, so a resumed step never tells twice. */
  alert(id: string, text: string, kind?: "alert" | "info"): Promise<void>;
  /** The owner has been told: these alerts stop appearing as new in status (they stay in the file, so a resumed step never tells twice). */
  ack(ids: string[]): Promise<void>;
  /** The night's retry records, keyed by release, `retries.json` beside state.json. */
  retries(): Promise<Retries>;
  /** The pull-only failure of `release` at `at`: its next try waits the backoff, and is not counted past the cap. The first
   * failure records 0 retries; each later failure adds one, so the cap allows `NIGHT_RETRIES` retries after it. */
  retryFailed(release: string, at: Date): Promise<void>;
  /** A manual (Update now) pull failure of an already-recorded `release` at `at`: its backoff moves on, but the attempt is not
   * counted, so the owner's own try never uses up a nightly retry. */
  retryDefer(release: string, at: Date): Promise<void>;
  /** The release installed (or no longer worth retrying): forget its record. */
  retryClear(release: string): Promise<void>;
}

export function fileStore(dir: string, fs: Fs = nodeFs, now: () => Date = () => new Date()): StateStore {
  const statePath = join(dir, "state.json");
  const alertsPath = join(dir, "alerts.json");
  const parse = <T>(schema: z.ZodType<T>, path: string): T | null => readParsed(fs, schema, path);
  const alerts = async () => parse(Alerts, alertsPath) ?? [];
  const retriesPath = join(dir, "retries.json");
  const retries = async (): Promise<Retries> => parse(Retries, retriesPath) ?? {};
  // Whole read-modify-write cycles of alerts.json and retries.json run one at a time: an ack never rewrites the file from a
  // snapshot older than an alert, and two runs never lose each other's retry count.
  let chain: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.then(() => undefined, () => undefined);
    return run;
  };
  return {
    read: async () => parse(UpdaterState, statePath),
    write: async (s) => writeAtomic(fs, statePath, `${JSON.stringify(s, null, 2)}\n`),
    alerts,
    alert: (id, text, kind) => exclusive(async () => {
      const list = await alerts();
      if (list.some((a) => a.id === id)) return;
      list.push({ id, text, at: now().toISOString(), ...(kind === "info" ? { kind } : {}) });
      writeAtomic(fs, alertsPath, `${JSON.stringify(list, null, 2)}\n`);
    }),
    retries,
    retryFailed: (release, at) => exclusive(async () => {
      const all = await retries();
      // The same settled failure told again (a restart's resume) is not another attempt.
      if (all[release]?.at === at.toISOString()) return;
      // No record yet is the initial failed pull: 0 retries used, not one.
      const seen = all[release]?.attempts ?? -1;
      const attempts = Math.min(seen + 1, NIGHT_RETRIES);
      all[release] = { attempts, at: at.toISOString(), after: new Date(at.getTime() + RETRY_BACKOFF_MS).toISOString() };
      writeAtomic(fs, retriesPath, `${JSON.stringify(all, null, 2)}\n`);
    }),
    retryDefer: (release, at) => exclusive(async () => {
      const all = await retries();
      const seen = all[release];
      // Nothing recorded is a first manual try: there is no nightly schedule to move on, so it records nothing.
      if (!seen || seen.at === at.toISOString()) return;
      all[release] = { ...seen, at: at.toISOString(), after: new Date(at.getTime() + RETRY_BACKOFF_MS).toISOString() };
      writeAtomic(fs, retriesPath, `${JSON.stringify(all, null, 2)}\n`);
    }),
    retryClear: (release) => exclusive(async () => {
      const all = await retries();
      if (!(release in all)) return;
      delete all[release];
      writeAtomic(fs, retriesPath, `${JSON.stringify(all, null, 2)}\n`);
    }),
    ack: (ids) => exclusive(async () => {
      const list = await alerts();
      if (!list.some((a) => ids.includes(a.id) && !a.acked)) return;
      writeAtomic(fs, alertsPath, `${JSON.stringify(list.map((a) => (ids.includes(a.id) ? { ...a, acked: true } : a)), null, 2)}\n`);
    }),
  };
}

/** Another holder has the lock: an update or another updater command is running. */
export class Busy extends Error {}

const LOCK_EX = 2;
const LOCK_NB = 4;
const openLibc = () => dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
let libc: ReturnType<typeof openLibc> | null = null;

/** Takes flock(2) on `path` without waiting, or throws Busy with `busy`. The lock holds until `release()` or the process dies. */
export function holdLock(path: string, busy: string): { release(): void } {
  libc ??= openLibc();
  const fd = openSync(path, "a", 0o600);
  if (libc.symbols.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    closeSync(fd);
    throw new Busy(busy);
  }
  return { release: () => closeSync(fd) };
}

/** Runs `fn` holding the one updater lock (flock(2) on `<dir>/lock`, released when the process dies), or throws Busy. */
export async function withLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const lock = holdLock(join(dir, "lock"), "an update or another updater command is running");
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

/** How long a person's command waits for the lock: the kernel's settings push after the first sign-up and the minute loops each hold it for seconds. */
const LOCK_WAIT_MS = 120_000;

/** `withLock` for a person's command: a busy lock is retried every half second for `waitMs` before Busy, so a command typed right after an install or a settings push waits its turn instead of failing. `fn` runs once, never retried. */
export async function withLockWait<T>(dir: string, fn: () => Promise<T>, waitMs = LOCK_WAIT_MS): Promise<T> {
  const end = performance.now() + waitMs;
  for (;;) {
    let lock: { release(): void };
    try {
      lock = holdLock(join(dir, "lock"), "an update or another updater command is running");
    } catch (e) {
      const left = end - performance.now();
      if (!(e instanceof Busy) || left <= 0) throw e;
      await Bun.sleep(Math.min(500, left));
      continue;
    }
    try {
      return await fn();
    } finally {
      lock.release();
    }
  }
}
