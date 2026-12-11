import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Actor, TaskId, UserId, type WorkspaceId } from "../kinds/index.ts";
import type { Store, Tx } from "../store/index.ts";

export { Actor };
// `at`: a time the event happened before it was logged (the legacy importer keeps each event's own time).
type NewEvent = { source: string; sourceId: string; kind: string; actor: Actor; taskId?: TaskId; body: unknown; at?: Date };

export const LoggedRow = z.object({
  position: z.coerce.bigint(),
  source: z.string(),
  sourceId: z.string(),
  kind: z.string(),
  actor: Actor,
  taskId: TaskId.nullable(),
  body: z.unknown(),
  at: z.date(),
});
export type Logged = z.infer<typeof LoggedRow>;
const Head = z.object({ position: z.coerce.bigint(), pruned_through: z.coerce.bigint() });
declare const held: unique symbol;
/** The workspace's head, locked by this transaction: an append that is handed it reads the position without locking again. */
export type HeldHead = z.infer<typeof Head> & { readonly [held]: true };

/**
 * What an agent, a module or the kernel tells the owner. `decision` needs their call, `alert` something wrong now and
 * `report` one they scheduled; these go at once. `done` (a finished result) and `info` (news) wait for their digest. `reply`
 * is an agent's answer on its chat, back to the channel the owner asked on: only the kernel records one (`AgentNotice`).
 * `dedupe_key`: one notice per key on the same task within 10 minutes (default: the same words about the same task). `questions`: options
 * the owner may pick from, which a channel may render.
 */
/** The one event kind an owner notice is; only `recordNotice` writes it, so module code can never forge one. */
export const NOTICE_EVENT = "notice.owner";
/** How long the event log and the audit that reads it keep an entry. */
export const LOG_DAYS = 14;
export const NOTICE_KINDS = ["decision", "done", "info", "alert", "report", "reply"] as const;
export const OwnerNotice = z.strictObject({
  kind: z.enum(NOTICE_KINDS),
  text: z.string().trim().min(1).max(4_000),
  dedupe_key: z.string().min(1).max(200).optional(),
  questions: z.array(z.string().trim().min(1).max(200)).min(1).max(5).optional(),
  // A `reply`'s connection: the one the owner asked on, whose channel it goes to first.
  via: z.string().min(1).max(200).optional(),
  // A `reply`'s conversation: the source chat it answers (a Slack thread), so it goes there and not to the main timeline.
  channel: z.string().min(1).max(200).optional(),
  thread: z.string().min(1).max(200).optional(),
  // The entry point the conversation came in by (`slack:app:<id>`): a thread answered as that app's bot, the one in the chat.
  entry: z.string().min(1).max(200).optional(),
  // The pending owner decision the kernel announces (`decision.opened`); only the core's own notices carry one.
  decision: z.uuid().optional(),
  // What the notice is about, set by the core (`connection:<name>`): the digest leaves out a held line whose subject the
  // owner was already alerted about.
  subject: z.string().min(1).max(200).optional(),
});
export type OwnerNotice = z.infer<typeof OwnerNotice>;
/** What an agent's `notify` or a module's may say: every kind but the kernel's `reply`, and never a decision to answer. */
export const AgentNotice = OwnerNotice.omit({ via: true, channel: true, thread: true, entry: true, decision: true, subject: true }).extend({ kind: z.enum(["decision", "done", "info", "alert", "report"]) });

/**
 * Records an owner notice under its producer's stable key: a retry records nothing new. Returns the notice's id, the
 * idempotency key its delivery uses, and the notice as recorded (as asked, for a retry after the log pruned the original).
 */
export async function recordNotice(tx: Tx, ws: WorkspaceId, n: { source: string; key: string; actor: Actor; task?: TaskId; notice: OwnerNotice }): Promise<{ id: string; notice: OwnerNotice }> {
  const r = await write(tx, ws, { source: n.source, sourceId: n.key, kind: NOTICE_EVENT, actor: n.actor, ...(n.task ? { taskId: n.task } : {}), body: OwnerNotice.parse(n.notice) });
  const id = `${n.source}:${n.key}`;
  if (!("duplicate" in r)) return { id, notice: n.notice };
  const { rows } = await tx.query("select body from events.log where workspace_id = $1 and source = $2 and source_id = $3 order by position desc limit 1", [ws, n.source, n.key]);
  // A retry after the log pruned the original (its receipt outlives it) is still a retry: nothing new, the notice as asked.
  return { id, notice: rows[0] ? OwnerNotice.parse(rows[0].body) : n.notice };
}

/**
 * When the owner was last paged (an alert or a decision, or a notice with one-tap answers) about any of `subjects` after
 * `since`, from any producer; undefined if not. A page is a notice the delivery ledger holds queued (on its way) or delivered,
 * or one recorded and not yet in the ledger (intake is about to queue it). One whose send is `unknown` may never have arrived,
 * and `notify` stops trying it, so it is not a page; neither is one the ledger dropped as a duplicate.
 */
