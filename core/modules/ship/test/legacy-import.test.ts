import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { legacyInvoke } from "../../../test/legacy-stage.ts";
import { SHIP_STATE } from "../src/legacy-import.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { handled, resetShipWorld, shipWorld, type ShipWorld } from "./world.ts";

// One world for the file, reset before each journey.
const fresh = sharedWorld(() => shipWorld(), resetShipWorld);
let h: ShipWorld;

const SHA = (c: string) => c.repeat(40);
const NOW = "2026-12-01T10:00:00.000Z";
const TASK_ID = "6f1d2c3a-0000-4000-8000-000000000009";
const base = { hold: null, did: [], seen: { head: SHA("a"), at: NOW } };
// A synthetic state.json (neutral names): one record per kind of hand-off and hold.
const RECORDS = {
  "acme/api#1": { ...base, repo: "Acme/API", number: 1, generation: 2, trigger: { kind: "fleet", event: "opened:x", actor: "pc-task-1", at: NOW, head: SHA("a") }, task: "pc-task-1", owner: { kind: "task", task: "pc-task-1" }, counters: { head: SHA("a"), wakes: 2, rounds: 3, ci: 2, review: 0, red: { ci: [SHA("a")] }, acted: ["fix_ci", "fix_review:abc", "fix_ci:title"] }, merge: { head: SHA("a"), attempt: 2, record: "r1" } },
  "acme/api#2": { ...base, repo: "acme/api", number: 2, generation: 1, trigger: { kind: "label", event: "labeled", actor: "maya", at: NOW, head: SHA("b") }, owner: { kind: "member", login: "ann" }, hold: { kind: "stalled", reason: "3 rounds (rounds)", at: NOW }, counters: { head: SHA("b"), wakes: 1, rounds: 3, ci: 0, review: 0, red: {}, acted: ["repair"] } },
  "acme/api#3": { ...base, repo: "acme/api", number: 3, generation: 1, trigger: { kind: "comment", event: "c", actor: "maya", at: NOW, head: SHA("c") }, seen: { head: SHA("c") }, hold: { kind: "stopped", reason: "stop label" } },
  "acme/api#4": { ...base, repo: "acme/api", number: 4, generation: 3, trigger: { kind: "tool", event: "t", actor: "aiden", at: NOW, head: SHA("d") }, seen: { head: SHA("d") }, hold: { kind: "handed_back", reason: "a person took it" } },
  "acme/api#5": { ...base, repo: "acme/api", number: 5, generation: 1, trigger: { kind: "all", event: "o", actor: "ann", at: NOW, head: SHA("e") }, counters: { head: SHA("e"), wakes: 0, rounds: 1, ci: 0, review: 0, red: {}, lastRound: "merge:done" }, fork: true },
  "acme/api#6": { repo: "acme/api", number: 6 },
};
function legacy(): string {
  const root = mkdtempSync(join(tmpdir(), "legacy-ship-"));
  mkdirSync(dirname(join(root, SHIP_STATE)), { recursive: true });
  writeFileSync(join(root, SHIP_STATE), JSON.stringify({ records: RECORDS }));
  return root;
}
const rows = async (x: ShipWorld, sql: string) => (await x.db.owner.pool.query(sql)).rows;

