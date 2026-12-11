import { afterEach, expect, test } from "bun:test";
import { inputValidator, type AgentId } from "../../src/kinds/index.ts";
import type { FleetHost } from "../../src/runtime/index.ts";
import type { ReviewHook, ToolResult } from "../../src/writes/index.ts";
import { settingsWorld, type SettingsWorld } from "../settings-fixture.ts";
import { until } from "../until.ts";

// The settler's fleet_operate (legacy kernel/test/fleet-ops.test.ts, ported): a destructive `core` write the AI reviewer reads, filed
// only by the settler and checked again right before it acts. A stop ends only the run on its card and leaves the task open; a restart
// names only a module's own service; a rollback is no op of it (the updater's, forward-only).

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SOURCE = "default/feed:0xpolygon";

let w: SettingsWorld | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

async function sourceAccount(x: SettingsWorld, o: { account?: string; scopes?: string[] } = {}) {
  const account = o.account ?? "acct";
  await x.q("insert into core.source_schemas (workspace_id, source, module, schema) values ($1, $2, 'test', '{}')", [x.ws, SOURCE]);
  await x.q("insert into core.source_accounts (workspace_id, source, account, live_since) values ($1, $2, $3, now())", [x.ws, SOURCE, account]);
  for (const scope of o.scopes ?? []) await x.q("insert into core.source_scopes (workspace_id, source, account, scope, state, retire, history_days, every_ms) values ($1, $2, $3, $4, 'starting', 'keep', 0, 60000)", [x.ws, SOURCE, account, scope]);
}

function host(services: string[] | null = ["monitoring-grafana", "code-review", "postgres"]) {
  const restarted: string[] = [];
  const h: FleetHost = { services: async () => services, restart: async (s) => (restarted.push(s), { restarted: s }) };
  return { h, restarted };
}

async function open(o: { onReview?: () => Promise<void>; services?: string[] | null } = {}) {
  const seen: unknown[] = [];
  const review: ReviewHook = async (r) => {
    seen.push(r.write.args);
    await o.onReview?.();
    return { decision: "approve", reason: "checked" };
  };
  const f = host(o.services === undefined ? undefined : o.services);
  const x = await settingsWorld({ review, fleetHost: f.h });
  w = x;
  const steward = await x.agent("steward", true);
  await x.grantTools(steward, "core", ["fleet_operate"]);
  return { x, steward, seen, restarted: f.restarted };
}

async function operate(x: SettingsWorld, agent: AgentId, args: unknown): Promise<ToolResult> {
  const results: ToolResult[] = [];
  x.bodies.set(agent, async (ctx) => (results.push(await ctx.tool("op", { connection: "core", tool: "fleet_operate", args })), {}));
  const t = await x.task(agent, { title: "Fleet Ops: check" });
  await until("the operation's result", async () => results.length > 0);
  await x.settled(t);
  return results[0]!;
}

// b's run stays live until `release`: the stop has a run to end.
async function liveRun(x: SettingsWorld) {
  const b = await x.agent("b");
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  x.bodies.set(b, async () => (await held, {}));
  const task = await x.task(b, { title: "a looping export" });
  await until("b's run is live", async () => Boolean((await x.pending(b, task))?.live_run));
  const n = Number((await x.q("select number from core.tasks where id = $1", [task]))[0].number);
  return { b, task, n, release };
}

test("fleet_operate's installed schema accepts every op: each oneOf branch has an object type", async () => {
  const { x } = await open();
  const [row] = await x.q("select input_schema from core.tools where workspace_id = $1 and connection = 'core' and tool = 'fleet_operate'", [x.ws]);
  const v = inputValidator(row.input_schema);
  if ("unreadable" in v) throw new Error(v.unreadable);
  const expiry = new Date(Date.now() + HOUR).toISOString();
  for (const args of [
    { op: "stop_run", target: "T-1", reason: "x" },
    { op: "restart_service", target: "code-review", reason: "x" },
    { op: "pause_source", source: SOURCE, account: "acct", expiry, reason: "x" },
    { op: "resume_source", source: SOURCE, account: "acct", reason: "x" },
    { op: "replay_events", subscription: "subscription:00000000-0000-4000-8000-000000000000", reason: "x" },
    { op: "resync_source", source: SOURCE, account: "acct", scope: "c1", reason: "x" },
  ]) expect(v.safeParse(args).success).toBe(true);
}, 60_000);

