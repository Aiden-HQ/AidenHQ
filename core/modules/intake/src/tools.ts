// The `intake` connection's tools: the agent's reads and outcomes, day 0 and learned rules, and the owner's own two from
// Intake's page (intake_rule_add, intake_rule_undo), which no agent is granted and which refuse a call from an attempt.
import { createHash } from "node:crypto";
import type { HostApi } from "@aidenhq/core-sdk";
import { addressed, alertScope, conv, fromOwner, isPin, keysOf, matchOf, messageAt, objectOf, settle, type Ev } from "./rules.ts";
import { asEv, base, refuser, storedRules, type Row } from "./store.ts";
import { contextFor, settleItem } from "./subscriber.ts";
import { isMap } from "@aidenhq/core-sdk";

type Query = HostApi["db"]["query"];
export const OUTCOMES = ["nothing", "owner", "agent", "alert", "note", "closed"] as const;
type Outcome = (typeof OUTCOMES)[number];
export const BATCH_ITEMS = 20;
export const DAY0_MAX = 50;
export const LEARN_RUN = 20;
const LEARN_WINDOW_MS = 14 * 864e5;
const PROPOSAL_MS = 864e5;
const PAGE_CHARS = 6000;
// One alert per conversation in this window (the legacy notify's alert window); a later message that changes the ask alerts again.
const ALERT_WINDOW_MS = 60 * 60_000;
const ALERT_TEXT_MAX = 1_000;
const KEY = /^[\w.-]+\|(author|resource)\|.{1,200}$/;
// Intake learns channels and chats, never a person: only these keys are evidence or can become a learned rule.
const LEARN_KEY = /^[\w.-]+\|resource\|.{1,200}$/;
const ACTION = /^(drop|route:owner|route:[a-z0-9][a-z0-9_-]{0,40})$/;

const args = (v: unknown): Record<string, unknown> => (isMap(v) ? v : {});
const ms = (v: unknown): number => (v instanceof Date ? v.getTime() : Date.parse(String(v)));
const fail = (message: string): never => {
  throw new Error(message);
};

/** The owner's page tools refuse anything an agent's attempt calls. */
const ownerOnly = (ctx: HostApi, name: string) => {
  if (ctx.call.ref) fail(`Refused: ${name} is the owner's, from Intake's page.`);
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
      `select i.id, i.seq, i.conv, i.ev, i.hint, (select m.task from markers m where m.conv = i.conv and m.open) as task from items i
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
      const item: Row = { item: String(r.id), conversation: String(r.conv), ...ev, ...(r.hint ? { code_decided: r.hint } : {}), ...(answered_at ? { answered: true, answered_at } : {}), ...(r.task ? { open_task: String(r.task) } : {}) };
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

type Decision = { item: string; outcome: Outcome; agent?: string; task?: string; text?: string; changed?: true };

function decisionsOf(a: Record<string, unknown>): Decision[] {
  const ds = Array.isArray(a.decisions) ? a.decisions : fail("decisions is required: an array of { item, outcome } with at least one entry");
  if (!ds.length) fail("decisions is required: an array of { item, outcome } with at least one entry");
  if (ds.length > BATCH_ITEMS) fail(`decisions holds at most ${BATCH_ITEMS} entries; got ${ds.length}`);
  return ds.map((d) => {
    const outcome = OUTCOMES.find((o) => isMap(d) && d.outcome === o);
    if (!isMap(d) || typeof d.item !== "string" || !outcome) return fail("each decision is { item, outcome: nothing|owner|agent|alert|note|closed, agent?, task?, text?, changed? }");
    const agent = typeof d.agent === "string" ? d.agent : undefined;
    // A task by its number, as the core's task tools name it.
    const task = typeof d.task === "number" || (typeof d.task === "string" && /^\d+$/.test(d.task)) ? String(d.task) : undefined;
    if (outcome === "agent" && !agent) fail(`${d.item}: an agent outcome names the agent`);
    if ((outcome === "note" || outcome === "owner" || outcome === "agent") && !task) fail(`${d.item}: ${outcome} names its task`);
    if (d.task !== undefined && task === undefined) fail(`${d.item}: task is the task's number`);
    // The alert's one line (what, who, what is needed): code adds the item's link and sends it.
    const text = typeof d.text === "string" ? d.text.trim().slice(0, ALERT_TEXT_MAX) : "";
    if (outcome === "alert" && !text) fail(`${d.item}: an alert gives its one-line text (what, who, what is needed)`);
    return { item: d.item, outcome, ...(agent ? { agent } : {}), ...(task ? { task } : {}), ...(outcome === "alert" ? { text } : {}), ...(outcome === "alert" && d.changed === true ? { changed: true as const } : {}) };
  });
}

