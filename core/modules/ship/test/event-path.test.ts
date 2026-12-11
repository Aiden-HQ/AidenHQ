import { expect, test } from "bun:test";
import { z } from "@aidenhq/core-sdk";
import { sharedWorld } from "../../../test/shared-world.ts";
import { resetShipWorld, shipWorld, type ShipWorld } from "./world.ts";

// The event path is database work only: a burst of change-feed events across many adopted PRs reads nothing from GitHub and makes
// each PR due once; the work pass (`ship.due`) then rounds each PR once, each in its own transaction. An event that would read GitHub
// is an intent the PR's work reads for: a read that fails (a rate limit, an outage, a missing grant) never fails the event (live:
// 47 events poisoned on 12-09 by reads in the event path), and the PR backs off alone until its read succeeds.

const fresh = sharedWorld(() => shipWorld(), resetShipWorld);
let h: ShipWorld;
const REPO = "acme/api";
const PRS = 10;
const EVENTS_PER_PR = 5;

test("a burst of feed events across many PRs costs milliseconds each, and the work pass rounds each PR once", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "pending", failing: 0 } });
  const numbers = Array.from({ length: PRS }, (_, k) => 400 + k);
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, handed_by) select $1, n, 'active', 'label', 'h1', 'maya' from unnest($2::int[]) as n", [REPO, numbers]);
  let pos = 60_000;
  const kinds = ["check_run.completed", "pull_request_review.submitted", "status", "pull_request.synchronize", "pull_request_review.submitted"];
  const events = numbers.flatMap((n) => kinds.slice(0, EVENTS_PER_PR).map((kind) => ({
    position: String(pos++), source: "github", kind, actor: { kind: "connector", connection: "github" },
    body: { resource: REPO, data: kind === "check_run.completed" || kind === "status" ? { prs: [n], head: "h1" } : { number: n, head: "h1" } },
  })));
  const before = (await h.asked()).length;
  const started = performance.now();
  const r = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events }, 30_000, {});
  const ms = performance.now() - started;
  if (!("ok" in r)) throw new Error(r.why);
  console.log(`ship.on_github: ${events.length} events across ${PRS} PRs in ${Math.round(ms)} ms (${(ms / events.length).toFixed(2)} ms/event)`);
  expect((await h.asked()).length).toBe(before);
  const out = Array.isArray(r.value) ? r.value : [];
  expect(out.filter((e) => typeof e === "object" && e !== null && "kind" in e && e.kind === "emit")).toHaveLength(1);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.adoptions where next_at <= now()")).rows[0]?.n).toBe(PRS);
  // The pass reads each PR once and rounds it.
  const pass = await h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: String(pos++), source: "ship", kind: "ship.due", actor: { kind: "system" }, body: {} }] }, 30_000, {});
  if (!("ok" in pass)) throw new Error(pass.why);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.adoptions where next_at <= now()")).rows[0]?.n).toBe(0);
  const read = (await h.asked()).slice(before).map((a) => Number(a.number));
  expect([...new Set(read)].sort()).toEqual(numbers);
});

const due = (h: ShipWorld, position: number) => h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: String(position), source: "ship", kind: "ship.due", actor: { kind: "system" }, body: {} }] }, 30_000, {});
const emits = (v: unknown) => (Array.isArray(v) ? v : []).filter((e) => typeof e === "object" && e !== null && "kind" in e && e.kind === "emit").length;
/** The repos a pass swept, from its `branch_delete` calls. */
const swept = (v: unknown) =>
  (Array.isArray(v) ? v : []).flatMap((e) => {
    if (typeof e !== "object" || e === null || !("kind" in e) || e.kind !== "call" || !("tool" in e) || e.tool !== "branch_delete" || !("args" in e)) return [];
    const args = z.record(z.string(), z.unknown()).safeParse(e.args);
    return args.success && typeof args.data["repo"] === "string" ? [args.data["repo"]] : [];
  });
/** The PRs a pass nudged, from its `pr_note` calls. */
const nudged = (v: unknown) =>
  (Array.isArray(v) ? v : []).flatMap((e) => {
    if (typeof e !== "object" || e === null || !("kind" in e) || e.kind !== "call" || !("tool" in e) || e.tool !== "pr_note" || !("args" in e)) return [];
    const args = z.record(z.string(), z.unknown()).safeParse(e.args);
    return args.success && typeof args.data["number"] === "number" ? [args.data["number"]] : [];
  });

