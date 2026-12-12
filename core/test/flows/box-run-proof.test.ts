import { afterEach, expect, test } from "bun:test";
import { OPENROUTER_PICKS, fnCall } from "../fake-openrouter.ts";
import { boxInventory, carryForward, fileProof, proofAgent, proofResults, providerConnected, type BoxRoute } from "../../src/runtime/index.ts";
import { seedKernelModule } from "../../src/modhost/index.ts";
import { closeEnvelope } from "../../src/policy/index.ts";
import { openIncidents, proofCause, raiseIncident, resumeWait, CANARY, type W } from "../../src/work/index.ts";
import type { TaskId } from "../../src/kinds/index.ts";
import { answer, loopWorld, type LoopWorld } from "../loop-world.ts";
import { until } from "../until.ts";

// The release proof (runtime/box-proof.ts, loop/proof.ts): a real agent run per configured route, whose verdict is read from what
// the kernel recorded (the served catalog, the released self-read, the box's stop and its calls' typed outcomes), never the words.

let w: LoopWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const RELEASE = "2026.12.10-test";
const route = (model = OPENROUTER_PICKS.default.model, o: Partial<BoxRoute> = {}): BoxRoute => ({ harness: "codex", provider: "openrouter", model, effort: "high", ...o });
const call = (id: string, name: string, args: unknown) => fnCall(id, name, JSON.stringify(args));

async function world(o: { manualBoxes?: true } = {}) {
  const l = (w = await loopWorld(o));
  await seedKernelModule(l.core.store, l.ws, "models", ["openrouter", "chatgpt", "claude"]);
  await l.q("update core.connections set status = 'connected' where workspace_id = $1 and name = 'openrouter'", [l.ws]);
  const agent = await l.tx((t) => proofAgent(t.tx, t.ws));
  return { l, agent };
}
const nextNumber = async (l: LoopWorld) => Number((await l.q("select coalesce(max(number), 0) + 1 as n from core.tasks where workspace_id = $1", [l.ws]))[0]?.n);
const file = (l: LoopWorld, r: BoxRoute, occasion: Parameters<typeof fileProof>[1]["occasion"] = { kind: "reopen" }) => l.tx((t: W) => fileProof(t, { release: RELEASE, route: r, occasion }));
const status = async (l: LoopWorld, task: TaskId) => String((await l.q("select status from core.tasks where id = $1", [task]))[0]?.status);
const verdictOf = async (l: LoopWorld, task: TaskId) => (await l.tx((t) => proofResults(t.tx, t.ws, RELEASE))).find((p) => p.task === task);
const incidents = (l: LoopWorld) => l.tx((t) => openIncidents(t, CANARY));
// What a failed proof must never make: a failure report, a settle task or an owner alert.
async function quiet(l: LoopWorld, task: TaskId) {
  expect(await l.q("select 1 from core.attempts where task_id = $1 and state = 'failed'", [task])).toEqual([]);
  expect(await l.q("select 1 from events.log where workspace_id = $1 and kind = 'notice.owner'", [l.ws])).toEqual([]);
}

test("a run that lists its tools, has its self-read released and finishes passes, and resolves the route's open incident", async () => {
  const { l, agent } = await world();
  const r = route();
  // An incident a failed proof of an earlier release left open.
  await l.tx((t) => raiseIncident(t, CANARY, { cause: proofCause(r), episode: "1", title: "t", body: "b", facts: { harness: "codex", provider: "openrouter", model: r.model, detail: "fault" } }));
  const n = await nextNumber(l);
  l.replyAs(agent, { events: answer("", { items: [call("c1", "core__task_get", { task: n })] }) }, { events: answer("ok") });
  const p = await file(l, r);
  expect(p.number).toBe(n);
  await l.settled(p.task);
  expect(await verdictOf(l, p.task)).toMatchObject({ verdict: "pass", detail: "called" });
  expect(await status(l, p.task)).toBe("done");
  expect((await incidents(l)).filter((i) => i.cause.startsWith("box:"))).toEqual([]);
  // Its one turn was offered exactly its scope: no outcome tool.
  const spec = (await l.specs(agent)).at(-1);
  expect(spec?.model).toBe(r.model);
  await quiet(l, p.task);
});