/** Learned-rule candidates: a key whose last LEARN_RUN decisions in the window agree, with no owner or learned rule on it. */
async function candidates(q: Query, keys: string[], now: number, opts: { proposed?: boolean } = {}): Promise<{ key: string; action: string }[]> {
  const out: { key: string; action: string }[] = [];
  for (const key of new Set(keys)) {
    if (!LEARN_KEY.test(key)) continue;
    const ruled = await q("select 1 from rules where key = $1", [key]);
    if (ruled.rowCount) continue;
    const p = (await q("select state, after from proposals where key = $1", [key])).rows[0];
    // A key already proposed waits a day for its intake_rule_learn (then counts as dropped); an active one has its rule.
    const abandoned = p?.state === "proposed" && now - ms(p.after) > PROPOSAL_MS;
    if (p && p.state !== "dropped" && !abandoned && !(opts.proposed && p.state === "proposed")) continue;
    const since = Math.max(now - LEARN_WINDOW_MS, p && (p.state === "dropped" || abandoned) ? ms(p.after) : 0);
    const { rows } = await q("select outcome from decisions where key = $1 and at > $2 order by at desc, seq desc limit $3", [key, new Date(since), LEARN_RUN]);
    if (rows.length < LEARN_RUN || new Set(rows.map((r) => r.outcome)).size !== 1) continue;
    const o = String(rows[0]?.outcome);
    const action = o === "nothing" ? "drop" : o === "owner" ? "route:owner" : o.startsWith("agent:") ? `route:${o.slice(6)}` : undefined;
    if (action) out.push({ key, action });
  }
  return out;
}

