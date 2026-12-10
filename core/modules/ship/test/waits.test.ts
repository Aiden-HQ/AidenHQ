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

test("a machine's wait past its bound makes Ship's health name it stuck, owner and all; a person's wait never does", async () => {
  const h: ShipWorld = await fresh();
  await h.setting("ship", { defaults: "cautious", repos: { [REPO]: "cautious" } });
  const machine = codes.filter((c) => WAITS[c].bound !== null);
  const all = codes.map((code, i) => ({ code, number: 500 + i, age: WAITS[code].bound === null ? 30 * 24 * 60 : (WAITS[code].bound ?? 0) / 60_000 + 1 }));
  for (const r of all) {
    await h.db.owner.pool.query(
      "insert into mod_ship.adoptions (repo, number, state, via, head, wait_code, wait_why, wait_since, next_at) values ($1, $2, 'active', 'label', 'h1', $3, $4, now() - $5 * interval '1 minute', now() + interval '1 day')",
      [REPO, r.number, r.code, `waiting (${r.code})`, r.age],
    );
  }
  await handled(h, "subscriber:ship.on_ship", { events: [{ position: "9100", source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] });
  const detail = String((await h.db.owner.pool.query("select detail from core.module_health where module = 'ship'")).rows[0]?.detail);
  expect(detail).toStartWith(`${machine.length} PRs stuck; `);
  const oldest = all.filter((r) => WAITS[r.code].bound !== null).sort((a, b) => b.age - a.age)[0]!;
  expect(detail).toContain(`${REPO}#${oldest.number}: waits on ${WAITS[oldest.code].owner} since `);
  // Each moves on (a later round stores another wait, or none): Ship is healthy again, observed.
  await h.db.owner.pool.query("update mod_ship.adoptions set wait_since = now()");
  await handled(h, "subscriber:ship.on_ship", { events: [{ position: "9101", source: "ship", kind: "ship.tick", actor: { kind: "system" }, body: {} }] });
  expect((await h.db.owner.pool.query("select detail from core.module_health where module = 'ship'")).rows[0]?.detail).toBeUndefined();
});
