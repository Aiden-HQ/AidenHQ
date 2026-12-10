// The `intake` connection's tools: the agent's reads and outcomes, day 0, and the owner's ignore list: intake_rule_add
// and intake_rule_undo, from Intake's page or an owner-authority run (Aiden asked by the owner); any other attempt is refused.
import { createHash } from "node:crypto";
import type { HostApi } from "@aidenhq/core-sdk";
import { alertScope, conv, fromOwner, isPin, keysOf, matchOf, messageAt, objectOf, settle, type Ev } from "./rules.ts";
import { asEv, base, teammateGap, find, isOpen, markers, refuser, storedRules, type Row } from "./store.ts";
import { chatTask, contextFor, DECIDED, evidenceOf, findingMarkers, itemKey, owe, settleItem, type Op } from "./subscriber.ts";
import { isMap } from "@aidenhq/core-sdk";

type Query = HostApi["db"]["query"];
export const OUTCOMES = ["nothing", "owner", "agent", "alert", "note", "closed"] as const;
type Outcome = (typeof OUTCOMES)[number];
export const BATCH_ITEMS = 20;
export const DAY0_MAX = 50;
const PAGE_CHARS = 6000;
// One alert per conversation in this window (the legacy notify's alert window); a later message that changes the ask alerts again.
const ALERT_WINDOW_MS = 60 * 60_000;
const ALERT_TEXT_MAX = 1_000;
const KEY = /^[\w.-]+\|(author|resource)\|.{1,200}$/;
const ACTION = /^(drop|route:owner|route:[a-z0-9][a-z0-9_-]{0,40})$/;

const args = (v: unknown): Record<string, unknown> => (isMap(v) ? v : {});
const ms = (v: unknown): number => (v instanceof Date ? v.getTime() : Date.parse(String(v)));
const fail = (message: string): never => {
  throw new Error(message);
};

/** The ignore list is the owner's: Intake's page, or a run that carries the owner's own authority (the owner asked Aiden). */
const ownerOnly = (ctx: HostApi, name: string) => {
  if (ctx.call.ref && ctx.call.ref.authority !== "owner") fail(`Refused: ${name} is the owner's, from Intake's page.`);
};

/** When the owner, or a bot, wrote in the conversation after this item: the answer that makes an ask stale. */
async function answeredAfter(q: Query, c: string, self: Ev, o: { bots: boolean } = { bots: true }): Promise<string | undefined> {
  const at = messageAt(self);
  if (!Number.isFinite(at)) return undefined;
  const { rows } = await q("select ev from items where conv = $1 union all select ev from replies where conv = $1", [c]);
  const later = rows
    .map((r) => asEv(r.ev))
    .filter((e): e is Ev => e !== undefined && (fromOwner(e) || (o.bots && e.bot === true)))
    .map(messageAt)
    .filter((t) => Number.isFinite(t) && t > at);
  return later.length ? new Date(Math.max(...later)).toISOString() : undefined;
}

// Who holds a claim: the run's task. A task runs one attempt at a time, so a retry of an ended attempt takes its claims over.
const claimOf = (ctx: HostApi): string => ctx.call.ref?.task ?? "owner";
// Held by another task's run: claimed by it within the last 30 minutes.
const HELD = "claim is not null and claim <> $2 and claim_at >= now() - interval '30 minutes'";

