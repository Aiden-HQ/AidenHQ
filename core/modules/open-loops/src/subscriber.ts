// Open Loops' subscriber (C3, C4). Handlers only record: the core's task events open, reopen and close an obligation's row, a
// later item in an obligation's conversation is evidence, and the owner writing on the task is too. One dispatcher (`work`, on
// `open-loops.due` and the tick) repairs the rows against the open `waiting-on` tasks (adoption, a missed event), closes what
// was judged delivered, notes what cannot be chased, prunes old closed rows and hands the agent the rows that are due,
// claimed so a dead run's claim expires and the row comes due again.
import { backoff, isMap, wallOn, type HostApi } from "@aidenhq/core-sdk";
import { addWorkdays, chaseEntries, convOf, partsOf, safe, type Chase } from "./chase.ts";

type Query = HostApi["db"]["query"];
export const AGENT = "open-loops";
export const ROUTINE = "open-loops.open-loops-work";
export const DUE = "open-loops.due";
const TICK = "open-loops.tick";
const LABEL = "waiting-on";
const LEASE = "30 minutes";
const PASS_ROWS = 20;
const PASS_EFFECTS = 200;
const PRUNE_BATCH = 100;
const REPLY_KINDS = new Set(["message", "reply"]);
const ADOPT_PER_PASS = 100;

export type Delivered = { position: string; source: string; connection?: string; kind: string; actor?: unknown; body?: unknown; at?: string; taskId?: string; route?: string };
type Out =
  | { kind: "enqueue"; agent: string; routine: string; body: Record<string, unknown> }
  | { kind: "close_keyed"; key: string; as: "done"; body: string }
  | { kind: "comment"; task: string; body: string; open_only: true }
  | { kind: "create_task"; owner: true; title: string; key: string; attach: { task: string }; role: "owner"; evidence: Record<string, unknown> }
  | { kind: "emit"; event: string; body: Record<string, unknown> };
export type Effect = { position: string } & Out;

const isDelivered = (v: unknown): v is Delivered => isMap(v) && typeof v.position === "string" && typeof v.source === "string" && typeof v.kind === "string";
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

type Filing = { key: string; role: string; evidence: Record<string, unknown> };
type Found = { task: string; number: number; status: string; labels: string[]; filings: Filing[]; created_at?: string };

async function findTasks(host: HostApi["host"], by: { task: string } | { label: string }): Promise<Found[]> {
  const out: Found[] = [];
  let after: string | undefined;
  do {
    const r = await host("tasks.find", { ...by, ...(after ? { after } : {}) });
    for (const t of isMap(r) && Array.isArray(r.tasks) ? r.tasks : []) {
      if (!isMap(t) || typeof t.task !== "string" || typeof t.status !== "string") continue;
      const filings = (Array.isArray(t.filings) ? t.filings : []).flatMap((f) => (isMap(f) && typeof f.key === "string" ? [{ key: f.key, role: String(f.role), evidence: isMap(f.evidence) ? f.evidence : {} }] : []));
      out.push({ task: t.task, number: Number(t.number), status: t.status, labels: Array.isArray(t.labels) ? t.labels.map(String) : [], filings, ...(typeof t.created_at === "string" ? { created_at: t.created_at } : {}) });
    }
    after = isMap(r) && typeof r.next === "string" ? r.next : undefined;
  } while (after);
  return out;
}

const isOpen = (t: Found) => t.status === "open" || t.status === "waiting_owner";

async function quiet(host: HostApi["host"]): Promise<{ days: number; timezone: string }> {
  const got = await host("settings.read", { keys: ["open_loops_quiet_days", "timezone"] });
  const at = (k: string) => (isMap(got) && isMap(got[k]) ? got[k].value : undefined);
  const days = Number(at("open_loops_quiet_days"));
  return { days: Number.isFinite(days) && days >= 1 ? Math.floor(days) : 2, timezone: str(at("timezone")) ?? "UTC" };
}

