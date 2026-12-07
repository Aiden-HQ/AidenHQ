import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import { SHIP_STATE } from "../src/legacy-import.ts";
import { shipWorld, type ShipWorld } from "./world.ts";

let h: ShipWorld | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const rec = (repo: string, number: number, trigger: { kind: string; actor: string }, extra: Record<string, unknown> = {}) => ({ repo, number, generation: 1, trigger: { ...trigger, event: "e" }, hold: null, ...extra });

test("legacy adoptions import and re-import idempotently", async () => {
  h = await shipWorld();
  const root = mkdtempSync(join(tmpdir(), "legacy-ship-"));
  mkdirSync(dirname(join(root, SHIP_STATE)), { recursive: true });
  const records = {
    "acme/api#1": rec("Acme/API", 1, { kind: "fleet", actor: "t-old" }, { task: "t-old", owner: { kind: "task", task: "t-old" } }),
    "acme/api#2": rec("acme/api", 2, { kind: "label", actor: "alice" }, { generation: 3, task: "hold-task", owner: { kind: "member", login: "bob" }, hold: { kind: "stopped", reason: "the stop label", at: "2026-12-01T00:00:00Z" } }),
    "acme/api#3": rec("acme/api", 3, { kind: "comment", actor: "alice" }, { hold: { kind: "stalled", reason: "red checks after 3 rounds", onChange: true } }),
    "acme/api#4": rec("acme/api", 4, { kind: "all", actor: "dependabot[bot]" }),
    "acme/api#5": rec("acme/api", 5, { kind: "tool", actor: "" }, { hold: { kind: "handed_back", reason: "needs a person" } }),
  };
  writeFileSync(join(root, SHIP_STATE), JSON.stringify({ records }));
  for (let i = 0; i < 2; i++) {
    const r = await legacyInvoke(h, "ship", root, [SHIP_STATE], { tasks: { "t-old": "task-new" } });
    expect(r).toMatchObject({ ok: true, value: { counts: { adoptions: 5 }, dropped: [{ table: "adoption.derived" }] } });
    const got = (await h.db.owner.pool.query("select repo, number, state, via, head, generation, handed_by, held_why, task, head_ref, fork, wakes, rounds from mod_ship.adoptions order by number")).rows;
    expect(got).toHaveLength(5);
    expect(got.map((x) => [x.number, x.state, x.via, x.generation, x.handed_by, x.held_why, x.task])).toEqual([
      [1, "active", "task", 1, "t-old", null, "task-new"],
      [2, "stopped", "label", 3, "alice", null, null],
      [3, "held", "comment", 1, "alice", "red checks after 3 rounds", null],
      [4, "active", "dependabot", 1, null, null, null],
      [5, "held", "comment", 1, null, "needs a person", null],
    ]);
    expect(got.every((x) => x.repo === "acme/api" && x.head === "" && x.head_ref === null && x.fork === false && x.wakes === 0 && x.rounds === 0)).toBe(true);
  }
});

test("an install that never ran Ship imports nothing", async () => {
  h = await shipWorld();
  const root = mkdtempSync(join(tmpdir(), "legacy-ship-"));
  mkdirSync(dirname(join(root, SHIP_STATE)), { recursive: true });
  writeFileSync(join(root, SHIP_STATE), JSON.stringify({}));
  expect(await legacyInvoke(h, "ship", root, [SHIP_STATE])).toMatchObject({ ok: true, value: { counts: { adoptions: 0 } } });
});