async function items(a: Record<string, unknown>, ctx: HostApi) {
  const after = typeof a.after === "string" && /^\d+$/.test(a.after) ? a.after : "0";
  // The items this run may act on: unclaimed, its own, or held by a run that went quiet. Only the items it returns are
  // claimed for it, in the same transaction that picks them, so two runs never read the same one.
  const claim = claimOf(ctx);
  return ctx.db.tx(async ({ query: q }) => {
    const { rows } = await q(
      // A top-level Slack DM message is its own conversation, so a later one in the same DM looks for the DM's open task
      // (same channel, same author where the marker names one): advisory only, the agent still judges whether it is the same ask.
      // Live channel messages carry a thread, and a reaction names no sender: only a DM message without one uses this lookup.
      `select i.id, i.seq, i.conv, i.ev, i.hint
       from items i
       where i.state = 'queued' and i.seq > $1 and not (${HELD}) and (i.owner or not $3) order by i.seq limit 100 for update of i skip locked`,
      // A run with the owner's authority acts only on items that carried it; an external sender's wait for a run with theirs.
      [after, claim, ctx.call.ref?.authority === "owner"],
    );
    const out: Row[] = [];
    let chars = 0;
    let next: string | undefined;
    for (const r of rows) {
      const ev = asEv(r.ev);
      if (!ev) continue;
      const answered_at = await answeredAfter(q, String(r.conv), ev);
      // Its conversation's open task (the core's), else for a direct-message line with no thread its chat's newest open task:
      // advisory, the agent judges whether it is the same ask.
      const own = (await markers(ctx.host, [String(r.conv)])).get(String(r.conv));
      const chat = own?.open ? undefined : await chatTask(ctx.host, ev);
      const task = own?.open ? own.number : chat?.number;
      const closed = isMap(r.hint) && typeof r.hint.closed_task === "number" ? r.hint.closed_task : undefined;
      const missed = isMap(r.hint) && isMap(r.hint.missed) ? r.hint.missed : undefined;
      const item: Row = { item: String(r.id), conversation: String(r.conv), ...ev, ...(answered_at ? { answered: true, answered_at } : {}), ...(task ? { open_task: String(task) } : {}), ...(closed ? { closed_task: String(closed) } : {}), ...(missed ? { missed } : {}) };
      const n = JSON.stringify(item).length;
      if (out.length && (chars + n > PAGE_CHARS || out.length >= BATCH_ITEMS)) break;
      out.push(item);
      chars += n;
      next = String(r.seq);
    }
    await q("update items set claim = $2, claim_at = now() where id = any($1)", [out.map((i) => i.item), claim]);
    const more = rows.length > out.length;
    return { items: out, ...(more && next ? { next } : {}), done: !more };
  });
}

type Decision = { item: string; outcome: Outcome; agent?: string; task?: string; text?: string; changed?: true; title?: string; body?: string; labels?: string[] };
const TITLE_MAX = 200;
const BODY_MAX = 20_000;

function decisionsOf(a: Record<string, unknown>): Decision[] {
  const ds = Array.isArray(a.decisions) ? a.decisions : fail("decisions is required: an array of { item, outcome } with at least one entry");
  if (!ds.length) fail("decisions is required: an array of { item, outcome } with at least one entry");
  if (ds.length > BATCH_ITEMS) fail(`decisions holds at most ${BATCH_ITEMS} entries; got ${ds.length}`);
  return ds.map((d) => {
    const outcome = OUTCOMES.find((o) => isMap(d) && d.outcome === o);
    if (!isMap(d) || typeof d.item !== "string" || !outcome) return fail("each decision is { item, outcome: nothing|owner|agent|alert|note|closed, agent?, title?, body?, labels?, task?, text?, changed? }");
    const agent = typeof d.agent === "string" ? d.agent : undefined;
    // A task by its number, as the core's task tools name it.
    const task = typeof d.task === "number" || (typeof d.task === "string" && /^\d+$/.test(d.task)) ? String(d.task) : undefined;
    if (outcome === "agent" && !agent) fail(`${d.item}: an agent outcome names the agent`);
    if (outcome === "note" && !task) fail(`${d.item}: a note names its open task's number`);
    if (d.task !== undefined && task === undefined) fail(`${d.item}: task is the task's number`);
    // Intake files the task itself, once, under the item's own key: the agent gives its words.
    const title = typeof d.title === "string" ? d.title.trim().slice(0, TITLE_MAX) : "";
    const body = typeof d.body === "string" ? d.body.trim().slice(0, BODY_MAX) : "";
    if ((outcome === "owner" || outcome === "agent") && (!title || !body)) fail(`${d.item}: ${outcome} gives the task's title and body; Intake files it`);
    const words = typeof d.text === "string" ? d.text.trim() : "";
    if (outcome === "note" && !words) fail(`${d.item}: a note gives its text (the new information, in your words)`);
    // The alert's one line (what, who, what is needed): code adds the item's link and sends it.
    if (outcome === "alert" && !words) fail(`${d.item}: an alert gives its one-line text (what, who, what is needed)`);
    const text = outcome === "alert" ? words.slice(0, ALERT_TEXT_MAX) : outcome === "note" ? words.slice(0, BODY_MAX) : "";
    const labels = Array.isArray(d.labels) ? d.labels.filter((l): l is string => typeof l === "string" && l.trim().length > 0).map((l) => l.trim().slice(0, 60)).slice(0, 10) : [];
    return { item: d.item, outcome, ...(agent ? { agent } : {}), ...(task ? { task } : {}), ...(text ? { text } : {}), ...(outcome === "alert" && d.changed === true ? { changed: true as const } : {}), ...(title ? { title } : {}), ...(body ? { body } : {}), ...(labels.length ? { labels } : {}) };
  });
}

