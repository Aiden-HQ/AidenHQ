import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { buildLegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import { INTAKE_DB } from "../src/legacy-import.ts";
import { intakeWorld, rows } from "./world.ts";

type IW = Awaited<ReturnType<typeof intakeWorld>>;
let h: IW | undefined;
let close: (() => void) | undefined;
afterEach(async () => {
  close?.();
  await h?.close();
  h = undefined;
});

const ev = (id: string, text = "Can you sign off?") => JSON.stringify({ connection: "slack", resource: "C1", id, kind: "message", author: "U9", text });

// A synthetic intake.db: one of each kind of state the import carries or reports.
function legacy() {
  const mini = buildLegacyMini({ stores: [INTAKE_DB] });
  close = () => mini.close();
  const at = Date.parse("2026-12-01T10:00:00Z");
  mini.insert(INTAKE_DB, "rules", { id: 1, origin: "owner", match: JSON.stringify({ connection: "slack", author: ["U1"] }), action: "drop", key: "slack|author|U1", name: "Dana", source: "owner:1", hits: 4, at });
  mini.insert(INTAKE_DB, "proposals", { key: "slack|author|U2", state: "filed", record: "9", after: 0, at });
  mini.insert(INTAKE_DB, "decisions", { key: "slack|author|U2", outcome: "nothing", at, item: "slack:a" });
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

const run = (x: IW, root: string) => x.host.workers.invoke("intake", "legacy_import:intake", { files: [{ rel: INTAKE_DB, path: join(root, INTAKE_DB) }], idmap: { tasks: {}, agents: {} } }, 20_000);
const state = async (x: IW) => (await rows(x, "select (select count(*)::int from intake.rules) r, (select count(*)::int from intake.items) i, (select count(*)::int from intake.processed) p, (select count(*)::int from intake.decisions) d, (select count(*)::int from intake.proposals) pr, (select count(*)::int from intake.day0) d0, (select count(*)::int from intake.replies) rp"))[0];

test("legacy state imports and re-imports idempotently", async () => {
  h = await intakeWorld();
  const mini = legacy();
  const first = await run(h, mini.root);
  expect(first).toMatchObject({ ok: true, value: { counts: { rules: 1, proposals: 1, decisions: 1, processed: 1, replies: 1, day0: 1, pending: 2 } } });
  const after = await state(h);
  expect(after).toEqual({ r: 1, i: 2, p: 1, d: 1, pr: 1, d0: 1, rp: 1 });
  // Every queued and offered item and every outbox row is owed, once.
  const value = (first as { value: { obligations: { state: string }[] } }).value;
  expect(value.obligations.map((o) => o.state).sort()).toEqual(["outbox", "pending.offered", "pending.queued"]);
  expect((await rows(h, "select state, low from intake.items order by id")).map((r) => [r.state, r.low])).toEqual([["queued", true], ["queued", false]]);
  expect((await rows(h, "select done is not null as done from intake.day0"))[0]?.done).toBe(true);
  await run(h, mini.root);
  expect(await state(h)).toEqual(after);
});
