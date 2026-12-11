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

const due = (h: ShipWorld, position: number, deadlineMs = 30_000) => h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: String(position), source: "ship", kind: "ship.due", actor: { kind: "system" }, body: {} }] }, deadlineMs, {});
const emits = (v: unknown) => (Array.isArray(v) ? v : []).filter((e) => typeof e === "object" && e !== null && "kind" in e && e.kind === "emit").length;
/** The repos a pass swept, from its `branch_delete` calls. */
const swept = (v: unknown) =>
  (Array.isArray(v) ? v : []).flatMap((e) => {
    if (typeof e !== "object" || e === null || !("kind" in e) || e.kind !== "call" || !("tool" in e) || e.tool !== "branch_delete" || !("args" in e)) return [];
    const args = z.record(z.string(), z.unknown()).safeParse(e.args);
    return args.success && typeof args.data["repo"] === "string" ? [args.data["repo"]] : [];
  });
/** The review threads a pass returned calls to resolve. */
const resolved = (v: unknown) =>
  (Array.isArray(v) ? v : []).filter((e) => typeof e === "object" && e !== null && "kind" in e && e.kind === "call" && "tool" in e && e.tool === "pr_resolve_thread");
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
  // The duty is left due (its `wait_until` has passed), so the continuation reaches the PRs this pass left.
  expect((await h.db.owner.pool.query("select wait_until <= now() as due from mod_ship.duties where name = 'quiet'")).rows).toEqual([{ due: true }]);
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
  // A branch deletion is a slow vendor write: a 17 s call files two of them, so the 12 repositories take several passes.
  const seen: string[] = [];
  for (let pass = 0; pass < 8; pass++) {
    // A deferred duty waits out its backoff before the next tick may continue it (the journey is the cursor, not the wait).
    if (pass > 0) await h.db.owner.pool.query("update mod_ship.duties set wait_until = now() - interval '1 second' where name = 'sweep'");
    const r = await tick(75_000 + pass);
    if (!("ok" in r)) throw new Error(r.why);
    const got = swept(r.value);
    expect(got.length).toBeGreaterThan(0);
    expect(got.length).toBeLessThan(repos.length);
    // Each pass resumes at the first repository the last did not reach, never at the first sorted one again.
    expect(got.filter((repo) => seen.includes(repo))).toEqual([]);
    seen.push(...got);
    const cursor = (await h.db.owner.pool.query("select repo from mod_ship.sweep_cursor")).rows;
    if (!cursor.length) break;
    expect(cursor).toEqual([{ repo: repos[seen.length] }]);
  }
  expect(new Set(seen)).toEqual(new Set(repos));
  expect((await h.db.owner.pool.query("select 1 from mod_ship.sweep_cursor")).rows).toHaveLength(0);
});

test("a pass that stops its quiet scan partway still runs the branch sweep", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { quiet_pr_days: 7 }, "acme/one": "cautious", "acme/two": "cautious" } });
  await h.facts({ checks: { state: "red", failing: 1 } });
  const numbers = Array.from({ length: 10 }, (_, k) => 900 + k);
  await h.db.owner.pool.query("insert into mod_ship.watched (repo, number, author, draft, activity) select $1, n, 'zed', false, now() - interval '8 days' from unnest($2::int[]) as n", [REPO, numbers]);
  // The quiet scan takes half the pass first; the branch sweep still gets enough of the rest for one 5 s deletion.
  const first = await h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: "75500", source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] }, 24_000, {});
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
  expect((await h.db.owner.pool.query("select a.fails, a.next_at > now() as later, f.run = 'ended' as ended from mod_ship.adoptions a join mod_ship.fixes f on f.number = a.number where a.number = 760")).rows).toEqual([{ fails: 1, later: true, ended: false }]);
  await h.db.owner.pool.query("update mod_ship.adoptions set next_at = now() where number = 760");
  const second = await due(h, 76_200);
  if (!("ok" in second)) throw new Error(second.why);
  expect((await h.db.owner.pool.query("select a.state, f.run = 'ended' as ended from mod_ship.adoptions a join mod_ship.fixes f on f.number = a.number where a.number = 760")).rows).toEqual([{ state: "closed", ended: true }]);
});