async function decide(a: Record<string, unknown>, ctx: HostApi) {
  const ds = decisionsOf(a);
  const r = await ctx.db.tx(async ({ query: q }) => {
    const c = await base(ctx, q);
    const gap = ds.some((d) => d.outcome === "agent") ? await teammateGap(ctx.host) : () => undefined;
    const out: { decided: number; already: string[]; unknown: string[]; quiet?: string[]; refused?: { item: string; why: string }[] } = { decided: 0, already: [], unknown: [] };
    let owed = false;
    for (const d of ds) {
      const row = (await q(`select conv, ev, state, owner, position, hint, (${HELD}) as held from items where id = $1 for update`, [d.item, claimOf(ctx)])).rows[0];
      const ev = row ? asEv(row.ev) : undefined;
      if (!row || !ev) {
        out.unknown.push(d.item);
        continue;
      }
      // Decided already, or now another run's (this run went quiet and lost it): this run's outcome changes nothing.
      if (row.state !== "queued" || row.held === true || (ctx.call.ref?.authority === "owner" && row.owner !== true)) {
        out.already.push(d.item);
        continue;
      }
      const cv = String(row.conv);
      // A teammate the kernel would refuse leaves the item waiting, with why, rather than owing a filing that never lands.
      const missing = d.outcome === "agent" && d.agent ? gap(d.agent) : undefined;
      if (missing) {
        (out.refused ??= []).push({ item: d.item, why: `${missing}: decide the item again (owner, or another teammate)` });
        continue;
      }
      // An ask the owner already answered in the thread files nothing.
      // A bot's later message answers an ask, never an alert: only the owner's own word settles one.
      const stale = (d.outcome === "owner" || d.outcome === "alert") && (await answeredAfter(q, cv, ev, { bots: d.outcome === "owner" })) !== undefined;
      const kept: Outcome = stale ? "nothing" : d.outcome;
      const outcome = kept === "agent" && d.agent ? `agent:${d.agent}` : kept;
      // The alert goes first: one the owner's notice limit refuses leaves its item waiting, and the others stand.
      if (!stale && d.outcome === "alert" && d.text) {
        const refused = await alert(q, ctx, out, { item: d.item, conv: alertScope(ev, c), ev, text: d.text, changed: d.changed === true });
        if (refused) {
          (out.refused ??= []).push({ item: d.item, why: refused });
          continue;
        }
      }
      // What code files for it: the task the agent's judgment decided, under the item's own key (never twice), or its note on
      // the conversation's open task (found in the core by its number, never trusted as given).
      const ops: Op[] = [];
      const position = typeof row.position === "string" ? row.position : "";
      if ((kept === "owner" || kept === "agent") && d.title && d.body) {
        const convs = isMap(row.hint) && Array.isArray(row.hint.convs) ? row.hint.convs.map(String) : [cv];
        ops.push({ op: "create", key: itemKey(d.item), position, ...(kept === "owner" ? { owner: true as const } : { agent: d.agent ?? "" }), title: d.title, body: d.body, ...(d.labels ? { labels: d.labels } : {}), markers: findingMarkers(ev, convs), evidence: evidenceOf(ev, c, cv) });
      }
      if (kept === "note" && d.task && d.text) {
        const target = (await find(ctx.host, { markers: findingMarkers(ev, [cv]) })).find((t) => String(t.number) === d.task && isOpen(t));
        if (!target) {
          (out.refused ??= []).push({ item: d.item, why: `task #${d.task} is not an open task of this conversation: decide the item again (owner, to file a new task, or nothing)` });
          continue;
        }
        ops.push({ op: "note", task: target.task, body: d.text });
      }
      await q("update items set state = 'decided', outcome = $2, decided_at = now() where id = $1", [d.item, outcome]);
      if (ops.length) {
        await owe(q, { id: d.item, conv: cv, ev, outcome, position }, ops);
        owed = true;
      }
      out.decided++;
    }
    return { out, owed };
  });
  // The dispatcher files them now (Intake's own event), not at the next tick.
  if (r.owed) await ctx.events.append({ kind: DECIDED, sourceId: `decided:${ctx.call.id}`, body: { resource: "intake" } });
  return r.out;
}

