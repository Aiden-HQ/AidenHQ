// Intake's subscribers. `batch` reads every item of the sources its agent may read; `on_task` reads the core's task
// events. Each settles in code (rules.ts), writes Intake's own rows in mod_intake, and returns the effects the kernel
// applies with its checkpoint, each naming the event that caused it so the work carries that event's own authority:
//   enqueue  work for inbox-agent on its standing task: judge the items the dispatcher claimed for it;
//   call     the Gmail label clear when a labelled thread's task closes, as inbox-agent.
// The rows and the effects of one event are recorded together under its position, so a re-run of a batch (a crash
// before the checkpoint) returns exactly the effects it returned before, which the kernel keys by position and order.
import { createHash } from "node:crypto";
import { deliverBatch, deliverOnce, EVENT_BUDGET_MS, isPassCut, passRead, passRoom, RetryAt, type HostApi } from "@aidenhq/core-sdk";
import { conv, eventFiles, fromOwner, itemId, keysOf, lowValue, matchOf, objectOf, pinnedThread, settle, sourceOf, taskText, type Ctx, type Ev, type OmittedFile, type Settled } from "./rules.ts";
import { asEv, base, find, isOpen, markers, ownFilings, sourceDecls, type Base, type Found } from "./store.ts";
import { isMap } from "@aidenhq/core-sdk";

type Query = HostApi["db"]["query"];
export const AGENT = "inbox-agent";
// The event routine whose standing task Intake's work lands on (inbox-agent has more than one).
export const ROUTINE = "intake.intake-work";
// The module's own wake for its owed filings: its handlers append it; its minute tick asks the same.
export const DUE = "intake.due";
const TICK = "intake.tick";
// A tool's decision recorded owed filings (appended by `intake_decide`, so the dispatcher files them at once).
export const DECIDED = "intake.decided";
const NOTE_OUTCOME = "comment.outcome";
// Effects one dispatcher pass returns at most (the kernel takes 500 a batch); the rest stay due and the pass asks again.
const PASS_EFFECTS = 200;
// Events the work pass settles in one call: the rest stay queued for the continuation pass.
const INBOX_BATCH = 50;
// Owed alerts the work pass sends in one call.
const OWED_ALERT_BATCH = 20;
// One alert per conversation in this window; a later message that changes the ask alerts again.
const ALERT_WINDOW_MS = 60 * 60_000;

export type Delivered = { position: string; source: string; connection?: string; kind: string; actor: unknown; body: unknown; at?: string; taskId?: string; route?: "held" | "pending"; released?: true };
type Out =
  | { kind: "enqueue"; agent: string; routine: string; body: Record<string, unknown>; of?: string[] }
  | { kind: "create_task"; agent?: string; owner?: true; title: string; body: string; markers?: string[]; key?: string; dedupe_closed?: true; attach?: string; labels?: string[]; evidence?: Record<string, unknown>; files?: string[]; omitted?: OmittedFile[]; of?: string[] }
  | { kind: "comment"; task: string; body: string; open_only?: true; files?: string[]; omitted?: OmittedFile[]; of?: string[] }
  | { kind: "close_keyed"; key: string; as?: "done" | "cancelled"; body: string }
  | { kind: "emit"; event: string; body: Record<string, never> }
  | { kind: "call"; connection: string; tool: string; args: Record<string, unknown>; of?: string[] };
export type Effect = { position: string } & Out;

/**
 * One filing operation an item owes, in order: `create` a task under Intake's filing key (code files what its rules and the
 * agent's judgment decided), `close` the open task carrying a key, `note` the agent's words on a task. Each stays owed until
 * the dispatcher reads its result back from the core (a create: a task carries the key; a close: no open task does).
 */
export type Op =
  | { op: "create"; key: string; position: string; owner?: true; agent?: string; title: string; body: string; labels?: string[]; markers: string[]; evidence: Record<string, unknown>; files?: string[]; omitted?: OmittedFile[] }
  | { op: "close"; key: string; why: string }
  | { op: "note"; task: string; body: string; files?: string[]; omitted?: OmittedFile[] }
  // A second origin of an obligation already filed (`onto`, its key): the core records this origin as evidence on that task.
  | { op: "attach"; key: string; onto: string; position: string; title: string; evidence: Record<string, unknown>; files?: string[]; omitted?: OmittedFile[] };

export const JUDGE = { kind: "intake.judgment", text: "Items wait for you. Follow your skill triage: read them with intake_items, act on and decide every item, record the outcomes with intake_decide, then finish with a count line." };

const hex32 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 32);
/** The filing key of a task Intake's rules routed (one per route source: a conversation, a Gmail label, a pinned message). */
export const routeKey = (source: string) => `intake:route:${hex32(`source:${source}`)}`;
/** The filing key of one routed message's attachments, separate from the route's task key. */
const routeFilesKey = (source: string, position: string) => `intake:route-files:${hex32(`${source}:${position}`)}`;
/** The filing key of a task the agent's judgment decided for one item. */
export const itemKey = (item: string) => `intake:item:${hex32(item)}`;
/** The filing key of the `n`th thing one item says the owner is waiting on (an ask the owner made, or a promise made to them). */
export const obKey = (item: string, n: number) => `intake:ob:${hex32(item)}:${n}`;

function isDelivered(v: unknown): v is Delivered {
  return isMap(v) && typeof v.position === "string" && typeof v.source === "string" && typeof v.kind === "string";
}

/** The item a delivered event carries: the source event in its body; the kernel's attestation says when the owner sent it. */
/**
 * An event logged before sources went neutral is replayed for up to 7 days after an upgrade (the replay contract): a label
 * crossing was one `label_change` (`data.added`, `data.removed`) and a pin named its message in `data.target`. Read as today's.
 */
function neutral(ev: Ev): void {
  if (ev.kind === "label_change") {
    const added = Array.isArray(ev.data?.added) ? ev.data.added.filter((l) => typeof l === "string") : [];
    const removed = Array.isArray(ev.data?.removed) ? ev.data.removed.filter((l) => typeof l === "string") : [];
    ev.kind = added.length ? "label_added" : "label_removed";
    ev.data = { ...ev.data, label: added[0] ?? removed[0] ?? "" };
  }
  const target = isMap(ev.data?.target) ? ev.data.target.ts : undefined;
  if (ev.kind.startsWith("reaction_") && !ev.thread && typeof target === "string") ev.thread = target;
}

