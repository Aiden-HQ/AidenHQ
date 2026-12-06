import { z } from "zod";
import { append } from "../events/index.ts";
import { AgentId, TaskId, type Actor, type WorkspaceId } from "../kinds/index.ts";
import { conversationKey, eventSourceId, spawnSettle } from "../sources/index.ts";
import type { Tx } from "../store/index.ts";
import { comment } from "../work/index.ts";
import { claimState, routeOfLegacy, type SeqMap } from "./decide.ts";
import { KIND, listed, mapped, upsertMapped } from "./idmap.ts";
import { legacyTime, openSqlite } from "./legacy.ts";
import type { Counts, StepCtx } from "./step.ts";

// The event tail and the routing state legacy had already decided (plan Task 5). Events append through `events.append` in
// legacy `seq` order and each takes its `seq` into `cutover.seqmap`. Every imported event gets the route legacy gave it, and
// the router starts at the head, so nothing imported is routed again: history never acts. What still owes work (a pending
// summons, a line the summon path had not forwarded) is an obligation, run once after reopen.

const EVENTS = "data/kernel/events.db";
const KERNEL = "data/kernel/kernel.db";
const CHUNK = 500;
// A pending claim's settle wait (`REACT_WAIT_MS`, 10 min) counts from `opened_at`. It starts at reopen, not at import, so the
// hours a rehearsed freeze can take do not release every claim to triage.
const REOPEN_GRACE_MS = 60 * 60_000;

const Row = z.object({
  seq: z.number(),
  connection: z.string(),
  id: z.string(),
  kind: z.string(),
  author: z.string().nullable(),
  held: z.number().transform((n) => n === 1),
  release: z.string(),
  body: z.string().transform((s) => z.looseObject({ revision: z.string().optional(), from_owner: z.boolean().optional(), data: z.looseObject({ backfill: z.unknown().optional() }).optional() }).parse(JSON.parse(s))),
  at: legacyTime,
});
type LegacyEvent = z.infer<typeof Row>;
const READ_EVENTS = "select seq, connection, id, kind, author, held, release, body, at from events order by seq";

/** The account each event connection's new source id carries (legacy events have none); a connection it lacks stops the import. */
function accountOf(ctx: StepCtx, connections: Iterable<string>): (connection: string) => string {
  const have = ctx.connections ?? {};
  const missing = [...new Set(connections)].filter((c) => !have[c]).sort();
  if (missing.length) throw new Error(`the import has no account for event connection ${missing.join(", ")}: name it in the connections the import is given`);
  return (c) => have[c]?.account ?? "";
}

const Position = z.object({ position: z.coerce.bigint() });
const setRoute = (tx: Tx, ws: WorkspaceId, position: bigint, route: string, task?: string) =>
  tx.query(
    "insert into core.event_routes (workspace_id, position, route, task_id) values ($1, $2, $3, $4) on conflict (workspace_id, position) do update set route = excluded.route, task_id = excluded.task_id",
    [ws, position.toString(), route, task ?? null],
  );

/**
 * Appends one legacy event as the log would hold it had the new core ingested it (same source, id and body shape as a
 * committed page), or finds the position it already has. Returns that position.
 */
async function importOne(tx: Tx, ws: WorkspaceId, e: LegacyEvent, account: string): Promise<bigint> {
  const copy = e.release === "reoffer";
  const source = copy ? `release:${e.connection}` : e.connection;
  const sourceId = eventSourceId(account, { id: e.id, revision: e.body.revision });
  const actor: Actor = copy ? { kind: "system" } : { kind: "connector", connection: e.connection, externalId: e.author ?? "", attestedOwner: e.body.from_owner === true };
  const r = await append(tx, ws, { source, sourceId, kind: e.kind, actor, body: { ...e.body, connection: e.connection, account }, at: e.at });
  if ("position" in r) return r.position;
  const { rows } = await tx.query("select position from events.log where workspace_id = $1 and source = $2 and source_id = $3", [ws, source, sourceId]);
  return Position.parse(rows[0]).position;
}

