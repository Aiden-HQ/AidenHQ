// The one way a source sends its events to the kernel's log (POST /v1/events, kernel/src/events.ts): batches from the source's
// own durable store, removed from it only once the kernel answered for each. First-party sources hold byte-identical copies
// (scripts/sync-shared.ts: edit this one and run it). Node built-ins only.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

/** An event as a source sends it (kernel SourceEvent); `id` is unique per connection. */
export type SourceEventLike = { connection: string; resource: string; id: string; kind: string; [k: string]: unknown };
/** The kernel's POST: its status, its JSON answer, and its Retry-After header in seconds when it sent one. */
export type EventPost = (body: { events: SourceEventLike[] }) => Promise<{ status: number; json?: unknown; retryAfterS?: number }>;
export type SendResult = { sent: string[]; refused: { id: string; why: string }[]; retryAfterMs?: number };

export const SEND_EVENTS = 500, SEND_BYTES = 1_000_000;

/** An event's serialized size in a batch: its JSON and the comma after it. */
function size(e: SourceEventLike): number { return Buffer.byteLength(JSON.stringify(e)) + 1; }

/**
 * An event's own batch as the kernel limits it: `events.ingest` refuses a list over `SEND_BYTES` (`kernel/src/events.ts`), so a
 * singleton array is the smallest request that can carry the event. The JSON envelope around it is inside the kernel's body cap.
 */
function alone(e: SourceEventLike): number { return Buffer.byteLength(JSON.stringify([e])); }

/**
 * `events` cut into the kernel's batch limits, in order. An event the kernel would refuse as a batch of one is refused here,
 * never batched: the kernel refuses the whole request it is in, so batching it would block every event behind it. The test is
 * against the kernel's list limit, not the batching cushion: an event too big to group is still sent alone, as before.
 */
function chunks(events: SourceEventLike[]): { batches: SourceEventLike[][]; refused: { id: string; why: string }[] } {
  const batches: SourceEventLike[][] = [], refused: { id: string; why: string }[] = [];
  let cur: SourceEventLike[] = [], bytes = 0;
  for (const e of events) {
    const n = size(e);
    if (alone(e) > SEND_BYTES) { refused.push({ id: e.id, why: "too large" }); continue; }
    if (cur.length && (cur.length >= SEND_EVENTS || bytes + n > SEND_BYTES - 100)) { batches.push(cur); cur = []; bytes = 0; }
    cur.push(e);
    bytes += n;
  }
  if (cur.length) batches.push(cur);
  return { batches, refused };
}

/**
 * Sends `events` oldest first. A 200 answers each event: a refusal (the kernel's schema refused it) is returned, every other
 * event is sent (logged, or a duplicate of one logged). An event that cannot fit a batch on its own is refused up front as
 * `too large` and never posted, so it cannot hold back the events after it. Any other answer (no answer, a whole-batch 4xx,
 * 429, 5xx) sends and refuses nothing from that batch on: the caller keeps them and tries again (after `retryAfterMs` when the
 * kernel said so).
 */
export async function sendEvents(post: EventPost, events: SourceEventLike[]): Promise<SendResult> {
  const { batches, refused } = chunks(events);
  const out: SendResult = { sent: [], refused };
  for (const batch of batches) {
    const r = await post({ events: batch }).catch(() => ({ status: 0, json: undefined, retryAfterS: undefined }));
    if (r.status !== 200) {
      if (r.retryAfterS !== undefined) out.retryAfterMs = Math.max(0, r.retryAfterS) * 1000;
      return out;
    }
    // Only an answer for every event counts: a cut or malformed body sends nothing from this batch on.
    const results = ((r.json ?? {}) as { results?: { id?: string; index?: number; seq?: number; duplicate?: boolean; refused?: string }[] }).results;
    if (!Array.isArray(results) || results.length !== batch.length) return out;
    const answered = batch.map((e, i) => {
      const x = results[i];
      if (x && x.index === i && typeof x.refused === "string") return { refused: x.refused };
      if (x && x.id === e.id && (typeof x.seq === "number" || x.duplicate === true)) return { sent: true };
      return undefined;
    });
    if (answered.some((a) => !a)) return out;
    answered.forEach((a, i) => (a!.refused !== undefined ? out.refused.push({ id: batch[i]!.id, why: a!.refused }) : out.sent.push(batch[i]!.id)));
  }
  return out;
}

/** A small durable store for a source with none of its own: a JSON file, replaced whole by an atomic rename. */
export function fileStore<T = SourceEventLike>(path: string): { load(): T[]; save(p: T[]): void } {
  return {
    load: () => (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T[]) : []),
    save: (p) => { const tmp = `${path}.tmp`; writeFileSync(tmp, JSON.stringify(p)); renameSync(tmp, path); },
  };
}