export function itemOf(e: Delivered): Ev | undefined {
  if (!isMap(e.body)) return undefined;
  // The kernel's connection and kind win over anything the body carries.
  const ev = asEv({ ...e.body, connection: e.connection ?? e.source, kind: e.kind });
  if (!ev) return undefined;
  neutral(ev);
  // The message's time is when it happened at the vendor (a recovered Day 0 message is older than its log entry); answered
  // asks compare them. Without one, the log's.
  if (ev.at === undefined) {
    const at = typeof e.body.occurred_at === "string" ? e.body.occurred_at : e.at;
    if (typeof at === "string") ev.at = at;
  }
  const actor = isMap(e.actor) ? e.actor : {};
  if (actor.attestedOwner === true || actor.kind === "owner") ev.from_owner = true;
  // A summons held or pending for a teammate is never a candidate for the owner's rules.
  if (e.route) ev.held = true;
  return ev;
}

export async function contextFor(host: HostApi["host"], b: Base, ev: Ev): Promise<Ctx> {
  const own = conv(ev, b);
  const known = await markers(host, ev.kind.startsWith("reaction_") ? [own, pinnedThread(ev, b)] : [own]);
  return { ...b, marker: (c) => known.get(c) };
}

// An item already queued or decided stays as it is; one dropped (a label removed before its task was filed) is queued
// again when the label comes back.
async function queueItem(q: Query, it: { id: string; ev: Ev; c: Ctx; hint: Record<string, unknown> | null; owner: boolean; position?: string }): Promise<void> {
  await q(
    `insert into items (id, conv, ev, hint, low, owner, position, next_at) values ($1, $2, $3, $4, $5, $6, $7, now())
     on conflict (id) do update set ev = excluded.ev, hint = excluded.hint, owner = excluded.owner, position = excluded.position, state = 'queued', claim = null, claim_until = null, reader = null, next_at = now(), fails = 0, at = now() where items.state = 'dropped'`,
    [it.id, conv(it.ev, it.c), JSON.stringify(it.ev), it.hint ? JSON.stringify(it.hint) : null, lowValue(it.ev), it.owner, it.position ?? null],
  );
}

/** Records operations an item owes, after any it already owes, and makes it due now. */
export async function owe(q: Query, row: { id: string; conv: string; ev: Ev; outcome: string; position?: string | null }, ops: Op[]): Promise<void> {
  if (!ops.length) return;
  await q(
    `insert into items (id, conv, ev, state, outcome, decided_at, filings, next_at, position) values ($1, $2, $3, 'decided', $4, now(), $5, now(), $6)
     on conflict (id) do update set filings = items.filings || excluded.filings, next_at = now(), fails = 0`,
    [row.id, row.conv, JSON.stringify(row.ev), row.outcome, JSON.stringify(ops), row.position ?? null],
  );
}

/** What a filed task's evidence says of the item it came from: its conversation and sender (reassignment learning, the label clear). */
export function evidenceOf(ev: Ev, c: Pick<Ctx, "sources">, cv: string): Record<string, unknown> {
  const pin = ev.kind.startsWith("reaction_");
  const k = pin ? undefined : keysOf(ev, c)[0];
  // Where it came from, as the vendor gives each part (never Intake's conversation key, which is lossy): a consumer reads
  // these fields and parses nothing.
  // A source with no channels is a mailbox: its resource is the account.
  const account = ev.account ?? (sourceOf(c, ev.connection).channels ? undefined : ev.resource);
  const origin = { connection: ev.connection, ...(account ? { account } : {}), resource: ev.resource, ...(ev.thread ? { thread: ev.thread } : {}), message: ev.id, ...(ev.url ? { url: ev.url } : {}), ...(ev.at ? { at: ev.at } : {}) };
  return {
    origin,
    conv: cv,
    ...(k ? { key: k.key, ...(k.name ? { name: k.name } : {}) } : {}),
    ...(!pin && ev.author ? { author: ev.author } : {}),
    ...(!pin && ev.parties?.length ? { parties: ev.parties.slice(0, 20) } : {}),
    ...(sourceOf(c, ev.connection).channels ? {} : { account: ev.resource }),
  };
}

/**
 * The chat marker of a chat message with no thread (each such message is its own conversation, so a later "any update?" in
 * the same chat finds the open task through it): none for mail or a reaction.
 */
function chatMarker(ev: Ev, c: Pick<Ctx, "sources">): string | undefined {
  const threaded = ev.thread ?? (typeof ev.data?.thread === "string" ? ev.data.thread : undefined);
  if (threaded || !sourceOf(c, ev.connection).channels || ev.kind.startsWith("reaction_")) return undefined;
  return `chat:${ev.connection}:${ev.resource}`;
}

/** The chat's newest open task filed for the same sender (or for no named sender): advisory, never a filing key. */
export async function chatTask(host: HostApi["host"], ev: Ev, c: Pick<Ctx, "sources">): Promise<{ task: string; number: number } | undefined> {
  const marker = chatMarker(ev, c);
  if (!marker) return undefined;
  const open = (await find(host, { markers: [marker] })).filter(isOpen);
  const mine = (t: (typeof open)[number]) => ownFilings(t).some((f) => f.evidence?.author === ev.author);
  // The owner answering in the chat answers its newest open ask, whoever asked it (newest first).
  const t = fromOwner(ev) ? open[0] : (open.find(mine) ?? open.find((x) => !ownFilings(x).some((f) => typeof f.evidence?.author === "string")));
  return t ? { task: t.task, number: t.number } : undefined;
}

/** The finding markers a task for this item carries: its conversations, and its chat when it has no thread. */
export function findingMarkers(ev: Ev, convs: string[], c: Pick<Ctx, "sources">): string[] {
  const chat = chatMarker(ev, c);
  return [...convs.map((c) => `source:${c}`), ...(chat ? [chat] : [])];
}

