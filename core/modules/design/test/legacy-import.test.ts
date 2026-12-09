import { afterEach, expect, test } from "bun:test";
import { buildLegacyMini, type LegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { DESIGN_DB } from "../src/legacy-import.ts";
import { designWorld } from "./world.ts";

let h: HostWorld | undefined;
let mini: LegacyMini | undefined;
afterEach(async () => {
  mini?.close();
  mini = undefined;
  await h?.close();
  h = undefined;
});

const AT = "2026-12-01T10:00:00.000Z";
const NEW_TASK = "6f1d2c3a-0000-4000-8000-000000000001";

test("runs keep their reports, a running pass is stopped and frees its slot, and the issue notes carry", async () => {
  h = await designWorld();
  mini = buildLegacyMini({ stores: [DESIGN_DB] });
  mini.insert(DESIGN_DB, "runs", { id: "r-1", target: "acme/app@x", kind: "review", app: "app", task: "t-1", agent: "a-1", model: "m", status: "done", started: AT, ended: AT, report: JSON.stringify({ notes: ["PASS"] }) });
  mini.insert(DESIGN_DB, "runs", { id: "r-2", target: "app", kind: "pass", app: "app", agent: "", model: "m", status: "running", started: AT, slot: 1 });
  mini.insert(DESIGN_DB, "issues", { app: "app", repo: "acme/app", marker: "aidenhq-ui:design:app", number: 5 });
  const run = () => legacyInvoke(h!, "design", mini!.root, [DESIGN_DB], { tasks: { "t-1": NEW_TASK }, agents: { "a-1": "agent-new" } });
  expect(await run()).toMatchObject({ ok: true, value: { counts: { runs: { read: 2, carried: 2 }, issues: { read: 1, carried: 1 } } } });
  expect((await h.db.owner.pool.query("select id, task, agent, status, slot, report from mod_design.runs order by id")).rows).toEqual([
    { id: "r-1", task: NEW_TASK, agent: "agent-new", status: "done", slot: null, report: { notes: ["PASS"] } },
    { id: "r-2", task: null, agent: "", status: "stopped", slot: null, report: null },
  ]);
  expect((await h.db.owner.pool.query("select app, repo, marker, number from mod_design.issues")).rows).toEqual([{ app: "app", repo: "acme/app", marker: "aidenhq-ui:design:app", number: 5 }]);
  expect(await run()).toMatchObject({ ok: true, value: { counts: { runs: { read: 2, carried: 2 }, issues: { read: 1, carried: 1 } } } });
});
