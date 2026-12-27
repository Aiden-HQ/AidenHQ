import { expect, setSystemTime, spyOn, test } from "bun:test";
import { EVENT_BUDGET_MS, PASS_RESERVE_MS, retryAtOf, z, type HostApi } from "@aidenhq/core-sdk";
import { sharedWorld } from "../../../test/shared-world.ts";
import { strictModuleApi } from "../../../test/module-strict.ts";
import { until } from "../../../test/until.ts";
import { handle } from "../src/worker.ts";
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
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) select $1, n, 'active', 'label', 'h1' from unnest($2::int[]) as n", [REPO, numbers]);
  await dueAt(h, numbers, "null");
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
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.due where next_at <= now()")).rows[0]?.n).toBe(PRS);
  // The pass reads each PR once and rounds it.
  const pass = await h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: String(pos++), source: "ship", kind: "ship.due", actor: { kind: "system" }, body: {} }] }, 30_000, {});
  if (!("ok" in pass)) throw new Error(pass.why);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.due where next_at <= now()")).rows[0]?.n).toBe(0);
  const read = (await h.asked()).slice(before).map((a) => Number(a.number));
  expect([...new Set(read)].sort()).toEqual(numbers);
});

const due = (h: ShipWorld, position: number, deadlineMs = 30_000) => h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: String(position), source: "ship", kind: "ship.due", actor: { kind: "system" }, body: {} }] }, deadlineMs, {});
/** When the work pass next takes each PR (an SQL time), as its `due` row. */
const dueAt = (x: ShipWorld, numbers: number[], at = "now()") => x.db.owner.pool.query(`insert into mod_ship.due (repo, number, next_at) select $1, n, ${at} from unnest($2::int[]) as n on conflict (repo, number) do update set next_at = excluded.next_at`, [REPO, numbers]);
const dueRow = async (x: ShipWorld, n: number) => (await x.db.owner.pool.query("select tries, cuts, next_at <= now() as due from mod_ship.due where number = $1", [n])).rows[0];
const emits = (v: unknown) => (Array.isArray(v) ? v : []).filter((e) => typeof e === "object" && e !== null && "kind" in e && e.kind === "emit").length;
/** The `ship.due` a pass asks for. */
const dueAsked = (v: unknown) =>
  (Array.isArray(v) ? v : []).filter((e) => typeof e === "object" && e !== null && "kind" in e && e.kind === "emit" && "event" in e && e.event === "ship.due");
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
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) select $1, n, 'active', 'label', 'h1' from unnest($2::int[]) as n", [REPO, numbers]);
  await dueAt(h, numbers);
  const first = await due(h, 70_000);
  if (!("ok" in first)) throw new Error(first.why);
  expect(emits(first.value)).toBe(1);
  const second = await due(h, 70_001);
  if (!("ok" in second)) throw new Error(second.why);
  expect(emits(second.value)).toBe(0);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.due where next_at <= now()")).rows[0]?.n).toBe(0);
});

test("a PR whose reads outlast the pass is cut, not failed: the PRs behind it are rounded next, and repeated cuts back it off", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  // The oldest due PR's reads outlast the whole call; it would sort first on every pass.
  await h.facts({ checks: { state: "pending", failing: 0 }, slowFor: 600, slowMs: 40_000 });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) select $1, n, 'active', 'label', 'h1' from unnest($2::int[]) as n", [REPO, [600, 601, 602]]);
  await dueAt(h, [600], "now() - interval '1 hour'");
  await dueAt(h, [601, 602]);
  // The pass keeps a 5 s reserve of its call (PASS_RESERVE_MS), so a 6 s call gives its reads 1 s: the 40 s read is cut then.
  const deadlineMs = 6_000;
  const started = Date.now();
  const first = await h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: "71000", source: "ship", kind: "ship.due", actor: { kind: "system" }, body: {} }] }, deadlineMs, {});
  if (!("ok" in first)) throw new Error(first.why);
  // The pass returned inside its call, its slow read cut, and asked for the next pass.
  expect(Date.now() - started).toBeLessThan(deadlineMs);
  expect(emits(first.value)).toBe(1);
  expect(await dueRow(h, 600)).toEqual({ tries: 0, cuts: 1, due: true });
  // The next pass rounds the PRs behind it first, and the cut PR again: cut twice, it backs off.
  // The continuation has its own budget (3 s of room), so a loaded runner still rounds 601 and 602 before the slow read is cut again.
  const second = await due(h, 71_001, 8_000);
  if (!("ok" in second)) throw new Error(second.why);
  expect((await h.db.owner.pool.query("select number from mod_ship.due where next_at <= now() order by number")).rows).toEqual([]);
  expect(await dueRow(h, 600)).toEqual({ tries: 0, cuts: 2, due: false });
  expect((await h.db.owner.pool.query("select number from mod_ship.adoptions where number in (601, 602) and wait_code is not null order by number")).rows).toEqual([{ number: 601 }, { number: 602 }]);
});