// A run that never makes the proof's call fails as a skipped call, once.
const skipped: { title: string; turns: ReturnType<typeof answer>[] }[] = [
  { title: "a run that answers without the call fails as a skipped call, once: no second turn, no settle task, no owner alert", turns: [answer("ok")] },
  // `task_get` without its number reads this task, but the proof asks for the explicit argument.
  { title: "a self-read of another task is not the proof's call", turns: [answer("", { items: [call("c1", "core__task_get", {})] }), answer("ok")] },
];
for (const row of skipped) {
  test(row.title, async () => {
    const { l, agent } = await world();
    l.replyAs(agent, ...row.turns.map((events) => ({ events })));
    const p = await file(l, route());
    await l.settled(p.task);
    expect(await verdictOf(l, p.task)).toMatchObject({ verdict: "failed", detail: "model_skipped_call" });
    expect(await status(l, p.task)).toBe("cancelled");
    expect(await l.q("select 1 from core.sandboxes where task_id = $1", [p.task])).toHaveLength(1);
    expect((await incidents(l)).map((i) => i.cause)).toEqual([proofCause(route())]);
    await quiet(l, p.task);
  });
}

// The verdict is read from the box's record, never the model's words: each row is a proof whose box the test ends by hand.
type Ended = { exit?: string; why?: string | null; stop?: string; gen?: number; readGen?: number; catalog?: boolean; called?: boolean; open?: boolean; outcomes?: string[] };
const verdicts: { title: string; end: Ended; verdict: string; detail: string }[] = [
  { title: "a listener fault fails it whatever followed", end: { exit: "timeout", stop: "fault" }, verdict: "failed", detail: "fault" },
  { title: "a pass stands over a refusal the gateway corrected within the turn", end: { outcomes: ["request"] }, verdict: "pass", detail: "called" },
  { title: "the last typed outcome that is the provider's refusal fails it", end: { exit: "lost", called: false, outcomes: ["transient", "auth"] }, verdict: "failed", detail: "auth" },
  { title: "a request the provider refused fails it", end: { exit: "lost", called: false, outcomes: ["request"] }, verdict: "failed", detail: "request" },
  { title: "a quota outcome is inconclusive", end: { exit: "lost", called: false, outcomes: ["auth", "quota"] }, verdict: "inconclusive", detail: "quota" },
  { title: "an ambiguous outcome is inconclusive", end: { exit: "lost", called: false, outcomes: ["auth", "ambiguous"] }, verdict: "inconclusive", detail: "ambiguous" },
  { title: "a timed-out box is inconclusive: the deadline", end: { exit: "timeout", called: false }, verdict: "inconclusive", detail: "deadline" },
  { title: "a lost box is inconclusive", end: { exit: "lost", called: false }, verdict: "inconclusive", detail: "lost" },
  { title: "a harness failure fails it", end: { exit: "harness_failed", why: "boom", called: false }, verdict: "failed", detail: "harness_failed" },
  { title: "a run whose first turn never listed its tools fails as a missing catalog", end: { catalog: false }, verdict: "failed", detail: "catalog_missing" },
  { title: "an envelope still open is inconclusive", end: { open: true }, verdict: "inconclusive", detail: "envelope_open" },
  { title: "a read an earlier generation made does not prove the one that finished", end: { gen: 2, readGen: 1 }, verdict: "failed", detail: "model_skipped_call" },
];
for (const row of verdicts) {
  test(`the proof's verdict: ${row.title}`, async () => {
    const { l } = await world({ manualBoxes: true });
    const n = await nextNumber(l);
    const p = await file(l, route());
    const e = row.end;
    const sbx = await until("the proof's box waits", async () => (await l.q("select id, wait from core.sandboxes where task_id = $1", [p.task]))[0]);
    const gen = e.gen ?? 1;
    const released = e.called === false ? [] : [{ tool: "core__task_get", args: { task: n }, gen: e.readGen ?? gen }];
    await l.tx(async (t) => {
      const spec = e.catalog === false ? {} : { toolCatalogGen: gen };
      const ended = await t.tx.query(
        "update core.sandboxes set state = 'exited', result = $2, run_state = $3, stop_reason = $4, gen = $5, spec = spec || $6::jsonb, ended_at = now() where id = $1 returning envelope::text as envelope",
        [sbx.id, JSON.stringify({ exit: e.exit ?? "done", final: "ok", ...(e.why ? { why: e.why } : {}), harnessSession: "t" }), JSON.stringify({ released }), e.stop ?? null, gen, JSON.stringify(spec)],
      );
      const envelope = String(ended.rows[0]?.envelope);
      for (const [i, outcome] of (e.outcomes ?? []).entries())
        await t.tx.query("insert into core.spend (workspace_id, effect_key, step, status, parent_id, outcome, at) values ($1, $2, 'call', 'settled', $3, $4, now() + $5 * interval '1 second')", [l.ws, `k${i}`, envelope, outcome, i]);
      if (!e.open) await closeEnvelope(t.tx, { ws: t.ws, id: envelope });
      await resumeWait(t, String(sbx.wait), { exited: true });
    });
    await l.settled(p.task);
    expect(await verdictOf(l, p.task)).toMatchObject({ verdict: row.verdict, detail: row.detail });
  }, 30_000);
}

