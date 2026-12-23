import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import pg from "pg";
import { cutoverPart, ADAPTER_ACCOUNT, pgDumpSchema, eventsTail, readerPositions, routingTail, sourceScopes, translateOffset, type StepCtx } from "../../src/cutover/index.ts";
import type { AgentId, TaskId } from "../../src/kinds/index.ts";
import { createSettings, NO_MODULES } from "../../src/settings/index.ts";
import { syncModuleSubscriptions, syncRoutineSubscription, type Delivered } from "../../src/work/index.ts";
import type { Executor } from "../../src/writes/index.ts";
import { world, type World } from "../fixture.ts";
import { fakeVendor } from "../fixtures/fake-source.ts";
import { memVault, testDecl } from "../sources-fixture.ts";
import { buildLegacyMini, type LegacyMini } from "../fixtures/legacy-mini/index.ts";
import { until } from "../until.ts";

setDefaultTimeout(30_000);
const EVENTS = "data/kernel/events.db";
const KERNEL = "data/kernel/kernel.db";
const CONN = "attesting";
const ACCT = "acct";

type Setup = { w: World; mini: LegacyMini; ctx: StepCtx; ada: AgentId; seen: Delivered[]; reacts: unknown[]; reopen(): Promise<void> };
let open: Setup | undefined;
afterEach(async () => {
  open?.mini.close();
  await open?.w.close();
  open = undefined;
});

// A running core with the summoning source loaded and one module subscriber on its connection, over synthetic legacy stores.
async function setup(): Promise<Setup> {
  const reacts: unknown[] = [];
  const executor: Executor = { execute: async (c) => (reacts.push(c.args), { outcome: "delivered", result: { ok: true } }) };
  const base = fakeVendor({ cursor: "time", overlapMs: 0, pageSize: 10, now: () => new Date() });
  const seen: Delivered[] = [];
  // Held like the cutover's kernel: nothing delivers, claims or settles until `reopen`.
  let opened = false;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const w = await world({
    parts: { cutover: cutoverPart },
    reopen: { whenOpen: () => gate, isOpen: () => opened },
    executor,
    sources: { loaded: [{ module: "watcher", connection: CONN, decl: testDecl(), reads: ["history"], summon: { react: "react" } }], calls: { ...base.calls, summonCheck: async () => "ok" }, vault: memVault() },
    consumer: { subscribers: { handle: async (_m, _h, events) => (seen.push(...events), []) }, callsOf: () => ({ tools: {} }) },
  });
  await w.tx((x) => syncModuleSubscriptions(x.tx, x.ws, "watcher", [{ handler: "on_chat", filter: { connection: CONN, resource: "*" } }]));
  const ada = (await w.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'ada', 'Ada', 'test') returning id", [w.ws]))[0].id as AgentId;
  const mini = buildLegacyMini({ stores: [EVENTS, KERNEL] });
  const ctx: StepCtx = {
    store: w.core.store,
    owner: w.db.owner,
    ws: w.ws,
    src: { root: mini.root, pcSchema: "cutover_pc", warehouseUrl: w.db.url },
    stage: "tail",
    now: () => new Date(),
    dumpSchema: pgDumpSchema,
    settings: createSettings(w.core.store, NO_MODULES),
    work: { engine: w.core.engine, now: () => new Date(), attests: (c) => c === CONN },
    connections: { [CONN]: { source: "test", account: ACCT } },
  };
  const reopen = async () => {
    opened = true;
    release();
    await until("the core opens", async () => (await w.core.pass(), true));
  };
  open = { w, mini, ctx, ada, seen, reacts, reopen };
  return open;
}