export async function pagedSince(db: Pick<Tx, "query">, ws: WorkspaceId, subjects: string[], since: Date): Promise<Date | undefined> {
  const { rows } = await db.query(
    `select max(at) as at from (
       select created_at as at from core.notices
        where workspace_id = $1 and created_at > $2 and subject = any($3) and state in ('queued', 'delivered')
          and (kind in ('alert', 'decision') or questions is not null)
       union all
       select at from events.log e
        where workspace_id = $1 and at > $2 and kind = $4 and body->>'subject' = any($3)
          and (body->>'kind' in ('alert', 'decision') or body ? 'questions')
          and not exists (select 1 from core.notices n where n.workspace_id = e.workspace_id and n.source = e.source || ':' || e.source_id)
     ) pages`,
    [ws, since, subjects, NOTICE_EVENT],
  );
  const at = rows[0]?.at;
  return at instanceof Date ? at : undefined;
}

// Locking the head serialises appends per workspace, so positions follow commit order with no gaps a reader could skip.
// Every workspace has its head row from creation (a trigger on `core.workspaces`), so this is one locking read.
export async function lockHead(tx: Tx, ws: WorkspaceId): Promise<HeldHead> {
  const { rows } = await tx.query("select position, pruned_through from events.heads where workspace_id = $1 for update", [ws]);
  if (!rows[0]) throw new Error(`workspace ${ws} has no event head`);
  // as: only this function makes a HeldHead, right after taking the lock.
  return Head.parse(rows[0]) as HeldHead;
}

export async function append(tx: Tx, ws: WorkspaceId, e: NewEvent, o: { head?: HeldHead } = {}): Promise<{ position: bigint } | { duplicate: true }> {
  // An owner notice comes only through `recordNotice`, so a module's event (a source item, a module's own append) can
  // never tell the owner something.
  if (e.kind === NOTICE_EVENT) throw new Error(`${NOTICE_EVENT} is written only through recordNotice`);
  return write(tx, ws, e, o.head);
}

/** One board-account action, for the audit log: the actor is the signed-in person and the body carries only the short target and detail. */
export async function recordUserAction(
  tx: Tx,
  ws: WorkspaceId,
  user: UserId,
  kind: string,
  target: string,
  detail: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await append(tx, ws, { source: "audit", sourceId: `${kind}:${randomUUID()}`, kind, actor: { kind: "user", user }, body: { ...extra, target, detail } });
}

async function write(tx: Tx, ws: WorkspaceId, e: NewEvent, head?: HeldHead): Promise<{ position: bigint } | { duplicate: true }> {
  // The lock is its own statement before the insert, so the receipt check sees every append committed before it.
  // The position is read from the row under that lock, so an item rolled back to its savepoint leaves no hole.
  if (!head) await lockHead(tx, ws);
  // One statement: the receipt (`events.keys`, the only dedupe) is taken first and the log row appended only when it was new.
  // The receipt ages from when it was taken, never earlier: an imported event's own past time would let retention drop the
  // receipt at once and a re-read announce the item again.
  const { rows } = await tx.query(
    `with k as (
       insert into events.keys (workspace_id, source, source_id, at) values ($1, $2::text, $3::text, greatest(coalesce($8::timestamptz, now()), now()))
       on conflict do nothing returning workspace_id
     ), ins as (
       insert into events.log (workspace_id, position, source, source_id, kind, actor, task_id, body, at)
       select h.workspace_id, h.position + 1, $2::text, $3::text, $4::text, $5::jsonb, $6::uuid, $7::jsonb, coalesce($8::timestamptz, now())
       from events.heads h join k on k.workspace_id = h.workspace_id where h.workspace_id = $1 returning position
     ), up as (update events.heads h set position = ins.position from ins where h.workspace_id = $1 returning h.position, h.workspace_id)
     select position, pg_notify('events', workspace_id::text) from up`,
    [ws, e.source, e.sourceId, e.kind, JSON.stringify(e.actor), e.taskId ?? null, JSON.stringify(e.body ?? null), e.at ?? null],
  );
  if (!rows[0]) return { duplicate: true };
  return { position: Head.shape.position.parse(rows[0].position) };
}