test("a pass with more quiet work than its call allows returns what it reached, asks for the next and stops inside the deadline", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { quiet_pr_days: 7 } } });
  // Each PR's read takes 300 ms: a 7 s call's 2 s of room reaches a few.
  await h.facts({ checks: { state: "red", failing: 1 }, readDelayMs: 300 });
  const numbers = Array.from({ length: 30 }, (_, k) => 800 + k);
  await h.db.owner.pool.query("insert into mod_ship.watched (repo, number, author, draft, activity) select $1, n, 'zed', false, now() - interval '8 days' from unnest($2::int[]) as n", [REPO, numbers]);
  const tick = (position: number, deadlineMs = 7_000) => h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: String(position), source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] }, deadlineMs, {});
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
  expect(dueAsked(short.value)).toHaveLength(1);
  // The cut pass leaves the duty deferred; the next tick with room continues it and nudges PRs the earlier ticks did not.
  expect((await h.db.owner.pool.query("select wait_until is not null as deferred from mod_ship.duties where name = 'quiet'")).rows).toEqual([{ deferred: true }]);
  await h.db.owner.pool.query("update mod_ship.duties set wait_until = now() - interval '1 second' where name = 'quiet'");
  const after = await tick(74_003);
  if (!("ok" in after)) throw new Error(after.why);
  const already = new Set([...reached, ...next]);
  expect(nudged(after.value).filter((n) => !already.has(n)).length).toBeGreaterThan(0);
  expect(dueAsked(after.value)).toHaveLength(1);
});

test("a branch sweep a short call cuts short resumes at the repository it did not reach", async () => {
  h = await fresh();
  const repos = Array.from({ length: 12 }, (_, k) => `acme/r${String(k).padStart(2, "0")}`);
  await h.setting("ship", { defaults: "cautious", repos: Object.fromEntries(repos.map((r) => [r, "cautious"])) });
  // Each repository's sweep page takes 250 ms: a 6.5 s call's 1.5 s of room reaches a few, so the 12 take several passes.
  await h.facts({ checks: { state: "pending", failing: 0 }, sweepDelayMs: 250 });
  const tick = (position: number) =>
    h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: String(position), source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] }, 6_500, {});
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
  // Each quiet PR's read takes 300 ms: ten of them would take the whole call's 3 s of room.
  await h.facts({ checks: { state: "red", failing: 1 }, readDelayMs: 300 });
  const numbers = Array.from({ length: 10 }, (_, k) => 900 + k);
  await h.db.owner.pool.query("insert into mod_ship.watched (repo, number, author, draft, activity) select $1, n, 'zed', false, now() - interval '8 days' from unnest($2::int[]) as n", [REPO, numbers]);
  // The quiet scan takes its half of the pass first; the branch sweep gets the rest.
  const first = await h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: "75500", source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] }, 8_000, {});
  if (!("ok" in first)) throw new Error(first.why);
  expect(nudged(first.value).length).toBeGreaterThan(0);
  expect(nudged(first.value).length).toBeLessThan(numbers.length);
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

test("a paused Ship's pass leaves its intent waiting; a repo it no longer works drops it without adopting", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ task: "t1", checks: { state: "pending", failing: 0 } });
  const opened = (n: number, position: number) => ({ position: String(position), source: "github", kind: "pull_request.opened", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, author: "aidenhq", data: { number: n, head: "h1" } } });
  await h.setting("ship_paused", true);
  const paused = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [opened(610, 71_500)] }, 30_000, {});
  if (!("ok" in paused)) throw new Error(paused.why);
  // The event path only queues the opening and asks for the pass, which applies the kill switch.
  expect(emits(paused.value)).toBe(1);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = 610")).rows[0]?.n).toBe(1);
  const held = await due(h, 71_501);
  if (!("ok" in held)) throw new Error(held.why);
  expect(emits(held.value)).toBe(0);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = 610")).rows[0]?.n).toBe(1);
  await h.setting("ship_paused", false);
  await due(h, 71_502);
  expect((await h.db.owner.pool.query("select state, via from mod_ship.adoptions where number = 610")).rows).toEqual([{ state: "active", via: "task" }]);
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: { enabled: false } } });
  const disabled = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [opened(611, 71_503)] }, 30_000, {});
  if (!("ok" in disabled)) throw new Error(disabled.why);
  expect(emits(disabled.value)).toBe(1);
  await due(h, 71_504);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = 611")).rows[0]?.n).toBe(0);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.adoptions where number = 611")).rows[0]?.n).toBe(0);
});