async function decide(a: Record<string, unknown>, ctx: HostApi) {
  const ds = decisionsOf(a);
  return ctx.db.tx(async ({ query: q }) => {
    const c = await base(ctx, q);
    const out: { decided: number; already: string[]; unknown: string[]; close: string[]; propose: { key: string; action: string }[]; quiet?: string[]; refused?: { item: string; why: string }[] } = { decided: 0, already: [], unknown: [], close: [], propose: [] };
    const keys: string[] = [];
    const now = Date.now();
    for (const d of ds) {
      const row = (await q(`select conv, ev, state, owner, (${HELD}) as held from items where id = $1 for update`, [d.item, claimOf(ctx)])).rows[0];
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
      await q("update items set state = 'decided', outcome = $2, decided_at = now() where id = $1", [d.item, outcome]);
      // A pin names the owner who reacted: it teaches no rule and no sender key.
      const senderKeys = isPin(ev) ? [] : keysOf(ev, c);
      // A drop learned from the sender never takes an item addressed to the owner (rules.ts), so a `nothing` on one is no evidence for it.
      const taught = outcome === "nothing" && addressed(ev) ? "nothing:addressed" : outcome;
      // An ask the owner answered first says nothing about the sender: it is not evidence for a learned rule.
      for (const k of stale ? [] : senderKeys.filter((x) => LEARN_KEY.test(x.key))) {
        await q("insert into decisions (item, key, outcome) values ($1, $2, $3) on conflict do nothing", [d.item, k.key, taught]);
        keys.push(k.key);
      }
      // A task filed for an ask answered meanwhile is closed by the agent, unless it already tracks the conversation.
      if (stale && d.task && !(await q("select 1 from markers where task = $1", [d.task])).rowCount) out.close.push(d.task);
      // A task handed to a teammate is theirs: its conversation is not noted on.
      if (!stale && d.task && kept !== "agent") {
        const k = senderKeys[0];
        const hint = (await q("select hint from items where id = $1", [d.item])).rows[0]?.hint;
        const convs = isMap(hint) && Array.isArray(hint.convs) ? hint.convs.map(String) : [cv];
        for (const one of convs) {
          await q(
            `insert into markers (conv, task, key, author, account, name) values ($1, $2, $3, $4, $5, $6)
             on conflict (conv) do update set open = case when markers.task = excluded.task then markers.open else true end, account = coalesce(markers.account, excluded.account),
               task = excluded.task,
               key = case when markers.task = excluded.task then coalesce(markers.key, excluded.key) else excluded.key end,
               author = case when markers.task = excluded.task then coalesce(markers.author, excluded.author) else excluded.author end,
               name = case when markers.task = excluded.task then coalesce(markers.name, excluded.name) else excluded.name end,
               at = case when markers.task = excluded.task then markers.at else now() end`,
            [one, d.task, k?.key ?? null, isPin(ev) ? null : (ev.author ?? null), ev.connection === "google_workspace" ? ev.resource : null, k?.name ?? null],
          );
        }
      }
      out.decided++;
    }
    out.propose = await candidates(q, keys, now);
    for (const p of out.propose) await q("insert into proposals (key, state) values ($1, 'proposed') on conflict (key) do update set state = 'proposed', after = now()", [p.key]);
    return out;
  });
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
  return ctx.db.tx(async ({ query: q }) => {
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
    for (const ev of evs) {
      const c = await contextFor(q, b, ev);
      // A conversation with an open task, or an item settled already, is in hand.
      if (done.has(objectOf(ev)) || c.marker(conv(ev, c))?.open) continue;
      const out = settle(ev, c);
      await settleItem(q, { ev, s: out, c, effects: false, owner: false });
      if (out.action === "judge" || out.action === "route") queued++;
    }
    const more = Math.max(0, found - (list.length - history.length) - newest.length);
    await q("update day0 set done = now() where connection = $1", [connection]);
    // Keyed per connection so a retried day 0 tells the owner once; the digest is informational, never an alert.
    if (more) await ctx.notify(`Intake's first look at ${connection} found ${found} open conversations from the last 7 days; it took the newest ${newest.length} (${queued} to judge) and left the other ${more} in the source.`, { key: `day0:${connection}`, kind: "info" });
    return { queued, set_aside: newest.length - queued, more };
  });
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
    return { connection: e.connection, author: e.author, author_name: e.author_name, resource_name: data.resource_name, url: e.url, at: new Date(ms(r.at)).toISOString() };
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

async function learn(a: Record<string, unknown>, ctx: HostApi) {
  const key = typeof a.key === "string" && LEARN_KEY.test(a.key) ? a.key : fail("key is <connection>|resource|<channel>: Intake learns channels, never a person");
  const action = typeof a.action === "string" && ACTION.test(a.action) ? a.action : fail("action is drop, route:owner or route:<agent>");
  return ctx.db.tx(async ({ query: q }) => {
    const proposed = (await candidates(q, [key], Date.now(), { proposed: true })).find((p) => p.key === key);
    // The decisions must still agree, and still on this action: a rule is learned from them, never asserted.
    // A route to a teammate is checked against the directory now; it is checked again each time it matches.
    const target = action.startsWith("route:") && action !== "route:owner" ? action.slice(6) : undefined;
    const reason = !proposed || proposed.action !== action ? "the recent decisions no longer agree on this action, or a rule covers these items already" : target ? (await refuser(ctx.host, [key.split("|")[0] ?? ""]))(target, key.split("|")[0] ?? "") : undefined;
    if (reason) {
      await q("insert into proposals (key, state) values ($1, 'dropped') on conflict (key) do update set state = 'dropped', after = now()", [key]);
      if (target) await q("insert into rejections (source, key, target, reason) values ($1, $2, $3, $4) on conflict (source) do update set reason = excluded.reason, at = now()", [`learned:${key}`, key, target, reason]);
      return { ok: false, text: `Nothing was learned: ${reason}.` };
    }
    await q("insert into rules (origin, match, action, key, name, source) values ('learned', $1, $2, $3, $4, $5) on conflict (source) do update set match = excluded.match, action = excluded.action", [JSON.stringify(matchOf(key)), action, key, typeof a.name === "string" ? a.name.slice(0, 200) : null, `learned:${key}`]);
    await q("insert into proposals (key, state) values ($1, 'active') on conflict (key) do update set state = 'active'", [key]);
    return { ok: true, text: `Learned rule active: ${action} for ${key}. The owner can undo it on Intake's page.` };
  });
}

/** The owner's "Never show me this": the latest word on a key wins, so a learned or earlier owner rule on it goes. */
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
    const r = (await storedRules(q)).find((x) => x.id === id) ?? fail("only your own and learned rules can be undone");
    await q("delete from rules where id = $1", [id]);
    // An undone learned rule is proposed again only after the next run of decisions.
    if (r.origin === "learned" && r.key) await q("update proposals set state = 'dropped', after = now() where key = $1", [r.key]);
    return { removed: id };
  });
}

export const intakeTools = {
  intake_items: (input: unknown, ctx: HostApi) => items(args(input), ctx),
  intake_rules: (_input: unknown, ctx: HostApi) => rules(ctx),
  intake_decide: (input: unknown, ctx: HostApi) => decide(args(input), ctx),
  intake_day0: (input: unknown, ctx: HostApi) => day0(args(input), ctx),
  intake_decisions_recent: (input: unknown, ctx: HostApi) => decisionsRecent(args(input), ctx),
  intake_rule_learn: (input: unknown, ctx: HostApi) => learn(args(input), ctx),
  intake_rule_add: (input: unknown, ctx: HostApi) => ruleAdd(args(input), ctx),
  intake_rule_undo: (input: unknown, ctx: HostApi) => ruleUndo(args(input), ctx),
};
