// The judgment queue (spec §3): items the rules left to the agent, durable until the agent's outcome commits.
//   1. Queued rows wait until their conversation has been quiet for COALESCE_MS, then go out in batches of at most
//      BATCH_ITEMS items or BATCH_BYTES (a conversation's rows stay together).
//   2. Each batch is announced by one small wake event on Intake's own connection (`intake`, resource `queue`, kind
//      `judgment`); the live `intake-judgment` routine reads it and calls intake_items, then intake_decide.
//   3. A batch whose wake was read without a decision, or whose wake left the log, is announced again after REANNOUNCE_MS.
//   4. When the queue is far behind (more than DIGEST_PENDING items, or the oldest past DIGEST_AGE_MS), the low-value items
//      older than DIGEST_LOW_MS go to the owner as one digest and leave the queue; never while the judgment routine is paused.
import { randomUUID } from "node:crypto";
import { keysOf, type Ev } from "./rules.ts";
import type { Pending, Store } from "./store.ts";

export const COALESCE_MS = 120_000, BATCH_ITEMS = 20, BATCH_BYTES = 40_000, REANNOUNCE_MS = 2 * 3600_000, LOG_KEEP_MS = 3 * 864e5;
export const DIGEST_PENDING = 2000, DIGEST_AGE_MS = 24 * 3600_000, DIGEST_LOW_MS = 12 * 3600_000;
/** What one intake_items reply holds at most (a tool reply stays under ~8k characters). */
const PAGE_CHARS = 6000;
export const OUTCOMES = ["nothing", "owner", "agent", "alert", "note"] as const;
export type Decision = { item: string; outcome: (typeof OUTCOMES)[number]; agent?: string; task?: string };

