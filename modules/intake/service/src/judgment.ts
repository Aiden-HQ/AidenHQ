// The judgment queue: items the rules left to the agent, durable until the agent's outcome commits.
//   1. Queued rows wait until their conversation has been quiet for COALESCE_MS, then go out in batches of at most
//      BATCH_ITEMS items or BATCH_BYTES (a conversation's rows stay together).
//   2. Each batch is announced by one small wake event on Intake's own connection (`intake`, resource `queue`, kind
//      `judgment`); the live `intake-judgment` routine reads it and calls intake_items, then intake_decide.
//   3. A batch whose wake was read without a decision, or whose wake left the log, is announced again after REANNOUNCE_MS.
//   4. When the queue is far behind (more than DIGEST_PENDING items, or the oldest past DIGEST_AGE_MS), the low-value items
//      older than DIGEST_LOW_MS go to the owner as one digest and leave the queue; never while the judgment routine is paused.
import { randomUUID } from "node:crypto";
import { fromOwner, keysOf, type Ev } from "./rules.ts";
import type { Pending, Store } from "./store.ts";
import { ownerDay, ownerZone } from "@aidenhq/sdk/owner-day";

const BATCH_BYTES = 40_000;
export const COALESCE_MS = 120_000, BATCH_ITEMS = 20, REANNOUNCE_MS = 2 * 3600_000, LOG_KEEP_MS = 3 * 864e5;
const DIGEST_PENDING = 2000, DIGEST_AGE_MS = 24 * 3600_000;
export const DIGEST_LOW_MS = 12 * 3600_000;
const PAGE_CHARS = 6000;
export const OUTCOMES = ["nothing", "owner", "agent", "alert", "note"] as const;
export type Decision = { item: string; outcome: (typeof OUTCOMES)[number]; agent?: string; task?: string };

