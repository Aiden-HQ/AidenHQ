import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AgentId, RequestPolicy } from "../../src/kinds/index.ts";
import {
  BOUND_ATTEMPTS,
  BOUND_CALLS,
  CONVERSATION_TURNS_DAY,
  OUTSIDE_SHARE,
  SENDER_ASKS,
  SPEND_DEFAULTS,
  USAGE_DAYS,
  outsideBudget,
  reserveCall,
  pruneUsage,
  admitLimits,
  boundStart,
  reserveKeyed,
  type Limits,
} from "../../src/policy/index.ts";
import { catalogOf } from "../../src/settings/index.ts";
import { servicesWorld, type ServicesWorld } from "../services-world.ts";

// The automatic outsider limits: each is counted durably and refuses before any model call.

let s: ServicesWorld;
let agent: AgentId;
beforeAll(async () => {
  s = await servicesWorld();
  agent = await s.helper();
}, 60_000);
afterAll(async () => {
  await s?.close();
}, 30_000);

const LIMITS: Limits = { dayUsd: 100, monthUsd: 1000 };
let n = 0;
const fresh = () => `u${n++}`;
const policyOf = (o: Partial<Parameters<ServicesWorld["policy"]>[1]> = {}) => {
  const id = fresh();
  return s.policy(agent, { conversation: `c|${id}`, principal: s.principal(id), budget: { sender: `slack:T1:${id}`, conversation: `c|${id}` }, ...o });
};
const admit = (sender: string, conversation: string | null, key?: string) => s.tx((w) => admitLimits(w.tx, w.ws, { sender, conversation, ...(key ? { key } : {}) }));
const spend = (p: RequestPolicy, usd: number, o: { status?: string; at?: string } = {}) =>
  s.q(
    `insert into core.spend (workspace_id, effect_key, step, try, status, reserved_usd, cost_usd, policy_id, at) values ($1, $2, 'x', 1, $3, $4, $4, $5, coalesce($6::timestamptz, now()))`,
    [s.ws, `k${n++}`, o.status ?? "settled", usd, p.id, o.at ?? null],
  );
const budget = (p: RequestPolicy, usd: number, month = usd) => s.tx((w) => outsideBudget(w.tx, w.ws, p, { day: usd, month }));

test("the defaults match the spec and the settings catalog's spend limits", () => {
  expect([SENDER_ASKS.hour, SENDER_ASKS.day, CONVERSATION_TURNS_DAY, OUTSIDE_SHARE, BOUND_ATTEMPTS.install, BOUND_ATTEMPTS.principal, BOUND_CALLS]).toEqual([10, 30, 20, 0.2, 3, 1, 25]);
  expect(catalogOf([]).catalog.decl("spend_day_usd")?.decl.default).toBe(SPEND_DEFAULTS.dayUsd);
  expect(catalogOf([]).catalog.decl("spend_month_usd")?.decl.default).toBe(SPEND_DEFAULTS.monthUsd);
});

test("a sender's 11th ask in an hour is refused, and the refused ask is not counted", async () => {
  const who = `slack:T1:${fresh()}`;
  for (let i = 0; i < SENDER_ASKS.hour; i++) expect(await admit(who, `c|${fresh()}`)).toEqual({ ok: true });
  expect((await admit(who, `c|${fresh()}`)).ok).toBe(false);
  expect(Number((await s.q("select count(*) as n from core.request_usage where sender = $1", [who]))[0].n)).toBe(SENDER_ASKS.hour);
});

test("a sender's 31st ask in a day is refused though the hourly window is clear", async () => {
  const who = `slack:T1:${fresh()}`;
  await s.q(
    "insert into core.request_usage (workspace_id, sender, kind, at) select $1, $2, 'turn', now() - interval '2 hours' - (g || ' minutes')::interval from generate_series(1, $3) g",
    [s.ws, who, SENDER_ASKS.day],
  );
  expect((await admit(who, null)).ok).toBe(false);
  await s.q("delete from core.request_usage where sender = $1 and at < now() - interval '2 hours 10 minutes'", [who]);
  expect(await admit(who, null)).toEqual({ ok: true });
});

test("a conversation takes 20 outsider turns in 24 hours from any senders, and nothing else refills it", async () => {
  const conv = `c|${fresh()}`;
  for (let i = 0; i < CONVERSATION_TURNS_DAY; i++) expect(await admit(`slack:T1:${fresh()}`, conv)).toEqual({ ok: true });
  expect((await admit(`slack:T1:${fresh()}`, conv)).ok).toBe(false);
  // The owner's own messages are no usage rows: they cannot refill it. The oldest turn leaving the window does.
  await s.q("update core.request_usage set at = now() - interval '25 hours' where id = (select id from core.request_usage where conversation = $1 order by at limit 1)", [conv]);
  expect(await admit(`slack:T1:${fresh()}`, conv)).toEqual({ ok: true });
});