test("a paused PR's later close drains behind a held hand-off, ending its fixes and dropping the hand-off", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) values ($1, 620, 'active', 'label', 'h1')", [REPO]);
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, run) values ('ship:fix:620', $1, 620, 'h1', 1, 'idle')", [REPO]);
  await h.setting("ship_paused", true);
  const handoff = { position: "72001", source: "github", kind: "pull_request.labeled", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { number: 620, label: "ship", actor: "maya" } } };
  const closed = { position: "72002", source: "github", kind: "pull_request.closed", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { number: 620, merged: false } } };
  const fed = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [handoff, closed] }, 30_000, {});
  if (!("ok" in fed)) throw new Error(fed.why);
  const r = await due(h, 72_100);
  if (!("ok" in r)) throw new Error(r.why);
  expect((await h.db.owner.pool.query("select state, generation from mod_ship.adoptions where number = 620")).rows).toEqual([{ state: "closed", generation: 1 }]);
  expect((await h.db.owner.pool.query("select run from mod_ship.fixes where number = 620")).rows).toEqual([{ run: "ended" }]);
  expect((await h.db.owner.pool.query("select position from mod_ship.pending where number = 620")).rows).toEqual([]);
  // Resuming does not re-adopt it: the closed PR's held hand-off was dropped with the close.
  await h.setting("ship_paused", false);
  await due(h, 72_101);
  expect((await h.db.owner.pool.query("select state, generation from mod_ship.adoptions where number = 620")).rows).toEqual([{ state: "closed", generation: 1 }]);
});

test("a paused PR's later stop drains behind a held hand-off, which stays queued but does not adopt on resume", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ task: "t1", checks: { state: "pending", failing: 0 } });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) values ($1, 630, 'active', 'label', 'h1')", [REPO]);
  await h.setting("ship_paused", true);
  const handoff = { position: "73001", source: "github", kind: "pull_request.labeled", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { number: 630, label: "ship", actor: "maya" } } };
  const stop = { position: "73002", source: "github", kind: "pull_request.labeled", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { number: 630, label: "ship:stop", actor: "maya" } } };
  const fed = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [handoff, stop] }, 30_000, {});
  if (!("ok" in fed)) throw new Error(fed.why);
  const r = await due(h, 73_100);
  if (!("ok" in r)) throw new Error(r.why);
  expect((await h.db.owner.pool.query("select state from mod_ship.adoptions where number = 630")).rows).toEqual([{ state: "stopped" }]);
  expect((await h.db.owner.pool.query("select position from mod_ship.pending where number = 630")).rows).toEqual([{ position: "73001" }]);
  // On resume the held hand-off checks the stop and adopts nothing; the PR stays stopped.
  await h.setting("ship_paused", false);
  await h.facts({ task: "t1", checks: { state: "pending", failing: 0 }, labels: ["ship:stop"] });
  const resumed = await due(h, 73_101);
  if (!("ok" in resumed)) throw new Error(resumed.why);
  expect((await h.db.owner.pool.query("select state, generation from mod_ship.adoptions where number = 630")).rows).toEqual([{ state: "stopped", generation: 1 }]);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = 630")).rows[0]?.n).toBe(0);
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
      await h.db.owner.pool.query("update mod_ship.due set next_at = now() where tries > 0");
      const pass = await due(h, 72_100 + i);
      if (!("ok" in pass)) throw new Error(pass.why);
    }
    // The good opening went on in the first pass; the bad one is still there, counted, waiting out its backoff.
    expect((await h.db.owner.pool.query("select author from mod_ship.watched where number = 701")).rows).toEqual([{ author: "ann" }]);
    // At least once a pass (the settings change's own pass may run one more).
    expect((await h.db.owner.pool.query("select number from mod_ship.pending")).rows).toEqual([{ number: 700 }]);
    const left = (await h.db.owner.pool.query("select number, tries, next_at > now() as later from mod_ship.due where tries > 0 order by number")).rows;
    expect(left).toEqual([{ number: 700, tries: expect.any(Number), later: true }]);
    expect(Number(left[0]?.tries)).toBeGreaterThanOrEqual(3);
  } finally {
    await h.db.owner.pool.query("alter table mod_ship.watched drop constraint no_boom");
  }
  await h.db.owner.pool.query("update mod_ship.due set next_at = now() where number = 700");
  const last = await due(h, 72_200);
  if (!("ok" in last)) throw new Error(last.why);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending")).rows[0]?.n).toBe(0);
  expect((await h.db.owner.pool.query("select author from mod_ship.watched where number = 700")).rows).toEqual([{ author: "boom" }]);
});

