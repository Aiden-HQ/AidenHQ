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

test("the due back-fill gives every live PR the time it is due at today, now and once the waits have run", async () => {
  const h = await fresh();
  const c = await h.db.owner.pool.connect();
  const S = "ship_before_0028";
  try {
    await c.query(`drop schema if exists ${S} cascade; create schema ${S}`);
    for (const t of ["adoptions", "pending", "round_claims"]) await c.query(`create table ${S}.${t} (like mod_ship.${t} including defaults)`);
    const adopt = (n: number, state: string, next: string, o: { fails?: number; deferrals?: number } = {}) =>
      c.query(`insert into ${S}.adoptions (repo, number, state, via, head, next_at, fails, deferrals) values ('acme/api', $1, $2, 'label', 'h1', ${next}, $3, $4)`, [n, state, o.fails ?? 0, o.deferrals ?? 0]);
    const intent = (n: number, ready: string, tries = 0) => c.query(`insert into ${S}.pending (position, repo, number, kind, body, ready_at, tries) values ($1, 'acme/api', $2, 'event', '{}', ${ready}, $3)`, [`${n}${tries}${ready.length}`, n, tries]);
    await adopt(1, "active", "now() - interval '1 minute'");
    await adopt(2, "active", "now() + interval '10 minutes'");
    await adopt(3, "active", "null");
    await adopt(4, "closed", "now() - interval '1 minute'");
    // Backing off after a failure or a deferral: an intent recorded since waits with it.
    await adopt(5, "active", "now() + interval '5 minutes'", { fails: 2 });
    await intent(5, "now()");
    await adopt(6, "active", "now() + interval '30 seconds'", { deferrals: 1 });
    await intent(6, "now()");
    // An intent of a PR whose round waits an hour is due now.
    await adopt(7, "active", "now() + interval '1 hour'");
    await intent(7, "now()");
    // Intents before any adoption: one due, one backing off after a failed read.
    await intent(8, "now()");
    await intent(9, "now() + interval '1 minute'", 2);
    await intent(9, "now()");
    // A round claimed by a pass whose call died, and one whose claim ran out.
    await adopt(10, "active", "now() - interval '1 minute'");
    await c.query(`insert into ${S}.round_claims (repo, number, until, tries) values ('acme/api', 10, now() + interval '2 minutes', 2)`);
    await adopt(11, "active", "now() - interval '1 minute'");
    await c.query(`insert into ${S}.round_claims (repo, number, until, tries) values ('acme/api', 11, now() - interval '1 minute', 1)`);
    // An adopted PR whose intent backs off, a stopped one, and a closed one with an intent.
    await adopt(12, "active", "now() - interval '1 minute'");
    await intent(12, "now() + interval '1 minute'", 1);
    await adopt(13, "stopped", "now() - interval '1 minute'");
    await adopt(14, "closed", "null");
    await intent(14, "now()");
    // The pass's selection before this change, as it read the tables.
    const before = async () => (await c.query(`select distinct number from (
        select repo, number from ${S}.pending p where ready_at <= now()
          and not exists (select 1 from ${S}.pending o where o.repo = p.repo and o.number = p.number and o.tries > 0 and o.ready_at > now())
          and not exists (select 1 from ${S}.adoptions a where a.repo = p.repo and a.number = p.number and a.fails > 0 and a.next_at > now())
          and not exists (select 1 from ${S}.adoptions a where a.repo = p.repo and a.number = p.number and a.deferrals > 0 and a.next_at > now())
        union all
        select repo, number from ${S}.adoptions a where state <> 'closed' and next_at <= now()
          and not exists (select 1 from ${S}.pending p where p.repo = a.repo and p.number = a.number and p.ready_at > now())
      ) u where not exists (select 1 from ${S}.round_claims c where c.repo = u.repo and c.number = u.number and c.until > now()) order by number`)).rows.map((r) => Number(r.number));
    const after = async () => (await c.query(`select number from ${S}.due d where next_at <= now() and (claimed_until is null or claimed_until <= now())
        and (exists (select 1 from ${S}.pending p where p.repo = d.repo and p.number = d.number) or exists (select 1 from ${S}.adoptions a where a.repo = d.repo and a.number = d.number and a.state <> 'closed'))
      order by number`)).rows.map((r) => Number(r.number));
    const old = await before();
    expect(old).toEqual([1, 7, 8, 11, 13, 14]);
    await c.query(`set search_path to ${S}`);
    await c.query(sql("0028_due.sql"));
    await c.query("reset search_path");
    expect(await after()).toEqual(old);
    // Two hours on, every wait and backoff has run out: both read every live PR due but the ones waiting on nothing Ship can time.
    await c.query(`update ${S}.adoptions set next_at = next_at - interval '2 hours'`);
    await c.query(`update ${S}.pending set ready_at = ready_at - interval '2 hours'`);
    await c.query(`update ${S}.round_claims set until = until - interval '2 hours'`);
    await c.query(`update ${S}.due set next_at = next_at - interval '2 hours', claimed_until = claimed_until - interval '2 hours'`);
    const later = await before();
    expect(later).toEqual([1, 2, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(await after()).toEqual(later);
    // Backing off carries over as tries and cuts.
    expect((await c.query(`select number, tries, cuts from ${S}.due where tries > 0 or cuts > 0 order by number`)).rows).toEqual([{ number: 5, tries: 2, cuts: 0 }, { number: 6, tries: 0, cuts: 1 }, { number: 9, tries: 2, cuts: 0 }, { number: 12, tries: 1, cuts: 0 }]);
  } finally {
    await c.query(`drop schema if exists ${S} cascade`);
    c.release();
  }
});