test("a pass that rounds a full page asks for the next at once, and the last page asks for none", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "pending", failing: 0 } });
  const numbers = Array.from({ length: 25 }, (_, k) => 500 + k);
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, handed_by, next_at) select $1, n, 'active', 'label', 'h1', 'maya', now() from unnest($2::int[]) as n", [REPO, numbers]);
  const first = await due(h, 70_000);
  if (!("ok" in first)) throw new Error(first.why);
  expect(emits(first.value)).toBe(1);
  const second = await due(h, 70_001);
  if (!("ok" in second)) throw new Error(second.why);
  expect(emits(second.value)).toBe(0);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.adoptions where next_at <= now()")).rows[0]?.n).toBe(0);
});

test("a PR whose round outlives the pass backs off, and the PRs after it are rounded inside the call", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  // The oldest due PR's reads outlast the whole call; it would sort first on every pass.
  await h.facts({ checks: { state: "pending", failing: 0 }, slowFor: 600, slowMs: 40_000 });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, handed_by, next_at) values ($1, 600, 'active', 'label', 'h1', 'maya', now() - interval '1 hour')", [REPO]);
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, handed_by, next_at) select $1, n, 'active', 'label', 'h1', 'maya', now() from unnest($2::int[]) as n", [REPO, [601, 602]]);
  const deadlineMs = 20_000;
  const started = Date.now();
  const first = await h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: "71000", source: "ship", kind: "ship.due", actor: { kind: "system" }, body: {} }] }, deadlineMs, {});
  if (!("ok" in first)) throw new Error(first.why);
  // The pass returned inside its call, leaving the slow round behind and asking for the next pass.
  expect(Date.now() - started).toBeLessThan(deadlineMs);
  expect(emits(first.value)).toBe(1);
  expect((await h.db.owner.pool.query("select number, until > now() as held from mod_ship.round_claims")).rows).toEqual([{ number: 600, held: true }]);
  // The next pass skips the backing-off PR and rounds the ones behind it.
  const second = await due(h, 71_001);
  if (!("ok" in second)) throw new Error(second.why);
  const rounded = (await h.db.owner.pool.query("select number from mod_ship.adoptions where next_at <= now() order by number")).rows.map((r) => Number(r.number));
  expect(rounded).toEqual([600]);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.round_claims")).rows[0]?.n).toBe(1);
}, 90_000);

test("a pass with more quiet work than its call allows returns what it reached, asks for the next and stops inside the deadline", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { quiet_pr_days: 7 } } });
  await h.facts({ checks: { state: "red", failing: 1 } });
  const numbers = Array.from({ length: 30 }, (_, k) => 800 + k);
  await h.db.owner.pool.query("insert into mod_ship.watched (repo, number, author, draft, activity) select $1, n, 'zed', false, now() - interval '8 days' from unnest($2::int[]) as n", [REPO, numbers]);
  const tick = (position: number, deadlineMs = 12_000) => h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: String(position), source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] }, deadlineMs, {});
  const first = await tick(74_000);
  if (!("ok" in first)) throw new Error(first.why);
  const reached = nudged(first.value);
  expect(reached.length).toBeGreaterThan(0);
  expect(reached.length).toBeLessThan(numbers.length);
  expect(emits(first.value)).toBe(1);
  // The duty is released, so the continuation reaches the PRs this pass left.
  expect((await h.db.owner.pool.query("select 1 from mod_ship.duties where name = 'quiet'")).rows).toHaveLength(0);
  const second = await tick(74_001);
  if (!("ok" in second)) throw new Error(second.why);
  const next = nudged(second.value);
  expect(next.length).toBeGreaterThan(0);
  expect(emits(second.value)).toBe(1);
  expect(new Set([...reached, ...next]).size).toBe(reached.length + next.length);
  // A call without the pass's reserve starts no quiet work and leaves it to the next tick.
  const short = await tick(74_002, 4_000);
  if (!("ok" in short)) throw new Error(short.why);
  expect(nudged(short.value)).toHaveLength(0);
  expect(emits(short.value)).toBe(1);
});

test("a branch sweep a short call cuts short resumes at the repository it did not reach", async () => {
  h = await fresh();
  const repos = Array.from({ length: 12 }, (_, k) => `acme/r${String(k).padStart(2, "0")}`);
  await h.setting("ship", { defaults: "cautious", repos: Object.fromEntries(repos.map((r) => [r, "cautious"])) });
  await h.facts({ checks: { state: "pending", failing: 0 } });
  const tick = (position: number) =>
    h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: String(position), source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] }, 17_000, {});
  const first = await tick(75_000);
  if (!("ok" in first)) throw new Error(first.why);
  const firstSwept = swept(first.value);
  expect(firstSwept.length).toBeGreaterThan(0);
  expect(firstSwept.length).toBeLessThan(repos.length);
  // The next pass resumes at the first repository this one did not reach, not at the first sorted one again.
  expect((await h.db.owner.pool.query("select repo from mod_ship.sweep_cursor")).rows).toEqual([{ repo: repos[firstSwept.length] }]);
  const second = await tick(75_001);
  if (!("ok" in second)) throw new Error(second.why);
  const nextSwept = swept(second.value);
  expect(nextSwept.length).toBeGreaterThan(0);
  expect(nextSwept.filter((r) => firstSwept.includes(r))).toEqual([]);
  expect(new Set([...firstSwept, ...nextSwept]).size).toBe(repos.length);
  expect((await h.db.owner.pool.query("select 1 from mod_ship.sweep_cursor")).rows).toHaveLength(0);
});