test("fleet_operate is the settler's alone: another agent is refused before the reviewer; the row is a destructive write the AI reviewer reads", async () => {
  const { x, seen, restarted } = await open();
  const c = await x.agent("c");
  await x.grantTools(c, "core", ["fleet_operate"]);
  expect(await operate(x, c, { op: "restart_service", target: "code-review", reason: "hung" })).toMatchObject({ kind: "refused", code: "not_the_settler" });
  expect(await operate(x, c, { op: "pause_source", source: SOURCE, account: "acct", expiry: new Date(Date.now() + HOUR).toISOString(), reason: "runaway ingest" })).toMatchObject({ kind: "refused", code: "not_the_settler" });
  expect([seen, restarted]).toEqual([[], []]);
  expect((await x.q("select access, review, needs_owner from core.tools where connection = 'core' and tool = 'fleet_operate'"))[0]).toEqual({ access: "destructive", review: "ai", needs_owner: false });
}, 60_000);

test("a source pause sets the account's paused_until; resume clears it; an at-or-beyond pause, an unpaused resume and a bad expiry write nothing", async () => {
  const { x, steward, seen } = await open();
  await sourceAccount(x, { scopes: ["c1"] });
  const paused = async () => (await x.q("select paused_until from core.source_accounts where source = $1 and account = $2", [SOURCE, "acct"]))[0].paused_until;
  const expiry = new Date(Date.now() + 6 * HOUR).toISOString();
  expect(await operate(x, steward, { op: "pause_source", source: SOURCE, account: "acct", scope: "c1", expiry, reason: "runaway ingest" })).toMatchObject({ kind: "ok" });
  expect((await paused()).toISOString()).toBe(expiry);
  expect(seen).toEqual([expect.objectContaining({ op: "pause_source", bound: expect.objectContaining({ sentence: `Pause ${SOURCE}/acct until ${expiry}: the whole account pauses, not only c1, so none of its scopes starts a pass before then.` }) })]);
  expect((await x.events("fleet.operated")).at(-1)?.body).toMatchObject({ op: "pause_source", target: `${SOURCE}/acct (scope c1)`, expiry });
  // The account already pauses at or beyond this expiry: the settler hears it and nothing is filed.
  expect(await operate(x, steward, { op: "pause_source", source: SOURCE, account: "acct", scope: "c1", expiry, reason: "again" })).toMatchObject({ kind: "refused", code: "nothing_to_do" });
  expect(seen.length).toBe(1);
  // A pass that met a vendor limit while the pause held left this scope due at the pause's own end; resume releases it.
  await x.q("update core.source_scopes set next_at = $3 where workspace_id = $1 and source = $2 and scope = 'c1'", [x.ws, SOURCE, expiry]);
  expect(await operate(x, steward, { op: "resume_source", source: SOURCE, account: "acct", scope: "c1", reason: "fixed" })).toMatchObject({ kind: "ok" });
  const deferred = (await x.q("select next_at from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and scope = 'c1'", [x.ws, SOURCE, "acct"]))[0].next_at;
  expect(deferred.getTime()).toBeLessThanOrEqual(Date.now());
  expect(await paused()).toBeNull();
  expect(seen[1]).toEqual(expect.objectContaining({ op: "resume_source", bound: expect.objectContaining({ sentence: `Resume ${SOURCE}/acct: clear the account's pause (paused until ${expiry}), for every scope (not only c1).` }) }));
  expect((await x.events("fleet.operated")).at(-1)?.body).toMatchObject({ op: "resume_source", target: `${SOURCE}/acct (scope c1)`, expiry: null });
  expect(await operate(x, steward, { op: "resume_source", source: SOURCE, account: "acct", scope: "c1", reason: "again" })).toMatchObject({ kind: "refused", code: "nothing_to_do" });
  // Missing, past and over-24h expiries are refused before the reviewer and leave the row alone.
  const base = { op: "pause_source", source: SOURCE, account: "acct", reason: "x" } as const;
  expect(await operate(x, steward, base)).toMatchObject({ kind: "refused", code: "bad_args" });
  expect(await operate(x, steward, { ...base, expiry: new Date(Date.now() - MIN).toISOString() })).toMatchObject({ kind: "refused", code: "bad_args" });
  expect(await operate(x, steward, { ...base, expiry: new Date(Date.now() + DAY + HOUR).toISOString() })).toMatchObject({ kind: "refused", code: "bad_args" });
  expect(await paused()).toBeNull();
  expect(seen.length).toBe(2);
  expect(await operate(x, steward, { op: "pause_source", source: SOURCE, account: "nope", expiry, reason: "x" })).toMatchObject({ kind: "refused", code: "unknown_account" });
  expect(await operate(x, steward, { op: "pause_source", source: SOURCE, account: "acct", scope: "nope", expiry, reason: "x" })).toMatchObject({ kind: "refused", code: "unknown_scope" });
  expect(await paused()).toBeNull();
}, 60_000);