test("an opening Ship does not adopt leaves no schedule behind once its intent is worked", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ task: null, author: "zed", checks: { state: "pending", failing: 0 } });
  const opened = { position: "72000", source: "github", kind: "pull_request.opened", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, author: "zed", data: { number: 601, head: "h1" } } };
  const r = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [opened] }, 30_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.due where number = 601")).rows[0]?.n).toBe(1);
  await due(h, 72_001);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.adoptions where number = 601")).rows[0]?.n).toBe(0);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = 601")).rows[0]?.n).toBe(0);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.due where number = 601")).rows[0]?.n).toBe(0);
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
    await h.db.owner.pool.query("update mod_ship.due set next_at = now() where number = 750");
    const pass = await due(h, 75_100 + i);
    if (!("ok" in pass)) throw new Error(pass.why);
  }
  // Each pass tried it once (the settings change's own pass may have tried it once more).
  const tried = (await h.db.owner.pool.query("select d.tries from mod_ship.due d join mod_ship.pending p using (repo, number)")).rows;
  if (tried.length) expect(Number(tried[0]?.tries)).toBeGreaterThanOrEqual(3);
  await h.db.owner.pool.query("update mod_ship.due set next_at = now() where number = 750");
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
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, task) values ('ship:fix:760', $1, 760, 'h1', 't-start')", [REPO]);
  const started = await h.host.workers.invoke("ship", "subscriber:ship.on_task", { events: [{ position: "76000", kind: "attempt.started", taskId: "t-start", body: { markers: [] } }] }, 30_000, {});
  if (!("ok" in started)) throw new Error(started.why);
  expect((await h.db.owner.pool.query("select next_at <= now() as due from mod_ship.due where number = 760")).rows).toEqual([{ due: true }]);
  const first = await due(h, 76_100);
  if (!("ok" in first)) throw new Error(first.why);
  expect((await h.db.owner.pool.query("select d.tries, d.next_at > now() as later, f.run = 'ended' as ended from mod_ship.due d join mod_ship.fixes f on f.number = d.number where d.number = 760")).rows).toEqual([{ tries: 1, later: true, ended: false }]);
  await h.db.owner.pool.query("update mod_ship.due set next_at = now() where number = 760");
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
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) values ($1, 810, 'active', 'label', 'h1')", [REPO]);
  await dueAt(h, [810]);
  const event = { position: "81001", kind: "check_run.completed", body: { resource: REPO, data: { prs: [810], head: "h1" } } };
  await h.db.owner.pool.query("insert into mod_ship.pending (position, repo, number, body) values ('81001', $1, 810, $2)", [REPO, JSON.stringify(event)]);
  // A 6 s call gives the pass 1 s of reads: the 5 s stand-in read is cut, and the handler still answers.
  const first = await due(h, 81_000, 6_000);
  if (!("ok" in first)) throw new Error(first.why);
  expect(emits(first.value)).toBe(1);
  // Nothing of the deferred PR was kept: its transaction rolled back, so the intent is still pending and the PR is still due.
  expect(await dueRow(h, 810)).toEqual({ tries: 0, cuts: 1, due: true });
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = 810")).rows[0]?.n).toBe(1);
  // The next pass, with the read fast again, takes the intent and rounds the PR.
  await h.facts({ checks: { state: "pending", failing: 0 } });
  const next = await due(h, 81_001);
  if (!("ok" in next)) throw new Error(next.why);
  expect(emits(next.value)).toBe(0);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = 810")).rows[0]?.n).toBe(0);
  expect(await dueRow(h, 810)).toEqual({ tries: 0, cuts: 0, due: false });
});

test("a round whose second read is slow is deferred whole, and the next pass rounds it", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "green", failing: 0 }, fork: true, canModify: true });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, head_repo, fork, can_modify) values ($1, 820, 'active', 'label', 'h1', 'zed/api', true, true)", [REPO]);
  await dueAt(h, [820]);
  await h.db.owner.pool.query("insert into mod_ship.asks (repo, number, head, kind) values ($1, 820, 'h1', 'fork_review')", [REPO]);
  await h.db.owner.pool.query(`update "mod_code_review".answers set f = $1`, [JSON.stringify({ runs: [{ head: "h1", status: "running" }], delayMs: 2_000 })]);
  const first = await due(h, 82_000, 6_000);
  if (!("ok" in first)) throw new Error(first.why);
  expect(emits(first.value)).toBe(1);
  expect((await h.db.owner.pool.query("select d.cuts, k.landed from mod_ship.due d join mod_ship.asks k on k.number = d.number where d.number = 820")).rows).toEqual([{ cuts: 1, landed: false }]);
  // The next pass, with the review read fast again, lands the review and finishes the round.
  await h.db.owner.pool.query(`update "mod_code_review".answers set f = $1`, [JSON.stringify({ runs: [{ head: "h1", status: "running" }] })]);
  const next = await due(h, 82_001);
  if (!("ok" in next)) throw new Error(next.why);
  expect(emits(next.value)).toBe(0);
  expect((await h.db.owner.pool.query("select d.cuts, k.landed from mod_ship.due d join mod_ship.asks k on k.number = d.number where d.number = 820")).rows).toEqual([{ cuts: 0, landed: true }]);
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

