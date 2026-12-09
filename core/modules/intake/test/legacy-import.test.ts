import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { buildLegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import { INTAKE_DB } from "../src/legacy-import.ts";
import { intakeWorld, rows } from "./world.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import { owedIn } from "../../../src/cutover/index.ts";

type IW = Awaited<ReturnType<typeof intakeWorld>>;
let h: IW | undefined;
let close: (() => void) | undefined;
afterEach(async () => {
  close?.();
});
// One world for the file, emptied before each journey.
const fresh = sharedWorld(() => intakeWorld());

const ev = (id: string, text = "Can you sign off?") => JSON.stringify({ connection: "slack", resource: "C1", id, kind: "message", author: "U9", text });

// A synthetic intake.db: one of each kind of state the import carries or reports.
function legacy() {
  const mini = buildLegacyMini({ stores: [INTAKE_DB] });
  close = () => mini.close();
  const at = Date.parse("2026-12-01T10:00:00Z");
  mini.insert(INTAKE_DB, "rules", { id: 1, origin: "owner", match: JSON.stringify({ connection: "slack", author: ["U1"] }), action: "drop", key: "slack|author|U1", name: "Dana", source: "owner:1", hits: 4, at });
  mini.insert(INTAKE_DB, "rules", { id: 3, origin: "learned", match: JSON.stringify({ connection: "slack", author: ["U3"] }), action: "drop", key: "slack|author|U3", name: null, source: "learned:slack|author|U3", hits: 9, at });
  mini.insert(INTAKE_DB, "rules", { id: 2, origin: "builtin", match: "{}", action: "leave", key: null, name: null, source: "builtin:x", hits: 0, at });
  mini.insert(INTAKE_DB, "markers", { conv: "slack:C1:t1", task: "pc-1", at, key: "slack|author|U9", author: "U9", open: 1, account: null, name: "Dana" });
  mini.insert(INTAKE_DB, "markers", { conv: "slack:C1:t2", task: "pc-gone", at, key: null, author: null, open: 1, account: null, name: null });
  mini.insert(INTAKE_DB, "proposals", { key: "slack|resource|C2", state: "filed", record: "9", after: 0, at });
  mini.insert(INTAKE_DB, "decisions", { key: "slack|resource|C2", outcome: "nothing", at, item: "slack:a" });
  mini.insert(INTAKE_DB, "processed", { object: "slack:a", at });
  mini.insert(INTAKE_DB, "replies", { id: "slack:r", conv: "slack:C1:t1", refs: ev("r"), at });
  mini.insert(INTAKE_DB, "meta", { k: "day0:slack", v: JSON.stringify({ first: at, woke: at, done: at + 1000 }) });
  mini.insert(INTAKE_DB, "meta", { k: "cursor", v: "7" });
  mini.insert(INTAKE_DB, "pending", { id: "slack:q", conv: "slack:C1:q", refs: ev("q"), bytes: 10, low: 0, state: "queued", batch: null, at });
  mini.insert(INTAKE_DB, "pending", { id: "slack:o", conv: "slack:C1:o", refs: ev("o"), bytes: 10, low: 1, state: "offered", batch: "b1", at });
  mini.insert(INTAKE_DB, "pending", { id: "slack:d", conv: "slack:C1:d", refs: ev("d"), bytes: 10, low: 0, state: "decided", batch: "b1", at });
  mini.insert(INTAKE_DB, "outbox", { key: "comment:1", op: "comment", body: "{}", at, tries: 2 });
  return mini;
}

const TASK = "6f1d2c3a-0000-4000-8000-000000000001";
const run = (x: IW, root: string) => legacyInvoke(x, "intake", root, [INTAKE_DB], { tasks: { "pc-1": TASK }, numbers: { "pc-1": "7" } });
const state = async (x: IW) => (await rows(x, "select (select count(*)::int from intake.rules) r, (select count(*)::int from intake.items) i, (select count(*)::int from intake.processed) p, (select count(*)::int from intake.decisions) d, (select count(*)::int from intake.proposals) pr, (select count(*)::int from intake.day0) d0, (select count(*)::int from intake.replies) rp, (select count(*)::int from intake.markers) m, (select count(*)::int from intake.tasks) t"))[0];

test("legacy state imports and re-imports idempotently", async () => {
  h = await fresh();
  const mini = legacy();
  const first = await run(h, mini.root);
  expect(first).toMatchObject({ ok: true, value: { counts: { rules: { carried: 1, skipped: { "Intake no longer learns a rule on a person": 1 } }, proposals: { carried: 1 }, decisions: { carried: 1 }, processed: { carried: 1 }, replies: { carried: 1 }, markers: { carried: 1 }, day0: { carried: 1 }, pending: { carried: 2 } } } });
  const after = await state(h);
  expect(after).toEqual({ r: 1, i: 2, p: 1, d: 1, pr: 1, d0: 1, rp: 1, m: 1, t: 1 });
  // Every queued and offered item and every outbox row is owed, once.
  const value = (first as { value: { obligations: { state: string }[] } }).value;
  expect(value.obligations.map((o) => o.state).sort()).toEqual(["outbox", "pending.offered", "pending.queued"]);
  expect((await rows(h, "select state, low from intake.items order by id")).map((r) => [r.state, r.low])).toEqual([["queued", true], ["queued", false]]);
  expect((await rows(h, "select done is not null as done from intake.day0"))[0]?.done).toBe(true);
  await run(h, mini.root);
  expect(await state(h)).toEqual(after);
});

test("the imported backlog is filed once for judgment, and an owner's item keeps its flag", async () => {
  h = await fresh();
  const mini = legacy();
  const at = Date.parse("2026-12-01T10:00:00Z");
  mini.insert(INTAKE_DB, "pending", { id: "slack:own", conv: "slack:C1:own", refs: JSON.stringify({ ...JSON.parse(ev("own")), from_owner: true }), bytes: 10, low: 0, state: "queued", batch: null, at });
  const out = await run(h, mini.root);
  const { work } = (out as { value: { work: { agent: string; routine: string; key: string }[] } }).value;
  expect(work.map((w) => [w.agent, w.routine, w.key])).toEqual([["inbox-agent", "intake.intake-work", "import:judgment"]]);
  expect((await rows(h, "select id, owner from intake.items order by id")).map((r) => [r.id, r.owner])).toEqual([["slack:o", false], ["slack:own", true], ["slack:q", false]]);
});

// Verification compares each store's obligations, per state, with what the census counts as owed there: the port's must match.
test("the owed items the port reports are exactly what the census counts for intake", async () => {
  h = await fresh();
  const mini = legacy();
  const out = (await run(h, mini.root)) as { value: { obligations: { file: string; state: string }[] } };
  const reported = new Map<string, number>();
  for (const o of out.value.obligations) reported.set(`${o.file} ${o.state}`, (reported.get(`${o.file} ${o.state}`) ?? 0) + 1);
  const counted = owedIn(mini.root).filter((o) => o.store === INTAKE_DB && o.count > 0).map((o): [string, number] => [`${o.store} ${o.state}`, o.count]);
  expect([...reported].sort()).toEqual(counted.sort());
});