test("resume clears only the operator pause: a vendor rate-limit wait still holds, and a deferral moves to its end", async () => {
  const { x, steward } = await open();
  await sourceAccount(x, { scopes: ["c1"] });
  const now = Date.now();
  const operatorEnd = new Date(now + 6 * HOUR);
  const vendorEnd = new Date(now + 2 * HOUR);
  const account = async () => (await x.q("select paused_until, limited_until from core.source_accounts where source = $1 and account = $2", [SOURCE, "acct"]))[0];
  const scope = async () => (await x.q("select next_at from core.source_scopes where workspace_id = $1 and source = $2 and account = $3 and scope = 'c1'", [x.ws, SOURCE, "acct"]))[0].next_at;
  await x.q("update core.source_accounts set paused_until = $3, limited_until = $4 where source = $1 and account = $2", [SOURCE, "acct", operatorEnd, vendorEnd]);
  await x.q("update core.source_scopes set next_at = $3 where workspace_id = $1 and source = $2 and scope = 'c1'", [x.ws, SOURCE, operatorEnd]);
  const r = await operate(x, steward, { op: "resume_source", source: SOURCE, account: "acct", scope: "c1", reason: "the operator's pause is over" });
  expect(r).toMatchObject({ kind: "ok" });
  expect(JSON.stringify(r)).toContain(`until ${vendorEnd.toISOString()}`);
  expect((await account()).paused_until.toISOString()).toBe(vendorEnd.toISOString());
  expect((await account()).limited_until.toISOString()).toBe(vendorEnd.toISOString());
  expect((await scope()).toISOString()).toBe(vendorEnd.toISOString());
  // Once the vendor's wait has passed too, the next resume clears what is left and releases the deferral to now.
  x.clock.offsetMs += 3 * HOUR;
  const later = new Date(Date.now() + x.clock.offsetMs + 2 * HOUR);
  await x.q("update core.source_accounts set paused_until = $3 where source = $1 and account = $2", [SOURCE, "acct", later]);
  await x.q("update core.source_scopes set next_at = $3 where workspace_id = $1 and source = $2 and scope = 'c1'", [x.ws, SOURCE, later]);
  expect(await operate(x, steward, { op: "resume_source", source: SOURCE, account: "acct", scope: "c1", reason: "the operator's pause is over" })).toMatchObject({ kind: "ok" });
  expect((await account()).paused_until).toBeNull();
  expect((await scope()).getTime()).toBeLessThanOrEqual(Date.now() + x.clock.offsetMs);
}, 60_000);