export async function read(tx: Tx, ws: WorkspaceId, after: bigint, o: { kinds?: string[]; sources?: string[]; limit: number; through?: bigint }): Promise<{ rows: Logged[]; gap: boolean; prunedThrough: bigint }> {
  // One statement, so the page and the prune watermark share a snapshot and a concurrent prune can't hide a gap.
  const { rows } = await tx.query(
    `select h.pruned_through, l.* from (select coalesce((select pruned_through from events.heads where workspace_id = $1), 0) as pruned_through) h
     left join lateral (
       select position, source, source_id as "sourceId", kind, actor, task_id as "taskId", body, at from events.log
       where workspace_id = $1 and position > $2 and ($3::text[] is null or kind = any($3)) and ($4::text[] is null or source = any($4))
         and ($6::bigint is null or position <= $6)
       order by position limit $5
     ) l on true
     order by l.position`,
    [ws, after.toString(), o.kinds ?? null, o.sources ?? null, o.limit, o.through?.toString() ?? null],
  );
  const prunedThrough = Head.shape.pruned_through.parse(rows[0]?.pruned_through ?? 0);
  // On a gap a reader may resume from prunedThrough: everything at or below it is gone.
  return { rows: rows.filter((r) => r.position !== null).map((r) => LoggedRow.parse(r)), gap: after < prunedThrough, prunedThrough };
}

const PRUNE_BATCH = 5_000;
// Prunes only a contiguous prefix (positions below the first row it keeps), so pruned_through is a safe resume point. Each
// batch is its own short transaction under the head lock, so appends never wait behind a long delete.
export async function prune(store: Store, ws: WorkspaceId, before: Date, batch = PRUNE_BATCH): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await store.tx(async (tx) => {
      const head = await lockHead(tx, ws);
      const { rows } = await tx.query(
        `with next as (
           select position, at from events.log where workspace_id = $1 and position > $3 order by position limit $4
         ), cut as (select coalesce((select min(position) - 1 from next where at >= $2), (select max(position) from next)) as p),
         gone as (delete from events.log where workspace_id = $1 and position > $3 and position <= (select p from cut) returning position)
         update events.heads set pruned_through = greatest(pruned_through, coalesce((select max(position) from gone), 0))
         where workspace_id = $1 returning (select count(*) from gone)::int as n`,
        [ws, before, head.pruned_through.toString(), batch],
      );
      return z.number().parse(rows[0]?.n);
    });
    total += n;
    if (n < batch) return total;
  }
}

const KEYS_BATCH = 5_000;
// Receipts older than `before` go in short batches. Each batch holds the head, so a prune never races an append's receipt check.
export async function pruneKeys(store: Store, ws: WorkspaceId, before: Date, batch = KEYS_BATCH): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await store.tx(async (tx) => {
      await lockHead(tx, ws);
      const { rowCount } = await tx.query(
        // A receipt whose log row is still kept stays (a backdated row can sit behind the log's contiguous prune), and so does
        // one taken at or after the oldest range its connection's sources still owe or walk: the walk reads that range back,
        // and only the receipt keeps it from announcing again.
        `with floor as (
           select c.connection, min(least(coalesce(s.owed_from, 'infinity'), case when s.resync->>'owed' = 'true' then (s.resync->>'from')::timestamptz else 'infinity' end)) as at
             from core.source_scopes s join core.source_schemas c on c.workspace_id = s.workspace_id and c.source = s.source
            where s.workspace_id = $1 group by c.connection)
         delete from events.keys where (workspace_id, source, source_id) in (
           select k.workspace_id, k.source, k.source_id from events.keys k left join floor f on f.connection = k.source
            where k.workspace_id = $1 and k.at < least($2, coalesce(f.at, $2))
              -- Debt on a source not loaded since its connection was recorded: which receipts it needs is unknown, so none go.
              and not exists (select 1 from floor u where u.connection is null and u.at < 'infinity')
              and not exists (select 1 from events.log l where l.workspace_id = k.workspace_id and l.source = k.source and l.source_id = k.source_id)
            limit $3)`,
        [ws, before, batch],
      );
      return rowCount ?? 0;
    });
    total += n;
    if (n < batch) return total;
  }
}

/** The `host.reboot` event: the updater rebooted the host by itself (its source id is the alert's). The fleet reads it; the owner is not told. */
export async function fileHostReboot(store: Store, ws: WorkspaceId, a: { id: string; text: string; at: Date }): Promise<void> {
  await store.tx((tx) => append(tx, ws, { source: "core", sourceId: `host.reboot:${a.id}`, kind: "host.reboot", actor: { kind: "system" }, body: { id: a.id, text: a.text, at: a.at.toISOString() } }));
}
/** The `deploy.settled` event: a release is running and healthy. Its source id is the release, so every poll and restart after the first is a no-op. */
export async function fileDeploySettled(store: Store, ws: WorkspaceId, e: { release: string; product: string; previous: string | null; at: Date; repo: string }): Promise<void> {
  await store.tx((tx) => append(tx, ws, { source: "core", sourceId: `deploy.settled:${e.release}`, kind: "deploy.settled", actor: { kind: "system" }, body: { release: e.release, product: e.product, previous: e.previous, at: e.at.toISOString(), repo: e.repo } }));
}