test("the closing words of a quiet PR follow its close's delivered outcome, once; the feed's close only ends the watch", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { quiet_pr_days: 7 } } });
  await h.db.owner.pool.query("insert into mod_ship.watched (repo, number, author, draft, activity, closing_at, close_by) values ($1, 77, 'zed', false, now(), now(), now())", [REPO]);
  const closed = { position: "80000", source: "github", kind: "pull_request.closed", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { number: 77, merged: false } } };
  const ev = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [closed] }, 30_000, {});
  if (!("ok" in ev)) throw new Error(ev.why);
  const calls = (v: unknown) => (Array.isArray(v) ? v : []).filter((e) => typeof e === "object" && e !== null && "kind" in e && e.kind === "call");
  expect(calls(ev.value)).toEqual([]);
  expect((await h.db.owner.pool.query("select 1 from mod_ship.watched where number = 77")).rows).toEqual([]);
  const outcome = (position: string, result: string) => h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position, source: "ship", kind: "call.outcome", actor: { kind: "system" }, body: { position: "1", ref: `quiet-close:${REPO}#77`, connection: "github", tool: "pr_close", outcome: result } }] }, 30_000, {});
  const refused = await outcome("80001", "refused");
  if (!("ok" in refused)) throw new Error(refused.why);
  expect(calls(refused.value)).toEqual([]);
  const landed = await outcome("80002", "delivered");
  if (!("ok" in landed)) throw new Error(landed.why);
  expect(calls(landed.value)).toHaveLength(1);
  expect(JSON.stringify(calls(landed.value)[0])).toContain("Closing: no activity since the reminder");
  // A redelivery of the same outcome returns the same one note.
  const again = await outcome("80002", "delivered");
  if (!("ok" in again)) throw new Error(again.why);
  expect(calls(again.value)).toEqual(calls(landed.value));
});

// The work pass's own deadline: a read that will not finish is cut and its PR (or duty) left due for the next pass, never failed
// and never left to run the whole handler over the kernel's deadline.
test("a pass whose first facts read is slow answers inside its deadline, keeps the PR's intent and leaves it due with one next pass", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "pending", failing: 0 }, readDelayMs: 5_000 });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, handed_by, next_at) values ($1, 810, 'active', 'label', 'h1', 'maya', now())", [REPO]);
  const event = { position: "81001", kind: "check_run.completed", body: { resource: REPO, data: { prs: [810], head: "h1" } } };
  await h.db.owner.pool.query("insert into mod_ship.pending (position, repo, number, kind, body) values ('81001', $1, 810, 'event', $2)", [REPO, JSON.stringify(event)]);
  // A 6 s call gives the pass 1 s of reads: the 5 s stand-in read is cut, and the handler still answers.
  const first = await due(h, 81_000, 6_000);
  if (!("ok" in first)) throw new Error(first.why);
  expect(emits(first.value)).toBe(1);
  // Nothing of the deferred PR was kept: its transaction rolled back, so the intent is still pending and the PR is still due.
  expect((await h.db.owner.pool.query("select deferrals, next_at <= now() as due from mod_ship.adoptions where number = 810")).rows).toEqual([{ deferrals: 1, due: true }]);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = 810")).rows[0]?.n).toBe(1);
  // The next pass, with the read fast again, takes the intent and rounds the PR.
  await h.facts({ checks: { state: "pending", failing: 0 } });
  const next = await due(h, 81_001);
  if (!("ok" in next)) throw new Error(next.why);
  expect(emits(next.value)).toBe(0);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = 810")).rows[0]?.n).toBe(0);
  expect((await h.db.owner.pool.query("select deferrals, next_at > now() as later from mod_ship.adoptions where number = 810")).rows).toEqual([{ deferrals: 0, later: true }]);
});