/** A waiting-on task becomes a row (or is refreshed): its origin and counterparty are the filing's evidence. */
async function adopt(q: Query, host: HostApi["host"], t: Found, chase: Chase[]): Promise<Out[]> {
  const f = t.filings.find((x) => x.role === "owner");
  // A task nobody filed (a plain agent made it) has no key to close it by: Open Loops files its own on it, and follows it from the next look.
  if (!f) return [{ kind: "create_task", owner: true, title: "Open Loops follows this", key: `open-loops:adopted:${t.task}`, attach: { task: t.task }, role: "owner", evidence: { adopted: true } }];
  // A replacement already holds this key open (the producer filed it again after this one closed): that one is the loop.
  if ((await q("select 1 from obligations where key = $1 and closed_at is null and task_id <> $2", [f.key, t.task])).rowCount) return [];
  const ev = f.evidence;
  const origin = isMap(ev.origin) ? ev.origin : {};
  const party = isMap(ev.counterparty) ? ev.counterparty : {};
  // A producer's filing names its origin as the source gave it (raw `resource` and `thread`); `ev.conv` is Intake's normalized key,
  // read only for an older filing with no origin.
  const raw = str(origin.conversation) ?? str(ev.conv);
  const entry = chase.find((c) => (str(origin.connection) ? c.connection === origin.connection : raw?.startsWith(`${c.prefix}:`) ?? false));
  const named = { ...(str(origin.resource) ? { resource: String(origin.resource) } : {}), ...(str(origin.thread) ? { thread: String(origin.thread) } : {}) };
  const fromConv = entry && raw ? partsOf(entry, raw) : {};
  // A resource that holds a colon (a workspace-qualified Slack channel) is what precedes the thread in the key, not what precedes its first colon.
  if (entry && raw && named.thread !== undefined && named.resource === undefined && entry.conv.includes("{resource}")) {
    const rest = raw.startsWith(`${entry.prefix}:`) ? raw.slice(entry.prefix.length + 1) : raw;
    if (rest.endsWith(`:${named.thread}`)) fromConv.resource = rest.slice(0, rest.length - named.thread.length - 1);
  }
  const parts = { ...fromConv, ...named };
  // Matching uses the key as Intake stores it, built from the raw parts; the raw parts stay for the read's arguments.
  const conv = (entry && parts.thread !== undefined ? convOf(entry, parts) : null) ?? (raw ? safe(raw) : undefined);
  const asked = str(origin.at) ? Date.parse(String(origin.at)) : NaN;
  const { days, timezone } = await quiet(host);
  // A date with no time is a day on the owner's clock, not UTC's: its instant is that day's start where the owner is.
  const dueText = str(ev.due);
  const due = !dueText ? NaN : /^\d{4}-\d{2}-\d{2}$/.test(dueText) ? (wallOn(dueText, 0, timezone) ?? Date.parse(dueText)) : Date.parse(dueText);
  // The ask's own time; a filing without one (Intake's) is as old as its task, so adopting later loses no age and no earlier reply.
  const created = t.created_at ? Date.parse(t.created_at) : NaN;
  const askedAt = Number.isFinite(asked) ? new Date(asked) : Number.isFinite(created) ? new Date(created) : new Date();
  const first = addWorkdays(askedAt, days, timezone);
  const next = Number.isFinite(due) && due < first.getTime() ? new Date(due) : first;
  await q(
    `insert into obligations (task_id, number, key, conn, account, resource, conv, thread, url, party_name, party_addr, asked_at, due_at, next_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     on conflict (task_id) do update set closed_at = null, number = excluded.number,
       next_at = case when obligations.closed_at is not null then excluded.next_at else obligations.next_at end`,
    [t.task, t.number, f.key, str(origin.connection) ?? entry?.connection ?? null, str(origin.account) ?? str(ev.account) ?? null, parts.resource ?? null, conv ?? null,
      parts.thread ?? null, str(origin.url) ?? null, str(party.name) ?? null, str(party.address)?.toLowerCase() ?? null, askedAt.toISOString(), Number.isFinite(due) ? new Date(due).toISOString() : null, next.toISOString()],
  );
  // Origins it already carries (adopted late, or its filing event came first) are evidence from the start.
  await fold(q, t);
  return [];
}

async function onTask(q: Query, host: HostApi["host"], e: Delivered): Promise<Out[]> {
  if (!e.taskId) return [];
  if (e.kind === "task.done" || e.kind === "task.cancelled") {
    await q("update obligations set closed_at = coalesce(closed_at, now()), next_at = null, claim = null, claim_until = null, decision = null where task_id = $1", [e.taskId]);
    return [];
  }
  if (e.kind === "task.owner_replied") {
    // The owner's own words on an obligation (a snooze, a decline, news): the agent judges it now.
    const { rowCount } = await q("update obligations set evidence = evidence || $2::jsonb, rev = rev + 1, decision = null, next_at = '-infinity' where task_id = $1 and closed_at is null", [e.taskId, JSON.stringify([{ at: e.at ?? new Date().toISOString(), by: "owner", kind: "owner_note", item: e.position }])]);
    return rowCount ? [{ kind: "emit", event: DUE, body: {} }] : [];
  }
  const [t] = await findTasks(host, { task: e.taskId });
  if (!t || !isOpen(t) || !t.labels.includes(LABEL)) return [];
  if (e.kind === "task.filed") {
    const added = await fold(q, t);
    if (added !== undefined) return added ? [{ kind: "emit", event: DUE, body: {} }] : [];
  }
  return [...(await adopt(q, host, t, await chaseEntries(host))), { kind: "emit", event: DUE, body: {} }];
}