/**
 * One pass over a durable store: sends what it holds through `sendEvents` and removes exactly what the kernel answered for (sent,
 * or refused: a refused event is handed to `onRefused` to be reported, never retried). Everything else stays for the next pass.
 * `left` is what remains; `retryAfterMs` is the kernel's wait when it pushed back. The reload before the save keeps an event
 * stored while the send was in flight.
 */
export async function flushEvents<T extends SourceEventLike>(
  store: { load(): T[]; save(p: T[]): void }, post: EventPost, onRefused?: (r: { id: string; why: string }) => void,
): Promise<{ sent: number; left: number; retryAfterMs?: number }> {
  const held = store.load();
  if (!held.length) return { sent: 0, left: 0 };
  // One event per id a pass (a live one and its replay share an id, and the kernel answers by id): the other goes next pass.
  const key = (e: T) => `${e.id}\0${String(e.replay ?? "")}`;
  const seen = new Set<string>(), batch = held.filter((e) => !seen.has(e.id) && Boolean(seen.add(e.id)));
  const r = await sendEvents(post, batch);
  // Exactly the events this pass sent are removed; one stored meanwhile, or held back above, stays.
  const ids = new Set([...r.sent, ...r.refused.map((x) => x.id)]);
  const gone = new Set(batch.filter((e) => ids.has(e.id)).map(key));
  let left = held.length;
  if (gone.size) {
    const rest = store.load().filter((e) => !gone.has(key(e)));
    store.save(rest);
    left = rest.length;
  }
  for (const x of r.refused) onRefused?.(x);
  return { sent: r.sent.length, left, ...(r.retryAfterMs !== undefined ? { retryAfterMs: r.retryAfterMs } : {}) };
}

/**
 * Runs `flush` until `stop`: straight on while it is making progress, a growing wait (1 s to 1 min, or the kernel's Retry-After
 * when longer) while a pass sent nothing and left events behind, `idleMs` (or the next `kick`) when the store is empty.
 */
export function drainLoop(flush: () => Promise<{ sent: number; left: number; retryAfterMs?: number }>, o: { idleMs?: number; log?: (msg: string, f?: Record<string, unknown>) => void } = {}) {
  let stopped = false, wake: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined, backoff = 1000;
  /** A wait; only an idle one (`kickable`) ends early on `kick`: push-back and backoff always run their course. */
  const wait = (ms: number, kickable: boolean) => new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); wake = undefined; resolve(); };
    wake = kickable || stopped ? done : undefined;
    timer = setTimeout(done, ms);
    timer.unref?.();
  });
  void (async () => {
    while (!stopped) {
      try {
        const r = await flush();
        // The kernel pushed back (even after taking earlier chunks): wait what it asked before sending more.
        if (r.retryAfterMs !== undefined) { await wait(Math.max(r.retryAfterMs, 1000), false); continue; }
        if (r.left > 0 && r.sent === 0) { await wait(backoff, false); backoff = Math.min(backoff * 2, 60_000); continue; }
        backoff = 1000;
        if (r.left === 0) await wait(o.idleMs ?? 2000, true);
      } catch (e) {
        o.log?.("event drain failed; retrying", { err: String((e as Error)?.message ?? e).slice(0, 200) });
        await wait(backoff, false);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  })();
  return { kick: () => wake?.(), stop: () => { stopped = true; clearTimeout(timer); } };
}

/**
 * The kernel's two event calls with a module's own token: `post` (POST /v1/events, for `sendEvents`) and `scope` (PUT
 * /v1/events/scope: the resources the owner approved for `connection`, or "*"). `scope` sends only a change since the last
 * one the kernel accepted, and answers whether the kernel holds it; any non-200 leaves it unsent (false), so the caller holds back
 * what the new scope covers and states it again on its next pass.
 */
export function kernelEvents(url: string, token: string, connection: string, fetcher: typeof fetch = fetch) {
  const base = url.replace(/\/$/, "");
  const call = (method: string, path: string, body: unknown) =>
    fetcher(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  let stated = "";
  return {
    post: (async (body) => {
      const r = await call("POST", "/v1/events", body);
      const wait = r.headers.get("retry-after");
      // ignore: a response with no JSON body reads as no body
      return { status: r.status, json: await r.json().catch(() => undefined), ...(wait !== null && Number.isFinite(Number(wait)) ? { retryAfterS: Number(wait) } : {}) };
    }) as EventPost,
    /** Whether the kernel holds this scope now: a caller sends nothing a new scope covers until it is true. */
    async scope(resources: string[] | "*"): Promise<boolean> {
      const key = JSON.stringify(resources === "*" ? resources : [...resources].sort());
      if (key === stated) return true;
      // ignore: a failed call reads as the scope not stated; the caller asks again
      const r = await call("PUT", "/v1/events/scope", { connection, resources }).catch(() => undefined);
      if (r?.status === 200) stated = key;
      return r?.status === 200;
    },
  };
}