test("a round whose second read is slow is deferred whole, and the next pass rounds it", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "green", failing: 0 }, fork: true, canModify: true });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, head_repo, fork, can_modify, next_at) values ($1, 820, 'active', 'label', 'h1', 'zed/api', true, true, now())", [REPO]);
  await h.db.owner.pool.query("insert into mod_ship.asks (repo, number, head, kind) values ($1, 820, 'h1', 'fork_review')", [REPO]);
  await h.db.owner.pool.query(`update "mod_code_review".answers set f = $1`, [JSON.stringify({ runs: [{ head: "h1", status: "running" }], delayMs: 5_000 })]);
  const first = await due(h, 82_000, 6_000);
  if (!("ok" in first)) throw new Error(first.why);
  expect(emits(first.value)).toBe(1);
  expect((await h.db.owner.pool.query("select a.deferrals, k.landed from mod_ship.adoptions a join mod_ship.asks k on k.number = a.number where a.number = 820")).rows).toEqual([{ deferrals: 1, landed: false }]);
  // The next pass, with the review read fast again, lands the review and finishes the round.
  await h.db.owner.pool.query(`update "mod_code_review".answers set f = $1`, [JSON.stringify({ runs: [{ head: "h1", status: "running" }] })]);
  const next = await due(h, 82_001);
  if (!("ok" in next)) throw new Error(next.why);
  expect(emits(next.value)).toBe(0);
  expect((await h.db.owner.pool.query("select a.deferrals, k.landed from mod_ship.adoptions a join mod_ship.asks k on k.number = a.number where a.number = 820")).rows).toEqual([{ deferrals: 0, landed: true }]);
});

test("a two-event batch yields between events once the delivery's reserve is gone, even when the first event returned nothing", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "pending", failing: 0 } });
  const events = [83_000, 83_001].map((position) => ({ position: String(position), source: "ship", kind: "ship.due", actor: { kind: "system" }, body: {} }));
  const first = await h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events }, 4_500, {});
  // The first event is stored (it owed nothing); the second waits for a call with room, rather than starting with none.
  expect("ok" in first).toBe(false);
  expect("retryAt" in first).toBe(true);
  expect((await h.db.owner.pool.query("select position from mod_ship.deliveries order by position")).rows).toEqual([{ position: "83000" }]);
  const retry = await h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events }, 30_000, {});
  if (!("ok" in retry)) throw new Error(retry.why);
  expect((await h.db.owner.pool.query("select position from mod_ship.deliveries order by position")).rows).toEqual([{ position: "83000" }, { position: "83001" }]);
});

test("a second event's pass counts the calls the first already returned, so a batch never files more than its one call", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "green", failing: 0 } });
  const numbers = Array.from({ length: 8 }, (_, k) => 880 + k);
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, handed_by, next_at) select $1, n, 'active', 'label', 'h1', 'maya', now() from unnest($2::int[]) as n", [REPO, numbers]);
  const events = [88_000, 88_001].map((position) => ({ position: String(position), source: "ship", kind: "ship.due", actor: { kind: "system" }, body: {} }));
  // A 40 s call holds 35 s of merges (its 5 s reserve aside): the first event returns seven, and the second starts with those
  // seven already reserved, so it admits no more rather than returning fourteen at forty-five seconds each to file.
  const r = await h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events }, 40_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  const merges = (Array.isArray(r.value) ? r.value : []).filter((e) => typeof e === "object" && e !== null && "kind" in e && e.kind === "call" && "tool" in e && e.tool === "pr_merge");
  expect(merges.length).toBeGreaterThan(0);
  expect(merges.length).toBeLessThanOrEqual(7);
  expect((await h.db.owner.pool.query("select position from mod_ship.deliveries where position in ('88000', '88001') order by position")).rows).toEqual([{ position: "88000" }, { position: "88001" }]);
}, 60_000);