test("a pass that stops its quiet scan partway still runs the branch sweep", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { quiet_pr_days: 7 }, "acme/one": "cautious", "acme/two": "cautious" } });
  await h.facts({ checks: { state: "red", failing: 1 } });
  const numbers = Array.from({ length: 10 }, (_, k) => 900 + k);
  await h.db.owner.pool.query("insert into mod_ship.watched (repo, number, author, draft, activity) select $1, n, 'zed', false, now() - interval '8 days' from unnest($2::int[]) as n", [REPO, numbers]);
  const first = await h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: "75500", source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] }, 14_000, {});
  if (!("ok" in first)) throw new Error(first.why);
  expect(nudged(first.value).length).toBeGreaterThan(0);
  expect(swept(first.value).length).toBeGreaterThan(0);
});

test("an opening that waits while Ship is paused is adopted once Ship resumes", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ task: "t1", checks: { state: "pending", failing: 0 } });
  const opened = { position: "71000", source: "github", kind: "pull_request.opened", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, author: "aidenhq", data: { number: 600, head: "h1" } } };
  const r = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [opened] }, 30_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  await h.setting("ship_paused", true);
  await due(h, 71_001);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending")).rows[0]?.n).toBe(1);
  await h.setting("ship_paused", false);
  await due(h, 71_002);
  expect((await h.db.owner.pool.query("select state, via from mod_ship.adoptions where number = 600")).rows).toEqual([{ state: "active", via: "task" }]);
});

test("a paused Ship or a repo it no longer works asks for no work pass", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  const opened = (n: number, position: number) => ({ position: String(position), source: "github", kind: "pull_request.opened", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, author: "aidenhq", data: { number: n, head: "h1" } } });
  await h.setting("ship_paused", true);
  const paused = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [opened(610, 71_500)] }, 30_000, {});
  if (!("ok" in paused)) throw new Error(paused.why);
  expect(emits(paused.value)).toBe(0);
  // The opening waits as an intent (the resume's own pass works it).
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = 610")).rows[0]?.n).toBe(1);
  await h.setting("ship_paused", false);
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { enabled: false } } });
  const disabled = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [opened(611, 71_501)] }, 30_000, {});
  if (!("ok" in disabled)) throw new Error(disabled.why);
  expect(emits(disabled.value)).toBe(0);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = 611")).rows[0]?.n).toBe(1);
});

test("a PR whose work the database refuses is rolled back alone and backs off, never dropped, while the next PR completes", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ task: null, checks: { state: "pending", failing: 0 } });
  await h.db.owner.pool.query("alter table mod_ship.watched add constraint no_boom check (author <> 'boom')");
  try {
    const opened = (n: number, author: string, position: number) => ({ position: String(position), source: "github", kind: "pull_request.opened", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, author, data: { number: n, head: "h1" } } });
    const r = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [opened(700, "boom", 72_000), opened(701, "ann", 72_001)] }, 30_000, {});
    if (!("ok" in r)) throw new Error(r.why);
    for (const i of [0, 1, 2]) {
      await h.db.owner.pool.query("update mod_ship.pending set ready_at = now()");
      const pass = await due(h, 72_100 + i);
      if (!("ok" in pass)) throw new Error(pass.why);
    }
    // The good opening went on in the first pass; the bad one is still there, counted, waiting out its backoff.
    expect((await h.db.owner.pool.query("select author from mod_ship.watched where number = 701")).rows).toEqual([{ author: "ann" }]);
    // At least once a pass (the settings change's own pass may run one more).
    const left = (await h.db.owner.pool.query("select number, tries, ready_at > now() as later from mod_ship.pending order by number")).rows;
    expect(left).toEqual([{ number: 700, tries: expect.any(Number), later: true }]);
    expect(Number(left[0]?.tries)).toBeGreaterThanOrEqual(3);
  } finally {
    await h.db.owner.pool.query("alter table mod_ship.watched drop constraint no_boom");
  }
  await h.db.owner.pool.query("update mod_ship.pending set ready_at = now()");
  const last = await due(h, 72_200);
  if (!("ok" in last)) throw new Error(last.why);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending")).rows[0]?.n).toBe(0);
  expect((await h.db.owner.pool.query("select author from mod_ship.watched where number = 700")).rows).toEqual([{ author: "boom" }]);
});

