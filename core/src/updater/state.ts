// The updater's durable files in /var/lib/aidenhq/updater: state.json (the truth of the upgrade run), alerts.json (what the
// owner is told, once per id) and the lock every entry holds. Each write is atomic and survives a power loss.
import { dlopen, FFIType } from "bun:ffi";
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { CutoverState } from "./decide-cutover.ts";
import { Chain, Retries, UpdaterState, retryAfter } from "./decide.ts";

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
// With `cause` and `episode`, an entry is an incident the kernel raises (kind `alert`) or resolves on the recovery it names (kind
// `resolved`) for the fleet (`work/incidents.ts`); without, a notice to the owner.
export const Alert = z.object({ id: z.string(), text: z.string(), at: z.string(), kind: z.enum(["alert", "info", "resolved"]).optional(), cause: z.string().optional(), episode: z.string().optional(), severity: z.literal("critical").optional(), acked: z.boolean().optional() });
export type Alert = z.infer<typeof Alert>;
export type Incident = { cause: string; episode: string; severity?: "critical" };

/** The incidents raised in `list` and not yet resolved, by cause: what survives an updater restart. */
export function openEpisodes(list: Alert[]): Map<string, string> {
  const open = new Map<string, string>();
  for (const a of list) {
    // A stopped service the updater spooled before causes existed (`service:<core|module>:<name>:<since>`) is that outage still,
    // which the kernel's migration adopted under the same episode: its recovery resolves it.
    const before = !a.cause ? /^service:(?:core|module):([^:]+):(\d+)$/.exec(a.id) : null;
    if (before?.[1] && before[2]) {
      open.set(`service:${before[1]}`, before[2]);
      continue;
    }
    if (!a.cause || !a.episode) continue;
    if (a.kind === "resolved") {
      if (open.get(a.cause) === a.episode) open.delete(a.cause);
    } else if (a.kind !== "info") open.set(a.cause, a.episode);
  }
  return open;
}
const Alerts = z.array(Alert);

/** The cutover's own record, `cutover.json` beside state.json, written the same way. */
interface CutoverStore {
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

export type ChainStore = { read(): Promise<Chain | null>; write(c: Chain | null): Promise<void> };

/** `chain.json` beside state.json: the update chain the night or Update now opened (decide.ts `chainOf`); none when absent. */
export function chainStore(dir: string, fs: Fs = nodeFs): ChainStore {
  const path = join(dir, "chain.json");
  return {
    read: async () => readParsed(fs, Chain.nullable(), path),
    write: async (c) => writeAtomic(fs, path, `${JSON.stringify(c)}\n`),
  };
}

/** `night.json` beside state.json: when this host was last awake for an update night (night.ts). */
export function nightStore(dir: string, fs: Fs = nodeFs): { read(): string | null; write(at: string): void } {
  const path = join(dir, "night.json");
  return {
    read: () => readParsed(fs, z.iso.datetime(), path),
    write: (at) => writeAtomic(fs, path, `${JSON.stringify(at)}\n`),
  };
}

export interface StateStore {
  read(): Promise<UpdaterState | null>;
  write(s: UpdaterState): Promise<void>;
  alerts(): Promise<Alert[]>;
  /** Records an alert for the owner, or with `incident` one episode of a cause for the fleet (raised, or `resolved`); an id
   * already recorded is not added again, so a resumed step never tells twice. */
  alert(id: string, text: string, kind?: "alert" | "info" | "resolved", incident?: Incident): Promise<void>;
  /** The owner has been told: these alerts stop appearing as new in status (they stay in the file, so a resumed step never tells twice). */
  ack(ids: string[]): Promise<void>;
  /** The night's retry records, keyed by release, `retries.json` beside state.json. */
  retries(): Promise<Retries>;
  /** The pre-stop failure of `release` at `at`: its next try waits the backoff, and is not counted past the cap. The first
   * failure records 0 retries; each later failure adds one, so the cap allows `NIGHT_RETRIES` retries after it. */
  retryFailed(release: string, at: Date): Promise<void>;
  /** A manual (Update now) pre-stop failure of an already-recorded `release` at `at`: its backoff moves on, but the attempt is not
   * counted, so the owner's own try never uses up a nightly retry. */
  retryDefer(release: string, at: Date): Promise<void>;
  /** The release installed (or no longer worth retrying): forget its record. */
  retryClear(release: string): Promise<void>;
  /** A run settled (or a settled one was resumed): wire.ts journals its outcome for product telemetry. */
  settled?(s: UpdaterState): Promise<void>;
  /** A host problem an install or update found (wire.ts journals it for product telemetry), once per `episode`. */
  problem?(check: "box_network", episode: string): Promise<void>;
}

/** How long a write to alerts.json or retries.json waits for another updater process's write (each lasts milliseconds). */
const FILE_LOCK_WAIT_MS = 10_000;

export function fileStore(dir: string, fs: Fs = nodeFs, now: () => Date = () => new Date()): StateStore {
  const statePath = join(dir, "state.json");
  const alertsPath = join(dir, "alerts.json");
  const parse = <T>(schema: z.ZodType<T>, path: string): T | null => readParsed(fs, schema, path);
  const alerts = async () => parse(Alerts, alertsPath) ?? [];
  const retriesPath = join(dir, "retries.json");
  const retries = async (): Promise<Retries> => parse(Retries, retriesPath) ?? {};
  // Whole read-modify-write cycles of alerts.json and retries.json run one at a time: an ack never rewrites the file from a
  // snapshot older than an alert, and two runs never lose each other's retry count.
  // Across processes too (the daemon and a person's `aidenhq` command both write alerts.json): each cycle holds flock(2) on
  // `alerts.lock`, never the update lock, which an update holds for minutes. An in-memory fs (tests) has no file to lock.
  const locked = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (fs !== nodeFs) return fn();
    const end = performance.now() + FILE_LOCK_WAIT_MS;
    for (;;) {
      let lock: { release(): void };
      try {
        lock = holdLock(join(dir, "alerts.lock"), "another updater process is writing its alerts");
      } catch (e) {
        if (!(e instanceof Busy) || performance.now() >= end) throw e;
        await Bun.sleep(20);
        continue;
      }
      try {
        return await fn();
      } finally {
        lock.release();
      }
    }
  };
  let chain: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const fn = () => locked(work);
    const run = chain.then(fn, fn);
    chain = run.then(() => undefined, () => undefined);
    return run;
  };
  return {
    read: async () => parse(UpdaterState, statePath),
    write: async (s) => writeAtomic(fs, statePath, `${JSON.stringify(s, null, 2)}\n`),
    alerts,
    alert: (id, text, kind, incident) => exclusive(async () => {
      const list = await alerts();
      if (list.some((a) => a.id === id)) return;
      list.push({ id, text, at: now().toISOString(), ...(kind === "info" || kind === "resolved" ? { kind } : {}), ...(incident ? { cause: incident.cause, episode: incident.episode, ...(incident.severity ? { severity: incident.severity } : {}) } : {}) });
      writeAtomic(fs, alertsPath, `${JSON.stringify(list, null, 2)}\n`);
    }),
    retries,
    retryFailed: (release, at) => exclusive(async () => {
      const next = retryAfter(await retries(), release, at, true);
      if (next) writeAtomic(fs, retriesPath, `${JSON.stringify(next, null, 2)}\n`);
    }),
    retryDefer: (release, at) => exclusive(async () => {
      const next = retryAfter(await retries(), release, at, false);
      if (next) writeAtomic(fs, retriesPath, `${JSON.stringify(next, null, 2)}\n`);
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
