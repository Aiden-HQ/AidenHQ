// The move from the legacy event router to the event log (events-cutover.ts): quiesce, import once, activate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createEvents, EventsError, type GrantsTable } from "../src/events.ts";
import { openEventsDb } from "../src/events-db.ts";
import { cutover, HUNG_MS } from "../src/events-cutover.ts";
import { sendEvents } from "../sdk/src/event-send.ts";

/** What a legacy batch was accepted under: [key, agent, connection, resource, filter]. */
const SUB = JSON.stringify(["slack-triage", "a1", "slack", "*", {}]);
/** A kernel.db as the legacy router left it (events.ts before the log). */
function legacy(db: DatabaseSync, t: number) {
  db.exec(`CREATE TABLE event_queue (seq INTEGER PRIMARY KEY AUTOINCREMENT, routine TEXT NOT NULL, id TEXT NOT NULL, batch TEXT NOT NULL, body TEXT, at INTEGER NOT NULL, UNIQUE(routine, id));
    CREATE TABLE event_batches (id TEXT PRIMARY KEY, routine TEXT NOT NULL, sub TEXT NOT NULL, turn INTEGER NOT NULL DEFAULT 0, task TEXT, count INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, opened_at INTEGER NOT NULL, sealed_at INTEGER, dispatched_at INTEGER);
    CREATE TABLE event_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, connection TEXT NOT NULL, resource TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE(connection, id));
    CREATE TABLE event_log_pruned (connection TEXT PRIMARY KEY, through INTEGER NOT NULL);
    CREATE TABLE event_readers (module TEXT NOT NULL, connection TEXT NOT NULL, after INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (module, connection));`);
  for (let i = 1; i <= 40; i++) db.prepare("INSERT INTO event_log (connection, resource, id, kind, body, at) VALUES ('github', 'acme/a', ?, 'push', ?, ?)").run(`p${i}`, JSON.stringify({ resource: "acme/a", id: `p${i}`, kind: "push" }), t);
  db.prepare("INSERT INTO event_readers VALUES ('code-review', 'github', 30, ?)").run(t);
  db.prepare("INSERT INTO event_batches (id, routine, sub, count, state, opened_at) VALUES ('b-sealed', 'R1', ?, 3, 'sealed', ?)").run(SUB, t);
  for (const id of ["s1", "s2", "s3"]) db.prepare("INSERT INTO event_queue (routine, id, batch, body, at) VALUES ('R1', ?, 'b-sealed', ?, ?)").run(id, JSON.stringify({ resource: "C1", id, kind: "message", text: id }), t);
  db.prepare("INSERT INTO event_batches (id, routine, sub, count, state, task, opened_at) VALUES ('b-fired', 'R1', ?, 1, 'fired', 'T-legacy', ?)").run(SUB, t);
  db.prepare("INSERT INTO event_queue (routine, id, batch, body, at) VALUES ('R1', 'f1', 'b-fired', ?, ?)").run(JSON.stringify({ resource: "C1", id: "f1", kind: "message" }), t);
}

async function rig() {
  let t = Date.parse("2026-11-30T10:00:00Z");
  const dir = mkdtempSync(join(tmpdir(), "cutover-"));
  const kernelDb = new DatabaseSync(":memory:");
  legacy(kernelDb, t);
  const store = openEventsDb({ file: join(dir, "events.db"), now: () => t, pruneEveryMs: 3_600_000 });
  const grants: GrantsTable = { agents: { a1: { key: "triage", tools: { slack: ["read"] } } } as never, routine_events: { R1: { key: "slack-triage", agent: "a1", live: false, selector: { connection: "slack", resource: "*" } } } };
  const issues = new Map<string, string>([["T-legacy", "in_progress"]]), cancelled: string[] = [];
  const events = createEvents({
    store, db: kernelDb, grants: () => grants, subscriptions: () => ({ "code-review": { github: { connection: "github", resource: "*", kind: ["push"] } } }),
    connections: () => ({ slack: { module: "slack", events: { reads: ["read"] } } as never, github: { module: "github", events: { reads: ["r"] } } as never }),
    run: async () => ({ status: 500 }), routine: async () => ({ status: "active", assignee: "a1" }),
    issue: async (id) => (issues.has(id) ? { status: issues.get(id)! } : undefined), now: () => t,
  });
  const step = () => cutover({ kernelDb, store, events, grants: () => grants, issue: async (id) => ({ status: issues.get(id) ?? "done" }), cancel: async (id) => { cancelled.push(id); issues.set(id, "cancelled"); }, now: () => t });
  const done = async () => { events.close(); await store.close(); rmSync(dir, { recursive: true, force: true }); };
  return { kernelDb, store, events, grants, issues, cancelled, step, done, tick: (ms: number) => void (t += ms) };
}
const tables = (db: DatabaseSync) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'event_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);