/** The channel marker of a threaded chat message (an unthreaded one has its chat marker): how a task is found from another thread of the channel. */
// A source that declares no channels (mail) has no channel to share between its threads.
const channelOk = (ev: Ev, c: Pick<Ctx, "sources">) => sourceOf(c, ev.connection).channels && !ev.kind.startsWith("reaction_");
function channelMarker(ev: Ev, c: Pick<Ctx, "sources">): string | undefined {
  const threaded = ev.thread ?? (typeof ev.data?.thread === "string" ? ev.data.thread : undefined);
  return threaded && channelOk(ev, c) ? `channel:${ev.connection}:${ev.resource}` : undefined;
}

/** The markers a filed task carries: the finding markers, and its channel's when it was filed from a thread. */
export function filingMarkers(ev: Ev, convs: string[], c: Pick<Ctx, "sources">): string[] {
  const channel = channelMarker(ev, c);
  return [...findingMarkers(ev, convs, c), ...(channel ? [channel] : [])];
}

const RELATED_WINDOW_MS = 72 * 3_600_000;
/**
 * The channel's newest open task Intake filed in the last 72 hours for the item's author or parties, under another thread than the
 * item's own: advisory, never a filing key and never noted by code. One marker query per channel: `cache` shares it across a batch.
 */
export async function relatedTask(host: HostApi["host"], ev: Ev, c: Pick<Ctx, "sources">, o: { now?: number; cache?: Map<string, Promise<Found[]>> } = {}): Promise<{ task: string; number: number; title: string } | undefined> {
  // Both kinds: a chat's unthreaded task and its threaded ones are each found from either.
  const markers = [`chat:${ev.connection}:${ev.resource}`, `channel:${ev.connection}:${ev.resource}`];
  if (!channelOk(ev, c)) return undefined;
  const since = (o.now ?? Date.now()) - RELATED_WINDOW_MS;
  const cacheKey = markers.join("|");
  let found = o.cache?.get(cacheKey);
  if (!found) {
    found = find(host, { markers }, { since }).then((ts) => ts.filter((t) => isOpen(t) && Date.parse(t.created_at ?? "") >= since));
    o.cache?.set(cacheKey, found);
  }
  const parties = new Set([ev.author, ...(ev.parties ?? [])].filter((p): p is string => typeof p === "string" && p.length > 0));
  // The item's own conversation is no other thread: any task filed from it (it may hold several) is out.
  const own = conv(ev, c);
  // The people of a filing are its message's author and the other parties it named: a reply by one of them belongs to it.
  const people = (e: Record<string, unknown> | null | undefined) => [e?.author, ...(Array.isArray(e?.parties) ? e.parties : [])].filter((p): p is string => typeof p === "string");
  const t = (await found).find((x) => !ownFilings(x).some((f) => f.evidence?.conv === own) && ownFilings(x).some((f) => people(f.evidence).some((p) => parties.has(p))));
  return t ? { task: t.task, number: t.number, title: t.title } : undefined;
}

/**
 * Writes one settled item's rows; `queued` says the agent has something to judge, `owed` that a filing waits for the
 * dispatcher. Code files and closes what the rules decided. A message in a conversation with an open task is judged with
 * that task named: only the agent's `note` (new information, in its words) reaches the task, never a bare "someone wrote".
 */
async function settleItem(q: Query, host: HostApi["host"], it: { ev: Ev; s: Settled; c: Ctx; owner: boolean; position: string }): Promise<{ queued: boolean; owed: boolean }> {
  const { ev, s, c, owner } = it;
  let queued = false;
  let owed = false;
  const cv = conv(ev, c);
  await q("insert into processed (object, action, rule, missed) values ($1, $2, $3, $4) on conflict (object) do nothing", [objectOf(ev), s.action, s.rule ?? null, s.missed ? JSON.stringify(s.missed) : null]);
  const judge = s.action === "judge";
  if (s.action === "route") {
    // Rules decided the task (a teammate's, or the owner's: the Aiden label, the task emoji, an owner rule): code files it
    // under the route's own key, one per route source, with no message words in it.
    const source = s.source ?? cv;
    const target = s.target ?? "owner";
    // A route whose close is still owed (the label removed, then added back before either was sent) files afresh under a key
    // of its own generation, so the closed task never stands for the new one.
    const pending = (await q("select 1 from items where id = $1 and filings @> '[{\"op\": \"close\"}]'", [`route:${source}`])).rowCount > 0;
    const key = pending && it.position ? `${routeKey(source)}:${it.position}` : routeKey(source);
    const convs = ev.kind === "reaction_added" ? [cv, pinnedThread(ev, c)] : [cv];
    const t = taskText(ev, s, c);
    const att = eventFiles(ev);
    const attachments = att.files.length > 0 || att.omitted.length > 0;
    let onto: string | undefined;
    if (attachments) {
      const existing = await find(host, { keys: [key] });
      if (existing.some(isOpen)) onto = key;
      else if (!existing.length) {
        const pendingCreate = (await q("select 1 from items where id = $1 and filings @> $2::jsonb", [`route:${source}`, JSON.stringify([{ op: "create", key }])])).rowCount > 0;
        if (pendingCreate) onto = key;
      }
    }
    const files = att.files.length ? { files: att.files } : {};
    const omitted = att.omitted.length ? { omitted: att.omitted } : {};
    await owe(q, { id: `route:${source}`, conv: cv, ev, outcome: target === "owner" ? "owner" : `agent:${target}`, position: it.position }, [
      onto
        ? { op: "attach", key: routeFilesKey(source, it.position), onto, position: it.position, title: t.title, evidence: evidenceOf(ev, c, cv), ...files, ...omitted }
        : { op: "create", key, position: it.position, ...(target === "owner" ? { owner: true as const } : { agent: target }), title: t.title, body: t.body, ...(s.labels ? { labels: s.labels } : {}), markers: filingMarkers(ev, convs, c), evidence: evidenceOf(ev, c, cv), ...files, ...omitted },
    ]);
    owed = true;
  }
  // Labelled again while its close is owed: the label back supersedes the close.
  if (s.action === "leave" && s.keys?.length) await dropCloses(q, s.keys);
  if (s.action === "close") {
    const ops: Op[] = (s.keys ?? (s.source ? [routeKey(s.source)] : [])).map((key) => ({ op: "close" as const, key, why: s.why }));
    // Before its task was filed: the close follows the create still owed on the route's own item, in order.
    if (s.source && !s.task) {
      if ((await q("select 1 from items where id = $1", [`route:${s.source}`])).rowCount) await owe(q, { id: `route:${s.source}`, conv: cv, ev, outcome: "owner" }, ops);
    } else await owe(q, { id: `close:${objectOf(ev)}`, conv: cv, ev, outcome: "closed", position: it.position }, ops);
    owed ||= ops.length > 0;
  }
  if (judge) {
    await queueItem(q, { id: itemId(ev), ev, c, hint: s.missed ? { action: "judge", rule: s.rule ?? null, missed: s.missed } : s.closedTask ? { action: "judge", closed_task: s.closedTask } : null, owner, position: it.position });
    queued = true;
  }
  return { queued, owed };
}

