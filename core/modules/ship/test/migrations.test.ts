import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { sharedWorld } from "../../../test/shared-world.ts";
import { resetShipWorld, shipWorld } from "./world.ts";

// A migration over live rows is proven on a seeded copy of the table before it: every state a row can be in today reads the
// same through the new columns as through the old ones.
const fresh = sharedWorld(() => shipWorld(), resetShipWorld);
const sql = (name: string) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8");

test("the fix back-fill reads every live row's kinds and run state as its marker and booleans did", async () => {
  const h = await fresh();
  const c = await h.db.owner.pool.connect();
  try {
    await c.query("drop schema if exists ship_before_0026 cascade; create schema ship_before_0026");
    await c.query("create table ship_before_0026.fixes (like mod_ship.fixes including defaults)");
    await c.query("alter table ship_before_0026.fixes drop column kinds, drop column run");
    const markers = [
      "ship:fix:acme/api#1:abc123:g1:ci",
      "ship:fix:acme/api#1:abc123:g2:conflicts+review:r3",
      "ship:fix:acme/api#1:abc123:g1:review",
      "ship:fix:acme/api#1:abc123:g1:carry",
      "ship:fix:acme/api#1:abc123:g1:intent+conflicts",
      "ship:fix:acme/api#1:abc123:g1:conflicts:r2",
      "ship:fix:my.org/my-repo#12:deadbeef:g10:review+ci:r2",
      "ship:fix:acme/ci#5:h1:g1:review",
      "ship:fix:acme/api#3:imported-2:g1:ci",
      "ship:dependabot:acme/api#4",
    ];
    // Each marker in every state a row reaches (a run is seen before it can work, and a capped run has stopped working), and ended.
    const states = [
      { ran: false, working: false, capped: false, ended: false },
      { ran: true, working: false, capped: false, ended: false },
      { ran: true, working: true, capped: false, ended: false },
      { ran: true, working: false, capped: true, ended: false },
      { ran: true, working: true, capped: false, ended: true },
      { ran: false, working: false, capped: false, ended: true },
    ];
    let i = 0;
    for (const marker of markers) {
      for (const s of states) {
        await c.query("insert into ship_before_0026.fixes (marker, repo, number, head, generation, task, filed, ran, working, capped, ended) values ($1, 'acme/api', 1, 'h', 1, 't', true, $2, $3, $4, $5)", [`${marker}~${i++}`, s.ran, s.working, s.capped, s.ended]);
      }
    }
    // The marker's state suffix is only the test's key: the old regexes and the back-fill read the marker as it was.
    await c.query("update ship_before_0026.fixes set head = split_part(marker, '~', 2), marker = split_part(marker, '~', 1)");
    const old = `select head as k,
        marker ~ ':((\\w+\\+)*(ci|conflicts)(\\+\\w+)*)(:r\\d+)?$' as counted, marker ~ ':(\\w+\\+)*ci(\\+\\w+)*(:r\\d+)?$' as ci,
        marker ~ ':(\\w+\\+)*conflicts(\\+\\w+)*(:r\\d+)?$' as conflicts, marker ~ ':conflicts(:r\\d+)?$' as only_conflicts,
        not ended as open, not ended and not working as push_ends, not ended and not capped as unarmed_ends,
        not ended and ran and not capped as idle_ends, not ended and not ran as queued_ends,
        case when ended then null when working then 'working' when not ran then 'queued' when capped then 'capped' else 'settling' end as busy
      from ship_before_0026.fixes order by head::int`;
    const before = (await c.query(old)).rows;
    await c.query("set search_path to ship_before_0026");
    await c.query(sql("0026_fix_run.sql"));
    await c.query("reset search_path");
    const after = (await c.query(`select head as k,
        kinds && array['ci', 'conflicts'] as counted, 'ci' = any(kinds) as ci, 'conflicts' = any(kinds) as conflicts, kinds = array['conflicts'] as only_conflicts,
        run <> 'ended' as open, run in ('queued', 'idle', 'capped') as push_ends, run not in ('ended', 'capped') as unarmed_ends,
        run in ('working', 'idle') as idle_ends, run = 'queued' as queued_ends,
        case run when 'ended' then null when 'idle' then 'settling' else run end as busy
      from ship_before_0026.fixes order by head::int`)).rows;
    expect(after).toHaveLength(markers.length * states.length);
    expect(after).toEqual(before);
  } finally {
    await c.query("drop schema if exists ship_before_0026 cascade");
    c.release();
  }
});