test("a route whose pick no longer resolves fails without a run; a provider switched since filing is inconclusive without one", async () => {
  const { l } = await world();
  const gone = await file(l, route("vendor/gone", { unavailable: "not listed" }));
  await l.settled(gone.task);
  expect(await verdictOf(l, gone.task)).toMatchObject({ verdict: "failed", detail: "unavailable" });
  const moved = await file(l, route(OPENROUTER_PICKS.checker.model, { provider: "chatgpt" }));
  await l.settled(moved.task);
  expect(await verdictOf(l, moved.task)).toMatchObject({ verdict: "inconclusive", detail: "provider_changed" });
  expect(await l.q("select 1 from core.sandboxes where task_id = any($1)", [[gone.task, moved.task]])).toEqual([]);
  // Only the failure raised: an inconclusive proof changes nothing.
  expect((await incidents(l)).map((i) => i.cause)).toEqual(["box:codex:openrouter:vendor/gone"]);
});

test("a reopen joins its release's proof; an ask reuses a pass and files afresh after a failure", async () => {
  const { l, agent } = await world();
  const r = route();
  l.replyAs(agent, { events: answer("ok") });
  const first = await file(l, r);
  await l.settled(first.task);
  // A restart's reopen buys nothing.
  expect((await file(l, r)).task).toBe(first.task);
  // After a failure, an owner's ask is fresh evidence.
  const n = await nextNumber(l);
  l.replyAs(agent, { events: answer("", { items: [call("c1", "core__task_get", { task: n })] }) }, { events: answer("ok") });
  const ask = await file(l, r, { kind: "ask" });
  expect(ask.task).not.toBe(first.task);
  await l.settled(ask.task);
  expect(await verdictOf(l, ask.task)).toMatchObject({ verdict: "pass" });
  // A second ask reuses the pass.
  expect((await file(l, r, { kind: "ask" })).task).toBe(ask.task);
  // The pass resolved the incident the skipped call raised, as it was filed against it.
  expect((await incidents(l)).filter((i) => i.cause.startsWith("box:"))).toEqual([]);
  expect(await l.q("select marker from core.task_markers where filer = $1 order by marker", [CANARY])).toEqual([{ marker: `box-proof:${RELEASE}|${proofCause(r)}|ask:1` }, { marker: `box-proof:${RELEASE}|${proofCause(r)}|reopen` }]);
});

test("the inventory is every route agents take on the provider in use, each once; a provider never connected has none", async () => {
  const { l } = await world();
  const declared = OPENROUTER_PICKS.checker.model;
  await l.q("insert into core.agents (workspace_id, key, name, model) values ($1, 'a', 'A', $2)", [l.ws, declared]);
  await l.q("insert into core.agents (workspace_id, key, name, model, enabled) values ($1, 'off', 'Off', 'vendor/disabled', false)", [l.ws]);
  const models = { provider: () => "openrouter" as const, resolve: (id: string) => ({ model: id === "role:advisor" ? OPENROUTER_PICKS.advisor.model : OPENROUTER_PICKS.default.model, effort: "high" }), resolveAgent: (m: { openrouter?: { model: string } }) => ({ model: m.openrouter?.model ?? OPENROUTER_PICKS.default.model, effort: "high" }) };
  const configured = (p: "openrouter" | "chatgpt" | "claude") => providerConnected(l.core.store, l.ws, p);
  const inv = await boxInventory({ store: l.core.store, ws: l.ws, models, configured });
  expect(inv.notConfigured).toBe(false);
  expect(inv.routes.map((x) => x.model).sort()).toEqual([OPENROUTER_PICKS.advisor.model, declared, OPENROUTER_PICKS.default.model].sort());
  expect(inv.routes.every((x) => x.harness === "codex" && x.provider === "openrouter")).toBe(true);
  // The Claude plan's agents run Claude Code; never connected, there is nothing to prove.
  const plan = await boxInventory({ store: l.core.store, ws: l.ws, models: { ...models, provider: () => "claude" as const }, configured });
  expect(plan).toEqual({ provider: "claude", notConfigured: true, routes: [] });
  await l.q("update core.connections set last_ok_at = now() where workspace_id = $1 and name = 'claude'", [l.ws]);
  const expired = await boxInventory({ store: l.core.store, ws: l.ws, models: { ...models, provider: () => "claude" as const }, configured });
  expect(expired.notConfigured).toBe(false);
  expect(expired.routes.every((x) => x.harness === "claude")).toBe(true);
});