test("an admission replayed with its ask key counts once", async () => {
  const who = `slack:T1:${fresh()}`;
  await admit(who, null, "ask-1");
  await admit(who, null, "ask-1");
  expect(Number((await s.q("select count(*) as n from core.request_usage where sender = $1", [who]))[0].n)).toBe(1);
});

test("concurrent admissions of one sender never pass its hourly limit", async () => {
  const who = `slack:T1:${fresh()}`;
  const results = await Promise.all(Array.from({ length: 25 }, () => admit(who, null)));
  expect(results.filter((r) => r.ok).length).toBe(SENDER_ASKS.hour);
});

test("a tool call counts once despite rechecks and replays, per attempt", async () => {
  const p = await policyOf();
  const q = (effect: string, attempt: string | null) => s.tx((w) => reserveCall(w.tx, w.ws, p, { effect, attempt }));
  expect(await q("e1", "a1")).toBe(1);
  expect(await q("e1", "a1")).toBe(1);
  expect(await q("e2", "a1")).toBe(2);
  expect(await q("e1", "a2")).toBe(1);
  expect(await q("e2", "a1")).toBe(2);
  expect(Number((await s.q("select count(*) as n from core.request_usage where policy_id = $1 and kind = 'call'", [p.id]))[0].n)).toBe(3);
});

test("an owner timezone's case does not matter to the share's day", async () => {
  await s.q("insert into core.settings (workspace_id, key, value) values ($1, 'timezone', '\"asia/dubai\"') on conflict (workspace_id, key) do update set value = excluded.value", [s.ws]);
  const p = await policyOf();
  expect((await budget(p, 0.01)).ok).toBe(true);
  await s.q("delete from core.settings where workspace_id = $1 and key = 'timezone'", [s.ws]);
});

test("the 26th effect of an attempt is counted past the cap, so the request step refuses it", async () => {
  const p = await policyOf();
  let last = 0;
  for (let i = 0; i < BOUND_CALLS + 1; i++) last = await s.tx((w) => reserveCall(w.tx, w.ws, p, { effect: `e${i}`, attempt: "a" }));
  expect(last).toBe(BOUND_CALLS + 1);
});

test("a reservation passes the outsider share until it would exceed it, and settled spend counts", async () => {
  const p = await policyOf();
  const day = LIMITS.dayUsd; // the install's default day limit is 50: the share is 10
  const share = SPEND_DEFAULTS.dayUsd * OUTSIDE_SHARE;
  expect(day).toBeGreaterThan(0);
  expect((await budget(p, share - 1)).ok).toBe(true);
  await spend(p, share - 1);
  expect((await budget(p, 1)).ok).toBe(true);
  expect((await budget(p, 1.5)).ok).toBe(false);
});

test("spend from other policies and earlier days counts as the share says", async () => {
  const a = await policyOf();
  const b = await policyOf();
  const base = (await s.q("select coalesce(sum(cost_usd), 0)::float8 as n from core.spend where policy_id is not null and at >= date_trunc('day', now())"))[0].n as number;
  const room = SPEND_DEFAULTS.dayUsd * OUTSIDE_SHARE - base;
  await spend(a, Math.max(0, room - 0.5));
  expect((await budget(b, 1)).ok).toBe(false);
  expect((await budget(b, 0.25)).ok).toBe(true);
});

test("the owner's own work runs at the share: unattributed spend is never refused", async () => {
  const keyed = await s.tx((w) => reserveKeyed(w.tx, w.ws, { key: `owner-${fresh()}`, component: "t", estimateUsd: 0.01 }, LIMITS));
  expect("id" in keyed).toBe(true);
});

test("a routing step's keyed reservation counts toward the share and is refused past it", async () => {
  const p = await policyOf();
  const share = SPEND_DEFAULTS.dayUsd * OUTSIDE_SHARE;
  const base = (await s.q("select coalesce(sum(cost_usd), 0)::float8 as n from core.spend where policy_id is not null and at >= date_trunc('day', now())"))[0].n as number;
  await spend(p, Math.max(0, share - base - 0.05));
  const ok = await s.tx((w) => reserveKeyed(w.tx, w.ws, { key: `route-${fresh()}`, component: "route", estimateUsd: 0.01, policy: p.id }, LIMITS));
  expect("id" in ok).toBe(true);
  const no = await s.tx((w) => reserveKeyed(w.tx, w.ws, { key: `route-${fresh()}`, component: "route", estimateUsd: 5, policy: p.id }, LIMITS));
  expect("kind" in no).toBe(true);
});