test("a pass that has already reserved merge time starts no later read, so its earlier calls still fit before the deadline", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "pending", failing: 0 }, readDelayMs: 30_000 });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, handed_by, next_at) values ($1, 890, 'active', 'label', 'h1', 'maya', now())", [REPO]);
  // Four merges from an earlier delivery of this pass are 20 s of filing time already reserved. A 30 s call cuts its reads at 25 s,
  // so this PR's read stops at 5 s: past that it would eat the room the four merges need and leave them past the deadline.
  const prior = [990_000, 990_001, 990_002, 990_003].map((n) => ({ position: "89000|acme/api#999", kind: "call", connection: "github", tool: "pr_merge", args: { repo: REPO, number: n } }));
  await h.db.owner.pool.query("insert into mod_ship.deliveries (position, effects) values ($1, $2)", ["89000|acme/api#999", JSON.stringify(prior)]);
  const started = Date.now();
  const r = await due(h, 89_000, 30_000);
  if (!("ok" in r)) throw new Error(r.why);
  expect(Date.now() - started).toBeLessThan(15_000);
  expect((await h.db.owner.pool.query("select deferrals from mod_ship.adoptions where number = 890")).rows).toEqual([{ deferrals: 1 }]);
}, 60_000);

test("a sweep page the pass cannot finish leaves its cursor at that repository and resumes there", async () => {
  h = await fresh();
  const repos = ["acme/one", "acme/two"];
  await h.setting("ship", { defaults: "cautious", repos: Object.fromEntries(repos.map((r) => [r, "cautious"])) });
  await h.facts({ checks: { state: "pending", failing: 0 }, sweepDelayMs: 5_000 });
  const tick = (position: number, deadlineMs: number) =>
    h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: String(position), source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] }, deadlineMs, {});
  const first = await tick(84_000, 6_000);
  if (!("ok" in first)) throw new Error(first.why);
  expect(emits(first.value)).toBe(1);
  // The cut page is not passed: the cursor stays at the repository it could not read, its page unadvanced.
  expect((await h.db.owner.pool.query("select repo, page from mod_ship.sweep_cursor")).rows).toEqual([{ repo: "acme/one", page: null }]);
  await h.facts({ checks: { state: "pending", failing: 0 } });
  const next = await tick(84_001, 20_000);
  if (!("ok" in next)) throw new Error(next.why);
  expect(new Set(swept(next.value))).toEqual(new Set(repos));
  expect((await h.db.owner.pool.query("select 1 from mod_ship.sweep_cursor")).rows).toHaveLength(0);
});

test("a round's thread resolutions are paged by the filing time the pass has left, so a full page never defers them forever", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  const threads = Array.from({ length: 35 }, (_, k) => ({ id: `T${k}`, comment: 1000 + k }));
  await h.facts({ checks: { state: "green", failing: 0 }, holds: "pass", threads, head: "h2" });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, handed_by, generation, next_at) values ($1, 830, 'active', 'label', 'h1', 'maya', 0, now())", [REPO]);
  // One fix answered every thread at the earlier head and its push landed: they are Ship's to resolve.
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, threads, filed, run, pushed) values ($1, $2, 830, 'h1', 0, $3, true, 'ended', 'h2')", [
    "ship:fix:review:830-0-0", REPO, JSON.stringify(threads.map((t) => t.comment)),
  ]);
  const first = await due(h, 87_000);
  if (!("ok" in first)) throw new Error(first.why);
  // A page that fits the rest of the pass (its own note kept), not all 30 calls over a deadline already spent: the PR waits on its
  // resolve and asks for no continuation, instead of being deferred and retrying the same over-full page forever.
  expect(resolved(first.value).length).toBeGreaterThan(0);
  expect(resolved(first.value).length).toBeLessThanOrEqual(30);
  expect(emits(first.value)).toBe(0);
  expect((await h.db.owner.pool.query("select deferrals, wait_code from mod_ship.adoptions where number = 830")).rows).toEqual([{ deferrals: 0, wait_code: "resolving" }]);
  // The next round once its wait is up pages the rest: the thread work keeps moving.
  await h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '11 minutes' where number = 830 and kind = 'resolve'");
  await h.db.owner.pool.query("update mod_ship.adoptions set next_at = now() where number = 830");
  const next = await due(h, 87_001);
  if (!("ok" in next)) throw new Error(next.why);
  expect(resolved(next.value).length).toBeGreaterThan(0);
  expect((await h.db.owner.pool.query("select deferrals from mod_ship.adoptions where number = 830")).rows).toEqual([{ deferrals: 0 }]);
});