test("cutover waits for fired legacy runs, then imports cursors, log seqs and pending batches once", async () => {
  const r = await rig();
  try {
    assert.equal(await r.step(), "waiting");
    await assert.rejects(() => r.events.ingest("slack", { events: [] }), (e: EventsError) => e.status === 503);
    // A summons' hand-back before activation is refused too, so the summon pump keeps it and tries again.
    await assert.rejects(() => r.events.deliver({ connection: "slack", resource: "C1", id: "h1", kind: "message" }), (e: EventsError) => e.status === 503);
    r.issues.set("T-legacy", "done");
    // Quiet now, and imported; still waiting until the new setup has written its grants.
    assert.equal(await r.step(), "waiting");
    r.grants.events_contract = 2;
    assert.equal(await r.step(), "active");
    assert.deepEqual(tables(r.kernelDb), ["event_scopes"]);
    assert.deepEqual((await r.events.log("code-review", "github", 30)).events.map((e) => e.seq), [31, 32, 33, 34, 35, 36, 37, 38, 39, 40]);
    // New appends continue after the legacy seqs and the 4 carried-over events (41-44).
    assert.equal(((await r.events.ingest("github", { events: [{ connection: "github", resource: "acme/a", id: "p41", kind: "push" }] })).results[0] as { seq: number }).seq, 45);
    // slack-triage's first range is its sealed batch, then the batch of the run that was still open at the cutover (after the
    // restart it couldn't read it), its own only (a code reader of slack never sees them).
    const p = await r.events.range({ task: "T-new", agent: "a1", routine: "slack-triage" }) as { events: { id: string; connection: string }[] };
    assert.deepEqual(p.events.map((e) => [e.connection, e.id]), [["slack", "s1"], ["slack", "s2"], ["slack", "s3"], ["slack", "f1"]]);
    // Served through the reader's current grants: an agent that lost its read tool gets none of them.
    (r.grants.agents as any).a1.tools.slack = [];
    assert.deepEqual((await r.events.range({ task: "T-new", agent: "a1", routine: "slack-triage" }, 40) as { events: unknown[] }).events, []);
  } finally { await r.done(); }
});

test("a hung legacy run is cancelled after 30 minutes and its batch is delivered again once", async () => {
  const r = await rig();
  try {
    r.grants.events_contract = 2;
    assert.equal(await r.step(), "waiting");
    r.tick(HUNG_MS);
    assert.equal(await r.step(), "active");
    assert.deepEqual(r.cancelled, ["T-legacy"]);
    const p = await r.events.range({ task: "T-new", agent: "a1", routine: "slack-triage" }) as { events: { id: string }[] };
    assert.deepEqual(p.events.map((e) => e.id), ["s1", "s2", "s3", "f1"]);
  } finally { await r.done(); }
});

test("a fresh install has no legacy tables and activates on the new grants", async () => {
  const r = await rig();
  try {
    for (const t of tables(r.kernelDb)) if (t !== "event_scopes") r.kernelDb.exec(`DROP TABLE ${t}`);
    assert.equal(await r.step(), "waiting");
    r.grants.events_contract = 2;
    assert.equal(await r.step(), "active");
  } finally { await r.done(); }
});

test("a source that meets the old or the not-yet-active kernel keeps its items until both match", async () => {
  const r = await rig();
  try {
    const list = [{ connection: "slack", resource: "C1", id: "x1", kind: "message" }];
    // The pre-PR kernel refuses a { events } body (403); the new one answers 503 until active; then 200.
    let answer = 403;
    const post = async (b: { events: typeof list }) => {
      if (answer !== 200) return { status: answer, retryAfterS: answer === 503 ? 5 : undefined };
      try { return { status: 200, json: await r.events.ingest("slack", b) }; } catch (e) { return { status: (e as EventsError).status }; }
    };
    assert.deepEqual(await sendEvents(post, list), { sent: [], refused: [] });
    answer = 503;
    assert.deepEqual(await sendEvents(post, list), { sent: [], refused: [], retryAfterMs: 5000 });
    r.issues.set("T-legacy", "done");
    r.grants.events_contract = 2;
    assert.equal(await r.step(), "active");
    answer = 200;
    assert.deepEqual(await sendEvents(post, list), { sent: ["x1"], refused: [] });
  } finally { await r.done(); }
});