/** Drops owed closes of these keys that no pass has sent yet. */
async function dropCloses(q: Query, keys: string[]): Promise<void> {
  await q(
    `update items set filings = coalesce((select jsonb_agg(x order by i) from jsonb_array_elements(filings) with ordinality as f(x, i) where not (x->>'op' = 'close' and x->>'key' = any($1))), '[]'::jsonb)
     where filings @> '[{"op": "close"}]' and exists (select 1 from jsonb_array_elements(filings) x where x->>'op' = 'close' and x->>'key' = any($1))`,
    [keys],
  );
}

async function onItem(q: Query, host: HostApi["host"], b: Base, e: Delivered): Promise<Out[]> {
  const ev = itemOf(e);
  if (!ev || ev.connection === "intake") return [];
  const out: Out[] = [];
  // A summoned conversation's line is its teammate's: Intake marks it `held` and acts on nothing.
  // If the summons is released without a task, the kernel hands the line back once, flagged `released`, and that copy
  // takes the held mark's place and is triaged like any other.
  const object = objectOf(ev);
  if (ev.held) {
    await q("insert into processed (object, action) values ($1, 'held') on conflict do nothing", [object]);
    return out;
  }
  if (e.released === true) await q("delete from processed where object = $1 and action = 'held'", [object]);
  if ((await q("select 1 from processed where object = $1", [object])).rowCount) return out;
  // A message's later revision or its deletion retires what still waits on its earlier ones: an edit is judged in their place,
  // a deletion leaves nothing to judge.
  // The message is its `object`, or, where the source names none (Telegram, WhatsApp), the id its revisions keep.
  if (ev.revision || ev.deleted) {
    await q("update items set state = 'dropped', claim = null, claim_until = null, reader = null, next_at = null where state = 'queued' and id <> $1 and ev->>'connection' = $2 and coalesce(ev->>'object', ev->>'id') = $3", [itemId(ev), ev.connection, ev.object ?? ev.id]);
  }
  if (ev.deleted) {
    await q("insert into processed (object, action) values ($1, 'deleted') on conflict do nothing", [object]);
    return out;
  }
  const c = await contextFor(host, b, ev);
  // The kernel gives an event the owner's authority only when it attests its sender as the owner.
  const owner = isMap(e.actor) && e.actor.attestedOwner === true;
  let s = settle(ev, c);
  // A rule's route of a chat line whose chat already has an open task for the same sender would file the same ask twice: the
  // task wins, and the item is judged with it named.
  if (s.action === "route" && !c.marker(conv(ev, c)) && (await chatTask(host, ev, c))) s = { action: "judge", why: `${s.why} Its chat already has an open task.`, ...(s.rule ? { rule: s.rule } : {}) };
  const r = await settleItem(q, host, { ev, s, c, owner, position: e.position });
  // The dispatcher asks the agent for what waits (judgment) and files what is owed: one wake for both.
  if (r.queued || r.owed) out.push({ kind: "emit", event: DUE, body: {} });
  return out;
}

/** A rule from the owner's word, the latest on its key: earlier owner rules on it go. */
async function ownerRule(q: Query, r: { key: string; action: string; name: unknown; source: string }): Promise<void> {
  await q("delete from rules where key = $1 and source <> $2", [r.key, r.source]);
  await q("insert into rules (origin, match, action, key, name, source) values ('owner', $1, $2, $3, $4, $5) on conflict (source) do nothing", [JSON.stringify(matchOf(r.key)), r.action, r.key, typeof r.name === "string" ? r.name : null, r.source]);
}

/** Intake's own filings on a task, read from the core with their evidence (its sender, conversation and account). */
async function filingsOf(host: HostApi["host"], task: string) {
  const [t] = await find(host, { task });
  return t ? ownFilings(t).flatMap((f) => (f.evidence ? [f.evidence] : [])) : [];
}

/**
 * The core's task events on Intake's own tasks. The owner handing one to a teammate teaches a sender rule; a closed one whose source
 * declares a `clear` call has what asked for the agents taken off its conversation, so the label marks open work only. A cancel is feedback on that one task: it never adds to the ignore list.
 */