/** Event tail: every retained legacy event, in `seq` order, with its route; the router then starts at the head. */
export async function eventsTail(ctx: StepCtx): Promise<Counts> {
  const { store, ws } = ctx;
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  const db = openSqlite(ctx.src.root, EVENTS);
  if (!db) return counts;
  let rows: LegacyEvent[];
  try {
    rows = db.rows(Row, READ_EVENTS);
  } finally {
    db.close();
  }
  counts.legacy = rows.length;
  const account = accountOf(ctx, rows.map((r) => r.connection));
  let last = 0n;
  for (let i = 0; i < rows.length; i += CHUNK) {
    await store.tx(async (tx) => {
      for (const e of rows.slice(i, i + CHUNK)) {
        // Legacy served a backfill row to no reader, and the new core never logs baseline items as news.
        if (e.body.data?.backfill === true) counts.dropped["backfill"] = (counts.dropped["backfill"] ?? 0) + 1;
        else {
          last = await importOne(tx, ws, e, account(e.connection));
          await setRoute(tx, ws, last, routeOfLegacy(e));
          counts.imported++;
        }
        await tx.query("insert into cutover.seqmap (workspace_id, legacy_seq, position) values ($1, $2, $3) on conflict do nothing", [ws, e.seq, last.toString()]);
      }
    });
  }
  // Legacy routed every imported event; the router starts where the log ends.
  await store.tx((tx) => moveRouterToHead(tx, ws));
  return counts;
}

async function moveRouterToHead(tx: Tx, ws: WorkspaceId): Promise<void> {
  await tx.query(
    `insert into core.subscriptions (workspace_id, owner_kind, position) values ($1, 'router', coalesce((select position from events.heads where workspace_id = $1), 0))
     on conflict (workspace_id) where owner_kind = 'router' do update set position = greatest(core.subscriptions.position, excluded.position)`,
    [ws],
  );
}

/** The imported log's positions for each legacy `seq`, ascending. */
export async function loadSeqMap(tx: Tx, ws: WorkspaceId): Promise<SeqMap> {
  const { rows } = await tx.query("select legacy_seq, position from cutover.seqmap where workspace_id = $1 order by legacy_seq", [ws]);
  return rows.map((r) => ({ legacy: z.coerce.number().parse(r.legacy_seq), position: z.coerce.bigint().parse(r.position) }));
}

const Summons = z.object({
  id: z.number(),
  connection: z.string(),
  conv: z.string(),
  resource: z.string(),
  thread: z.string().nullable(),
  message: z.string(),
  agent: z.string(),
  state: z.string(),
  task: z.string().nullable(),
  reacted: z.number(),
  events: z.string().transform((s) => z.array(z.looseObject({ id: z.string(), revision: z.string().optional() })).parse(JSON.parse(s))),
  at: legacyTime,
  entry: z.string().nullable(),
  closed_at: legacyTime.nullable(),
});
const Line = z.object({ id: z.number(), connection: z.string(), conv: z.string(), owner: z.number(), author: z.string().nullable(), text: z.string(), event: z.string(), at: legacyTime });

const obligation = (tx: Tx, ws: WorkspaceId, o: { key: string; store: string; state: string; disposition: "imported" | "history"; task?: string | null }) =>
  tx.query(
    "insert into cutover.obligations (workspace_id, key, store, legacy_state, disposition, task_id) values ($1, $2, $3, $4, $5, $6) on conflict do nothing",
    [ws, o.key, o.store, o.state, o.disposition, o.task ?? null],
  );

/** The position a legacy event took, by the id it had in a summons' event list. */
async function positionOf(tx: Tx, ws: WorkspaceId, source: string, sourceId: string): Promise<bigint | undefined> {
  const { rows } = await tx.query("select position from events.log where workspace_id = $1 and source = $2 and source_id = $3", [ws, source, sourceId]);
  return rows[0] ? Position.parse(rows[0]).position : undefined;
}

const Payload = z.looseObject({ id: z.string(), kind: z.string(), revision: z.string().optional(), author: z.string().optional(), from_owner: z.boolean().optional(), data: z.looseObject({ backfill: z.unknown().optional() }).optional() });

/**
 * The held original a summons or a line names: its logged position, or, when legacy committed the summons before the
 * append (a crash between the two), the event appended now from the payload the summons kept.
 */
async function ensureOriginal(tx: Tx, ws: WorkspaceId, connection: string, account: string, payload: unknown, at: Date): Promise<bigint> {
  const ev = Payload.parse(payload);
  const have = await positionOf(tx, ws, connection, eventSourceId(account, ev));
  if (have !== undefined) return have;
  const e: LegacyEvent = { seq: 0, connection, id: ev.id, kind: ev.kind, author: ev.author ?? null, held: true, release: "", body: { ...ev }, at };
  const position = await importOne(tx, ws, e, account);
  await setRoute(tx, ws, position, "held");
  return position;
}