test("a repair check launched in a pass that is then cut keeps its row, so the next pass reads it instead of starting another", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "green", failing: 0 }, dirty: true });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, handed_by, next_at) values ($1, 850, 'active', 'label', 'h1', 'maya', now())", [REPO]);
  // Four stored 1 s calls from an earlier delivery spend all but about a second of the pass's filing time: the PR is still admitted,
  // and its own 1 s note no longer fits. The pass cut rolls the round's transaction back after the check was launched.
  const prior = [999_000, 999_001, 999_002, 999_003].map((n) => ({ position: "86000|acme/api#999", kind: "call", connection: "github", tool: "pr_note", args: { repo: REPO, number: n, body: "prior" } }));
  await h.db.owner.pool.query("insert into mod_ship.deliveries (position, effects) values ($1, $2)", ["86000|acme/api#999", JSON.stringify(prior)]);
  const first = await due(h, 86_000, 10_000);
  if (!("ok" in first)) throw new Error(first.why);
  // The launch is a write that is never cancelled: its row committed outside the PR's rolled-back transaction.
  expect(h.checks.runs).toHaveLength(1);
  expect((await h.db.owner.pool.query("select phase, attempt from mod_ship.repairs where number = 850")).rows).toEqual([{ phase: "check", attempt: 1 }]);
  // The next pass finds the running check and launches nothing; the PR waits for it.
  const next = await due(h, 86_001);
  if (!("ok" in next)) throw new Error(next.why);
  expect(h.checks.runs).toHaveLength(1);
  expect((await h.db.owner.pool.query("select wait_code from mod_ship.adoptions where number = 850")).rows).toEqual([{ wait_code: "repair" }]);
});

test("a cut before a PR is adopted backs off its intent, so it does not ask for a pass again at once", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "pending", failing: 0 }, readDelayMs: 5_000 });
  const opening = { position: "88000", source: "github", kind: "pull_request.labeled", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { number: 860, label: "ship", actor: "maya" } } };
  await h.db.owner.pool.query("insert into mod_ship.pending (position, repo, number, kind, body) values ('88000', $1, 860, 'event', $2)", [REPO, JSON.stringify(opening)]);
  const first = await due(h, 88_000, 6_000);
  if (!("ok" in first)) throw new Error(first.why);
  expect(emits(first.value)).toBe(1);
  // The hand-off rolled back, so there is no row to hold the deferral: the intent itself waits out a backoff.
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.adoptions where number = 860")).rows[0]?.n).toBe(0);
  expect((await h.db.owner.pool.query("select tries, ready_at > now() as later from mod_ship.pending where number = 860")).rows).toEqual([{ tries: 1, later: true }]);
  // The pass the first one asked for finds nothing due, instead of starting the same slow hand-off again.
  const next = await due(h, 88_001, 6_000);
  if (!("ok" in next)) throw new Error(next.why);
  expect(emits(next.value)).toBe(0);
});

