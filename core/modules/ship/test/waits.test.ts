import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WAITS, type WaitCode } from "../src/round.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { handled, resetShipWorld, shipWorld, type ShipWorld } from "./world.ts";

// Every wait Ship makes has an owner and an exit (round.ts `WAITS`): a person's wait is said on the PR and lifted by that person
// (a new commit, a review, a hand-off); a machine's has a bound, past which the PR and `ship_status` say it is late while Ship keeps
// retrying. No wait is a stored hold: each round derives it again from GitHub's facts and Ship's rows.

const fresh = sharedWorld(() => shipWorld(), resetShipWorld);
const REPO = "acme/api";
const codes = Object.keys(WAITS) as WaitCode[];
const src = ["round.ts", "subscriber.ts", "repair.ts"].map((f) => readFileSync(join(import.meta.dir, "../src", f), "utf8")).join("\n");

test("every wait has an owner, and a machine's wait has a bound while a person's has none", () => {
  for (const code of codes) {
    const w = WAITS[code];
    expect({ code, owner: typeof w.owner }).toEqual({ code, owner: "string" });
    expect({ code, bounded: w.bound !== null }).toEqual({ code, bounded: w.owner !== "person" });
    // A hold is only ever a person's: a machine's wait is retried, never parked.
    if ("hold" in w) expect({ code, owner: w.owner }).toEqual({ code, owner: "person" });
  }
});

