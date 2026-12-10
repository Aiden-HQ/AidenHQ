import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WAITS, type WaitCode } from "../src/round.ts";
import { sharedWorld } from "../../../test/shared-world.ts";
import { handled, resetShipWorld, shipWorld, type ShipWorld } from "./world.ts";

// Every wait Ship makes has an owner and an exit (round.ts `WAITS`): a person's wait is said on the PR and lifted by that person
// (a new commit, a review, a hand-off); a machine's has a bound, past which Ship's health names the PR stuck to the Fleet Steward
// while Ship keeps retrying. No wait is a stored hold: each round derives it again from GitHub's facts and Ship's rows.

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

test("a machine's wait past its bound is raised as its own incident, owner and all; a person's wait never is; progress resolves it", async () => {
  const h: ShipWorld = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  const all = codes.map((code, i) => ({ code, number: 500 + i, age: WAITS[code].bound === null ? 30 * 24 * 60 : (WAITS[code].bound ?? 0) / 60_000 + 1 }));
  for (const r of all) {
    await h.db.owner.pool.query(
      "insert into mod_ship.adoptions (repo, number, state, via, head, wait_code, wait_why, wait_since, next_at) values ($1, $2, 'active', 'label', 'h1', $3, $4, now() - $5 * interval '1 minute', now() + interval '1 day')",
      [REPO, r.number, r.code, `waiting (${r.code})`, r.age],
    );
  }
  const tick = (position: string) => handled(h, "subscriber:ship.on_ship", { events: [{ position, source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] });
  await tick("9100");
  const machine = all.filter((r) => WAITS[r.code].bound !== null);
  const stuck = await h.db.owner.pool.query("select cause, episode from mod_ship.stuck order by cause");
  expect(stuck.rows.map((r) => r.cause).sort()).toEqual(machine.map((r) => `pr:${REPO}/${r.number}:${r.code}`).sort());
  for (const r of stuck.rows) expect(String(r.episode)).toStartWith("h1:");
  // A later tick with nothing changed raises nothing new.
  await tick("9101");
  expect((await h.db.owner.pool.query("select count(*)::int as n from mod_ship.stuck")).rows[0]?.n).toBe(machine.length);
  // Each moves on (a later round stored another wait): its incident is resolved, observed.
  await h.db.owner.pool.query("update mod_ship.adoptions set wait_since = now()");
  await tick("9102");
  expect((await h.db.owner.pool.query("select cause from mod_ship.stuck")).rows).toEqual([]);
});