test("a sweep page the pass cannot finish leaves its cursor at that repository and resumes there", async () => {
  h = await fresh();
  const repos = ["acme/one", "acme/two"];
  await h.setting("ship", { defaults: "cautious", repos: Object.fromEntries(repos.map((r) => [r, "cautious"])) });
  await h.facts({ checks: { state: "pending", failing: 0 }, sweepDelayMs: 2_000 });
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

test("a round's thread resolutions go a page at a time: the PR waits on them, and the next round pages the rest", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  const threads = Array.from({ length: 35 }, (_, k) => ({ id: `T${k}`, comment: 1000 + k }));
  await h.facts({ checks: { state: "green", failing: 0 }, holds: "pass", threads, head: "h2" });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head, generation) values ($1, 830, 'active', 'label', 'h1', 0)", [REPO]);
  await dueAt(h, [830]);
  // One fix answered every thread at the earlier head and its push landed: they are Ship's to resolve.
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, threads, run, pushed) values ($1, $2, 830, 'h1', 0, $3, 'ended', 'h2')", [
    "ship:fix:review:830-0-0", REPO, JSON.stringify(threads.map((t) => t.comment)),
  ]);
  const first = await due(h, 87_000);
  if (!("ok" in first)) throw new Error(first.why);
  expect(resolved(first.value)).toHaveLength(30);
  expect(emits(first.value)).toBe(0);
  expect((await h.db.owner.pool.query("select wait_code from mod_ship.adoptions where number = 830")).rows).toEqual([{ wait_code: "resolving" }]);
  // The next round once its wait is up pages the rest: the thread work keeps moving.
  await h.db.owner.pool.query("update mod_ship.asks set at = now() - interval '11 minutes' where number = 830 and kind = 'resolve'");
  await dueAt(h, [830]);
  const next = await due(h, 87_001);
  if (!("ok" in next)) throw new Error(next.why);
  expect(resolved(next.value).length).toBeGreaterThan(0);
});

test("a repair check launched in a round that then fails keeps its row, so the next pass reads it instead of starting another", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "green", failing: 0 }, dirty: true });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) values ($1, 850, 'active', 'label', 'h1')", [REPO]);
  await dueAt(h, [850]);
  // The round fails after the launch (its wait can't be stored), so its transaction rolls back.
  await h.db.owner.pool.query("alter table mod_ship.adoptions add constraint no_repair_wait check (wait_code is distinct from 'repair')");
  try {
    const first = await due(h, 86_000);
    if (!("ok" in first)) throw new Error(first.why);
  } finally {
    await h.db.owner.pool.query("alter table mod_ship.adoptions drop constraint no_repair_wait");
  }
  // The launch is a write that is never cancelled: its row committed outside the PR's rolled-back transaction.
  expect(h.checks.runs).toHaveLength(1);
  expect((await h.db.owner.pool.query("select phase, attempt from mod_ship.repairs where number = 850")).rows).toEqual([{ phase: "check", attempt: 1 }]);
  // The next pass finds the running check and launches nothing; the PR waits for it.
  await dueAt(h, [850]);
  const next = await due(h, 86_001);
  if (!("ok" in next)) throw new Error(next.why);
  expect(h.checks.runs).toHaveLength(1);
  expect((await h.db.owner.pool.query("select wait_code from mod_ship.adoptions where number = 850")).rows).toEqual([{ wait_code: "repair" }]);
});

test("a PR cut twice, adopted or not, backs off: its intent waits, and the pass after asks for no other", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "pending", failing: 0 }, readDelayMs: 2_000 });
  // 840 is adopted with an intent waiting; 860's hand-off is an intent before any adoption.
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) values ($1, 840, 'active', 'label', 'h1')", [REPO]);
  const intent = { position: "84900", kind: "check_run.completed", body: { resource: REPO, data: { prs: [840], head: "h1" } } };
  const opening = { position: "88000", source: "github", kind: "pull_request.labeled", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { number: 860, label: "ship", actor: "maya" } } };
  await h.db.owner.pool.query("insert into mod_ship.pending (position, repo, number, body) values ('84900', $1, 840, $2), ('88000', $1, 860, $3)", [REPO, JSON.stringify(intent), JSON.stringify(opening)]);
  await dueAt(h, [840, 860], "now() + interval '1 hour'");
  for (const [i, n] of [[0, 840], [1, 860]] as const) {
    await dueAt(h, [n]);
    // A 5.5 s call gives the pass 0.5 s of reads: the first cut leaves the PR due now, so one more pass tries it.
    const one = await due(h, 85_000 + i * 10, 5_500);
    if (!("ok" in one)) throw new Error(one.why);
    expect(emits(one.value)).toBe(1);
    expect(await dueRow(h, n)).toEqual({ tries: 0, cuts: 1, due: true });
    // The second cut backs it off.
    const two = await due(h, 85_001 + i * 10, 5_500);
    if (!("ok" in two)) throw new Error(two.why);
    expect(await dueRow(h, n)).toEqual({ tries: 0, cuts: 2, due: false });
    // The pass that cut asked for one more, which finds nothing and asks for nothing more: the still-waiting intent did not cut the backoff.
    const reads = async () => (await h.asked()).filter((a) => a.number === n).length;
    const asked = await reads();
    const three = await due(h, 85_002 + i * 10);
    if (!("ok" in three)) throw new Error(three.why);
    expect(emits(three.value)).toBe(0);
    expect(await reads()).toBe(asked);
    expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = $1", [n])).rows[0]?.n).toBe(1);
  }
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.adoptions where number = 860")).rows[0]?.n).toBe(0);
});