async function onTask(q: Query, host: HostApi["host"], b: Base, e: Delivered): Promise<Out[]> {
  if (!e.taskId) return [];
  const owner = isMap(e.actor) && (e.actor.kind === "owner" || e.actor.kind === "user");
  // The owner wrote on a task Intake filed for them: the inbox agent reads it, as it did when it filed the task itself.
  if (e.kind === "task.owner_replied") {
    const body = isMap(e.body) ? e.body : {};
    const [t] = body.module === "intake" ? await find(host, { task: e.taskId }) : [];
    if (!t || !isOpen(t)) return [];
    return [{ kind: "enqueue", agent: AGENT, routine: ROUTINE, of: [e.position], body: { kind: "intake.owner_replied", task: t.number, ...(typeof body.comment === "string" ? { comment: body.comment } : {}), text: `The owner wrote on task #${String(t.number)}, which Intake filed for them. Read it (task_get) and its source; when the source shows it handled, close it as skill triage says (Closing); otherwise answer with one task_comment on it saying what changed.` } }];
  }
  if (e.kind === "task.assigned") {
    // When that teammate can take the sender's items the rule applies at once (undoable on the page); otherwise the refusal
    // is recorded with its reason.
    const to = isMap(e.body) && typeof e.body.to === "string" ? e.body.to : undefined;
    if (!owner || !to || to === "owner") return [];
    const keyed = (await filingsOf(host, e.taskId)).find((f) => typeof f.key === "string");
    if (!keyed || typeof keyed.key !== "string") return [];
    const key = keyed.key;
    const reason = b.refuse(to, key.split("|")[0] ?? "");
    const source = `assign:${e.taskId}:${e.position}`;
    if (reason) await q("insert into rejections (source, key, target, reason) values ($1, $2, $3, $4) on conflict (source) do nothing", [source, key, to, reason]);
    else await ownerRule(q, { key, action: `route:${to}`, name: keyed.name, source });
    return [];
  }
  if (e.kind !== "task.done" && e.kind !== "task.cancelled") return [];
  let owed = false;
  const seen = new Set<string>();
  for (const f of await filingsOf(host, e.taskId)) {
    const c = typeof f.conv === "string" ? f.conv : "";
    const src = b.sources.find((d) => d.clear && c.startsWith(`${d.prefix}:`));
    if (!src || seen.has(c)) continue;
    seen.add(c);
    // Another open task Intake filed for the same thread still needs the label: its removal would close that one too.
    if ((await find(host, { markers: [`source:${c}`] })).some((t) => t.task !== e.taskId && isOpen(t) && ownFilings(t).length > 0)) continue;
    await q("insert into label_clears (source, connection, thread_id, account) values ($1, $2, $3, $4) on conflict (source, thread_id) do nothing", [e.position, src.connection, c.slice(src.prefix.length + 1), typeof f.account === "string" ? f.account : null]);
    owed = true;
  }
  return owed ? [{ kind: "emit", event: DUE, body: {} }] : [];
}

async function taskConnections(host: HostApi["host"], events: Delivered[]): Promise<string[]> {
  const out = new Set<string>();
  for (const e of events) {
    if (e.kind !== "task.assigned" || !e.taskId) continue;
    for (const f of await filingsOf(host, e.taskId)) if (typeof f.key === "string") out.add(f.key.split("|")[0] ?? "");
  }
  return [...out].filter(Boolean);
}

const OPS = new Set(["create", "close", "note", "attach"]);
const isOp = (v: unknown): v is Op => isMap(v) && typeof v.op === "string" && OPS.has(v.op);
const opAttachments = (o: { files?: unknown; omitted?: unknown }): { files: string[]; omitted: OmittedFile[] } => ({
  files: Array.isArray(o.files) ? o.files.filter((k): k is string => typeof k === "string" && k.length > 0).slice(0, 10) : [],
  omitted: Array.isArray(o.omitted) ? o.omitted.flatMap((f) => (isMap(f) && typeof f.name === "string" && typeof f.why === "string" ? [{ name: f.name, why: f.why }] : [])).slice(0, 100) : [],
});
// The first look after an ask comes at once (the effect it returned has committed by then), the later ones back off.
const backoffMin = (fails: number) => (fails === 0 ? 0 : Math.min(2 ** (fails - 1), 60));

// The judgment lease: a claim's ask waits this long (doubling with each ask that left items undecided) before it is asked again.
const leaseMin = (fails: number) => Math.min(2 ** fails, 60);
// The most items one ask names (the kernel verifies at most 100 source positions an effect is for).
const CLAIM_ITEMS = 100;

/**
 * Judgment dispatch (C3): the queued items that are due and unclaimed, claimed for one ask of inbox-agent. One claim holds one
 * authority class: items whose sender the kernel attested as the owner (the ask names their source events, so the run
 * carries the owner's authority), or all the others (the ask runs external). The claim lasts its lease: an item the run left
 * undecided, an ask the kernel refused (the routine paused) or a run that died is due again when it ends, asked afresh.
 */
async function judge(q: Query, wake: string): Promise<{ out: Out[]; more: boolean }> {
  const { rows } = await q(
    `select id, position, owner, fails from items
     where state = 'queued' and next_at <= now() and (claim is null or claim_until < now())
     order by next_at, seq limit ${CLAIM_ITEMS * 2} for update skip locked`,
  );
  const ownerClass = (r: (typeof rows)[number]) => r.owner === true && typeof r.position === "string";
  const first = rows[0];
  if (!first) return { out: [], more: false };
  const cls = ownerClass(first);
  const taken = rows.filter((r) => ownerClass(r) === cls).slice(0, CLAIM_ITEMS);
  for (const r of taken) {
    const lease = leaseMin(Number(r.fails) || 0);
    await q("update items set claim = $2, claim_until = now() + make_interval(mins => $3), next_at = now() + make_interval(mins => $3), fails = fails + 1 where id = $1", [r.id, wake, lease]);
  }
  // The ask names the source events it is for in either class: the owner's carry their authority, anyone else's their request
  // policy, so the triage they cause is counted as theirs.
  const of = taken.flatMap((r) => (typeof r.position === "string" ? [r.position] : []));
  return { out: [{ kind: "enqueue", agent: AGENT, routine: ROUTINE, body: JUDGE, ...(of.length ? { of } : {}) }], more: rows.length > taken.length };
}

/** Receipt key of the inbox effects one wake settles, kept until that wake's own receipt takes them over. */
const inboxKey = (wake: string) => `work-inbox|${wake}`;

/** Settles the events the event path queued, in log order. Each row commits in its own transaction and appends its effects to the
 *  wake's inbox receipt, so a cut mid-page keeps the rows it reached and their effects for the continuation or retry. */
