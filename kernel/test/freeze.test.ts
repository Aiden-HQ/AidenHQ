// The cutover freeze (freeze.ts): the marker stops claims and acting timers at once and across a restart; without it nothing changes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFreeze, freezeMarker, freezeStatus, setFrozen } from "../src/freeze.ts";
import { openRecords } from "../src/records.ts";

const card = { sentence: "s", changes: "c", reads: "r", cost: "0", details: "d" };
const filing = (n: number, state: "approved" | "claimed") => ({ kind: "kernel.apply", module: "m", args: { n }, targets: {}, executor: { module: "m" }, policy: "p", tier: 0, card, requester: { agent: "", key: "k", name: "n", roles: [], kind: "run" as const }, task: "t-1", state });
const kernelDir = (t: { after: (fn: () => void) => void }) => {
  const dir = mkdtempSync(join(tmpdir(), "freeze-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "kernel"));
  return dir;
};
const boot = (dir: string) => {
  const freeze = createFreeze(freezeMarker(dir));
  const records = openRecords(join(dir, "kernel", "kernel.db"), undefined, freeze.frozen);
  // jobs.ts and checkjobs.ts make the real ones
  records.db.exec("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, state TEXT NOT NULL); CREATE TABLE IF NOT EXISTS checks (id TEXT PRIMARY KEY, state TEXT NOT NULL)");
  return { freeze, records };
};

test("frozen kernel claims nothing and skips its timers; the freeze survives a restart and `off` resumes", (t) => {
  const dir = kernelDir(t);
  setFrozen(dir, true);
  const { freeze, records } = boot(dir);
  const approved = records.file(filing(1, "approved"));
  assert.equal(records.claim(approved.id), false);
  assert.equal(records.get(approved.id)!.state, "approved");
  assert.throws(() => records.file(filing(2, "claimed")), (e: { status?: number }) => e.status === 503);
  let fired = 0;
  freeze.gate(() => fired++)();
  assert.equal(fired, 0);

  const again = boot(dir);
  assert.equal(again.records.claim(approved.id), false, "a restarted kernel is still frozen");
  again.records.db.exec("INSERT INTO jobs VALUES ('j-1', 'running'), ('j-2', 'done')");
  assert.deepEqual(freezeStatus(dir), { frozen: true, running_jobs: 1, running_checks: 0, claimed_records: 0, event_head: 0 });

  setFrozen(dir, false);
  assert.equal(again.records.claim(approved.id), true);
  again.freeze.gate(() => fired++)();
  assert.equal(fired, 1);
  assert.equal(freezeStatus(dir).claimed_records, 1);
});

test("default-off: no marker changes nothing and writes nothing", (t) => {
  const dir = kernelDir(t);
  const { freeze, records } = boot(dir);
  const before = readdirSync(join(dir, "kernel")).sort();
  const approved = records.file(filing(1, "approved"));
  assert.equal(records.claim(approved.id), true);
  assert.equal(records.file(filing(2, "claimed")).state, "claimed");
  let fired = 0;
  freeze.gate(() => fired++)();
  assert.equal(fired, 1, "a due timer pass runs as before");
  assert.equal(freeze.frozen(), false);
  assert.deepEqual(readdirSync(join(dir, "kernel")).sort(), before);
});