test("an event of a PR backing off wakes no pass, and an event of a due PR still does", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "pending", failing: 0 } });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) values ($1, 830, 'active', 'label', 'h1'), ($1, 831, 'active', 'label', 'h1')", [REPO]);
  // 830's earlier intent failed and waits out its backoff; its events queue behind it.
  await h.db.owner.pool.query("insert into mod_ship.pending (position, repo, number, body) values ('83000', $1, 830, '{}')", [REPO]);
  await h.db.owner.pool.query("insert into mod_ship.due (repo, number, next_at, tries) values ($1, 830, now() + interval '1 hour', 2)", [REPO]);
  const event = (position: string, n: number) => ({ position, source: "github", kind: "check_run.completed", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { prs: [n], head: "h1" } } });
  const backed = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [event("83001", 830)] }, 30_000, {});
  if (!("ok" in backed)) throw new Error(backed.why);
  expect(emits(backed.value)).toBe(0);
  const live = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [event("83002", 831)] }, 30_000, {});
  if (!("ok" in live)) throw new Error(live.why);
  expect(emits(live.value)).toBe(1);
});

test("ship's event handlers make no host calls: they write ship's rows and ask for the work pass", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  const { ctx, hostCalls } = strictModuleApi(h, "ship", 5_000);
  const opened = { position: "990001", source: "github", kind: "pull_request.opened", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, author: "aidenhq", data: { number: 990, head: "h1" } } };
  const fromGithub = await handle("on_github", { events: [opened] }, ctx);
  expect(fromGithub).toContainEqual({ position: "990001", kind: "emit", event: "ship.due", body: {} });
  const snapshot = { position: "990002", source: "github", kind: "github.pr_state", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { v: 1, reason: "change", fingerprint: "f", at: new Date().toISOString(), default_branch: "main", default_tip: "b1", prs: [] } } };
  expect(await handle("on_state", { events: [snapshot] }, ctx)).toEqual([{ position: "990002", kind: "emit", event: "ship.due", body: {} }]);
  const created = { position: "990003", kind: "task.created", taskId: "t-990", body: { number: 1, markers: ["ship:fix:acme/api#990:h1:g1:review"] } };
  expect(await handle("on_task", { events: [created] }, ctx)).toEqual([{ position: "990003", kind: "emit", event: "ship.due", body: {} }]);
  expect(hostCalls).toEqual([]);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = 990")).rows[0]?.n).toBe(1);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.due where number = 990")).rows[0]?.n).toBe(1);
});

test("an event after a pending adoption keeps its place behind it", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ task: "t1", checks: { state: "pending", failing: 0 } });
  const opened = { position: "992001", source: "github", kind: "pull_request.opened", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, author: "aidenhq", data: { number: 992, head: "h1" } } };
  const draft = { position: "992002", source: "github", kind: "pull_request.converted_to_draft", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { number: 992, head: "h1" } } };
  const a = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [opened] }, 30_000, {});
  if (!("ok" in a)) throw new Error(a.why);
  const b = await h.host.workers.invoke("ship", "subscriber:ship.on_github", { events: [draft] }, 30_000, {});
  if (!("ok" in b)) throw new Error(b.why);
  expect((await h.db.owner.pool.query("select position from mod_ship.pending where number = 992 order by position")).rows).toEqual([{ position: "992001" }, { position: "992002" }]);
  await due(h, 99_201);
  expect((await h.db.owner.pool.query("select state from mod_ship.adoptions where number = 992")).rows).toEqual([{ state: "stopped" }]);
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.pending where number = 992")).rows[0]?.n).toBe(0);
});

test("a work pass whose database read stalls past its room stops, leaves the PR due and asks for the next pass before its deadline", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.facts({ checks: { state: "pending", failing: 0 } });
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) values ($1, 900, 'active', 'label', 'h1')", [REPO]);
  await dueAt(h, [900]);
  // A row lock the work pass's transaction waits on: the slow database read after a host resume.
  const blocker = await h.db.owner.pool.connect();
  await blocker.query("begin");
  await blocker.query("select 1 from mod_ship.adoptions where repo = $1 and number = 900 for update", [REPO]);
  const started = Date.now();
  let first: Awaited<ReturnType<typeof h.host.workers.invoke>> | undefined;
  try {
    first = await h.host.workers.invoke("ship", "subscriber:ship.on_ship", { events: [{ position: "991001", source: "ship", kind: "ship.due", actor: { kind: "system" }, body: {} }] }, 7_000, {});
  } finally {
    await blocker.query("rollback");
    blocker.release();
  }
  if (!first || !("ok" in first)) throw new Error(first ? first.why : "no answer");
  expect(Date.now() - started).toBeLessThan(7_000);
  expect(emits(first.value)).toBe(1);
  expect(await dueRow(h, 900)).toEqual({ tries: 0, cuts: 1, due: true });
  expect((await h.db.owner.pool.query("select state from mod_ship.adoptions where number = 900")).rows).toEqual([{ state: "active" }]);
  // Let the cut transaction meet its rollback before the world resets its rows.
  await until("the cut transaction to settle", async () => (await h.db.owner.pool.query("select count(*)::int as n from pg_stat_activity where usename like 'mod_%_r_ship' and state <> 'idle'")).rows[0]?.n === 0, 5_000);
});