async function settleInbox(ctx: HostApi, wake: string): Promise<{ out: Effect[]; more: boolean }> {
  const key = inboxKey(wake);
  const acc = (await ctx.db.query("select effects from deliveries where position = $1", [key])).rows[0];
  const out: Effect[] = acc ? stored(acc.effects) : [];
  if (!passRoom(ctx)) return { out, more: true };
  let rows: Record<string, unknown>[] = [];
  try {
    rows = (await passRead(ctx, "reading intake's inbox", () => ctx.db.query("select position, handler, event from inbox where claim_until is null or claim_until < now() or claim = $1 order by position::bigint limit $2", [wake, INBOX_BATCH]))).rows;
  } catch (err) {
    if (isPassCut(err)) return { out, more: true };
    throw err;
  }
  if (!rows.length) return { out, more: false };
  const batchEvents: Delivered[] = [];
  const taskEvents: Delivered[] = [];
  for (const r of rows) {
    const e = isDelivered(r.event) ? r.event : undefined;
    if (!e) continue;
    if (r.handler === "batch") batchEvents.push(e);
    else if (r.handler === "on_task") taskEvents.push(e);
  }
  let b: Base;
  try {
    const conns = new Set(batchEvents.flatMap((e) => itemOf(e)?.connection ?? []));
    for (const c of await passRead(ctx, "reading intake's task filings", () => taskConnections(ctx.host, taskEvents))) conns.add(c);
    b = await passRead(ctx, "reading intake's rules and directory", () => base(ctx, ctx.db.query, [...conns]));
  } catch (err) {
    if (isPassCut(err)) return { out, more: true };
    throw err;
  }
  let more = rows.length === INBOX_BATCH;
  for (const row of rows) {
    if (!passRoom(ctx)) {
      more = true;
      break;
    }
    try {
      const kept = await ctx.db.tx(async ({ query: q }) => {
        const taken = await q("update inbox set claim = $2, claim_until = now() + interval '5 minutes' where position = $1 and (claim_until is null or claim_until < now() or claim = $2) returning position", [row.position, wake]);
        if (!taken.rowCount) return [];
        const e = isDelivered(row.event) ? row.event : undefined;
        if (!e) {
          await q("delete from inbox where position = $1", [row.position]);
          return [];
        }
        const settled =
          row.handler === "batch"
            ? await passRead(ctx, "settling an intake item", () => onItem(q, ctx.host, b, e))
            : await passRead(ctx, "settling an intake task event", () => onTask(q, ctx.host, b, e));
        // The dispatcher runs in this same pass; its own work is collected there.
        const effects: Effect[] = settled.filter((o) => !(o.kind === "emit" && o.event === DUE)).map((o) => ({ position: wake, ...o }));
        await q("delete from inbox where position = $1", [row.position]);
        if (effects.length) await q("insert into deliveries (position, effects) values ($1, $2) on conflict (position) do update set effects = deliveries.effects || excluded.effects, at = now()", [key, JSON.stringify(effects)]);
        return effects;
      });
      out.push(...kept);
    } catch (err) {
      if (isPassCut(err)) {
        more = true;
        break;
      }
      throw err;
    }
  }
  return { out, more };
}

/**
 * The dispatcher (C3): every item that owes filing operations and is due, oldest first. Each item's operations go in order,
 * one at a time: one the core already shows done (read back, never assumed) leaves the list; the first that is not is asked
 * for (a create under its key, which the core never files twice; a close by key; a note) and the item waits its backoff
 * before the next look, so a refused or lost effect is asked again. Runs on `intake.due`, `intake.decided` and the minute tick.
 */
