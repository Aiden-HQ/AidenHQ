import { afterEach, expect, test } from "bun:test";
import { buildLegacyMini, type LegacyMini } from "../../../test/fixtures/legacy-mini/index.ts";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import type { HostWorld } from "../../../test/modhost-world.ts";
import { GRADES_DB } from "../src/legacy-import.ts";
import { gradingWorld } from "./world.ts";

let h: HostWorld | undefined;
let mini: LegacyMini | undefined;
afterEach(async () => {
  mini?.close();
  mini = undefined;
  await h?.close();
  h = undefined;
});

const AT = "2026-12-01T10:00:00.000Z";
const rubric = (task: string, state: string, over: Record<string, unknown> = {}) => ({ task, filer: "agent:x", rubric: "[]", kind: "pr", state, created_at: AT, updated_at: AT, ...over });

test("each checked task's verdict carries as its grade; an unfinished check and a task not carried are listed", async () => {
  h = await gradingWorld();
  mini = buildLegacyMini({ stores: [GRADES_DB] });
  mini.insert(GRADES_DB, "rubrics", rubric("t-met", "met", { criteria: JSON.stringify([{ id: "1", met: "yes" }, { id: "2", met: "yes" }]), checked_at: AT }));
  mini.insert(GRADES_DB, "rubrics", rubric("t-unmet", "unmet", { criteria: JSON.stringify([{ id: "1", met: "yes" }, { id: "2", met: "no", reason: "CI is red on the head." }]) }));
  mini.insert(GRADES_DB, "rubrics", rubric("t-open", "open"));
  mini.insert(GRADES_DB, "rubrics", rubric("t-gone", "met"));
  const run = () => legacyInvoke(h!, "grading", mini!.root, [GRADES_DB], { numbers: { "t-met": "11", "t-unmet": "12", "t-open": "13" }, keys: { grader: "g-1" } });
  const first = await run();
  expect(first).toMatchObject({ ok: true, value: { counts: { grades: { carried: 2 } } } });
  expect((first as { value: { dropped: { why: string }[] } }).value.dropped.map((d) => d.why)).toEqual(expect.arrayContaining([expect.stringContaining("1 check(s) not finished"), expect.stringContaining("1 grade(s) of a task")]));
  expect((await h.db.owner.pool.query("select task, verdict, reason, agent, at from mod_grading.grades order by task")).rows).toEqual([
    { task: 11, verdict: "met", reason: "All 2 criteria were met.", agent: "g-1", at: new Date(AT) },
    { task: 12, verdict: "unmet", reason: "CI is red on the head.", agent: "g-1", at: new Date(AT) },
  ]);
  expect(await run()).toMatchObject({ ok: true, value: { counts: { grades: { carried: 2 } } } });
});