type Ev = { seq: number; id: string; held?: boolean; release?: string; text?: string; author?: string; owner?: boolean; resource?: string; thread?: string; data?: Record<string, unknown> };
const evt = (s: Setup, e: Ev) =>
  s.mini.insert(EVENTS, "events", {
    seq: e.seq, connection: CONN, resource: e.resource ?? "D1", id: e.id, object: e.id, kind: "message", author: e.author ?? "U9", bot: 0, held: e.held ? 1 : 0, release: e.release ?? "",
    body: JSON.stringify({ resource: e.resource ?? "D1", id: e.id, kind: "message", text: e.text ?? "hi", author: e.author ?? "U9", ...(e.owner ? { from_owner: true } : {}), ...(e.thread ? { thread: e.thread } : {}), ...(e.data ? { data: e.data } : {}) }),
    at: Date.now() - 60_000,
  });
const reader = (s: Setup, acked: number) => s.mini.insert(EVENTS, "readers", { reader: `module:watcher:${CONN}`, sel: "{}", acked, at: Date.now() });
const summons = (s: Setup, r: { id: number; message: string; state: string; agent?: string; task?: string; events: object[]; thread?: string; reacted?: number; resource?: string }) =>
  s.mini.insert(KERNEL, "summons", {
    id: r.id, connection: CONN, resource: r.resource ?? "D1", thread: r.thread ?? null, conv: `legacy-${r.id}`, message: r.message, agent: r.agent ?? "ada", text: "t", state: r.state, task: r.task ?? null,
    reacted: r.reacted ?? 1, posted: 1, events: JSON.stringify(r.events), at: Date.now() - 60_000, due: Date.now() - 50_000, entry: null, reply_as: "owner", owner: 1, author: "UOWNER", closed_at: null,
  });
const tail = async (s: Setup) => {
  await eventsTail(s.ctx);
  await routingTail(s.ctx);
  await readerPositions(s.ctx);
};
const routes = (s: Setup) => s.w.q("select l.source, l.source_id, r.route from core.event_routes r join events.log l on l.position = r.position order by r.position");
const head = async (s: Setup) => BigInt((await s.w.q("select position from events.heads"))[0].position);

describe("translateOffset", () => {
  const map = [880, 881, 885, 890].map((legacy, i) => ({ legacy, position: BigInt(i + 1) }));
  test("a reader resumes at the newest position at or below acked; below retention with a gap; above the head clamped", () => {
    expect(translateOffset(map, 885, 880, 0n)).toEqual({ position: 3n, gap: false, clamped: false });
    expect(translateOffset(map, 887, 880, 0n).position).toBe(3n);
    expect(translateOffset(map, 100, 880, 0n)).toEqual({ position: 0n, gap: true, clamped: false });
    expect(translateOffset(map, 879, 880, 0n).gap).toBe(false);
    expect(translateOffset(map, 999, 880, 0n)).toEqual({ position: 4n, gap: false, clamped: true });
  });
});