/**
 * Another origin of the same obligation (an evidence filing: the same promise restated elsewhere) is evidence on its row, with
 * where it came from as the producer filed it: the row is due now. Answers how many it added; undefined when the task has no
 * open row yet (it is adopted).
 */
async function fold(q: Query, t: Found): Promise<number | undefined> {
  const { rows } = await q("select evidence from obligations where task_id = $1 and closed_at is null for update", [t.task]);
  const r = rows[0];
  if (!r) return undefined;
  const seen = new Set((Array.isArray(r.evidence) ? r.evidence : []).flatMap((x) => (isMap(x) && typeof x.item === "string" ? [x.item] : [])));
  // Dated when it joins, so the next judgment shows it as new whenever the filing itself was made.
  const at = new Date().toISOString();
  const added = t.filings
    .filter((f) => f.role === "evidence" && !seen.has(f.key))
    .map((f) => {
      const o = isMap(f.evidence.origin) ? f.evidence.origin : {};
      const party = isMap(f.evidence.counterparty) ? str(f.evidence.counterparty.address) : undefined;
      const origin = Object.fromEntries(["connection", "account", "resource", "thread", "message", "url", "at"].flatMap((k) => (str(o[k]) ? [[k, String(o[k])]] : [])));
      return { at, by: party?.toLowerCase() ?? "someone", kind: "origin", item: f.key, origin };
    });
  if (added.length) await q("update obligations set evidence = evidence || $2::jsonb, rev = rev + 1, decision = null, next_at = '-infinity' where task_id = $1", [t.task, JSON.stringify(added)]);
  return added.length;
}

/** A later item in an obligation's conversation, by someone else (the counterparty when one is known), is evidence: the row is due now. */
async function onItem(q: Query, host: HostApi["host"], chase: Chase[], e: Delivered): Promise<Out[]> {
  // A line of a summoned conversation stays with its routed task until the router releases it.
  if (e.route) return [];
  // Only a message (or an explicit reply) answers an ask: a label change, a reaction or a file edit says nothing of it.
  if (!REPLY_KINDS.has(e.kind)) return [];
  const b = isMap(e.body) ? e.body : {};
  const data = isMap(b.data) ? b.data : {};
  const connection = e.connection ?? e.source;
  const entry = chase.filter((c) => c.connection === connection);
  if (!entry.length) return [];
  const actor = isMap(e.actor) ? e.actor : {};
  if (actor.attestedOwner === true || actor.kind === "owner" || b.from_owner === true) return [];
  const object = str(b.object) ?? str(b.id) ?? "";
  const thread = str(b.thread) ?? str(data.thread) ?? object.split(":").at(-1);
  const resource = str(b.resource);
  const convs = entry.flatMap((c) => convOf(c, { ...(resource ? { resource } : {}), ...(thread ? { thread } : {}) }) ?? []);
  if (!convs.length) return [];
  // A message with no thread (an ordinary reply in a chat) is its own conversation to Intake: it answers any open ask in the same chat.
  const chat = !str(b.thread) && !str(data.thread) && entry.some((c) => c.conv.includes("{resource}")) && resource !== undefined;
  const { rows } = await q("select task_id, party_addr, asked_at, evidence from obligations where closed_at is null and (conv = any($1) or ($2 and conn = $3 and resource = any($4::text[])))", [convs, chat, connection, resource ? [resource, resource.replace(/@/g, "_")] : []]);
  const author = str(b.author)?.toLowerCase();
  const at = e.at ?? str(b.at) ?? new Date().toISOString();
  let hit = false;
  for (const r of rows) {
    if (r.party_addr && author !== r.party_addr) continue;
    if (Date.parse(at) <= Date.parse(r.asked_at instanceof Date ? r.asked_at.toISOString() : String(r.asked_at))) continue;
    const ref = object || e.position;
    if (Array.isArray(r.evidence) && r.evidence.some((x) => isMap(x) && x.item === ref)) continue;
    await q("update obligations set evidence = evidence || $2::jsonb, rev = rev + 1, decision = null, next_at = '-infinity' where task_id = $1", [r.task_id, JSON.stringify([{ at, by: author ?? "someone", kind: "reply", item: ref }])]);
    hit = true;
  }
  return hit ? [{ kind: "emit", event: DUE, body: {} }] : [];
}