test("each legacy record becomes an adoption with its hand-off, hold and counters, and the fixes asked at its head", async () => {
  h = await fresh();
  const root = legacy();
  const first = await legacyInvoke(h, "ship", root, [SHIP_STATE], { tasks: { "pc-task-1": TASK_ID } });
  expect(first).toMatchObject({ ok: true, value: { counts: { records: { carried: 4, skipped: { "not in the legacy shape (no repo or number)": 1, "handed back: Ship adopts the PR again only on a fresh hand-off": 1 } } } } });
  const dropped = (first as { value: { dropped: { table: string; why: string }[] } }).value.dropped;
  expect(dropped.map((d) => d.table)).toEqual(expect.arrayContaining(["loop.json", "contributor-prs.json", "records.counters.acted", "records.hold", "records"]));
  expect(await rows(h, "select a.repo, a.number, state, via, head, generation, handed_by, d.next_at is not null as due, merge_asked, fork, task, wakes, rounds from mod_ship.adoptions a left join mod_ship.due d on d.repo = a.repo and d.number = a.number order by a.number")).toEqual([
    { repo: "acme/api", number: 1, state: "active", via: "task", head: SHA("a"), generation: 2, handed_by: null, due: true, merge_asked: SHA("a"), fork: false, task: TASK_ID, wakes: 2, rounds: 3 },
    { repo: "acme/api", number: 2, state: "active", via: "label", head: SHA("b"), generation: 1, handed_by: "maya", due: true, merge_asked: null, fork: false, task: null, wakes: 1, rounds: 3 },
    { repo: "acme/api", number: 3, state: "stopped", via: "comment", head: SHA("c"), generation: 1, handed_by: "maya", due: true, merge_asked: null, fork: false, task: null, wakes: 0, rounds: 0 },
    { repo: "acme/api", number: 5, state: "closed", via: "label", head: SHA("e"), generation: 1, handed_by: "ann", due: false, merge_asked: null, fork: true, task: null, wakes: 0, rounds: 1 },
  ]);
  // #1: a ci fix and a review fix at its head (carrying the task asked), and one more ci round (the counter says two); #2's
  // "repair" was a branch update, never a conflict fix; #4 was handed back and has no row.
  expect((await rows(h, "select marker from mod_ship.fixes order by marker")).map((r) => r.marker)).toEqual([
    `ship:fix:acme/api#1:${SHA("a")}:g2:ci`,
    `ship:fix:acme/api#1:${SHA("a")}:g2:review`,
    `ship:fix:acme/api#1:imported-2:g2:ci`,
  ].sort());
  expect((await rows(h, "select marker, task from mod_ship.fixes where task is not null order by marker")).map((r) => r.task)).toEqual([TASK_ID, TASK_ID]);
  expect((await rows(h, "select merge_asked_at is not null as asked from mod_ship.adoptions where number = 1"))[0]?.asked).toBe(true);
  // A second import changes nothing.
  expect(await legacyInvoke(h, "ship", root, [SHIP_STATE], { tasks: { "pc-task-1": TASK_ID } })).toMatchObject({ ok: true, value: { counts: {} } });
  expect(await rows(h, "select 1 from mod_ship.adoptions")).toHaveLength(4);
});

test("an imported fix does not hold a red head: Ship asks its re-run and files no second fix", async () => {
  h = await fresh();
  await legacyInvoke(h, "ship", legacy(), [SHIP_STATE], { tasks: { "pc-task-1": TASK_ID } });
  // The imported #1 is at generation 2 with its ci fix asked at head a: an import cannot park the PR, so the red at that
  // head is re-run once, and no second fix row is filed at it.
  await h.setting("ship_fleet", ["acme/api"]);
  await h.facts({ state: "open", head: SHA("a"), checks: { state: "red", failing: 1 } });
  const out = await handled(h, "subscriber:ship.on_github", { events: [{ position: "9001", source: "github", kind: "pull_request.synchronize", actor: { kind: "connector", connection: "github" }, body: { resource: "acme/api", kind: "pull_request.synchronize", author: "ann", data: { number: 1, head: SHA("a") } } }] });
  expect(out).toContainEqual(expect.objectContaining({ kind: "call", tool: "pr_rerun", args: { repo: "acme/api", number: 1, head: SHA("a") } }));
  expect(await rows(h, "select 1 from mod_ship.fixes")).toHaveLength(3);
});

// Live 12-10: ~20 imported rows sat in a stored "held" state long after their PRs closed. An import now arrives as an active row due
// at once, so Ship's first work pass reads each from GitHub and closes those that are closed: no hand edits, no stored hold.
test("an imported held record is due at once, and the first work pass closes it when GitHub says its PR is closed", async () => {
  h = await fresh();
  await legacyInvoke(h, "ship", legacy(), [SHIP_STATE], { tasks: { "pc-task-1": TASK_ID } });
  await h.setting("ship", { defaults: "cautious", repos: { "acme/api": "cautious" } });
  await h.facts({ state: "closed", head: SHA("b") });
  await handled(h, "subscriber:ship.on_ship", { events: [{ position: "9100", source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] });
  expect(await rows(h, "select number, state from mod_ship.adoptions where number = 2")).toEqual([{ number: 2, state: "closed" }]);
});