export function createJudgment(store: Store) {
  const q = (sql: string) => store.db.prepare(sql);
  const wake = (batch: string, n: number, announce: number, at: number) =>
    store.enqueue("event", `event:jb:${batch}:${announce}`, { connection: "intake", resource: "queue", kind: "judgment", id: announce ? `jb:${batch}:${announce}` : `jb:${batch}`, data: { batch, items: n } }, at);
  /**
   * A message's own time when its source carries it: a Slack event's id ends in the message's `ts` (its epoch), after the
   * channel (and, from an extra workspace, its team), and a reaction's after its kind. Outlook carries it as `data.sent_at`. Other
   * sources put no send time in the event, so the log's `at` (when it was ingested) is all the queue has, and a source that lists late then compares by ingest
   * order, the best available.
   */
  const messageAt = (ev: Ev): number => {
    if (ev.connection === "slack") {
      const ts = ev.id.split(":").reverse().find((p) => /^\d{10}(\.\d{1,6})?$/.test(p));
      if (ts) return Math.round(Number(ts) * 1000);
    }
    // A source that carries the message's own send time (Outlook's data.sent_at) is compared by it.
    const sent = typeof ev.data?.sent_at === "string" ? Date.parse(ev.data.sent_at) : NaN;
    if (Number.isFinite(sent)) return sent;
    return ev.at ? Date.parse(ev.at) : NaN;
  };
  /**
   * When the conversation's owner or a bot wrote after the item, from the queued rows' own refs and the bot replies kept per
   * conversation: the answer that makes an ask stale. A bot that replies in another thread or conversation is not in this
   * conversation's rows and never answers this. One ingest pass gives every event the same time, so the log's seq breaks the
   * tie and orders what was drained together.
   */
  const answeredAfter = (conv: string, self: { at: number; seq: number }, times: Map<string, [number, number][]>): string | undefined => {
    let list = times.get(conv);
    if (!list) {
      list = [];
      for (const r of q("SELECT refs FROM pending WHERE conv = ?").all(conv) as { refs: string }[]) {
        const e = JSON.parse(r.refs) as Ev;
        const t = messageAt(e);
        if (fromOwner(e) && Number.isFinite(t)) list.push([t, e.seq ?? -1]);
      }
      for (const r of q("SELECT refs FROM replies WHERE conv = ?").all(conv) as { refs: string }[]) {
        const e = JSON.parse(r.refs) as Ev;
        const t = messageAt(e);
        if (e.bot === true && Number.isFinite(t)) list.push([t, e.seq ?? -1]);
      }
      times.set(conv, list);
    }
    const later = list.filter(([t, seq]) => t > self.at || (t === self.at && seq > self.seq));
    return later.length ? new Date(Math.max(...later.map(([t]) => t))).toISOString() : undefined;
  };

  return {
    /** Cuts what has waited COALESCE_MS since its conversation's first queued item into batches and announces each; a long conversation is split, never held back. */
    cut(now: number): string[] {
      return store.tx(() => {
        const rows = q(`SELECT p.id, p.bytes FROM pending p JOIN (SELECT conv, MIN(at) AS first FROM pending WHERE state = 'queued' GROUP BY conv HAVING MIN(at) <= ?) c ON c.conv = p.conv
          WHERE p.state = 'queued' ORDER BY c.first, p.conv, p.at`).all(now - COALESCE_MS) as { id: string; bytes: number }[];
        const out: string[] = [];
        let cur: string[] = [], bytes = 0;
        const flush = () => {
          if (!cur.length) return;
          const id = randomUUID().slice(0, 18);
          const set = q("UPDATE pending SET state = 'offered', batch = ? WHERE id = ?");
          for (const r of cur) set.run(id, r);
          q("INSERT INTO batches (id, at, announced, n) VALUES (?, ?, ?, 0)").run(id, now, now);
          wake(id, cur.length, 0, now);
          out.push(id);
          cur = []; bytes = 0;
        };
        for (const r of rows) {
          if (cur.length && (cur.length >= BATCH_ITEMS || bytes + r.bytes > BATCH_BYTES)) flush();
          cur.push(r.id); bytes += r.bytes;
        }
        flush();
        return out;
      });
    },

    items(batch: string | undefined, after = 0) {
      const b = batch ?? (q("SELECT batch FROM pending WHERE state = 'offered' ORDER BY at LIMIT 1").get() as { batch: string } | undefined)?.batch;
      if (!b) return { batch: null, items: [], done: true };
      const rows = q("SELECT rowid AS r, * FROM pending WHERE batch = ? AND state = 'offered' AND rowid > ? ORDER BY rowid").all(b, after) as (Pending & { r: number })[];
      const items: Record<string, unknown>[] = [];
      const ownerTimes = new Map<string, [number, number][]>();
      let chars = 0, next = after;
      for (const row of rows) {
        const ev = JSON.parse(row.refs) as Ev;
        const m = q("SELECT task FROM markers WHERE conv = ? AND open = 1").get(row.conv) as { task: string } | undefined;
        const own = messageAt(ev);
        const answered_at = Number.isFinite(own) ? answeredAfter(row.conv, { at: own, seq: ev.seq ?? -1 }, ownerTimes) : undefined;
        const item = { item: row.id, conversation: row.conv, connection: ev.connection, resource: ev.resource, kind: ev.kind, author: ev.author, author_name: ev.author_name, at: ev.at,
          url: ev.url, thread: ev.thread, labels: ev.labels, data: ev.data, from_owner: ev.from_owner, truncated: ev.truncated, text: ev.text, ...(answered_at ? { answered: true, answered_at } : {}), ...(m ? { open_task: m.task } : {}) };
        const n = JSON.stringify(item).length;
        if (items.length && chars + n > PAGE_CHARS) break;
        items.push(item); chars += n; next = row.r;
      }
      const more = rows.length > items.length;
      return { batch: b, items, ...(more ? { next } : {}), done: !more };
    },

    /** Commits the agent's outcomes: each offered item becomes decided and counts toward its narrow keys, and a task it names becomes its conversation's open task. Items already decided, or unknown, are reported and change nothing. */
    decide(decisions: Decision[], now: number) {
      return store.tx(() => {
        const out = { decided: 0, already: [] as string[], unknown: [] as string[] };
        const ownerTimes = new Map<string, [number, number][]>();
        for (const d of decisions) {
          const row = q("SELECT * FROM pending WHERE id = ?").get(d.item) as Pending | undefined;
          if (!row) { out.unknown.push(d.item); continue; }
          if (row.state === "decided" || row.state === "digested") { out.already.push(d.item); continue; }
          q("UPDATE pending SET state = 'decided' WHERE id = ?").run(d.item);
          const ev = JSON.parse(row.refs) as Ev;
          // An ask the owner already answered in the thread files nothing: the routine's `owner` outcome is recorded as `nothing`.
          const own = messageAt(ev);
          const stale = d.outcome === "owner" && Number.isFinite(own) && answeredAfter(row.conv, { at: own, seq: ev.seq ?? -1 }, ownerTimes) !== undefined;
          const kept = stale ? "nothing" as const : d.outcome;
          const outcome = kept === "agent" && d.agent ? `agent:${d.agent}` : kept;
          for (const k of keysOf(ev)) q("INSERT INTO decisions (key, outcome, at, item) VALUES (?, ?, ?, ?)").run(k.key, outcome, now, d.item);
          // A task handed to a teammate is theirs: its conversation isn't noted on (a follow-up is judged).
          if (!stale && d.task && kept !== "agent") store.putMarker({ conv: row.conv, task: d.task, key: keysOf(ev)[0]?.key ?? null, name: keysOf(ev)[0]?.name ?? null, author: ev.author ?? null, ...(ev.connection === "google_workspace" ? { account: ev.resource } : {}) }, now);
          // The routine files a task before it decides: one it created for an ask answered since is closed, never left open untracked.
          // A task that already tracks a conversation (the one `task_create` deduplicated onto) is not ours to close: it may hold
          // another outstanding request in the same thread.
          if (stale && d.task && !q("SELECT 1 FROM markers WHERE task = ?").get(d.task)) store.enqueue("close", `close:${d.task}:${d.item}`, { task: d.task, status: "done", body: "Answered in its conversation before this task was filed." }, now);
          store.count(`decided:${kept}`, now);
          out.decided++;
        }
        return out;
      });
    },

    /** Announces again each batch holding offered items whose last wake was read without a decision (`readerAfter` passed it) or left the log, REANNOUNCE_MS after its last announcement. */
    sweep(now: number, readerAfter: number | undefined) {
      return store.tx(() => {
        const due = q("SELECT b.* FROM batches b WHERE b.announced <= ? AND EXISTS (SELECT 1 FROM pending p WHERE p.batch = b.id AND p.state = 'offered')").all(now - REANNOUNCE_MS) as { id: string; announced: number; n: number; seq: number | null }[];
        const again: string[] = [];
        for (const b of due) {
          const read = b.seq !== null && readerAfter !== undefined && readerAfter >= b.seq;
          if (!read && now - b.announced < LOG_KEEP_MS) continue;
          const left = (q("SELECT COUNT(*) AS n FROM pending WHERE batch = ? AND state = 'offered'").get(b.id) as { n: number }).n;
          q("UPDATE batches SET announced = ?, n = n + 1, seq = NULL WHERE id = ?").run(now, b.id);
          wake(b.id, left, b.n + 1, now);
          again.push(b.id);
        }
        return again;
      });
    },

    logged(eventId: string, seq: number) {
      const batch = /^jb:([^:]+)/.exec(eventId)?.[1];
      if (batch) q("UPDATE batches SET seq = ? WHERE id = ?").run(seq, batch);
    },

    /** One digest per owner-local day: `day` is the owner's own date (YYYY-MM-DD), so a second batch the same day adds nothing new. */
    digest(now: number, paused: boolean | undefined, day = ownerDay(now, ownerZone())): number {
      if (paused !== false) return 0;
      return store.tx(() => {
        const s = q("SELECT COUNT(*) AS n, MIN(at) AS oldest FROM pending WHERE state IN ('queued', 'offered')").get() as { n: number; oldest: number | null };
        if (!(s.n > DIGEST_PENDING || (s.oldest !== null && s.oldest < now - DIGEST_AGE_MS))) return 0;
        const rows = q("SELECT id, refs FROM pending WHERE state IN ('queued', 'offered') AND low = 1 AND at < ?").all(now - DIGEST_LOW_MS) as { id: string; refs: string }[];
        if (!rows.length) return 0;
        // Today's digest is already owed or went: leave these rows queued for the next owner-local day, so none is marked digested
        // without reaching the owner (a second aged batch the same day waits rather than disappearing).
        const key = `notify:digest:${day}`;
        const owed = q("SELECT 1 FROM outbox WHERE key = ?").get(key) ?? q("SELECT 1 FROM effects WHERE key = ?").get(key);
        if (owed) return 0;
        const by = new Map<string, number>();
        for (const r of rows) { const c = (JSON.parse(r.refs) as Ev).connection; by.set(c, (by.get(c) ?? 0) + 1); }
        const parts = [...by].sort((a, b) => b[1] - a[1]).map(([c, n]) => `${n} from ${c}`).join(", ");
        const text = `Intake is behind, so it set aside ${rows.length} lower-priority item${rows.length === 1 ? "" : "s"} older than 12 hours (${parts}): mail you were only copied on, muted chats and group messages not addressed to you. Intake's page shows the queue.`;
        q(`UPDATE pending SET state = 'digested' WHERE id IN (${rows.map(() => "?").join(",")})`).run(...rows.map((r) => r.id));
        store.enqueue("notify", key, { kind: "digest", text, dedupe_key: `intake:digest:${day}` }, now);
        store.count("digested", now, rows.length, day);
        return rows.length;
      });
    },

    status(now: number) {
      const s = q("SELECT SUM(state = 'queued') AS queued, SUM(state = 'offered') AS offered, MIN(at) AS oldest FROM pending WHERE state IN ('queued', 'offered')").get() as { queued: number | null; offered: number | null; oldest: number | null };
      const oldest = q("SELECT refs, state, at FROM pending WHERE state IN ('queued', 'offered') ORDER BY at LIMIT 10").all() as { refs: string; state: string; at: number }[];
      return {
        pending: (s.queued ?? 0) + (s.offered ?? 0), offered: s.offered ?? 0, oldest_at: s.oldest ? new Date(s.oldest).toISOString() : null,
        digested_today: store.counts(ownerDay(now, ownerZone())).digested ?? 0,
        oldest_items: oldest.map((r) => { const e = JSON.parse(r.refs) as Ev; return { connection: e.connection, author: e.author, author_name: e.author_name, resource_name: e.data?.resource_name, kind: e.kind, url: e.url, state: r.state, at: new Date(r.at).toISOString() }; }),
      };
    },
  };
}
export type Judgment = ReturnType<typeof createJudgment>;