async function work(q: Query, ctx: HostApi, position: string, moreInbox: boolean): Promise<Out[]> {
  const host = ctx.host;
  const out: Out[] = [];
  let again = false;
  let more = moreInbox;
  // A notice needs the deciding attempt's live call, so an alert decision a stopped process left owed goes back to the queue
  // for the agent's next judgment (the notice key keeps a repeat of the same alert one notice).
  if (passRoom(ctx)) {
    const owedAlerts = (
      await passRead(ctx, "reading owed intake alerts", () =>
        q("select item from alert_owed where claim_until is null or claim_until < now() order by at, item limit $1 for update skip locked", [OWED_ALERT_BATCH]),
      )
    ).rows;
    for (const r of owedAlerts) {
      if (!passRoom(ctx)) {
        more = true;
        break;
      }
      await q("delete from alert_owed where item = $1", [r.item]);
      await q("update items set state = 'queued', outcome = null, decided_at = null, claim = null, claim_until = null, reader = null, reader_fence = null, next_at = now(), fails = 0 where id = $1 and state = 'decided' and outcome = 'alert'", [r.item]);
    }
    if (owedAlerts.length === OWED_ALERT_BATCH) more = true;
  } else more = true;
  let judgeMore = false;
  if (passRoom(ctx)) {
    const j = await judge(q, position);
    out.push(...j.out);
    judgeMore = j.more;
  } else more = true;
  let rows: Record<string, unknown>[] = [];
  if (passRoom(ctx)) {
    ({ rows } = await q("select id, filings, fails, position from items where state <> 'queued' and next_at <= now() order by next_at, seq limit 100 for update skip locked"));
    for (const r of rows) {
      if (out.length >= PASS_EFFECTS || !passRoom(ctx)) {
        more = true;
        break;
      }
      let ops = Array.isArray(r.filings) ? r.filings.filter(isOp) : [];
      const keys = ops.flatMap((o) => (o.op === "note" ? [] : [o.key]));
      const found = await passRead(ctx, "reading intake's tasks", () => find(host, { keys }));
      while (ops[0]) {
        const o: Op = ops[0];
        if (o.op === "note") {
          const { files, omitted } = opAttachments(o);
          // A note names its item's source event, so it carries that message's request policy onto the task.
          out.push({ kind: "comment", task: o.task, body: o.body, open_only: true, ...(files.length ? { files } : {}), ...(omitted.length ? { omitted } : {}), ...(typeof r.position === "string" ? { of: [r.position] } : {}) });
          // The refusal, if the task closed meanwhile, echoes this pass's position, not the item's: the item records both.
          await q("update items set hint = coalesce(hint, '{}'::jsonb) || jsonb_build_object('noted', $2::text) where id = $1", [r.id, `${position}:${o.task}`]);
          ops = ops.slice(1);
          continue;
        }
        // A create files Intake's own filing; an attach records Intake's origin as evidence on the obligation it joins.
        const carrying = found.filter((t) => t.filings.some((f) => f.key === o.key && f.filer === "intake" && (o.op === "attach" || f.role === "owner")));
        // An attach the core refused (its obligation closed meanwhile) is done too: nothing is left to attach to.
        const done = o.op === "close" ? !carrying.some(isOpen) : carrying.length > 0 || (o.op === "attach" && !(await passRead(ctx, "reading the attached task", () => find(host, { keys: [o.onto] }))).some(isOpen));
        if (done) {
          ops = ops.slice(1);
          continue;
        }
        if (o.op === "create") {
          const { files, omitted } = opAttachments(o);
          out.push({ kind: "create_task", ...(o.owner ? { owner: true as const } : { agent: o.agent ?? AGENT }), title: o.title, body: o.body, markers: o.markers, key: o.key, dedupe_closed: true, evidence: o.evidence, ...(o.labels?.length ? { labels: o.labels } : {}), ...(files.length ? { files } : {}), ...(omitted.length ? { omitted } : {}), ...(o.position ? { of: [o.position] } : {}) });
        } else if (o.op === "attach") {
          const { files, omitted } = opAttachments(o);
          out.push({ kind: "create_task", owner: true, title: o.title, body: "", key: o.key, attach: o.onto, evidence: o.evidence, ...(files.length ? { files } : {}), ...(omitted.length ? { omitted } : {}), ...(o.position ? { of: [o.position] } : {}) });
        } else out.push({ kind: "close_keyed", key: o.key, body: o.why });
        break;
      }
      const fails = Number(r.fails) || 0;
      if (ops.length) {
        await q("update items set filings = $2, fails = $3, next_at = now() + make_interval(mins => $4) where id = $1", [r.id, JSON.stringify(ops), fails + 1, backoffMin(fails)]);
        again ||= backoffMin(fails) === 0;
      } else await q("update items set filings = '[]', fails = 0, next_at = null where id = $1", [r.id]);
    }
  } else more = true;
  // What asked for the agents on a closed task's conversation (`onTask` recorded each), cleared by the source's own call, as the call it acts with the closing event's authority.
  let clears: Record<string, unknown>[] = [];
  if (passRoom(ctx)) {
    clears = (await q("select seq, source, connection, thread_id, account from label_clears order by seq limit $1 for update skip locked", [Math.max(PASS_EFFECTS - out.length, 0)])).rows;
    const decls = clears.length ? await passRead(ctx, "reading intake's sources", () => sourceDecls(host)) : [];
    for (const c of clears) {
      if (!passRoom(ctx)) {
        more = true;
        break;
      }
      await q("delete from label_clears where seq = $1", [c.seq]);
      const src = decls.find((d) => d.connection === c.connection && d.clear);
      if (!src?.clear) continue;
      // Open work on the thread may have come since the close (a reopened task, another filing): the label stays for it.
      if ((await passRead(ctx, "reading the thread's tasks", () => find(host, { markers: [`source:${src.prefix}:${String(c.thread_id)}`] }))).some((t) => isOpen(t) && ownFilings(t).length > 0)) continue;
      const args = Object.fromEntries(Object.entries(src.clear.args).flatMap(([k, v]) => (v === "{thread}" ? [[k, String(c.thread_id)]] : v === "{account}" ? (typeof c.account === "string" ? [[k, c.account]] : []) : [[k, v]])));
      out.push({ kind: "call", connection: src.connection, tool: src.clear.tool, args, of: [String(c.source)] });
    }
  } else more = true;
  if (clears.length) again ||= (await q("select 1 from label_clears limit 1")).rowCount === 1;
  // More due than one pass returns, or an ask to read back at once: the next pass is asked for now rather than at the next tick.
  if (again || judgeMore || more || (rows.length && (out.length >= PASS_EFFECTS || rows.length === 100) && (await q("select 1 from items where state <> 'queued' and next_at <= now() limit 1")).rowCount)) out.push({ kind: "emit", event: DUE, body: {} });
  return out;
}

/** A note the core refused because its task had closed: the item it was for is judged now. */
async function noteRefused(q: Query, host: HostApi["host"], e: Delivered): Promise<Out[]> {
  const b = isMap(e.body) ? e.body : {};
  if (b.outcome !== "refused" || typeof b.position !== "string") return [];
  // The agent reads the closed task by its number (`closed_task`), as for any message in a conversation whose task closed.
  const [closed] = typeof b.task === "string" ? await find(host, { task: b.task }) : [];
  const hint = { action: "judge", ...(closed ? { closed_task: closed.number } : {}) };
  const { rowCount } = await q("update items set state = 'queued', outcome = null, decided_at = null, hint = $2, claim = null, claim_until = null, reader = null, next_at = now(), fails = 0 where state = 'decided' and outcome = 'note' and (position = $1 or hint->>'noted' = $1::text || ':' || $3::text)", [b.position, JSON.stringify(hint), typeof b.task === "string" ? b.task : ""]);
  return rowCount ? [{ kind: "emit", event: DUE, body: {} }] : [];
}

type AlertResult = { state: "sent" | "quiet" } | { state: "refused"; why: string };

/**
 * The alert for an `alert` outcome, sent by code and keyed by the item's source conversation (never a key the model
 * built): one an hour per conversation. A later message in that hour that the agent did not mark as changing the ask is
 * quiet and sends nothing; the agent judges the thread's later messages. Each alert's key names its item, so a retry of
 * one is one notice and two alerts of one conversation are two. A send the kernel refuses comes back as its reason.
 */
export async function alert(q: Query, ctx: HostApi, a: { item: string; conv: string; ev: Ev; text: string; changed: boolean }): Promise<AlertResult> {
  await q("select pg_advisory_xact_lock(hashtext($1))", [`intake.alert:${a.conv}`]);
  const last = (await q("select at from alerts where conv = $1", [a.conv])).rows[0];
  const at = last?.at instanceof Date ? last.at.getTime() : Date.parse(String(last?.at ?? ""));
  if (last && !a.changed && Date.now() - at < ALERT_WINDOW_MS) {
    await q("delete from alert_owed where item = $1", [a.item]);
    return { state: "quiet" };
  }
  // An item id carries its connection and the source's own id and can run past a notice key's 200 characters: the key is the item's hash.
  const key = `alert:${createHash("sha256").update(a.item).digest("hex").slice(0, 32)}`;
  try {
    await ctx.notify(a.ev.url && !a.text.includes(a.ev.url) ? `${a.text} ${a.ev.url}` : a.text, { key, kind: "alert", dedupe_key: key });
  } catch (e) {
    return { state: "refused", why: e instanceof Error ? e.message : String(e) };
  }
  await q("delete from alert_owed where item = $1", [a.item]);
  await q("insert into alerts (conv, item) values ($1, $2) on conflict (conv) do update set item = excluded.item, at = now()", [a.conv, a.item]);
  return { state: "sent" };
}

