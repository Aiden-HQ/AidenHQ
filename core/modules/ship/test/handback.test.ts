import { expect, test } from "bun:test";
import { sharedWorld } from "../../../test/shared-world.ts";
import { resetShipWorld, shipWorld, type ShipWorld } from "./world.ts";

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
  const r = await x.host.workers.invoke("ship", "subscriber:ship.on_github", { events }, 20_000, {});
  if (!("ok" in r)) throw new Error(r.why);
  return r.value as Out[];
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