/**
 * Summons → claims (state, conversation key, translated event positions), the release links of refused ones, each pending
 * claim's settle run (once, as an obligation), and the lines the summon path had not yet forwarded. A claimed event is never
 * delivered to a subscription first: its route is `pending` or `held`, as the router would have set it.
 */
export async function routingTail(ctx: StepCtx): Promise<Counts> {
  const { store, ws } = ctx;
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  const work = ctx.work;
  const db = openSqlite(ctx.src.root, KERNEL);
  if (!db) return counts;
  let summons: z.infer<typeof Summons>[];
  let lines: z.infer<typeof Line>[];
  try {
    summons = db.rows(Summons, "select id, connection, conv, resource, thread, message, agent, state, task, reacted, events, at, entry, closed_at from summons order by id");
    lines = db.rows(Line, "select id, connection, conv, owner, author, text, event, at from summon_lines where state = 'pending' order by id");
  } finally {
    db.close();
  }
  counts.legacy = summons.length + lines.length;
  if (!summons.length && !lines.length) return counts;
  if (!work) throw new Error("the routing import needs the core's work deps (the engine spawns each pending claim's settle run)");
  const account = accountOf(ctx, [...summons.map((s) => s.connection), ...lines.map((l) => l.connection)]);
  // Each legacy conversation's claims in order: where its pending lines go. An agent's open claim is its newest (legacy
  // supersedes a filed summons when its successor files), so an older open one of the same conversation and agent closes.
  type Held = { id: string; task: string | null; state: string; agent: string; key: string };
  const byConv = new Map<string, Held[]>();
  // Newest first, so an agent's open claim is its newest and an older open one of its conversation is imported closed: the
  // result does not depend on how often the stage re-runs.
  const open = new Map<string, string>();
  for (const s of [...summons].reverse()) {
    const state = claimState(s.state);
    if (typeof state !== "string") throw new Error(state.why);
    await store.tx(async (tx) => {
      const agent = await tx.query("select id from core.agents where workspace_id = $1 and key = $2", [ws, s.agent]);
      if (!agent.rows[0]) throw new Error(`summons ${s.id} names agent ${s.agent}, which the new core does not have`);
      const task = s.task ? ((await mapped(tx, ws, KIND.task, s.task)) ?? null) : null;
      // A filed claim whose task was not carried (an archived company) has nothing to hold lines for.
      const final = state === "filed" && !task ? "closed" : state;
      if (final !== state) await listed(tx, ws, "tail", { kind: "summons", ref: String(s.id), why: "closed: its task was not carried" });
      const acct = account(s.connection);
      const conversation = conversationKey(s.connection, acct, s.resource, s.thread ?? undefined, s.entry ? s.entry : undefined);
      const positions: bigint[] = [];
      for (const e of s.events) positions.push(await ensureOriginal(tx, ws, s.connection, acct, e, s.at));
      const agentId = AgentId.parse(agent.rows[0]?.id);
      const slot = `${s.connection}\u0000${conversation}\u0000${agentId}`;
      const winner = open.get(slot);
      const superseded = (final === "pending" || final === "filed") && winner !== undefined;
      const ending = superseded ? "closed" : final;
      const made = await upsertMapped(tx, ws, "summons", String(s.id), async () => {
        const { rows } = await tx.query(
          `insert into core.summon_claims (workspace_id, connection, conversation, message, agent_id, account, state, events, task_id, reacted_at, react_result, opened_at, released_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning id`,
          [
            ws, s.connection, conversation, s.message, agentId, acct, ending, positions.map(String), task, s.reacted ? s.at : null,
            s.reacted ? JSON.stringify("delivered") : null, ending === "pending" ? new Date(ctx.now().getTime() + REOPEN_GRACE_MS) : s.at, ending === "released" ? (s.closed_at ?? s.at) : null,
          ],
        );
        return z.uuid().parse(rows[0]?.id);
      });
      byConv.set(s.conv, [...(byConv.get(s.conv) ?? []), { id: made.id, task, state: ending, agent: s.agent, key: String(s.id) }]);
      if (ending === "pending" || ending === "filed") open.set(slot, made.id);
      // A superseded pending claim's unsettled lines go to the claim that replaced it, so none is lost with its settle run.
      if (superseded && final === "pending" && winner) await tx.query("update core.summon_claims set events = (select array_agg(distinct p order by p) from unnest(events || $3::bigint[]) p) where workspace_id = $1 and id = $2 and state = 'pending'", [ws, winner, positions.map(String)]);
      // The conversation's task by the marker a settle run files under: a claim that already made its task reuses it.
      if (task && (final === "pending" || final === "filed")) await tx.query("insert into core.task_markers (workspace_id, marker, task_id) values ($1, $2, $3) on conflict do nothing", [ws, `summon:${s.connection}:${conversation}:${s.agent}`, task]);
      // Routes: a pending claim's lines are the claim's own, a filed claim's are its task's.
      for (const p of positions) if (final === "pending" || final === "filed") await tx.query("update core.event_routes set route = $3, task_id = $4 where workspace_id = $1 and position = $2", [ws, p.toString(), final === "pending" ? "pending" : "held", final === "filed" ? task : null]);
      if (ending === "released") {
        // Each refused line's hand-back copy is linked to its original, so a reader past the original gets the copy once.
        for (const e of s.events) {
          const original = await positionOf(tx, ws, s.connection, eventSourceId(acct, e));
          const copy = await positionOf(tx, ws, `release:${s.connection}`, eventSourceId(acct, e));
          if (original !== undefined && copy !== undefined)
            await tx.query("insert into core.summon_releases (workspace_id, claim_id, original_position, copy_position) values ($1, $2, $3, $4) on conflict do nothing", [ws, made.id, original.toString(), copy.toString()]);
        }
      }
      if (ending === "pending") {
        // Once: a re-run finds the claim in the idmap, so no second run is spawned (its key is the claim's).
        if (made.fresh) await spawnSettle(work.engine, tx, ws, made.id);
        await obligation(tx, ws, { key: `import:summons:${s.id}`, store: KERNEL, state: "summons.claimed", disposition: "imported" });
      }
    });
    counts.imported++;
  }
  // A line the summon path had not forwarded when ingress stopped goes where legacy would have sent it: a held comment on
  // each task the conversation filed, else onto the claim still filing (settlement holds it with the rest), else a released
  // copy. Keyed by the legacy line, so a re-run adds nothing.
  for (const l of lines) {
    await store.tx(async (tx) => {
      const held = byConv.get(l.conv) ?? [];
      const filed = held.filter((h) => h.state === "filed" && h.task);
      const pending = held.filter((h) => h.state === "pending");
      const ev = z.looseObject({ id: z.string(), revision: z.string().optional() }).parse(JSON.parse(l.event));
      const acct = account(l.connection);
      const key = `import:summon-line:${l.id}`;
      const original = await ensureOriginal(tx, ws, l.connection, acct, JSON.parse(l.event), l.at);
      if (filed.length) {
        const by: Actor = { kind: "connector", connection: l.connection, externalId: l.author ?? "", attestedOwner: l.owner === 1 };
        for (const h of filed) {
          const task = TaskId.parse(h.task);
          // Legacy marks each post, so a line whose post landed before the freeze is already on the task.
          const posted = await tx.query(
            "select 1 from core.comments where workspace_id = $1 and task_id = $2 and author->>'kind' <> 'agent' and body ~ $3",
            [ws, task, `(^|\n)<!-- summon-line:${l.id} -->[ \t\r]*(\n|$)`],
          );
          if (!posted.rowCount) await comment({ ...work, tx, ws }, task, { body: l.text, by, effect: { key: `${key}:${h.key}`, item: key }, hold: true });
        }
      } else if (pending.length) {
        for (const h of pending) await tx.query("update core.summon_claims set events = case when events @> array[$3::bigint] then events else array_append(events, $3::bigint) end where workspace_id = $1 and id = $2", [ws, h.id, original.toString()]);
        await setRoute(tx, ws, original, "pending");
      } else {
        const r = await append(tx, ws, { source: `release:${l.connection}`, sourceId: eventSourceId(acct, ev), kind: "message", actor: { kind: "system" }, body: { ...ev, connection: l.connection, account: acct }, at: l.at });
        const link = held[0];
        if ("position" in r) {
          await setRoute(tx, ws, r.position, "released");
          if (link) await tx.query("insert into core.summon_releases (workspace_id, claim_id, original_position, copy_position) values ($1, $2, $3, $4) on conflict do nothing", [ws, link.id, original.toString(), r.position.toString()]);
        }
      }
      await obligation(tx, ws, { key, store: KERNEL, state: "summon_lines.pending", disposition: "imported", task: filed[0]?.task ?? null });
    });
    counts.imported++;
  }
  // Held originals and copies appended above are decided here: the router does not route them again.
  await store.tx((tx) => moveRouterToHead(tx, ws));
  return counts;
}