test("a named scope never narrows the account: resume releases every scope the pause deferred, and a vendor-only wait resumes nothing", async () => {
  const { x, steward } = await open();
  await sourceAccount(x, { scopes: ["c1", "c2"] });
  const now = Date.now();
  const operatorEnd = new Date(now + 6 * HOUR);
  const vendorEnd = new Date(now + 2 * HOUR);
  const next = async (s: string) => (await x.q("select next_at from core.source_scopes where workspace_id = $1 and source = $2 and scope = $3", [x.ws, SOURCE, s]))[0].next_at;
  await x.q("update core.source_accounts set paused_until = $3, limited_until = $4 where source = $1 and account = $2", [SOURCE, "acct", operatorEnd, vendorEnd]);
  for (const s of ["c1", "c2"]) await x.q("update core.source_scopes set next_at = $3 where workspace_id = $1 and source = $2 and scope = $4", [x.ws, SOURCE, operatorEnd, s]);
  // The settler names only c1, but the pause deferred every scope of the account: resume releases both to the vendor's end.
  expect(await operate(x, steward, { op: "resume_source", source: SOURCE, account: "acct", scope: "c1", reason: "fixed" })).toMatchObject({ kind: "ok" });
  expect((await next("c1")).toISOString()).toBe(vendorEnd.toISOString());
  expect((await next("c2")).toISOString()).toBe(vendorEnd.toISOString());
  // The vendor's wait now reaches the pause's end: resume says clearing it starts no pass sooner, not that a pause was cleared.
  await x.q("update core.source_accounts set paused_until = $3 where source = $1 and account = $2", [SOURCE, "acct", vendorEnd]);
  const r = await operate(x, steward, { op: "resume_source", source: SOURCE, account: "acct", scope: "c1", reason: "again" });
  expect(JSON.stringify(r)).toContain("clearing the pause starts no pass sooner");
  expect((await x.q("select paused_until from core.source_accounts where source = $1 and account = $2", [SOURCE, "acct"]))[0].paused_until.toISOString()).toBe(vendorEnd.toISOString());
}, 60_000);

test("a settler demoted while the reviewer reads the write: the executor checks again and does nothing", async () => {
  const { x, steward, restarted } = await open({ onReview: async () => void (await w?.q("update core.agents set settler = false where key = 'steward'")) });
  const r = await operate(x, steward, { op: "restart_service", target: "code-review", reason: "hung" });
  expect(JSON.stringify(r)).toContain("not_the_settler");
  expect(restarted).toEqual([]);
}, 60_000);

test("a pause whose expiry passed while the reviewer read it writes nothing and says so", async () => {
  const { x, steward, seen } = await open({ onReview: async () => void (w && (w.clock.offsetMs += 2 * HOUR)) });
  await sourceAccount(x);
  const r = await operate(x, steward, { op: "pause_source", source: SOURCE, account: "acct", expiry: new Date(Date.now() + HOUR).toISOString(), reason: "runaway ingest" });
  expect(JSON.stringify(r)).toContain("Nothing paused");
  expect(seen.length).toBe(1);
  expect((await x.q("select paused_until from core.source_accounts where source = $1 and account = $2", [SOURCE, "acct"]))[0].paused_until).toBeNull();
}, 60_000);

test("a settler demoted while the reviewer reads a source pause: the executor checks again and leaves the account alone", async () => {
  const { x, steward, seen } = await open({ onReview: async () => void (await w?.q("update core.agents set settler = false where key = 'steward'")) });
  await sourceAccount(x);
  const r = await operate(x, steward, { op: "pause_source", source: SOURCE, account: "acct", expiry: new Date(Date.now() + HOUR).toISOString(), reason: "runaway ingest" });
  expect(JSON.stringify(r)).toContain("not_the_settler");
  expect(seen.length).toBe(1);
  expect((await x.q("select paused_until from core.source_accounts where source = $1 and account = $2", [SOURCE, "acct"]))[0].paused_until).toBeNull();
}, 60_000);

