// Day 0: the first time Intake reads a source, the owner sees what is already open there, once. An hour after a connection's
// first event (by then the source's first days have reached the warehouse), Intake posts a `day0` wake on its own connection;
// the day-0 routine finds the conversations of the last 7 days still waiting on someone and hands them to `intake_day0`, which
// settles at most DAY0_MAX of them, newest first, through the same rules as a live item (the owner's "never show me" included),
// so most become judgment items. A connection gets it once: a second connect, a
// re-baseline or a restart never repeats it.
import { apply, conv, objectOf, settle, type Ctx, type Ev } from "./rules.ts";
import type { Store } from "./store.ts";

export const DAY0_MAX = 50;
const AFTER_MS = 3600_000;
// A wake not taken within the event log's retention (the routine paused, a run that failed) has expired: it is posted again.
const REWAKE_MS = 3 * 86_400_000;
type State = { first: number; woke?: number; done?: number };
const KEY = "day0:";
const read = (store: Store, c: string) => { const v = store.get(KEY + c); return v ? (JSON.parse(v) as State) : undefined; };
const write = (store: Store, c: string, s: State) => store.set(KEY + c, JSON.stringify(s));

/** Every connection Intake has read an event of (the sources whose day-0 clock started). */
export const seenConnections = (store: Store) => (store.db.prepare("SELECT k FROM meta WHERE k LIKE 'day0:%' AND k <> 'day0:init'").all() as { k: string }[]).map((r) => r.k.slice(KEY.length));

/** A connection's first event starts its day-0 clock (call in the reader's transaction). */
export function seen(store: Store, connection: string, now: number) {
  if (connection !== "intake" && !read(store, connection)) write(store, connection, { first: now });
}

/**
 * Before this existed, Intake had read its sources already: those connections are marked done, so an upgrade files no day 0.
 * Runs at every start; only the first start of a store marks anything.
 */
export function init(store: Store, now: number) {
  store.tx(() => {
    if (store.get(`${KEY}init`)) return;
    if (store.get("cursor") !== undefined) {
      const conns = (store.db.prepare("SELECT DISTINCT substr(object, 1, instr(object, ':') - 1) AS c FROM processed WHERE instr(object, ':') > 0").all() as { c: string }[]).map((r) => r.c);
      for (const c of conns) if (c !== "intake") write(store, c, { first: now, woke: now, done: now });
    }
    store.set(`${KEY}init`, String(now));
  });
}

/** Posts the wake for each connection whose first event is an hour old, and again while it is not taken. */
export function due(store: Store, now: number) {
  store.tx(() => {
    for (const { k, v } of store.db.prepare("SELECT k, v FROM meta WHERE k LIKE 'day0:%' AND k <> 'day0:init'").all() as { k: string; v: string }[]) {
      const s = JSON.parse(v) as State, c = k.slice(KEY.length);
      if (s.done || (s.woke && now - s.woke < REWAKE_MS) || now - s.first < AFTER_MS) continue;
      store.enqueue("event", `event:day0:${c}:${now}`, { connection: "intake", resource: "queue", kind: "day0", id: `day0:${c}:${now}`, data: { connection: c } }, now);
      write(store, c, { ...s, woke: now });
    }
  });
}

export type Day0Item = { resource: string; id: string; thread?: string; author?: string; author_name?: string; text: string; url?: string; at: string; open: "ask" | "waiting" };

/** The routine's answer for one connection: the newest DAY0_MAX items are settled like live ones; `found` above that is told to the owner in one line. */
export function take(store: Store, ctx: Ctx, connection: string, items: Day0Item[], found: number, now: number): { queued: number; set_aside: number; more: number } {
  return store.tx(() => {
    const s = read(store, connection);
    if (!s?.woke) throw new Error(`Refused: Intake has no day 0 waiting for ${connection}.`);
    if (s.done) throw new Error(`Refused: ${connection}'s day 0 was already taken.`);
    const newest = [...items].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, DAY0_MAX);
    let queued = 0;
    for (const i of newest) {
      const ev: Ev = {
        connection, resource: i.resource.slice(0, 200), id: i.id.slice(0, 300), kind: "message", text: i.text.slice(0, 2000), at: i.at,
        ...(i.thread ? { thread: i.thread.slice(0, 200) } : {}), ...(i.author ? { author: i.author.slice(0, 200) } : {}),
        ...(i.author_name ? { author_name: i.author_name.slice(0, 200) } : {}), ...(i.url ? { url: i.url.slice(0, 500) } : {}),
        data: { day0: i.open },
      };
      // A conversation with an open task, or an item settled already, is in hand.
      if (store.processed(objectOf(ev)) || store.marker(conv(ev))?.open) continue;
      const out = settle(ev, ctx);
      apply(store, ev, out, now);
      if (out.action === "judge" || out.action === "route") queued++;
    }
    const more = Math.max(0, found - newest.length);
    if (more) store.enqueue("notify", `notify:day0:${connection}`, { kind: "digest", text: `Intake's first look at ${connection} found ${found} open conversations from the last 7 days; it took the newest ${newest.length} (${queued} to judge) and left the other ${more} in the source.`, dedupe_key: `intake:day0:${connection}` }, now);
    write(store, connection, { ...s, done: now });
    return { queued, set_aside: newest.length - queued, more };
  });
}