test("two conversations reserving at once never pass the share", async () => {
  const a = await policyOf();
  const b = await policyOf();
  const share = SPEND_DEFAULTS.dayUsd * OUTSIDE_SHARE;
  await s.q("delete from core.spend where policy_id is not null");
  const usd = share * 0.6; // each fits alone, both do not
  const go = (p: RequestPolicy) => s.tx((w) => reserveKeyed(w.tx, w.ws, { key: `race-${fresh()}`, component: "t", estimateUsd: usd, policy: p.id }, LIMITS));
  const out = await Promise.all([go(a), go(b)]);
  expect(out.filter((r) => "id" in r).length).toBe(1);
});

test("a charge that adds nothing to a window is not refused by it", async () => {
  const p = await policyOf();
  await s.q("delete from core.spend where policy_id is not null");
  await spend(p, SPEND_DEFAULTS.dayUsd * OUTSIDE_SHARE);
  expect((await budget(p, 1)).ok).toBe(false);
  expect((await budget(p, 0, 0)).ok).toBe(true);
});

test("triage of an outsider's item is attributed and counted but never refused by the share", async () => {
  const p = await policyOf({ kind: "background", provenance: "note", offer: null, uses: [] });
  await spend(p, 1000);
  expect(await budget(p, 5)).toEqual({ ok: true });
  const task = await policyOf({ kind: "background", provenance: "filing", offer: null, uses: [] });
  expect((await budget(task, 5)).ok).toBe(false);
});

test("bound attempts start at most 3 install-wide and 1 per principal, counting themselves", async () => {
  const running = async (p: RequestPolicy) => {
    const t = await s.boundTask(agent, p);
    const item = `work:${t}:9`;
    await s.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [s.ws, item, agent, t]);
    const id = crypto.randomUUID();
    await s.q("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state, fence, policy_id) values ($1, $2, $3, $4, $2, $5, 'external', 'running', 1, $6)", [s.ws, id, agent, t, item, p.id]);
    return id;
  };
  const start = (p: RequestPolicy) => s.tx((w) => boundStart(w.tx, w.ws, p));
  const a = await policyOf();
  const b = await policyOf();
  const c = await policyOf();
  const d = await policyOf();
  await running(a);
  expect(await start(a)).toEqual({ ok: true });
  await running(a);
  expect((await start(a)).ok).toBe(false); // the same person's second
  await running(b);
  await running(c);
  expect((await start(c)).ok).toBe(false); // a fourth install-wide
  await running(d);
  expect((await start(d)).ok).toBe(false);
  const bg = await policyOf({ kind: "background", provenance: "filing", offer: null, uses: [] });
  expect(await start(bg)).toEqual({ ok: true });
});

test("a live attempt's effect rows survive retention; a finished one's go", async () => {
  const p = await policyOf();
  await s.tx((w) => reserveCall(w.tx, w.ws, p, { effect: "e", attempt: "a" }));
  await s.q("update core.request_usage set at = now() - interval '3 days' where policy_id = $1", [p.id]);
  const t = await s.boundTask(agent, p);
  const item = `work:${t}:7`;
  await s.q("insert into core.work_items (workspace_id, id, agent_id, task_id, from_rev, to_rev, origin_key) values ($1, $2, $3, $4, 0, 1, $2)", [s.ws, item, agent, t]);
  const id = crypto.randomUUID();
  await s.q("insert into core.attempts (workspace_id, id, agent_id, task_id, spawn_key, work_item, authority, state, fence, policy_id) values ($1, $2, $3, $4, $2, $5, 'external', 'running', 1, $6)", [s.ws, id, agent, t, item, p.id]);
  const left = async () => Number((await s.q("select count(*) as n from core.request_usage where policy_id = $1", [p.id]))[0].n);
  await pruneUsage({ query: (sql, q) => s.q(sql, q) }, s.ws, new Date());
  expect(await left()).toBe(1);
  await s.q("update core.attempts set state = 'done' where id = $1", [id]);
  await pruneUsage({ query: (sql, q) => s.q(sql, q) }, s.ws, new Date());
  expect(await left()).toBe(0);
});

test("usage rows are kept past the longest window and pruned after", async () => {
  const who = `slack:T1:${fresh()}`;
  await s.q("insert into core.request_usage (workspace_id, sender, kind, at) values ($1, $2, 'turn', now() - interval '1 day 23 hours'), ($1, $2, 'turn', now() - $3::interval)", [s.ws, who, `${USAGE_DAYS} days 1 hour`]);
  await pruneUsage({ query: (sql, p) => s.q(sql, p) }, s.ws, new Date());
  expect(Number((await s.q("select count(*) as n from core.request_usage where sender = $1", [who]))[0].n)).toBe(1);
});