describe("cutover offsets", () => {
  test("translated offsets never pass the head and new events still arrive", async () => {
    const s = await setup();
    for (let i = 0; i < 6; i++) evt(s, { seq: 880 + i, id: `m${i}` });
    reader(s, 882);
    await tail(s);
    const [sub] = await s.w.q("select position from core.subscriptions where owner_kind = 'module'");
    expect(BigInt(sub.position)).toBe(3n);
    expect(await head(s)).toBe(6n);
    expect((await s.w.q("select position from core.subscriptions where owner_kind = 'router'"))[0].position).toBe("6");
    await s.w.tx((x) => import("../../src/events/index.ts").then(({ append }) => append(x.tx, x.ws, { source: CONN, sourceId: "new", kind: "message", actor: { kind: "connector", connection: CONN, externalId: "U9", attestedOwner: false }, body: { id: "new", kind: "message", resource: "D1", connection: CONN, account: ACCT, text: "later" } })));
    await s.reopen();
    await until("the new event reaches the subscriber", async () => s.seen.some((d) => (d.body as { id?: string }).id === "new") || (await s.w.core.pass(), false));
  });

  test("unacked range redelivers once", async () => {
    const s = await setup();
    for (let i = 0; i < 10; i++) evt(s, { seq: 901 + i, id: `m${i}` });
    reader(s, 905);
    await tail(s);
    await s.reopen();
    await until("the unacked events arrive", async () => (await s.w.core.pass(), s.seen.length >= 5));
    await s.w.core.pass();
    expect(s.seen.map((d) => (d.body as { id: string }).id)).toEqual(["m5", "m6", "m7", "m8", "m9"]);
  });

  test("reader below retention gets a visible gap", async () => {
    const s = await setup();
    for (let i = 0; i < 3; i++) evt(s, { seq: 880 + i, id: `m${i}` });
    s.mini.insert(EVENTS, "meta", { k: "pruned_through", v: 879 });
    reader(s, 100);
    await tail(s);
    const [d] = await s.w.q("select outcome, why from core.dispositions where subject_kind = 'subscription'");
    expect(d.outcome).toBe("window_expired");
    expect((await s.w.q("select ref from cutover.report where kind = 'reader'")).length).toBe(1);
  });

  test("a routine reader finds its module-qualified subscription", async () => {
    const s = await setup();
    for (let i = 0; i < 3; i++) evt(s, { seq: 1 + i, id: `m${i}` });
    const [sched] = await s.w.q("insert into core.schedules (workspace_id, agent_id, task_template, next_at, module, key) values ($1, $2, $3, $4, 'inbox-zero', 'inbox-zero.triage_mail') returning id", [s.w.ws, s.ada, JSON.stringify({ title: "t", body: "b" }), new Date(8.64e15)]);
    await s.w.tx((x) => syncRoutineSubscription(x.tx, x.ws, { routine: "inbox-zero.triage_mail", agent: s.ada, filter: { connection: CONN, resource: "*" }, schedule: sched.id }));
    s.mini.insert(EVENTS, "readers", { reader: "routine:triage_mail", sel: "{}", acked: 2, at: Date.now() });
    await tail(s);
    expect((await s.w.q("select position from core.subscriptions where routine = 'inbox-zero.triage_mail'"))[0].position).toBe("2");
  });

  test("a reader no subscription reads (a retired consumer, a module off) is listed and not carried; the import goes on", async () => {
    const s = await setup();
    evt(s, { seq: 1, id: "m" });
    s.mini.insert(EVENTS, "readers", { reader: "routine:nobody.here", sel: "{}", acked: 1, at: Date.now() });
    s.mini.insert(EVENTS, "readers", { reader: "module:retired:github", sel: "{}", acked: 1, at: Date.now() });
    await eventsTail(s.ctx);
    const counts = await readerPositions(s.ctx);
    expect(counts.dropped).toEqual({ no_consumer: 2 });
    expect((await s.w.q("select ref from cutover.report where kind = 'reader' order by ref")).map((r) => r.ref)).toEqual(["module:retired:github", "routine:nobody.here"]);
  });

  test("events keep identity, time and account, and a rerun adds nothing", async () => {
    const s = await setup();
    evt(s, { seq: 1, id: "m1", owner: true, author: "UOWNER" });
    evt(s, { seq: 2, id: "bf", data: { backfill: true } });
    evt(s, { seq: 3, id: "m3" });
    const first = await eventsTail(s.ctx);
    expect(first).toEqual({ legacy: 3, imported: 2, dropped: { backfill: 1 } });
    const rows = await s.w.q("select source, source_id, actor, body, at from events.log order by position");
    expect(rows.map((r) => [r.source, r.source_id])).toEqual([[CONN, `${ACCT}/m1/`], [CONN, `${ACCT}/m3/`]]);
    expect(rows[0].actor).toEqual({ kind: "connector", connection: CONN, externalId: "UOWNER", attestedOwner: true });
    expect(rows[0].body.account).toBe(ACCT);
    expect(Date.now() - rows[0].at.getTime()).toBeGreaterThan(30_000);
    await eventsTail(s.ctx);
    expect(await head(s)).toBe(2n);
    expect((await s.w.q("select count(*)::int n from cutover.seqmap"))[0].n).toBe(3);
  });

  test("a connection with no account keeps its events behind by name, and the others' come", async () => {
    const s = await setup();
    evt(s, { seq: 1, id: "m" });
    delete s.ctx.connections?.[CONN];
    expect(await eventsTail(s.ctx)).toEqual({ legacy: 1, imported: 0, dropped: { "not carried": 1 } });
    expect((await s.w.q("select ref from cutover.report where kind = 'left_behind'")).map((r) => r.ref)).toEqual([`tail.events: ${CONN}`]);
  });

  test("imported events are not routed again", async () => {
    const s = await setup();
    evt(s, { seq: 1, id: "m1" });
    evt(s, { seq: 2, id: "m2", owner: true, text: "cc Ada please" });
    await tail(s);
    await s.reopen();
    expect((await s.w.q("select count(*)::int n from core.summon_claims"))[0].n).toBe(0);
    expect((await routes(s)).map((r) => r.route)).toEqual(["deliver", "deliver"]);
  });

  test("a released message reaches readers once across reopen", async () => {
    const s = await setup();
    const original = { id: "c42", connection: CONN, resource: "D1", kind: "message" };
    evt(s, { seq: 1, id: "c42", held: true });
    evt(s, { seq: 2, id: "c42", release: "reoffer" });
    summons(s, { id: 7, message: "c42", state: "refused", events: [original] });
    reader(s, 1);
    await tail(s);
    expect((await routes(s)).map((r) => [r.source, r.route])).toEqual([[CONN, "held"], [`release:${CONN}`, "released"]]);
    const [link] = await s.w.q("select c.state, r.original_position, r.copy_position from core.summon_releases r join core.summon_claims c on c.id = r.claim_id");
    expect([link.state, link.original_position, link.copy_position]).toEqual(["released", "1", "2"]);
    await s.reopen();
    // A module subscriber gets the hand-back once, flagged, as its original sender's (a summons released without a task
    // hands the line back).
    await until("the hand-back reaches the subscriber", async () => (await s.w.core.pass(), s.seen.some((d) => d.released === true)));
    expect(s.seen.filter((d) => d.released).map((d) => [(d.body as { id: string }).id, d.connection, d.actor.kind])).toEqual([["c42", CONN, "connector"]]);
  });

  test("an already-filed conversation stays filed", async () => {
    const s = await setup();
    const task = await s.w.task(s.ada, { title: "held" });
    await s.w.q("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'task', 'pc-task', $2)", [s.w.ws, task]);
    evt(s, { seq: 1, id: "m1", held: true, owner: true });
    summons(s, { id: 3, message: "m1", state: "filed", task: "pc-task", events: [{ id: "m1", connection: CONN, resource: "D1", kind: "message" }] });
    await tail(s);
    await s.reopen();
    const [claim] = await s.w.q("select state, task_id, conversation, message from core.summon_claims");
    expect([claim.state, claim.task_id, claim.conversation, claim.message]).toEqual(["filed", task, `${CONN}|${ACCT}|D1|`, "m1"]);
    await s.w.tx((x) => import("../../src/events/index.ts").then(({ append }) => append(x.tx, x.ws, { source: CONN, sourceId: `${ACCT}/m2/`, kind: "message", actor: { kind: "connector", connection: CONN, externalId: "UOWNER", attestedOwner: true }, body: { id: "m2", kind: "message", resource: "D1", connection: CONN, account: ACCT, text: "more", from_owner: true } })));
    await until("the line is held on the task", async () => (await s.w.core.pass(), (await s.w.q("select 1 from core.comments where task_id = $1", [task])).length === 1));
    expect((await s.w.q("select count(*)::int n from core.summon_claims"))[0].n).toBe(1);
    expect(s.reacts).toEqual([]);
  });

  test("a pending summons settles once after reopen", async () => {
    const s = await setup();
    evt(s, { seq: 1, id: "m1", held: true, owner: true, text: "cc Ada check the invoice", author: "UOWNER" });
    evt(s, { seq: 2, id: "m2", held: true, text: "it is from March", author: "U7" });
    summons(s, { id: 5, message: "m1", state: "claimed", reacted: 0, events: [{ id: "m1", connection: CONN, resource: "D1", kind: "message" }, { id: "m2", connection: CONN, resource: "D1", kind: "message" }] });
    await tail(s);
    await routingTail(s.ctx);
    const [claim] = await s.w.q("select state, events, opened_at from core.summon_claims");
        expect((await routes(s)).map((r) => r.route)).toEqual(["pending", "pending"]);
    expect(claim.state).toBe("pending");
    await s.reopen();
    await until("the claim is filed", async () => (await s.w.q("select 1 from core.summon_claims where state = 'filed'")).length === 1);
    const [filed] = await s.w.q("select task_id from core.summon_claims");
    expect((await s.w.q("select 1 from core.comments where task_id = $1", [filed.task_id])).length).toBe(2);
    expect(s.reacts).toHaveLength(1);
    expect((await s.w.q("select count(*)::int n from core.summon_claims"))[0].n).toBe(1);
    expect((await s.w.q("select disposition from cutover.obligations where key = 'import:summons:5'"))[0].disposition).toBe("imported");
    // Neither stage delivered a held line to a subscriber first.
    expect(s.seen.every((d) => d.route === "pending" || d.route === "held")).toBe(true);
  });

  test("pending summon lines finish once", async () => {
    const s = await setup();
    const task = await s.w.task(s.ada, { title: "held" });
    await s.w.q("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'task', 'pc-task', $2)", [s.w.ws, task]);
    evt(s, { seq: 1, id: "m1", held: true, owner: true });
    summons(s, { id: 3, message: "m1", state: "filed", task: "pc-task", events: [{ id: "m1", connection: CONN, resource: "D1", kind: "message" }] });
    const ev = JSON.stringify({ id: "m9", connection: CONN, resource: "D1", kind: "message", text: "late" });
    s.mini.insert(KERNEL, "summon_lines", { id: 1, connection: CONN, conv: "legacy-3", owner: 1, author: "UOWNER", text: "late line", event: ev, state: "pending", at: Date.now() });
    s.mini.insert(KERNEL, "summon_lines", { id: 2, connection: CONN, conv: "nowhere", owner: 0, author: "U9", text: "orphan", event: ev.replace("m9", "m10"), state: "pending", at: Date.now() });
    await tail(s);
    await routingTail(s.ctx);
    expect((await s.w.q("select body from core.comments where task_id = $1", [task])).map((c) => c.body)).toEqual(["late line"]);
    expect((await s.w.q("select route from core.event_routes r join events.log l on l.position = r.position where l.source like 'release:%'")).map((r) => r.route)).toEqual(["released"]);
    expect((await s.w.q("select count(*)::int n from cutover.obligations where key like 'import:summon-line:%'"))[0].n).toBe(2);
  });

  test("a re-summon over a filed summons leaves one open claim and keeps the task", async () => {
    const s = await setup();
    const task = await s.w.task(s.ada, { title: "held" });
    await s.w.q("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'task', 'pc-task', $2)", [s.w.ws, task]);
    evt(s, { seq: 1, id: "m1", held: true, owner: true });
    evt(s, { seq: 2, id: "m2", held: true, owner: true });
    summons(s, { id: 1, message: "m1", state: "filed", task: "pc-task", events: [{ id: "m1", connection: CONN, resource: "D1", kind: "message" }] });
    summons(s, { id: 2, message: "m2", state: "claimed", reacted: 0, events: [{ id: "m2", connection: CONN, resource: "D1", kind: "message" }] });
    await tail(s);
    expect((await s.w.q("select state from core.summon_claims order by opened_at")).map((c) => c.state).sort()).toEqual(["closed", "pending"]);
    expect((await s.w.q("select 1 from core.task_markers where marker like 'summon:%' and task_id = $1", [task])).length).toBe(1);
  });

  test("routing again leaves the newest claim open and recovers a line the log lacks", async () => {
    const s = await setup();
    evt(s, { seq: 1, id: "m1", held: true, owner: true });
    summons(s, { id: 1, message: "m1", state: "claimed", reacted: 0, events: [{ id: "m1", connection: CONN, resource: "D1", kind: "message" }] });
    summons(s, { id: 2, message: "m2", state: "claimed", reacted: 0, events: [{ id: "m2", connection: CONN, resource: "D1", kind: "message", text: "only in the summons", from_owner: true, author: "UOWNER" }] });
    await tail(s);
    await routingTail(s.ctx);
    const claims = await s.w.q("select state, events from core.summon_claims order by opened_at");
    expect(claims.map((c) => c.state).sort()).toEqual(["closed", "pending"]);
    // The newest summons stays open and holds both lines.
    expect(claims.find((c) => c.state === "pending")?.events).toHaveLength(2);
    expect((await s.w.q("select body->>'text' t from events.log where source_id = $1", [`${ACCT}/m2/`]))[0].t).toBe("only in the summons");
    expect(await head(s)).toBe(BigInt((await s.w.q("select position from core.subscriptions where owner_kind = 'router'"))[0].position));
  });

  test("a pending line joins the claim still filing, and a landed post is not repeated", async () => {
    const s = await setup();
    const task = await s.w.task(s.ada, { title: "held" });
    await s.w.q("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'task', 'pc-task', $2)", [s.w.ws, task]);
    await s.w.q("insert into core.comments (workspace_id, task_id, author, authority, body) values ($1, $2, '{\"kind\":\"system\"}', 'external', E'x\n<!-- summon-line:1 -->')", [s.w.ws, task]);
    evt(s, { seq: 1, id: "m1", held: true, owner: true });
    evt(s, { seq: 2, id: "m2", held: true, owner: true });
    evt(s, { seq: 3, id: "m3", held: true, owner: true });
    summons(s, { id: 1, message: "m1", state: "filed", task: "pc-task", events: [{ id: "m1", connection: CONN, resource: "D1", kind: "message" }] });
    summons(s, { id: 2, message: "m2", state: "claimed", reacted: 0, thread: "t2", events: [{ id: "m2", connection: CONN, resource: "D1", kind: "message", thread: "t2" }] });
    const line = (id: number, conv: string, ev: string) => s.mini.insert(KERNEL, "summon_lines", { id, connection: CONN, conv, owner: 1, author: "UOWNER", text: `line ${id}`, event: JSON.stringify({ id: ev, connection: CONN, resource: "D1", kind: "message" }), state: "pending", at: Date.now() });
    line(1, "legacy-1", "m1");
    line(2, "legacy-2", "m3");
    await tail(s);
    expect((await s.w.q("select body from core.comments where task_id = $1", [task])).length).toBe(1);
    const [pending] = await s.w.q("select events from core.summon_claims where state = 'pending'");
    expect(pending.events).toContain("3");
  });

  test("events outside the approved scope are not imported, and finished summons never recreate pruned lines", async () => {
    const s = await setup();
    s.mini.insert(KERNEL, "event_scopes", { connection: CONN, resources: JSON.stringify(["D1"]), at: Date.now() });
    evt(s, { seq: 1, id: "in", resource: "D1" });
    evt(s, { seq: 2, id: "out", resource: "C9" });
    summons(s, { id: 1, message: "old", state: "done", events: [{ id: "old", connection: CONN, resource: "D1", kind: "message" }] });
    const counts = await eventsTail(s.ctx);
    expect(counts.dropped).toEqual({ "outside approved scope": 1 });
    await routingTail(s.ctx);
    expect((await s.w.q("select source_id from events.log order by position")).map((r) => r.source_id)).toEqual([`${ACCT}/in/`]);
  });

  test("an opening ask that already landed is not posted again, and a finished task takes no follow-up", async () => {
    const s = await setup();
    const task = await s.w.task(s.ada, { title: "t" });
    const closed = await s.w.task(s.ada, { title: "done" });
    await s.w.q("update core.tasks set status = 'done' where id = $1", [closed]);
    await s.w.q("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'task', 'pc-open', $2), ($1, 'task', 'pc-done', $3)", [s.w.ws, task, closed]);
    evt(s, { seq: 1, id: "m1", held: true, owner: true });
    evt(s, { seq: 2, id: "m2", held: true, owner: true, resource: "D2" });
    summons(s, { id: 1, message: "m1", state: "claimed", task: "pc-open", reacted: 0, events: [{ id: "m1", connection: CONN, resource: "D1", kind: "message" }] });
    summons(s, { id: 2, message: "m2", state: "filed", task: "pc-done", resource: "D2", events: [{ id: "m2", connection: CONN, resource: "D2", kind: "message" }] });
    s.mini.exec(KERNEL, "update summons set posted = 1 where id = 1");
    s.mini.insert(KERNEL, "summon_lines", { id: 1, connection: CONN, conv: "legacy-2", owner: 0, author: "U9", text: "too late", event: JSON.stringify({ id: "m5", connection: CONN, resource: "D2", kind: "message" }), state: "pending", at: Date.now() });
    await tail(s);
    expect((await s.w.q("select events from core.summon_claims where state = 'pending'"))[0].events).toEqual([]);
    expect((await s.w.q("select 1 from core.pending where task_id = $1", [task])).length).toBe(1);
    expect((await s.w.q("select 1 from core.comments where task_id = $1", [closed])).length).toBe(0);
    expect((await s.w.q("select route from core.event_routes r join events.log l on l.position = r.position where l.source like 'release:%'")).map((r) => r.route)).toEqual(["released"]);
  });

  test("a hand-back no refused claim lists keeps its sender through its conversation's claim", async () => {
    const s = await setup();
    const task = await s.w.task(s.ada, { title: "t" });
    await s.w.q("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'task', 'pc-open', $2)", [s.w.ws, task]);
    evt(s, { seq: 1, id: "m1", held: true, owner: true });
    evt(s, { seq: 2, id: "m9", held: true, owner: true });
    evt(s, { seq: 3, id: "m9", release: "reoffer" });
    summons(s, { id: 1, message: "m1", state: "filed", task: "pc-open", events: [{ id: "m1", connection: CONN, resource: "D1", kind: "message" }] });
    await tail(s);
    const [copy] = await s.w.q("select position from events.log where source = $1", [`release:${CONN}`]);
    expect((await s.w.q("select copy_position from core.summon_releases")).map((r) => r.copy_position)).toEqual([copy.position]);
  });

  test("a re-run after the core opened leaves live accounts and reader positions alone", async () => {
    const s = await setup();
    for (let i = 0; i < 4; i++) evt(s, { seq: 1 + i, id: `m${i}` });
    reader(s, 2);
    s.mini.insert(KERNEL, "event_scopes", { connection: CONN, resources: JSON.stringify(["D1"]), at: Date.now() });
    await s.w.q("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'test', 'watcher', 'src_test', now()) on conflict do nothing", [s.w.ws]);
    await tail(s);
    await sourceScopes(s.ctx);
    await s.w.q("update core.source_accounts set live = true");
    await s.w.q("update core.subscriptions set position = 4 where owner_kind = 'module'");
    await readerPositions(s.ctx);
    await sourceScopes(s.ctx);
    expect((await s.w.q("select position from core.subscriptions where owner_kind = 'module'"))[0].position).toBe("4");
    expect((await s.w.q("select live from core.source_accounts where source = 'test'"))[0].live).toBe(true);
  });

  test("lines of a superseded pending claim reach the filed task that replaced it", async () => {
    const s = await setup();
    const task = await s.w.task(s.ada, { title: "t" });
    await s.w.q("insert into cutover.idmap (workspace_id, kind, legacy_id, new_id) values ($1, 'task', 'pc-open', $2)", [s.w.ws, task]);
    evt(s, { seq: 1, id: "m1", held: true, owner: true, text: "older ask" });
    evt(s, { seq: 2, id: "m2", held: true, owner: true });
    summons(s, { id: 1, message: "m1", state: "claimed", reacted: 0, events: [{ id: "m1", connection: CONN, resource: "D1", kind: "message", text: "older ask", from_owner: true, author: "UOWNER" }] });
    summons(s, { id: 2, message: "m2", state: "filed", task: "pc-open", events: [{ id: "m2", connection: CONN, resource: "D1", kind: "message" }] });
    await tail(s);
    expect((await s.w.q("select body from core.comments where task_id = $1", [task])).map((c) => c.body)).toEqual(["older ask"]);
  });

  test("an unrestricted scope carries as an account with no approved list", async () => {
    const s = await setup();
    s.mini.insert(KERNEL, "event_scopes", { connection: CONN, resources: JSON.stringify("*"), at: Date.now() });
    await s.w.q("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'test', 'watcher', 'src_test', now()) on conflict do nothing", [s.w.ws]);
    await sourceScopes(s.ctx);
    expect((await s.w.q("select approved from core.source_accounts where source = 'test'"))[0].approved).toBeNull();
  });

  test("accounts import not live with their approved scopes", async () => {
    const s = await setup();
    s.mini.insert(KERNEL, "event_scopes", { connection: CONN, resources: JSON.stringify(["D1", "C2"]), at: Date.now() - 1000 });
    await s.w.q("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'test', 'watcher', 'src_test', now()) on conflict do nothing", [s.w.ws]);
    await sourceScopes(s.ctx);
    const [a] = await s.w.q("select live, approved from core.source_accounts where source = 'test'");
    expect([a.live, a.approved]).toEqual([false, ["D1", "C2"]]);
  });

  // An adapter connection's account is the one that links after the cutover; legacy's warehouse names it by the owner's own messages.
  async function adapterScopes(s: Setup, messages: { sender_id: string; outgoing: boolean }[]) {
    const wh = new pg.Client({ connectionString: s.ctx.src.warehouseUrl ?? undefined });
    await wh.connect();
    try {
      await wh.query("create schema if not exists src_telegram; create table if not exists src_telegram.messages (sender_id text, outgoing boolean)");
      for (const m of messages) await wh.query("insert into src_telegram.messages values ($1, $2)", [m.sender_id, m.outgoing]);
    } finally {
      await wh.end();
    }
    s.mini.insert(KERNEL, "event_scopes", { connection: "telegram_account", resources: JSON.stringify(["-1001", "77"]), at: Date.now() - 1000 });
    await s.w.q("insert into core.source_schemas (workspace_id, source, module, schema, applied_at) values ($1, 'test', 'watcher', 'src_test', now()) on conflict do nothing", [s.w.ws]);
    return sourceScopes({ ...s.ctx, connections: { telegram_account: { source: "test", account: ADAPTER_ACCOUNT } } });
  }

  test("an adapter's approved chats stay under the account its session will report, named by the owner's own messages", async () => {
    const s = await setup();
    const counts = await adapterScopes(s, [
      { sender_id: "555", outgoing: false },
      { sender_id: "42", outgoing: true },
      { sender_id: "42", outgoing: true },
      { sender_id: "-1001", outgoing: true },
    ]);
    expect(counts).toMatchObject({ legacy: 1, imported: 1 });
    const [a] = await s.w.q("select account, live, approved from core.source_accounts where source = 'test'");
    expect([a.account, a.live, a.approved]).toEqual(["telegram:42", false, ["-1001", "77"]]);
    expect(await s.w.q("select ref from cutover.report where kind = 'scope'")).toEqual([]);
  });

  test("with no message of the owner's in legacy's warehouse, the approval is named to give again", async () => {
    const s = await setup();
    const counts = await adapterScopes(s, [{ sender_id: "555", outgoing: false }]);
    expect(counts.imported).toBe(0);
    expect(await s.w.q("select account from core.source_accounts where source = 'test'")).toEqual([]);
    expect((await s.w.q("select ref, why from cutover.report where kind = 'scope'"))[0]).toMatchObject({ ref: "telegram_account", why: expect.stringContaining("approve them again") });
  });
});
