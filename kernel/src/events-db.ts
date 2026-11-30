// The main thread's side of the event log (events-store.ts runs in a worker and owns events.db): typed commands, the appends
// still in flight (what ingest's push-back counts), and a callback after each commit.
import { Worker } from "node:worker_threads";
import type { AppendResult, AppendRow } from "./events-store.ts";

export type { AppendResult, AppendRow, DispatchRow, Grant, PageArgs, PageOut, RangeRow, ReaderRow, Row } from "./events-store.ts";
type Log = (msg: string, f?: Record<string, unknown>) => void;

export type EventsDb = {
  append(rows: AppendRow[]): Promise<AppendResult[]>;
  /** Appends sent to the worker and not yet answered. */
  pending(): { events: number; bytes: number };
  call<T>(op: string, args?: object): Promise<T>;
  onAppend(fn: (maxSeq: number) => void): void;
  close(): Promise<void>;
};

/**
 * Starts the log's worker on `file`. `now` (tests) is the worker's clock too. `onDead` runs when the worker exits unasked: the
 * kernel can't take or serve events without it, so the caller stops loudly.
 */
export function openEventsDb(o: { file: string; now?: () => number; keepMs?: number; pruneEveryMs?: number; log?: Log; onDead?: (err: string) => void }): EventsDb {
  const log = o.log ?? (() => {});
  const clock = o.now ? new SharedArrayBuffer(8) : undefined;
  const tick = () => { if (clock) new Float64Array(clock)[0] = o.now!(); };
  tick();
  const worker = new Worker(new URL("./events-store.ts", import.meta.url), { workerData: { file: o.file, keepMs: o.keepMs, pruneEveryMs: o.pruneEveryMs, clock } });
  // The log keeps a process alive only while a command waits on it (the kernel's listeners do the rest).
  worker.unref();
  const waiting = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>();
  const listeners: ((seq: number) => void)[] = [];
  let id = 0, events = 0, bytes = 0, closing = false, dead: string | undefined;
  let closed: () => void = () => {};
  worker.on("message", (m: { id?: number; ok?: boolean; value?: unknown; error?: string; appended?: number; closed?: true }) => {
    if (m.closed) return closed();
    if (m.appended !== undefined) { for (const f of listeners) try { f(m.appended); } catch (e) { log("events: append listener failed", { err: String((e as Error).message).slice(0, 200) }); } return; }
    const w = waiting.get(m.id!);
    if (!w) return;
    waiting.delete(m.id!);
    if (!waiting.size) worker.unref();
    if (m.ok) w.ok(m.value); else w.no(new Error(m.error));
  });
  const die = (why: string) => {
    if (closing) return;
    dead = why;
    for (const w of waiting.values()) w.no(new Error(`events store stopped: ${why}`));
    waiting.clear();
    log("events: the log's worker stopped", { why });
    o.onDead?.(why);
  };
  worker.on("error", (e) => die(String(e.message ?? e)));
  worker.on("exit", (code) => die(`exit ${code}`));
  const call = <T>(op: string, args: object = {}) => new Promise<T>((ok, no) => {
    if (dead) return no(new Error(`events store stopped: ${dead}`));
    tick();
    const n = ++id;
    if (!waiting.size) worker.ref();
    waiting.set(n, { ok, no });
    worker.postMessage({ id: n, op, args });
  });
  return {
    async append(rows) {
      const b = rows.reduce((s, r) => s + r.body.length, 0);
      events += rows.length; bytes += b;
      try { return await call<AppendResult[]>("append", { rows }); } finally { events -= rows.length; bytes -= b; }
    },
    pending: () => ({ events, bytes }),
    call,
    onAppend: (f) => void listeners.push(f),
    close: () => new Promise<void>((ok) => {
      if (closing || dead) return ok();
      closing = true;
      worker.ref();
      closed = () => { void worker.terminate().then(() => ok()); };
      worker.postMessage({ close: true });
    }),
  };
}