test("every wait in the table is one a round can make (no dead codes), and the rounds make no code outside it", () => {
  const table = src.slice(src.indexOf("export const WAITS"), src.indexOf("export type WaitCode"));
  const rest = src.replace(table, "");
  for (const code of codes) expect({ code, made: new RegExp(`["']${code}["']`).test(rest) }).toEqual({ code, made: true });
  const made = [...rest.matchAll(/\bwait\(\s*"([a-z_]+)"|code: "([a-z_]+)"/g)].map((m) => m[1] ?? m[2]);
  for (const code of made) expect({ code, known: codes.includes(code as WaitCode) }).toEqual({ code, known: true });
});

test("a machine's wait past its bound is said on the PR and in ship_status, owner and all; a person's wait never is", async () => {
  const h: ShipWorld = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  // A member's PR whose checks have run for three hours (checks_running is GitHub's, bounded at two).
  await h.facts({ checks: { state: "pending", failing: 0 } });
  await handled(h, "subscriber:ship.on_github", { events: [{ position: "9099", source: "github", kind: "pull_request.labeled", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, data: { number: 600, label: "ship", actor: "maya" } } }] });
  await h.db.owner.pool.query("update mod_ship.adoptions set wait_since = now() - interval '3 hours', next_at = now() where number = 600");
  const out = (await handled(h, "subscriber:ship.on_ship", { events: [{ position: "9100", source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] })) as { tool?: string; args?: { body?: string } }[];
  expect(out.filter((e) => e.tool === "pr_note").map((e) => e.args?.body)).toEqual([expect.stringContaining("waited on GitHub longer than expected at h1")]);
  const status = await h.host.workers.invoke("ship", "tool:ship.ship_status", { repo: REPO }, 20_000, { bound: { connection: "ship", account: "default" } });
  expect("ok" in status ? (status.value as { holds: unknown[] }).holds : status).toContainEqual(expect.objectContaining({ number: 600, owner: "github", state: "late" }));
  // A fleet PR, which hears no routine status, hears this too.
  await h.facts({ task: "t1", checks: { state: "pending", failing: 0 } });
  await handled(h, "subscriber:ship.on_github", { events: [{ position: "9101", source: "github", kind: "pull_request.opened", actor: { kind: "connector", connection: "github" }, body: { resource: REPO, author: "aidenhq", data: { number: 601, head: "h1" } } }] });
  await h.db.owner.pool.query("update mod_ship.adoptions set wait_since = now() - interval '3 hours', next_at = now() where number = 601");
  const fleet = (await handled(h, "subscriber:ship.on_ship", { events: [{ position: "9102", source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] })) as { tool?: string; args?: { number?: number; body?: string } }[];
  expect(fleet.filter((e) => e.tool === "pr_note" && e.args?.number === 601).map((e) => e.args?.body)).toEqual([expect.stringContaining("waited on GitHub longer than expected at h1")]);
  // Paused, Ship reads nothing again, so no wait is called late.
  await h.setting("ship_paused", true);
  const paused = await h.host.workers.invoke("ship", "tool:ship.ship_status", { repo: REPO }, 20_000, { bound: { connection: "ship", account: "default" } });
  expect("ok" in paused ? (paused.value as { holds: { state: string }[] }).holds.filter((x) => x.state === "late") : paused).toEqual([]);
  await h.setting("ship_paused", false);
});

test("a machine's wait past its bound raises one incident, a replay raises nothing, observed progress resolves it, a restart reconciles; a person's wait never does", async () => {
  const h: ShipWorld = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  // The setting's own background pass makes every adoption due and rounds it: wait it out, so only this test's passes round.
  const behind = async () => (await h.db.owner.pool.query("select 1 from core.subscriptions s where s.module = 'ship' and s.position < (select coalesce(max(l.position), 0) from events.log l where l.kind in ('settings.changed', 'ship.due')) limit 1")).rows.length > 0;
  for (let i = 0; await behind(); i++) {
    if (i >= 800) throw new Error("Ship's subscriptions did not catch up with the setting's change within 20 s");
    await Bun.sleep(25);
  }
  const mins = (code: WaitCode) => (WAITS[code].bound === null ? 30 * 24 * 60 : (WAITS[code].bound ?? 0) / 60_000 + 1);
  const all = codes.map((code, i) => ({ code, number: 700 + i }));
  for (const r of all) {
    await h.db.owner.pool.query(
      "insert into mod_ship.adoptions (repo, number, state, via, head, wait_code, wait_why, wait_since, next_at) values ($1, $2, 'active', 'label', 'h1', $3, $4, now() - $5 * interval '1 minute', now() + interval '1 day')",
      [REPO, r.number, r.code, `waiting (${r.code})`, mins(r.code)],
    );
  }
  const tick = (position: string) => handled(h, "subscriber:ship.on_ship", { events: [{ position, source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] });
  const machine = all.filter((r) => WAITS[r.code].bound !== null);
  const cause = (r: { code: string; number: number } | undefined) => `pr:${REPO}/${r?.number}:${r?.code}`;
  const move = (r: { number: number } | undefined, set: string) => h.db.owner.pool.query(`update mod_ship.adoptions set ${set} where number = $1`, [r?.number]);
  // The incident tasks of these PRs (the kernel's lifecycle: one task per cause, closed only by a resolve with evidence).
  const tasks = async () => {
    const rows = await h.q("select substr(m.marker, length('incident:ship|') + 1) as cause, t.status, t.title from core.tasks t join core.task_markers m on m.task_id = t.id where m.marker like 'incident:ship|pr:acme/api/7%' order by m.marker");
    return rows;
  };
  const open = async () => (await tasks()).filter((t) => t.status === "open").map((t) => String(t.cause)).sort();
  // Late machine waits raise once each, the owner in the words; a person's wait never does.
  await tick("9201");
  expect(await open()).toEqual(machine.map(cause).sort());
  expect(await tasks()).toContainEqual(expect.objectContaining({ title: expect.stringContaining("past its bound") }));
  // A replay (the next tick, a restart of the worker) raises nothing more and resolves nothing.
  await tick("9202");
  expect(await tasks()).toHaveLength(machine.length);
  expect(await open()).toEqual(machine.map(cause).sort());
  // The kernel's open set outlives the worker: the next pass reads it, re-raises nothing and resolves the PR that closed.
  await move(machine[0], "state = 'closed'");
  await tick("9204");
  expect(await open()).toEqual(machine.slice(1).map(cause).sort());
  // Progress of the other kinds: the wait cleared, the head moved past it.
  await move(machine[1], "wait_code = null, wait_why = null, wait_since = null");
  await move(machine[2], "head = 'h2', wait_since = now()");
  await tick("9205");
  expect(await open()).toEqual(machine.slice(3).map(cause).sort());
  expect((await tasks()).filter((t) => t.status === "done").map((t) => String(t.cause)).sort()).toEqual(machine.slice(0, 3).map(cause).sort());
  // The same wait under another word of its owner keeps its start: still the same stuck PR, so nothing is resolved.
  const target = machine.slice(3).find((r) => WAITS[r.code].owner === "github" && r.code !== "checks_unread");
  if (target) {
    await move(target, "wait_code = 'checks_unread'");
    await tick("9206");
    expect(await open()).toEqual(expect.arrayContaining([cause(target), `pr:${REPO}/${target.number}:checks_unread`]));
  }
});