test("a multi-event ship batch past the event budget hands the rest back after one fresh event committed", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  const numbers = [1101, 1102, 1103];
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) select $1, n, 'active', 'label', 'h1' from unnest($2::int[]) as n", [REPO, numbers]);
  const events = numbers.map((n, i) => ({
    position: String(77_100 + i), source: "github", kind: "check_run.completed", actor: { kind: "connector", connection: "github" },
    body: { resource: REPO, data: { prs: [n], head: "h1" } },
  }));
  const { ctx } = strictModuleApi(h, "ship", 5_000);
  const today = Date.now();
  let commits = 0;
  const timed: HostApi = {
    ...ctx,
    db: {
      ...ctx.db,
      tx: async <T>(fn: (tx: { query: HostApi["db"]["query"] }) => Promise<T>): Promise<T> => {
        const out = await ctx.db.tx(fn);
        if (++commits === 1) setSystemTime(new Date(today + EVENT_BUDGET_MS + 1));
        return out;
      },
    },
  };
  let thrown: unknown;
  let atRetry = 0;
  try {
    thrown = await handle("on_github", { events }, timed).then(() => undefined, (e: unknown) => e);
    atRetry = Date.now();
  } finally {
    setSystemTime();
  }
  expect(retryAtOf(thrown)).toBeNumber();
  expect(EVENT_BUDGET_MS).toBeLessThan(5_000);
  expect(atRetry).toBeLessThan(today + 5_000);
  // Only the first event's rows and receipt committed; the rest never started.
  expect((await h.db.owner.pool.query("select position from mod_ship.deliveries order by position")).rows).toEqual([{ position: "77100" }]);
  expect((await h.db.owner.pool.query("select number from mod_ship.due where number = any($1::int[]) order by number", [numbers])).rows).toEqual([{ number: 1101 }]);
  // The retry replays that receipt and handles the rest, one transaction per event.
  const second = strictModuleApi(h, "ship", 5_000).ctx;
  let transactions = 0;
  const counted: HostApi = {
    ...second,
    db: {
      ...second.db,
      tx: <T>(fn: (tx: { query: HostApi["db"]["query"] }) => Promise<T>) => {
        transactions++;
        return second.db.tx(fn);
      },
    },
  };
  expect(await handle("on_github", { events }, counted)).toEqual([{ position: "77102", kind: "emit", event: "ship.due", body: {} }]);
  expect(transactions).toBe(events.length);
  expect((await h.db.owner.pool.query("select position from mod_ship.deliveries order by position")).rows).toEqual([{ position: "77100" }, { position: "77101" }, { position: "77102" }]);
  expect((await h.db.owner.pool.query("select number from mod_ship.due where number = any($1) order by number", [numbers])).rows).toEqual(numbers.map((number) => ({ number })));
});

test("an on_state snapshot writes its baseline watch and changed fingerprints set-based, a few queries for many PRs", async () => {
  h = await fresh();
  const numbers = Array.from({ length: 40 }, (_, i) => 1200 + i);
  const held = numbers.slice(0, 20);
  await h.db.owner.pool.query("insert into mod_ship.adoptions (repo, number, state, via, head) select $1, n, 'active', 'label', 'h1' from unnest($2::int[]) as n", [REPO, held]);
  await h.db.owner.pool.query("insert into mod_ship.due (repo, number, next_at) select $1, n, null from unnest($2::int[]) as n", [REPO, held]);
  const prs = numbers.map((number, i) => ({
    number, head: "h1", base_ref: "main", draft: i % 3 === 0,
    author: i % 4 === 0 ? `bot${i}[bot]` : `Dev${i}`,
    labels: [], reviews: "", checks: { state: "pending", failed: [] }, statuses: {},
  }));
  const { ctx } = strictModuleApi(h, "ship", 5_000);
  const sql: string[] = [];
  const track = (q: HostApi["db"]["query"]): HostApi["db"]["query"] => (text, params) => {
    sql.push(text);
    return q(text, params);
  };
  const counted: HostApi = {
    ...ctx,
    db: {
      query: track(ctx.db.query),
      tx: <T>(fn: (tx: { query: HostApi["db"]["query"] }) => Promise<T>) => ctx.db.tx((tx) => fn({ query: track(tx.query) })),
    },
  };
  const snapshot = (position: string, reason: string, entries: typeof prs) => ({
    position, source: "github", kind: "github.pr_state", actor: { kind: "connector", connection: "github" },
    body: { resource: REPO, data: { v: 1, reason, fingerprint: "f", at: new Date().toISOString(), default_branch: "main", default_tip: "b1", prs: entries } },
  });
  expect(await handle("on_state", { events: [snapshot("78001", "baseline", prs)] }, counted)).toEqual([{ position: "78001", kind: "emit", event: "ship.due", body: {} }]);
  expect(sql.filter((s) => s.includes("insert into watched"))).toHaveLength(1);
  expect(sql.filter((s) => s.includes("insert into seen"))).toHaveLength(1);
  expect(sql.length).toBeLessThan(15);
  // Every person's PR is watched (lower-cased author), no bot's; every held PR is fingerprinted.
  expect((await h.db.owner.pool.query("select number, author, draft from mod_ship.watched order by number")).rows).toEqual(
    prs.filter((pr) => !/\[bot\]$/i.test(pr.author)).map((pr) => ({ number: pr.number, author: pr.author.toLowerCase(), draft: pr.draft })),
  );
  expect((await h.db.owner.pool.query("select number from mod_ship.seen order by number")).rows).toEqual(held.map((number) => ({ number })));
  const before = (await h.db.owner.pool.query("select fp from mod_ship.seen where number = $1", [held[0]])).rows[0]?.fp;
  // One held PR's entry changed: one upsert touches seen, the watch is left alone.
  sql.length = 0;
  const changed = prs.map((pr) => (pr.number === held[0] ? { ...pr, head: "h2" } : pr));
  expect(await handle("on_state", { events: [snapshot("78002", "change", changed)] }, counted)).toEqual([{ position: "78002", kind: "emit", event: "ship.due", body: {} }]);
  expect(sql.filter((s) => s.includes("insert into watched"))).toHaveLength(0);
  expect(sql.filter((s) => s.includes("insert into seen"))).toHaveLength(1);
  expect(sql.length).toBeLessThan(15);
  const after = (await h.db.owner.pool.query("select fp from mod_ship.seen where number = $1", [held[0]])).rows[0]?.fp;
  expect(after).not.toBe(before);
});

