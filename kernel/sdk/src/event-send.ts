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

/** `events` cut into the kernel's batch limits, in order. */
function chunks(events: SourceEventLike[]): SourceEventLike[][] {
  const out: SourceEventLike[][] = [];
  let cur: SourceEventLike[] = [], bytes = 0;
  for (const e of events) {
    const n = Buffer.byteLength(JSON.stringify(e)) + 1;
    if (cur.length && (cur.length >= SEND_EVENTS || bytes + n > SEND_BYTES - 100)) { out.push(cur); cur = []; bytes = 0; }
    cur.push(e);
    bytes += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * Sends `events` oldest first. A 200 answers each event: a refusal (the kernel's schema refused it) is returned, every other
 * event is sent (logged, or a duplicate of one logged). Any other answer (no answer, a whole-batch 4xx, 429, 5xx) sends and
 * refuses nothing from that batch on: the caller keeps them and tries again (after `retryAfterMs` when the kernel said so).
 */
export async function sendEvents(post: EventPost, events: SourceEventLike[]): Promise<SendResult> {
  const out: SendResult = { sent: [], refused: [] };
  for (const batch of chunks(events)) {
    const r = await post({ events: batch }).catch(() => ({ status: 0, json: undefined, retryAfterS: undefined }));
    if (r.status !== 200) {
      if (r.retryAfterS !== undefined) out.retryAfterMs = Math.max(0, r.retryAfterS) * 1000;
      return out;
    }
    const results = ((r.json ?? {}) as { results?: { id?: string; index?: number; refused?: string }[] }).results ?? [];
    const refused = new Map<number, string>();
    for (const x of results) if (typeof x.index === "number" && typeof x.refused === "string") refused.set(x.index, x.refused);
    batch.forEach((e, i) => (refused.has(i) ? out.refused.push({ id: e.id, why: refused.get(i)! }) : out.sent.push(e.id)));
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