export function createJudgment(store: Store) {
  const q = (sql: string) => store.db.prepare(sql);
  const wake = (batch: string, n: number, announce: number, at: number) =>
    store.enqueue("event", `event:jb:${batch}:${announce}`, { connection: "intake", resource: "queue", kind: "judgment", id: announce ? `jb:${batch}:${announce}` : `jb:${batch}`, data: { batch, items: n } }, at);

  return {
    /**
     * Cuts what has waited COALESCE_MS since its conversation's first queued item into batches, and announces each. A
     * conversation's items go together while they fit; a long one is split, never held back.
     */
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

    /** A page of a batch's items (the oldest offered batch when none is named), each with the open task of its conversation. */
    items(batch: string | undefined, after = 0) {
      const b = batch ?? (q("SELECT batch FROM pending WHERE state = 'offered' ORDER BY at LIMIT 1").get() as { batch: string } | undefined)?.batch;
      if (!b) return { batch: null, items: [], done: true };
      const rows = q("SELECT rowid AS r, * FROM pending WHERE batch = ? AND state = 'offered' AND rowid > ? ORDER BY rowid").all(b, after) as (Pending & { r: number })[];
      const items: Record<string, unknown>[] = [];
      let chars = 0, next = after;
      for (const row of rows) {
        const ev = JSON.parse(row.refs) as Ev;
        const m = q("SELECT task FROM markers WHERE conv = ? AND open = 1").get(row.conv) as { task: string } | undefined;
        const item = { item: row.id, conversation: row.conv, connection: ev.connection, resource: ev.resource, kind: ev.kind, author: ev.author, author_name: ev.author_name, at: ev.at,
          url: ev.url, thread: ev.thread, labels: ev.labels, data: ev.data, from_owner: ev.from_owner, truncated: ev.truncated, text: ev.text, ...(m ? { open_task: m.task } : {}) };
        const n = JSON.stringify(item).length;
        if (items.length && chars + n > PAGE_CHARS) break;
        items.push(item); chars += n; next = row.r;
      }
      const more = rows.length > items.length;
      return { batch: b, items, ...(more ? { next } : {}), done: !more };
    },

    /**
     * Commits the agent's outcomes: each offered item becomes decided, its outcome counts toward its narrow keys, and a task it
     * names becomes its conversation's open task. Items already decided, or unknown, are reported and change nothing.
     */
    decide(decisions: Decision[], now: number) {
      return store.tx(() => {
        const out = { decided: 0, already: [] as string[], unknown: [] as string[] };
        for (const d of decisions) {
          const row = q("SELECT * FROM pending WHERE id = ?").get(d.item) as Pending | undefined;
          if (!row) { out.unknown.push(d.item); continue; }
          if (row.state === "decided" || row.state === "digested") { out.already.push(d.item); continue; }
          q("UPDATE pending SET state = 'decided' WHERE id = ?").run(d.item);
          const ev = JSON.parse(row.refs) as Ev;
          const outcome = d.outcome === "agent" && d.agent ? `agent:${d.agent}` : d.outcome;
          for (const k of keysOf(ev)) q("INSERT INTO decisions (key, outcome, at, item) VALUES (?, ?, ?, ?)").run(k.key, outcome, now, d.item);
          // A task handed to a teammate is theirs: its conversation isn't noted on (a follow-up is judged).
          if (d.task && d.outcome !== "agent") store.putMarker({ conv: row.conv, task: d.task, key: keysOf(ev)[0]?.key ?? null, name: keysOf(ev)[0]?.name ?? null, author: ev.author ?? null, ...(ev.connection === "google_workspace" ? { account: ev.resource } : {}) }, now);
          store.count(`decided:${d.outcome}`, now);
          out.decided++;
        }
        return out;
      });
    },

    /**
     * Announces again each batch still holding offered items whose last wake was read without a decision (the judgment
     * routine's cursor passed it: `readerAfter`) or has left the log, REANNOUNCE_MS after its last announcement.
     */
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

    /** The wake event of a batch was logged at `seq` (the kernel's answer to the send). */
    logged(eventId: string, seq: number) {
      const batch = /^jb:([^:]+)/.exec(eventId)?.[1];
      if (batch) q("UPDATE batches SET seq = ? WHERE id = ?").run(seq, batch);
    },

    /** The owner's digest when the queue is far behind: one notify, the items marked digested. Never while `paused` isn't false. */
    digest(now: number, paused: boolean | undefined): number {
      if (paused !== false) return 0;
      return store.tx(() => {
        const s = q("SELECT COUNT(*) AS n, MIN(at) AS oldest FROM pending WHERE state IN ('queued', 'offered')").get() as { n: number; oldest: number | null };
        if (!(s.n > DIGEST_PENDING || (s.oldest !== null && s.oldest < now - DIGEST_AGE_MS))) return 0;
        const rows = q("SELECT id, refs FROM pending WHERE state IN ('queued', 'offered') AND low = 1 AND at < ?").all(now - DIGEST_LOW_MS) as { id: string; refs: string }[];
        if (!rows.length) return 0;
        const by = new Map<string, number>();
        for (const r of rows) { const c = (JSON.parse(r.refs) as Ev).connection; by.set(c, (by.get(c) ?? 0) + 1); }
        const parts = [...by].sort((a, b) => b[1] - a[1]).map(([c, n]) => `${n} from ${c}`).join(", ");
        const text = `Intake is behind, so it set aside ${rows.length} lower-priority item${rows.length === 1 ? "" : "s"} older than 12 hours (${parts}): mail you were only copied on, muted chats and group messages not addressed to you. Intake's page shows the queue.`;
        q(`UPDATE pending SET state = 'digested' WHERE id IN (${rows.map(() => "?").join(",")})`).run(...rows.map((r) => r.id));
        store.enqueue("notify", `notify:digest:${now}`, { kind: "digest", text, dedupe_key: `intake:digest:${new Date(now).toISOString().slice(0, 13)}` }, now);
        store.count("digested", now, rows.length);
        return rows.length;
      });
    },

    /** The queue's numbers (GET /status and the page). */
    status(now: number) {
      const s = q("SELECT SUM(state = 'queued') AS queued, SUM(state = 'offered') AS offered, MIN(at) AS oldest FROM pending WHERE state IN ('queued', 'offered')").get() as { queued: number | null; offered: number | null; oldest: number | null };
      const oldest = q("SELECT refs, state, at FROM pending WHERE state IN ('queued', 'offered') ORDER BY at LIMIT 10").all() as { refs: string; state: string; at: number }[];
      return {
        pending: (s.queued ?? 0) + (s.offered ?? 0), offered: s.offered ?? 0, oldest_at: s.oldest ? new Date(s.oldest).toISOString() : null,
        digested_today: store.counts(new Date(now).toISOString().slice(0, 10)).digested ?? 0,
        oldest_items: oldest.map((r) => { const e = JSON.parse(r.refs) as Ev; return { connection: e.connection, author: e.author, author_name: e.author_name, resource_name: e.data?.resource_name, kind: e.kind, url: e.url, state: r.state, at: new Date(r.at).toISOString() }; }),
      };
    },
  };
}
export type Judgment = ReturnType<typeof createJudgment>;
