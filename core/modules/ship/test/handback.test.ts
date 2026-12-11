import { expect, test } from "bun:test";
import { moduleRetention } from "../../../src/modhost/index.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { handled, resetShipWorld, shipWorld, type ShipWorld } from "./world.ts";

// A member hands a PR to Ship with the `ship` label or `/ship` alone on a comment's first line, and takes it back by removing
// the label (legacy handoff.ts): the adoption ends, its fix tasks are told, and only a fresh hand-off adopts it again.

// One world for the file, reset before each journey.
const fresh = sharedWorld(() => shipWorld(), resetShipWorld);
let h: ShipWorld;

let pos = 5_000;
const REPO = "acme/api";
type Out = Record<string, unknown>;
const event = (kind: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ position: String(pos++), source: "github", kind, actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data, ...extra } });
const feed = async (x: ShipWorld, ...events: unknown[]) => {
  return (await handled(x, "subscriber:ship.on_github", { events })) as Out[];
};
const state = async (x: ShipWorld) => (await x.db.owner.pool.query("select state, generation from mod_ship.adoptions")).rows[0];
const ship = { defaults: "cautious", repos: { [REPO]: "cautious" } };

test("a comment adopts only with /ship alone on its first line", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "red", failing: 1 } });
  await feed(h, event("issue_comment.created", { number: 9, pr: true }, { author: "maya", text: "/ship is not ready yet" }));
  await feed(h, event("issue_comment.created", { number: 9, pr: true }, { author: "maya", text: "/shipit" }));
  expect(await state(h)).toBeUndefined();
  await feed(h, event("issue_comment.created", { number: 9, pr: true }, { author: "maya", text: "/ship\nthanks" }));
  expect(await state(h)).toEqual({ state: "active", generation: 1 });
});

test("a member removing the ship label hands the PR back: its fix tasks end, a reopen keeps it back, and a new label adopts it again", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.labeled", { number: 9, label: "ship", actor: "maya" }));
  // A fix task filed under this generation.
  await h.db.owner.pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, task) values ('ship:fix:x', 'acme/api', 9, 'h1', 1, 't1')");
  // Someone without write access removing it changes nothing.
  expect(await feed(h, event("pull_request.unlabeled", { number: 9, label: "ship", actor: "rando" }))).not.toContainEqual(expect.objectContaining({ kind: "close_marked" }));
  expect((await state(h))?.state).toBe("active");
  const back = await feed(h, event("pull_request.unlabeled", { number: 9, label: "ship", actor: "maya" }));
  expect(back).toEqual([expect.objectContaining({ kind: "close_marked", markers: ["ship:fix:x"], body: expect.stringContaining("handed back by @maya") })]);
  expect((await state(h))?.state).toBe("closed");
  // Nothing rounds it now, and a close and reopen leaves it with the member.
  expect(await feed(h, event("check_run.completed", { head: "h1", prs: [9] }))).toEqual([]);
  await feed(h, event("pull_request.closed", { number: 9 }), event("pull_request.reopened", { number: 9 }));
  expect((await state(h))?.state).toBe("closed");
  // The push gate no longer vouches for the generation's fix tasks.
  const facts = await h.host.workers.invoke("ship", "codehost:facts", { repo: REPO, branch: "agent/1/x", task: "t1" }, 20_000, {});
  expect(facts).toEqual({ ok: true, value: {} });
  // A fresh hand-off adopts it as a new generation.
  await feed(h, event("pull_request.labeled", { number: 9, label: "ship", actor: "maya" }));
  expect(await state(h)).toEqual({ state: "active", generation: 2 });
});

test("retention: a PR closed 90 days ago is gone with its rows; an open one, a handed-back one and a recently closed one stay, and a reopen clears the mark", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ checks: { state: "red", failing: 1 } });
  const pool = h.db.owner.pool;
  const prs = [9, 10, 11, 12];
  for (const n of prs) {
    await feed(h, event("pull_request.labeled", { number: n, label: "ship", actor: "maya" }));
    await pool.query("insert into mod_ship.fixes (marker, repo, number, head, generation, task) values ($1, 'acme/api', $2, 'h1', 1, $3)", [`ship:fix:${n}`, n, `t${n}`]);
    await pool.query("insert into mod_ship.repairs (repo, number, head, generation, check_id, hash, base, base_ref, plan, phase) values ('acme/api', $1, 'h1', 1, 'c', 'h', 'b', 'main', '{}', 'done')", [n]);
    await pool.query("insert into mod_ship.asks (repo, number, head, kind) values ('acme/api', $1, 'h1', 'rerun') on conflict do nothing", [n]);
  }
  // 9 closed; 10 handed back; 11 stays open; 12 closed and reopened.
  await feed(h, event("pull_request.closed", { number: 9 }), event("pull_request.unlabeled", { number: 10, label: "ship", actor: "maya" }), event("pull_request.closed", { number: 10 }), event("pull_request.closed", { number: 12 }));
  expect((await pool.query("select number from mod_ship.adoptions where closed_at is not null order by number")).rows).toEqual([{ number: 9 }, { number: 12 }]);
  await feed(h, event("pull_request.reopened", { number: 12 }));
  expect((await pool.query("select (select count(*)::int from mod_ship.adoptions where closed_at is not null) + (select count(*)::int from mod_ship.fixes where number = 12 and closed_at is not null) as n")).rows).toEqual([{ n: 1 }]);
  await feed(h, event("pull_request.closed", { number: 12 }));
  // A fix that ended long ago on a PR still open stays: a reopen of its task finds it.
  await pool.query("update mod_ship.fixes set run = 'ended', ended_at = now() - interval '200 days' where number = 11");
  const later = new Date(Date.now() + 91 * 86_400_000);
  await moduleRetention(h.host, new Date(Date.now() + 60 * 86_400_000));
  expect((await pool.query("select distinct number from mod_ship.adoptions order by number")).rows.map((r) => r.number)).toEqual([9, 10, 11, 12]);
  await moduleRetention(h.host, later);
  const left = async (t: string) => (await pool.query(`select distinct number from mod_ship.${t} order by number`)).rows.map((r) => r.number);
  for (const t of ["adoptions", "fixes", "repairs", "asks"]) expect(await left(t)).toEqual([10, 11]);
});

test("a task's own PR is not handed back by a label removal", async () => {
  h = await fresh();
  await h.setting("ship", ship);
  await h.facts({ task: "t7", checks: { state: "red", failing: 1 } });
  await feed(h, event("pull_request.opened", { number: 9, head: "h1" }, { author: "aidenhq[bot]" }));
  expect((await state(h))?.state).toBe("active");
  // A member's label on it and its removal leave it the task's.
  await feed(h, event("pull_request.labeled", { number: 9, label: "ship", actor: "maya" }));
  await feed(h, event("pull_request.unlabeled", { number: 9, label: "ship", actor: "maya" }));
  expect((await state(h))?.state).toBe("active");
});