/**
 * The alert for an `alert` outcome, sent by code and keyed by the item's source conversation (never a key the model
 * built): one an hour per conversation. A later message in that hour that the agent did not mark as changing the ask is
 * listed in `quiet` and sends nothing; the agent judges the thread's later messages. Each alert's key names its item,
 * so a retry of one is one notice and two alerts of one conversation are two. A send the kernel refuses (the owner's
 * notice limit) comes back as its reason, and nothing is recorded.
 */
async function alert(q: Query, ctx: HostApi, out: { quiet?: string[] }, a: { item: string; conv: string; ev: Ev; text: string; changed: boolean }): Promise<string | undefined> {
  await q("select pg_advisory_xact_lock(hashtext($1))", [`intake.alert:${a.conv}`]);
  const last = (await q("select at from alerts where conv = $1", [a.conv])).rows[0];
  if (last && !a.changed && Date.now() - ms(last.at) < ALERT_WINDOW_MS) {
    (out.quiet ??= []).push(a.item);
    return undefined;
  }
  // An item id carries its connection and the source's own id and can run past a notice key's 200 characters: the key is the item's hash.
  const key = `alert:${createHash("sha256").update(a.item).digest("hex").slice(0, 32)}`;
  try {
    await ctx.notify(a.ev.url && !a.text.includes(a.ev.url) ? `${a.text} ${a.ev.url}` : a.text, { key, kind: "alert", dedupe_key: key });
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  await q("insert into alerts (conv, item) values ($1, $2) on conflict (conv) do update set item = excluded.item, at = now()", [a.conv, a.item]);
  return undefined;
}

type Day0Item = { resource: string; id: string; thread?: string; author?: string; author_name?: string; text: string; url?: string; at: string; open: "ask" | "waiting" };

function day0Items(v: unknown): Day0Item[] {
  if (!Array.isArray(v)) return fail("items is a list");
  return v.map((i) => {
    if (!isMap(i) || typeof i.resource !== "string" || typeof i.id !== "string" || typeof i.text !== "string" || typeof i.at !== "string" || (i.open !== "ask" && i.open !== "waiting")) return fail("each item is { resource, id, text, at, open: ask|waiting, thread?, author?, author_name?, url? }");
    if (!Number.isFinite(Date.parse(i.at))) fail("each item's `at` is an ISO time");
    const opt = (k: string, max: number) => (typeof i[k] === "string" ? { [k]: String(i[k]).slice(0, max) } : {});
    return { resource: i.resource, id: i.id, text: i.text, at: i.at, open: i.open, ...opt("thread", 200), ...opt("author", 200), ...opt("author_name", 200), ...opt("url", 500) };
  });
}

async function day0(a: Record<string, unknown>, ctx: HostApi) {
  const connection = typeof a.connection === "string" ? a.connection : fail("connection is required");
  const list = day0Items(a.items);
  const found = Math.max(Number(a.found) || 0, list.length);
  const r = await ctx.db.tx(async ({ query: q }) => {
    const s = (await q("select done, first from day0 where connection = $1 for update", [connection])).rows[0];
    if (!s) fail(`Refused: Intake has no day 0 waiting for ${connection}.`);
    if (s?.done) fail(`Refused: ${connection}'s day 0 was already taken.`);
    // Day 0 is the history before the source's first live event; everything since reaches Intake through its subscriber,
    // routed first (a summoned line held for its teammate).
    const since = ms(s?.first);
    const history = list.filter((i) => Date.parse(i.at) < since);
    const newest = [...history].sort((x, y) => Date.parse(y.at) - Date.parse(x.at)).slice(0, DAY0_MAX);
    const evs: Ev[] = newest.map((i) => ({ connection, resource: i.resource.slice(0, 200), id: i.id.slice(0, 300), kind: "message", text: i.text.slice(0, 2000), at: i.at, ...(i.thread ? { thread: i.thread } : {}), ...(i.author ? { author: i.author } : {}), ...(i.author_name ? { author_name: i.author_name } : {}), ...(i.url ? { url: i.url } : {}), data: { day0: i.open } }));
    const b = await base(ctx, q, [connection]);
    const done = new Set((await q("select object from processed where object = any($1)", [evs.map(objectOf)])).rows.map((r) => String(r.object)));
    let queued = 0;
    let owed = false;
    for (const ev of evs) {
      const c = await contextFor(ctx.host, b, ev);
      // A conversation with an open task, or an item settled already, is in hand.
      if (done.has(objectOf(ev)) || c.marker(conv(ev, c))?.open) continue;
      const out = settle(ev, c);
      const r = await settleItem(q, { ev, s: out, c, effects: false, owner: false });
      if (r.queued || r.owed) queued++;
      owed ||= r.owed;
    }
    const more = Math.max(0, found - (list.length - history.length) - newest.length);
    await q("update day0 set done = now() where connection = $1", [connection]);
    // Keyed per connection so a retried day 0 tells the owner once; the digest is informational, never an alert.
    if (more) await ctx.notify(`Intake's first look at ${connection} found ${found} open conversations from the last 7 days; it took the newest ${newest.length} (${queued} to judge) and left the other ${more} in the source.`, { key: `day0:${connection}`, kind: "info" });
    return { out: { queued, set_aside: newest.length - queued, more }, owed };
  });
  if (r.owed) await ctx.events.append({ kind: DECIDED, sourceId: `decided:${ctx.call.id}`, body: { resource: "intake" } });
  return r.out;
}

async function status(q: Query) {
  // `deciding`: queued items a run holds right now (claimed in the last 30 minutes), the legacy page's "being decided".
  const s = (await q("select count(*)::int as pending, count(*) filter (where claim is not null and claim_at >= now() - interval '30 minutes')::int as deciding, min(at) filter (where claim is null or claim_at < now() - interval '30 minutes') as oldest from items where state = 'queued'")).rows[0];
  const today = (await q("select action, count(*)::int as n from processed where at >= date_trunc('day', now()) group by action")).rows;
  const rejected = (await q("select key, target, reason, at from rejections order by at desc limit 10")).rows.map((r) => ({ key: String(r.key), target: String(r.target), reason: String(r.reason), at: new Date(ms(r.at)).toISOString() }));
  // The waiting items the page lists: who, where and when, never their text.
  const oldest = (await q("select ev, at from items where state = 'queued' and (claim is null or claim_at < now() - interval '30 minutes') order by seq limit 10")).rows.map((r) => {
    const e = isMap(r.ev) ? r.ev : {};
    const data = isMap(e.data) ? e.data : {};
    return { connection: e.connection, author: e.author, author_name: e.author_name, resource: e.resource, resource_name: data.resource_name, url: e.url, at: new Date(ms(r.at)).toISOString() };
  });
  return { rejected, pending: Number(s?.pending ?? 0), deciding: Number(s?.deciding ?? 0), oldest_at: s?.oldest ? new Date(ms(s.oldest)).toISOString() : null, oldest_items: oldest, today: Object.fromEntries(today.map((r) => [String(r.action), Number(r.n)])) };
}

async function rules(ctx: HostApi) {
  const q = ctx.db.query;
  const c = await base(ctx, q);
  const hits = new Map((await q("select rule, count(*)::int as n from processed where rule is not null group by rule")).rows.map((r) => [String(r.rule), Number(r.n)]));
  return { ...(await status(q)), sources: Object.fromEntries(c.sources.map((x) => [x.connection, x.label])), rules: c.rules.map((r) => ({ ...(r.id !== undefined ? { id: r.id } : {}), origin: r.origin, match: r.match, name: r.name ?? null, action: r.action, hits: hits.get(r.source) ?? 0 })) };
}

const RECENT_DEFAULT = 20;
const RECENT_MAX = 50;
const TEXT_SHOWN = 160;
// A page stays well inside the model's reply cap (16,000 characters), so no older row is silently cut off.
const RECENT_CHARS = 10_000;
// What Intake's rules settled for good (the rest of `processed` is triage still waiting on the agent, or items nobody acts on).
const SETTLED_IN_CODE = ["drop", "leave", "note"];

/**
 * Intake's own recent decisions, newest first: the agent's outcomes (with the item's source, sender and a clip of its text) and
 * the items its rules settled in code, so a question about "the last thing you did" is a read. `since` and `before` are ISO times;
 * a page cut short by its size names `more_before`, the time to ask `before` from for the older ones.
 */
async function decisionsRecent(a: Record<string, unknown>, ctx: HostApi) {
  const n = Math.min(Math.max(Number.isInteger(a.n) ? Number(a.n) : RECENT_DEFAULT, 1), RECENT_MAX);
  const time = (k: "since" | "before", dflt: Date): Date => (typeof a[k] === "string" ? (Number.isFinite(Date.parse(a[k])) ? new Date(a[k]) : fail(`${k} is an ISO time`)) : dflt);
  const since = time("since", new Date(0));
  const before = time("before", new Date("9999-01-01T00:00:00Z"));
  const q = ctx.db.query;
  const agent = (await q("select id, conv, outcome, ev, coalesce(decided_at, at) as at from items where state = 'decided' and coalesce(decided_at, at) > $1 and coalesce(decided_at, at) < $2 order by coalesce(decided_at, at) desc, seq desc limit $3", [since, before, n])).rows.map((r) => {
    const ev = asEv(r.ev);
    return {
      at: ms(r.at),
      row: { by: "agent", item: String(r.id), outcome: String(r.outcome), conversation: String(r.conv), ...(ev ? { connection: ev.connection, resource: ev.resource, ...(ev.author_name ?? ev.author ? { from: ev.author_name ?? ev.author } : {}), ...(ev.url ? { url: ev.url } : {}), text: (ev.text ?? "").slice(0, TEXT_SHOWN), ...(ev.at ? { arrived: ev.at } : {}) } : {}) },
    };
  });
  const code = (await q("select object, action, rule, at from processed where action = any($3) and at > $1 and at < $2 order by at desc limit $4", [since, before, SETTLED_IN_CODE, n])).rows.map((r) => ({ at: ms(r.at), row: { by: "code", object: String(r.object), outcome: String(r.action), ...(r.rule ? { rule: String(r.rule) } : {}) } }));
  const all = [...agent, ...code].sort((x, y) => y.at - x.at).slice(0, n);
  const decisions: Record<string, unknown>[] = [];
  let chars = 0;
  for (const d of all) {
    const row = { decided_at: new Date(d.at).toISOString(), ...d.row };
    chars += JSON.stringify(row).length;
    if (decisions.length && chars > RECENT_CHARS) return { decisions, more_before: String(decisions.at(-1)?.decided_at) };
    decisions.push(row);
  }
  return { decisions };
}

/** The owner's "Never show me this": the latest word on a key wins, so an earlier owner rule on it goes. */
async function ruleAdd(a: Record<string, unknown>, ctx: HostApi) {
  ownerOnly(ctx, "intake_rule_add");
  const key = typeof a.key === "string" && KEY.test(a.key) ? a.key : fail("key is <connection>|author|<sender> or <connection>|resource|<channel>");
  const source = `page:${key}`;
  return ctx.db.tx(async ({ query: q }) => {
    await q("delete from rules where key = $1 and source <> $2", [key, source]);
    const { rows } = await q(
      "insert into rules (origin, match, action, key, name, source) values ('owner', $1, $2, $3, $4, $5) on conflict (source) do update set action = excluded.action, name = coalesce(excluded.name, rules.name) returning id",
      [JSON.stringify(matchOf(key)), a.action === "leave" ? "leave" : "drop", key, typeof a.name === "string" ? a.name.slice(0, 200) : null, source],
    );
    return { id: Number(rows[0]?.id) };
  });
}

async function ruleUndo(a: Record<string, unknown>, ctx: HostApi) {
  ownerOnly(ctx, "intake_rule_undo");
  const id = Number.isInteger(a.id) ? Number(a.id) : fail("id is the rule's id");
  return ctx.db.tx(async ({ query: q }) => {
    if (!(await storedRules(q)).some((x) => x.id === id)) fail("only your own rules can be undone");
    await q("delete from rules where id = $1", [id]);
    return { removed: id };
  });
}

export const intakeTools = {
  intake_items: (input: unknown, ctx: HostApi) => items(args(input), ctx),
  intake_rules: (_input: unknown, ctx: HostApi) => rules(ctx),
  intake_decide: (input: unknown, ctx: HostApi) => decide(args(input), ctx),
  intake_day0: (input: unknown, ctx: HostApi) => day0(args(input), ctx),
  intake_decisions_recent: (input: unknown, ctx: HostApi) => decisionsRecent(args(input), ctx),
  intake_rule_add: (input: unknown, ctx: HostApi) => ruleAdd(args(input), ctx),
  intake_rule_undo: (input: unknown, ctx: HostApi) => ruleUndo(args(input), ctx),
};