test("a stop ends the reviewed run and leaves the task open with a note; one started since is not the write's; nothing running is refused", async () => {
  const { x, steward, seen } = await open();
  const run = await liveRun(x);
  const r = await operate(x, steward, { op: "stop_run", target: `T-${run.n}`, reason: "looping on the same error" });
  expect(r).toMatchObject({ kind: "ok" });
  expect(JSON.stringify(r)).toContain("the task stays open");
  expect(seen).toEqual([expect.objectContaining({ op: "stop_run", bound: expect.objectContaining({ sentence: `Stop the running run of task T-${run.n}, leaving it open.` }) })]);
  expect((await x.attempts(run.task))[0]).toMatchObject({ state: "superseded", why: "stopped by steward" });
  expect((await x.q("select status from core.tasks where id = $1", [run.task]))[0].status).toBe("open");
  expect((await x.q("select body from core.comments where task_id = $1 and kind = 'notice'", [run.task])).map((c) => c.body)).toEqual(["**Stopped by steward:** looping on the same error. The task stays open."]);
  run.release();
  // Nothing runs now: the settler hears it, and no write is filed.
  expect(await operate(x, steward, { op: "stop_run", target: String(run.n), reason: "x" })).toMatchObject({ kind: "refused", code: "nothing_to_do" });
  expect(await operate(x, steward, { op: "stop_run", target: "T-99999", reason: "x" })).toMatchObject({ kind: "refused", code: "unknown_task" });
}, 60_000);

test("a stop is bound to the run on its card: a run that replaced it before the write ran is never stopped", async () => {
  const box: { x?: SettingsWorld; task?: string } = {};
  const { x, steward } = await open({ onReview: async () => void (await box.x?.q("update core.pending set live_run = 'a-later-run' where task_id = $1", [box.task])) });
  const run = await liveRun(x);
  Object.assign(box, { x, task: run.task });
  const r = await operate(x, steward, { op: "stop_run", target: `T-${run.n}`, reason: "looping" });
  expect(JSON.stringify(r)).toContain("Nothing stopped");
  expect((await x.attempts(run.task))[0]?.state).toBe("running");
  run.release();
}, 60_000);

test("a restart names only a service this host can restart; a target that is no name, or an op core has not, is refused before review", async () => {
  const { x, steward, restarted } = await open();
  expect(await operate(x, steward, { op: "restart_service", target: "monitoring-grafana", reason: "its datasource calls hang while the host is fine" })).toMatchObject({ kind: "ok" });
  expect(await operate(x, steward, { op: "restart_service", target: "postgres", reason: "the database is wedged while the app under test stays up" })).toMatchObject({ kind: "ok" });
  expect(restarted).toEqual(["monitoring-grafana", "postgres"]);
  expect(await operate(x, steward, { op: "restart_service", target: "kernel", reason: "x" })).toMatchObject({ kind: "refused", code: "unknown_service" });
  expect(await operate(x, steward, { op: "restart_service", target: "a; rm -rf /", reason: "x" })).toMatchObject({ kind: "refused", code: "bad_args" });
  expect(await operate(x, steward, { op: "rollback", target: "last_good", reason: "bad release" })).toMatchObject({ kind: "refused", code: "bad_args" });
  expect(restarted).toEqual(["monitoring-grafana", "postgres"]);
}, 60_000);

test("an updater from before the restart verb: the restart is refused with that reason", async () => {
  const { x, steward, restarted } = await open({ services: null });
  expect(await operate(x, steward, { op: "restart_service", target: "code-review", reason: "x" })).toMatchObject({ kind: "refused", code: "not_supported" });
  expect(restarted).toEqual([]);
}, 60_000);