/** Rows against the open `waiting-on` tasks: adopt the missing (a task filed while Open Loops was off, a missed event), close the gone. */
async function repair(q: Query, host: HostApi["host"], chase: Chase[]): Promise<Out[]> {
  const open = await findTasks(host, { label: LABEL });
  const have = new Set((await q("select task_id from obligations where closed_at is null")).rows.map((r) => String(r.task_id)));
  const out: Out[] = [];
  // Adoptions a pass returns are bounded (the kernel takes 500 effects a batch): the rest are adopted by the next ticks.
  for (const t of open) {
    if (out.length >= ADOPT_PER_PASS) break;
    if (!have.has(t.task)) out.push(...(await adopt(q, host, t, chase)));
  }
  const ids = open.map((t) => t.task);
  await q("update obligations set closed_at = now(), next_at = null, claim = null, claim_until = null where closed_at is null and task_id <> all($1::text[])", [ids]);
  return out;
}

async function work(q: Query, host: HostApi["host"], position: string, tick: boolean): Promise<Out[]> {
  const out: Out[] = [];
  if (tick) {
    out.push(...(await repair(q, host, await chaseEntries(host))));
    // Closed rows are kept 90 days (the disposition of what happened), then pruned in batches.
    await q("delete from obligations where task_id in (select task_id from obligations where closed_at < now() - interval '90 days' limit $1)", [PRUNE_BATCH]);
  }
  // What the agent judged delivered becomes the task's close, by key, read back when the task's own event arrives.
  const done = await q("select key, task_id, fails, decision from obligations where decision->>'outcome' = 'delivered' and closed_at is null and next_at <= now() order by next_at limit $1", [PASS_ROWS]);
  for (const r of done.rows) {
    const note = isMap(r.decision) ? str(r.decision.note) : undefined;
    out.push({ kind: "close_keyed", key: String(r.key), as: "done", body: note ? `Delivered: ${note}` : "Delivered." });
    await q("update obligations set fails = fails + 1, next_at = now() + make_interval(mins => $2) where task_id = $1", [r.task_id, backoff(Number(r.fails) || 0, { firstMs: 1, maxMs: 60 }) /* minutes: the helper only counts units */]);
  }
  // A loop that cannot be chased says why once, on its task.
  const mute = await q("select task_id, unaddressable from obligations where unaddressable is not null and not noted and closed_at is null limit $1", [PASS_ROWS]);
  for (const r of mute.rows) {
    out.push({ kind: "comment", task: String(r.task_id), body: `Open Loops cannot chase this one: ${String(r.unaddressable)}. It stays on the board.`, open_only: true });
    await q("update obligations set noted = true where task_id = $1", [r.task_id]);
  }
  // Rows handed to this position before (a retried batch) go again; then the rows that are due, claimed.
  const claimed = await q(
    `update obligations set claim = $1, claim_until = now() + interval '${LEASE}', fails = fails + 1, next_at = now() + make_interval(mins => least(power(2, least(fails, 6))::int, 60))
     where task_id in (select task_id from obligations where closed_at is null and decision is null and next_at <= now() and (claim is null or claim_until < now())
       order by next_at limit ${PASS_ROWS} for update skip locked) returning task_id`,
    [position],
  );
  const again = await q("select count(*)::int as n from obligations where claim = $1", [position]);
  if (Number(again.rows[0]?.n) > 0) out.push({ kind: "enqueue", agent: AGENT, routine: ROUTINE, body: { kind: "open-loops.work", claim: position, count: Number(again.rows[0]?.n), text: "Open loops are due. Follow your instructions with this claim: call loops_due." } });
  if (claimed.rowCount === PASS_ROWS || out.length >= PASS_EFFECTS) out.push({ kind: "emit", event: DUE, body: {} });
  return out;
}

export async function handle(handler: string, input: unknown, ctx: HostApi): Promise<Effect[]> {
  if (handler !== "on_task" && handler !== "on_item" && handler !== "own") throw new Error(`open-loops has no subscriber ${handler}`);
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  const wake = handler === "own" ? events.find((e) => e.kind === DUE || e.kind === TICK) : undefined;
  const chase = handler === "on_item" ? await chaseEntries(ctx.host) : [];
  return ctx.db.tx(async ({ query: q }) => {
    const all: Effect[] = [];
    for (const e of events) {
      const out = handler === "on_task" ? await onTask(q, ctx.host, e) : handler === "on_item" ? await onItem(q, ctx.host, chase, e) : e === wake ? await work(q, ctx.host, e.position, events.some((x) => x.kind === TICK)) : [];
      all.push(...out.map((o) => ({ position: e.position, ...o })));
    }
    return all;
  });
}