test("a pending opening is retried after transient read failures instead of being dropped", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ task: "t1", checks: { state: "pending", failing: 0 }, readFails: 4 });
  const opened = { position: "75000", source: "github", kind: "pull_request.opened", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, author: "aidenhq", data: { number: 750, head: "h1" } } };
  // The event itself never reads: a failing read can't fail (and poison) it.
  const r = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [opened] }, 30_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  for (let i = 0; i < 4; i++) {
    await h.db.owner.pool.query("update mod_ship.pending set ready_at = now()");
    const pass = await due(h, 75_100 + i);
    if (!("ok" in pass)) throw new Error(pass.why);
  }
  // Each pass tried it once (the settings change's own pass may have tried it once more).
  const tried = (await h.db.owner.pool.query("select tries from mod_ship.pending")).rows;
  if (tried.length) expect(Number(tried[0]?.tries)).toBeGreaterThanOrEqual(3);
  await h.db.owner.pool.query("update mod_ship.pending set ready_at = now()");
  const last = await due(h, 75_200);
  if (!("ok" in last)) throw new Error(last.why);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending")).rows[0]?.n).toBe(0);
  expect((await h.db.owner.pool.query("select state from mod_ship.adoptions where number = 750")).rows).toEqual([{ state: "active" }]);
});

test("a fix task's start makes its PR due; a read that fails backs the PR off, and the next one ends the task of a PR closed meanwhile", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ state: "closed", readFails: 1, checks: { state: "pending", failing: 0 } });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) values ($1, 760, 'active', 'task', 'h1')", [REPO]);
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, task, filed) values ('ship:fix:760', $1, 760, 'h1', 't-start', true)", [REPO]);
  const started = await h.host.workers.invoke("ship", "subscriber:ship.on_task", { events: [{ position: "76000", kind: "attempt.started", taskId: "t-start", body: { markers: [] } }] }, 30_000, {});
  if (!("ok" in started)) throw new Error(started.why);
  expect((await h.db.owner.pool.query("select next_at <= now() as due from mod_ship.adoptions where number = 760")).rows).toEqual([{ due: true }]);
  const first = await due(h, 76_100);
  if (!("ok" in first)) throw new Error(first.why);
  expect((await h.db.owner.pool.query("select a.fails, a.next_at > now() as later, f.ended from mod_ship.adoptions a join mod_ship.fixes f on f.number = a.number where a.number = 760")).rows).toEqual([{ fails: 1, later: true, ended: false }]);
  await h.db.owner.pool.query("update mod_ship.adoptions set next_at = now() where number = 760");
  const second = await due(h, 76_200);
  if (!("ok" in second)) throw new Error(second.why);
  expect((await h.db.owner.pool.query("select a.state, f.ended from mod_ship.adoptions a join mod_ship.fixes f on f.number = a.number where a.number = 760")).rows).toEqual([{ state: "closed", ended: true }]);
});

test("the closing words of a quiet PR's watch are owed by the event path and sent by the work pass, once", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { quiet_pr_days: 7 } } });
  await h.db.owner.pool.query("insert into mod_ship.watched (repo, number, author, draft, activity, closing_at, close_by) values ($1, 77, 'zed', false, now(), now(), now())", [REPO]);
  const closed = { position: "80000", source: "github", kind: "pull_request.closed", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { number: 77, merged: false } } };
  const ev = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [closed] }, 30_000, {});
  if (!("ok" in ev)) throw new Error(ev.why);
  const kinds = (v: unknown) => (Array.isArray(v) ? v : []).map((e) => (typeof e === "object" && e !== null && "kind" in e ? e.kind : undefined));
  expect(kinds(ev.value)).not.toContain("call");
  expect(kinds(ev.value)).toContain("emit");
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.owed_calls")).rows[0]?.n).toBe(1);
  // A redelivery owes nothing more and returns no call either.
  const again = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [closed] }, 30_000, {});
  if (!("ok" in again)) throw new Error(again.why);
  expect(kinds(again.value)).not.toContain("call");
  const pass = await due(h, 80_001);
  if (!("ok" in pass)) throw new Error(pass.why);
  const calls = (Array.isArray(pass.value) ? pass.value : []).filter((e) => typeof e === "object" && e !== null && "kind" in e && e.kind === "call");
  expect(calls).toHaveLength(1);
  expect(JSON.stringify(calls[0])).toContain("Closing: no activity since the reminder");
  expect(JSON.stringify(calls[0])).toContain('"of":["80000"]');
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.owed_calls")).rows[0]?.n).toBe(0);
});