const KINDS = new Set(["enqueue", "create_task", "comment", "close_keyed", "emit", "call"]);
/** A delivery's stored effects, as the kernel validated them when they were first returned. */
const stored = (effects: unknown): Effect[] => (Array.isArray(effects) ? effects.filter((o): o is Effect => isMap(o) && typeof o.kind === "string" && KINDS.has(o.kind)) : []);

export async function handle(handler: string, input: unknown, ctx: HostApi): Promise<Effect[]> {
  if (handler !== "batch" && handler !== "on_task" && handler !== "work") throw new Error(`intake has no subscriber ${handler}`);
  const events = isMap(input) && Array.isArray(input.events) ? input.events.filter(isDelivered) : [];
  // One dispatcher pass a batch, at its first wake (a retried batch keeps its position, so it replays the same answer).
  const wake = handler === "work" ? events.find((e) => e.kind === DUE || e.kind === TICK || e.kind === DECIDED)?.position : undefined;
  const tag = (position: string, out: Out[]): Effect[] => out.map((o) => ({ position, ...o }));
  if (handler === "work") {
    const start = Date.now();
    let fresh = 0;
    const out: Effect[] = [];
    try {
      for (const e of events) {
        const key = `work|${e.position}`;
        const prior = (await ctx.db.query("select effects from deliveries where position = $1", [key])).rows[0];
        if (prior) {
          out.push(...stored(prior.effects));
          continue;
        }
        if (fresh > 0 && Date.now() - start >= EVENT_BUDGET_MS) throw new RetryAt(`${fresh} events handled in ${Date.now() - start} ms: the rest run in the next call`, Date.now());
        fresh++;
        if (e.kind === NOTE_OUTCOME) {
          out.push(...(await ctx.db.tx(({ query: q }) => deliverOnce(q, key, stored, async () => tag(e.position, await passRead(ctx, "reading the closed task", () => noteRefused(q, ctx.host, e)))))));
          continue;
        }
        if (e.position !== wake) {
          await ctx.db.tx(({ query: q }) => deliverOnce(q, key, stored, async () => []));
          continue;
        }
        // The wake pass settles the queued inbox rows in their own transactions, keeping their effects under this wake,
        // then dispatches the rest in the wake's transaction; a cut keeps what committed and asks for the continuation.
        const settled = await settleInbox(ctx, e.position);
        out.push(
          ...(await ctx.db.tx(async ({ query: q }) => {
            const effects = await deliverOnce(q, key, stored, async () => [...settled.out, ...tag(e.position, await work(q, ctx, e.position, settled.more))]);
            await q("delete from deliveries where position = $1", [inboxKey(e.position)]);
            return effects;
          })),
        );
      }
      return out;
    } catch (err) {
      if (isPassCut(err)) throw new RetryAt("intake: the work pass ran out of room; it runs again shortly", Date.now() + 1_000);
      throw err;
    }
  }
  // Database work only: the event is queued in the module's own schema, keyed by its position, for the work pass.
  return deliverBatch(
    ctx,
    events,
    stored,
    async (e, { query: q }) => {
      if (handler === "batch") {
        const ev = itemOf(e);
        if (!ev || ev.connection === "intake") return [];
        const object = objectOf(ev);
        if (ev.held) {
          await q("insert into processed (object, action) values ($1, 'held') on conflict do nothing", [object]);
          return [];
        }
        if (e.released === true) await q("delete from processed where object = $1 and action = 'held'", [object]);
        if ((await q("select 1 from processed where object = $1", [object])).rowCount) return [];
        if (ev.revision || ev.deleted) {
          const target = ev.object ?? ev.id;
          // Retire earlier queued copies of this message, already settled or still in the inbox, so the revision or deletion settles in their place.
          await q("update items set state = 'dropped', claim = null, claim_until = null, reader = null, next_at = null where state = 'queued' and id <> $1 and ev->>'connection' = $2 and coalesce(ev->>'object', ev->>'id') = $3", [itemId(ev), ev.connection, target]);
          await q(
            "delete from inbox where handler = 'batch' and coalesce(event->>'connection', event->>'source') = $1 and coalesce(event->'body'->>'object', event->'body'->>'id') = $2 and position::bigint < $3::bigint",
            [ev.connection, target, e.position],
          );
        }
        if (ev.deleted) {
          const target = ev.object ?? ev.id;
          // Mark its own object so a later delivery is not judged.
          await q("insert into processed (object, action) values ($1, 'deleted'), ($2, 'deleted') on conflict (object) do nothing", [object, `${ev.connection}:${target}`]);
          return [];
        }
        const added = await q("insert into inbox (position, handler, event) values ($1, $2, $3) on conflict (position) do nothing", [e.position, handler, JSON.stringify(e)]);
        return added.rowCount ? [{ position: e.position, kind: "emit", event: DUE, body: {} }] : [];
      }
      if (!e.taskId) return [];
      if (e.kind === "task.owner_replied" && !(isMap(e.body) && e.body.module === "intake")) return [];
      if (e.kind === "task.assigned") {
        const owner = isMap(e.actor) && (e.actor.kind === "owner" || e.actor.kind === "user");
        const to = isMap(e.body) && typeof e.body.to === "string" ? e.body.to : undefined;
        if (!owner || !to || to === "owner") return [];
      }
      const added = await q("insert into inbox (position, handler, event) values ($1, $2, $3) on conflict (position) do nothing", [e.position, handler, JSON.stringify(e)]);
      return added.rowCount ? [{ position: e.position, kind: "emit", event: DUE, body: {} }] : [];
    },
    handler,
  );
}