test("a first cut moves an old future next_at to now, so a new intent is retried by the next pass", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "pending", failing: 0 }, readDelayMs: 5_000 });
  // The PR is waiting an hour for its round, but an intent recorded since is due now and must not wait out that hour after a cut.
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, handed_by, next_at) values ($1, 870, 'active', 'label', 'h1', 'maya', now() + interval '1 hour')", [REPO]);
  const event = { position: "88100", kind: "check_run.completed", body: { resource: REPO, data: { prs: [870], head: "h1" } } };
  await h.db.owner.pool.query("insert into mod_ship.pending (position, repo, number, kind, body) values ('88100', $1, 870, 'event', $2)", [REPO, JSON.stringify(event)]);
  const first = await due(h, 88_100, 6_000);
  if (!("ok" in first)) throw new Error(first.why);
  expect((await h.db.owner.pool.query("select deferrals, next_at <= now() as due from mod_ship.adoptions where number = 870")).rows).toEqual([{ deferrals: 1, due: true }]);
  // The next pass takes the intent again (and is cut again), rather than skipping the PR for the whole ordinary wait.
  const next = await due(h, 88_101, 6_000);
  if (!("ok" in next)) throw new Error(next.why);
  expect(emits(next.value)).toBe(1);
  expect((await h.db.owner.pool.query("select deferrals, next_at > now() as later from mod_ship.adoptions where number = 870")).rows).toEqual([{ deferrals: 2, later: true }]);
});

test("repeated deferral of a PR waits out next_at instead of asking for an immediate pass forever", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "pending", failing: 0 }, readDelayMs: 5_000 });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, handed_by, next_at) values ($1, 840, 'active', 'label', 'h1', 'maya', now())", [REPO]);
  // An intent recorded before the first cut: a deferred PR must wait out its backoff even though that intent is still due.
  const intent = { position: "84900", kind: "check_run.completed", body: { resource: REPO, data: { prs: [840], head: "h1" } } };
  await h.db.owner.pool.query("insert into mod_ship.pending (position, repo, number, kind, body) values ('84900', $1, 840, 'event', $2)", [REPO, JSON.stringify(intent)]);
  const one = await due(h, 85_000, 6_000);
  if (!("ok" in one)) throw new Error(one.why);
  // The first cut leaves the PR due now, so one more pass tries it; the intent rolled back with it.
  expect((await h.db.owner.pool.query("select deferrals, next_at <= now() as due from mod_ship.adoptions where number = 840")).rows).toEqual([{ deferrals: 1, due: true }]);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = 840")).rows[0]?.n).toBe(1);
  const two = await due(h, 85_001, 6_000);
  if (!("ok" in two)) throw new Error(two.why);
  // The second cut backs the PR off: the next pass a pass asks for finds nothing and asks for nothing more.
  expect((await h.db.owner.pool.query("select deferrals, next_at > now() as later from mod_ship.adoptions where number = 840")).rows).toEqual([{ deferrals: 2, later: true }]);
  const asked = (await h.asked()).length;
  const three = await due(h, 85_002);
  if (!("ok" in three)) throw new Error(three.why);
  expect(emits(three.value)).toBe(0);
  expect((await h.asked()).length).toBe(asked);
  // The still-due intent did not cut the backoff: the pass did not touch the PR at all.
  expect((await h.db.owner.pool.query("select deferrals from mod_ship.adoptions where number = 840")).rows).toEqual([{ deferrals: 2 }]);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = 840")).rows[0]?.n).toBe(1);
});

test("an event of a PR backing off wakes no pass, and an event of a due PR still does", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "pending", failing: 0 } });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, handed_by) values ($1, 830, 'active', 'label', 'h1', 'maya'), ($1, 831, 'active', 'label', 'h1', 'maya')", [REPO]);
  // 830's earlier intent failed and waits out its backoff; its events queue behind it.
  await h.db.owner.pool.query("insert into mod_ship.pending (position, repo, number, kind, body, tries, ready_at) values ('83000', $1, 830, 'event', '{}', 2, now() + interval '1 hour')", [REPO]);
  const event = (position: string, n: number) => ({ position, source: "github", kind: "check_run.completed", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { prs: [n], head: "h1" } } });
  const backed = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [event("83001", 830)] }, 30_000, {});
  if (!("ok" in backed)) throw new Error(backed.why);
  expect(emits(backed.value)).toBe(0);
  const live = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [event("83002", 831)] }, 30_000, {});
  if (!("ok" in live)) throw new Error(live.why);
  expect(emits(live.value)).toBe(1);
});