test("replaying a stored work receipt past the budget still reaches the fresh event", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.db.owner.pool.query("insert into mod_ship.deliveries (position, effects) values ('84000', '[]')");
  const events = [84_000, 84_001].map((position) => ({ position: String(position), source: "ship", kind: "ship.due", actor: { kind: "system" }, body: {} }));
  const { ctx } = strictModuleApi(h, "ship", 30_000);
  const realNow = performance.now;
  let elapsed = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => realNow() + elapsed);
  let reads = 0;
  const timed: HostApi = {
    ...ctx,
    host: (async (fn: string) => {
      if (fn === "settings.read") {
        return {
          ship: { value: { defaults: "cautious", repos: { [REPO]: "cautious" } }, rev: 1 },
          ship_paused: { value: false, rev: 1 },
          ship_fleet: { value: [], rev: 1 },
          github_fleet_org: { value: "", rev: 1 },
          code_agent: { value: "engineer", rev: 1 },
        };
      }
      if (fn === "incident.open") return { open: [] };
      return {};
    }) as HostApi["host"],
    db: {
      ...ctx.db,
      query: async (sql, params) => {
        const out = await ctx.db.query(sql, params);
        if (++reads === 1) elapsed = EVENT_BUDGET_MS + 1;
        return out;
      },
    },
  };
  try {
    expect(await handle("on_ship", { events }, timed)).toEqual([]);
  } finally {
    clock.mockRestore();
  }
  expect((await h.db.owner.pool.query("select position from mod_ship.deliveries order by position")).rows).toEqual([{ position: "84000" }, { position: "84001" }]);
});

test("a call outcome whose receipt read has no pass room left defers instead of spending the reserve", async () => {
  h = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  await h.db.owner.pool.query("insert into mod_ship.deliveries (position, effects) values ('85000', '[]')");
  const { ctx } = strictModuleApi(h, "ship", 30_000);
  const host = (async (fn: string) => {
    if (fn === "settings.read") {
      return {
        ship: { value: { defaults: "cautious", repos: { [REPO]: "cautious" } }, rev: 1 },
        ship_paused: { value: false, rev: 1 },
        ship_fleet: { value: [], rev: 1 },
        github_fleet_org: { value: "", rev: 1 },
        code_agent: { value: "engineer", rev: 1 },
      };
    }
    return {};
  }) as HostApi["host"];
  const deadline = Date.now() + PASS_RESERVE_MS - 100;
  let reads = 0;
  const timed: HostApi = {
    ...ctx,
    call: { ...ctx.call, deadline: () => deadline },
    host,
    db: {
      ...ctx.db,
      query: async (sql, params) => {
        reads++;
        return ctx.db.query(sql, params);
      },
    },
  };
  const event = {
    position: "85000", source: "ship", kind: "call.outcome", actor: { kind: "system" },
    body: { position: "1", ref: `quiet-close:${REPO}#77`, connection: "github", tool: "pr_close", outcome: "delivered" },
  };
  const thrown = await handle("on_ship", { events: [event] }, timed).then(() => undefined, (e: unknown) => e);
  expect(retryAtOf(thrown)).toBeNumber();
  // The unbounded fallback would have started the read inside the reserve; the next pass reads the stored receipt.
  expect(reads).toBe(0);
  expect(await handle("on_ship", { events: [event] }, { ...ctx, host })).toEqual([]);
});