test("an open model incident of an agent route becomes its box incident whole; a shared one, or any while review can't be read, stays", async () => {
  const { l } = await world();
  const agentOnly = OPENROUTER_PICKS.default.model;
  const shared = OPENROUTER_PICKS.checker.model;
  for (const m of [agentOnly, shared]) await l.tx((t) => raiseIncident(t, CANARY, { cause: `model:openrouter:responses:${m}`, episode: "7", title: "t", body: "b", facts: { model: m, provider: "openrouter", route: "responses" } }));
  const before = await l.q("select task_id from core.task_markers where marker = $1", [`incident:${CANARY}|model:openrouter:responses:${agentOnly}`]);
  const inv = { provider: "openrouter" as const, notConfigured: false, routes: [route(agentOnly), route(shared)] };
  expect(await carryForward((ws, fn) => l.tx((t) => fn({ ...t, ws })), l.ws, inv, undefined)).toBe(0);
  expect(await carryForward((ws, fn) => l.tx((t) => fn({ ...t, ws })), l.ws, inv, [{ engine: "codex", model: shared, route: "responses" }])).toBe(1);
  const open = await incidents(l);
  expect(open.map((i) => i.cause).sort()).toEqual([proofCause(route(agentOnly)), `model:openrouter:responses:${shared}`].sort());
  expect(open.find((i) => i.cause.startsWith("box:"))?.episode).toBe("7");
  expect(await l.q("select task_id from core.task_markers where marker = $1", [`incident:${CANARY}|${proofCause(route(agentOnly))}`])).toEqual(before);
  // Raised again under its new cause and episode, it is a replay: nothing new is said.
  const said = await l.q("select count(*)::int as n from core.comments where task_id = $1", [before[0]?.task_id]);
  await l.tx((t) => raiseIncident(t, CANARY, { cause: proofCause(route(agentOnly)), episode: "7", title: "t", body: "b" }));
  expect(await l.q("select count(*)::int as n from core.comments where task_id = $1", [before[0]?.task_id])).toEqual(said);
});

test("proofs of one route never overlap: an hourly recheck or an ask joins the proof still running", async () => {
  const { l } = await world({ manualBoxes: true });
  const r = route();
  const first = await file(l, r);
  await until("the proof's box waits", async () => (await l.q("select 1 from core.sandboxes where task_id = $1", [first.task])).length === 1);
  expect((await file(l, r, { kind: "hour", episode: "1", hour: "2026-12-10T10" })).task).toBe(first.task);
  expect((await file(l, r, { kind: "ask" })).task).toBe(first.task);
});

test("an ask never reuses a pass an hourly failure followed; an unavailable role's proof fails on its own route", async () => {
  const { l, agent } = await world();
  const r = route();
  const n = await nextNumber(l);
  l.replyAs(agent, { events: answer("", { items: [call("c1", "core__task_get", { task: n })] }) }, { events: answer("ok") });
  const first = await file(l, r);
  await l.settled(first.task);
  expect(await verdictOf(l, first.task)).toMatchObject({ verdict: "pass" });
  l.replyAs(agent, { events: answer("ok") });
  const hour = await file(l, r, { kind: "hour", episode: "1", hour: "2026-12-10T11" });
  await l.settled(hour.task);
  expect(await verdictOf(l, hour.task)).toMatchObject({ verdict: "failed" });
  l.replyAs(agent, { events: answer("ok") });
  const ask = await file(l, r, { kind: "ask" });
  expect([first.task, hour.task]).not.toContain(ask.task);
  await l.settled(ask.task);
  // A routine naming a role no provider knows: its proof keeps its route and fails, never runs as other work.
  const missing = await file(l, route("role:missing", { unavailable: "no such role" }));
  await l.settled(missing.task);
  expect(await verdictOf(l, missing.task)).toMatchObject({ verdict: "failed", detail: "unavailable" });
});
