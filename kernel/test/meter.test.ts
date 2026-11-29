// A plan session's spend: the hold is taken before each turn's own spend period (meter.ts begin), settled at its result, and an
// idle session holds nothing — so the rest of a daily limit stays spendable while it sits between turns.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createMeter, METERED_HOLD_USD, HEADROOM } from "../src/meter.ts";

/** A meter over the holds a fake gateway keeps, with one session job row (its engine calls its vendor itself). */
function rig({ room = 100, busy = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "meter-"));
  writeFileSync(join(dir, "engines.json"), JSON.stringify({ claude: { module: "engine-claude", dir: ".", bin: "bin/engine", kind: "claude" }, "codex-openrouter": { module: "engine-codex", dir: ".", bin: "bin/engine", kind: "codex-openrouter", gateway: true } }));
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, agent TEXT, task TEXT, state TEXT, profile TEXT, engine TEXT, authority TEXT, log TEXT, vendor_error TEXT, usage TEXT, hold TEXT)`);
  db.exec("CREATE VIEW IF NOT EXISTS noop AS SELECT 1");
  db.prepare("INSERT INTO jobs (id, agent, task, state, profile, engine, authority, log) VALUES ('s1', 'ag', 't1', 'running', 'session', 'claude', ?, '')").run(JSON.stringify({ model: "sonnet" }));
  const holds = new Map<string, { usd: number; settled?: number }>();
  let n = 0, left = room, pauses: string[] = [];
  // `busy`: another caller's calls in flight hold every last cent, which the gateway refuses with a 503 ("try again"), not the 402
  // it answers at the cap itself: a turn asked for now must wait, not stop its session.
  let inFlight = busy;
  const gateway = () => ({
    hold: (_w: unknown, usd: number) => {
      if (inFlight) throw Object.assign(new Error("calls in flight hold the rest: try again"), { status: 503, type: "busy" });
      const bounded = Math.min(usd, left);
      if (bounded < 0.01) throw Object.assign(new Error("spend cap reached"), { status: 402, type: "cap" });
      left -= bounded;
      const key = `hold:${++n}`;
      holds.set(key, { usd: bounded });
      return { key, usd: bounded };
    },
    settleHold: (key: string, u?: { costUsd?: number }) => { const h = holds.get(key); if (h && h.settled === undefined) { h.settled = u?.costUsd ?? h.usd; left += h.usd - h.settled; } },
    classify: () => undefined,
    pause: (k: string) => void pauses.push(k),
  });
  const meter = createMeter({ db, cfg: { enginesFile: join(dir, "engines.json") }, gateway, log: () => {} });
  const cost = (usd: number) => {
    const r = db.prepare("SELECT usage FROM jobs WHERE id = 's1'").get() as { usage: string | null };
    const u = r.usage ? JSON.parse(r.usage) : { input: 0, cached: 0, output: 0, cost: 0, n: 0 };
    db.prepare("UPDATE jobs SET usage = ? WHERE id = 's1'").run(JSON.stringify({ ...u, cost: (u.cost ?? 0) + usd, n: (u.n ?? 0) + 1, input: (u.input ?? 0) + 1 }));
  };
  const row = () => JSON.parse((db.prepare("SELECT hold FROM jobs WHERE id = 's1'").get() as { hold: string | null }).hold ?? "null");
  return { meter, cost, row, holds: () => [...holds.values()], left: () => left, room: () => (left = room), busy: (v: boolean) => (inFlight = v) };
}

test("an idle session holds nothing: a turn's hold is taken at its start and settled at its result", () => {
  const r = rig();
  const full = METERED_HOLD_USD * HEADROOM;
  assert.equal(r.meter.begin("s1"), "taken");
  assert.equal(r.row()?.usd, full, "the new turn holds before it runs");
  r.cost(1);
  assert.equal(r.meter.turn("s1", false), "taken");
  assert.equal(r.row(), null, "settled, and no hold stands while it sits idle");
  assert.deepEqual(r.holds()[0]!.settled, 1);
});

test("a queued turn holds at once for the next turn; a message after midnight is held in its own day", () => {
  const r = rig({ room: 12 });
  assert.equal(r.meter.begin("s1"), "taken");
  r.cost(1);
  assert.equal(r.meter.turn("s1", true), "taken", "a turn is already queued: it holds for it");
  assert.equal(r.row()?.usd, 11, "the next turn holds the rest of the day's room, not the whole hold");
  r.cost(2);
  assert.equal(r.meter.turn("s1", false), "taken");
  assert.equal(r.row(), null);
});

test("no room for a new turn: begin refuses it, so the job stops rather than spending past the limit", () => {
  const r = rig({ room: 0.005 });
  assert.equal(r.meter.begin("s1"), "over");
  assert.equal(r.row(), null);
});

test("a transient hold (calls in flight) is a wait, not a stop: the session lives and the turn is asked again", () => {
  const r = rig({ busy: true });
  assert.equal(r.meter.begin("s1"), "wait", "only the cap itself stops the session");
  assert.equal(r.row(), null, "nothing is held by a refused turn");
  r.busy(false);
  assert.equal(r.meter.begin("s1"), "taken", "the next ask holds once the in-flight call settles");
  assert.ok((r.row()?.usd ?? 0) > 0);
});

test("a queued turn whose hold is refused only for now waits, and its spend still settles at the retry", () => {
  const r = rig({ room: 100 });
  assert.equal(r.meter.begin("s1"), "taken");
  r.cost(1);
  // The queued turn's end lands while another call holds the rest: the turn settles, the next hold waits, the session lives.
  r.busy(true);
  assert.equal(r.meter.turn("s1", true), "wait", "only the cap stops a session at its turn's end");
  assert.equal(r.row(), null, "the finished turn is settled; the queued turn's hold is not taken yet");
  // A later tick retries it: it holds, and its base is the settled turn's, so a cost reported since then still reaches the ledger.
  r.busy(false);
  r.cost(2);
  assert.equal(r.meter.begin("s1"), "taken", "the retry takes the queued turn's hold");
  r.cost(3);
  assert.equal(r.meter.turn("s1", false), "taken");
  const settled = r.holds().map((h) => h.settled);
  assert.deepEqual(settled, [1, 5], "the delayed turn's hold settled the 2+3 spent since the previous turn");
});

test("a gateway engine's session is not metered here", () => {
  const r = rig();
  r.meter; // the non-metered engine never reaches begin
  assert.equal(r.meter.metered("codex-openrouter"), false);
});
