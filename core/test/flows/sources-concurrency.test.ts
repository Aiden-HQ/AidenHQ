import { expect, test } from "bun:test";
import type { FetchResult } from "@aidenhq/core-sdk";
import { within } from "../../src/proc/index.ts";
import { setup } from "../fixtures/sources-pass.ts";
import { until } from "../until.ts";

// A full sweep commits every scope's page under the workspace's event head at once. Serializing source pages per
// workspace before a transaction opens keeps the waiters off the default pool, so claims and kernel reads continue and
// no page waits out the lock timeout.
test("more than ten concurrent non-empty source pages commit on the default pool without starving claims or the pool", async () => {
  const SCOPES = 8;
  const ACCOUNTS = ["acct", "acct2"];
  const scopes = Array.from({ length: SCOPES }, (_, i) => ({ scope: `c${String(i).padStart(2, "0")}`, retire: "keep" as const, requiredBy: ["intake"] }));
  const s = await setup({ scopes, pageSize: 2 });
  try {
    expect((s.w.core.store.pool as unknown as { options: { max: number } }).options.max).toBe(10);
    // Let the boot pass finish its hourly retention (it also takes the event head) before the sweep.
    await s.w.core.pass();
    // Each account's rows are its own, so every page writes a new row and announces its event.
    const baseFetch = s.vendor.calls.fetch;
    s.vendor.calls.fetch = async (src, account, scope, from, mode, state, deadlineMs, now) => {
      const r = (await baseFetch(src, account, scope, from, mode, state, deadlineMs, now)) as FetchResult;
      if ("page" in r) for (const it of r.page.items) if (it.table === "message" && it.row) it.row = { ...it.row, channel_id: `${account}:${String(it.row.channel_id)}`, ts: `${account}:${String(it.row.ts)}` };
      return r;
    };
    const now = s.now().getTime();
    for (const { scope } of scopes) s.vendor.add(scope, `item-${scope}`, now + 1000);
    const late = scopes.at(-1)!.scope;
    // Hold the workspace's event head before the sweep starts, so every page meets it.
    const hold = await s.w.db.owner.pool.connect();
    try {
      await hold.query("begin");
      await hold.query("select 1 from events.heads where workspace_id = $1 for update", [s.w.ws]);
      await s.connect();
      await s.api.connect(s.w.ws, "test", "acct2");
      // Fourteen scopes (seven per account) are due together: more than the default pool's ten connections. The eighth per
      // account waits for the scheduler's second pass.
      await s.w.q("update core.source_scopes set next_at = now() + interval '1 hour' where workspace_id = $1 and scope = $2", [s.w.ws, late]);
      const firstDue = await within(s.api.due(), 5_000, () => "timeout" as const);
      expect(firstDue).not.toBe("timeout");
      // Wait until every page reached the head lock wait: only the one holding the page lane may be parked on it.
      const headWaiters = async () =>
        Number((await s.w.db.owner.pool.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and state = 'active' and query ilike '%events.heads%'")).rows[0].n);
      const fetched = () => s.vendor.log.filter((l) => l.startsWith("fetch:")).length;
      await until("the pages to queue at the head", async () => {
        const waiters = await headWaiters();
        const count = fetched();
        return count >= SCOPES * ACCOUNTS.length - 2 && waiters >= 1 ? true : undefined;
      }, 10_000);
      expect(await headWaiters()).toBeLessThanOrEqual(1);
      // The pool is not starved: no session waits for a client, and a kernel read answers while the head is held.
      expect((s.w.core.store.pool as unknown as { waitingCount: number }).waitingCount).toBe(0);
      const read = await within(s.w.core.store.pool.query("select 1 as ok"), 1_000, () => "timeout" as const);
      expect(read).not.toBe("timeout");
      // A claim the scheduler makes meanwhile still lands while every page waits.
      await s.w.q("update core.source_scopes set next_at = $2 where workspace_id = $1 and scope = $3", [s.w.ws, s.now(), late]);
      const claimed = await within(s.api.due(), 5_000, () => "timeout" as const);
      expect(claimed).not.toBe("timeout");
      await until("the last scopes claimed while the head is held", async () => ((await s.w.q("select count(*)::int as n from core.source_scopes where workspace_id = $1 and scope = $2 and runs >= 1", [s.w.ws, late]))[0]?.n === ACCOUNTS.length ? true : undefined), 5_000);
    } finally {
      await hold.query("rollback");
      hold.release();
    }
    // Every page commits cleanly once the head is free, with no lock timeout.
    await until("every pass finished", async () => {
      const open = await s.w.q("select 1 from core.source_scopes where workspace_id = $1 and live_run is not null", [s.w.ws]);
      const running = await s.w.q("select 1 from src_meta.ingest_run where workspace_id = $1 and status = 'running'", [s.w.ws]);
      const done = await s.w.q("select count(*)::int as n from src_meta.ingest_run where workspace_id = $1 and status is null and finished_at is not null", [s.w.ws]);
      return open.length === 0 && running.length === 0 && done[0]?.n === SCOPES * ACCOUNTS.length ? true : undefined;
    }, 20_000);
    expect(await s.w.q("select scope, error from src_meta.ingest_run where workspace_id = $1 and error is not null", [s.w.ws])).toEqual([]);
    expect((await s.w.q("select count(*)::int as n from src_test.message"))[0]?.n).toBe(SCOPES * ACCOUNTS.length);
    for (const { scope } of scopes) {
      const rows = await s.w.q("select scope, account, live_run, state from core.source_scopes where workspace_id = $1 and scope = $2 order by account", [s.w.ws, scope]);
      expect(rows).toHaveLength(ACCOUNTS.length);
      for (const row of rows) expect(row).toMatchObject({ scope, live_run: null, state: "live" });
    }
    // The event positions follow commit order without gaps.
    const positions = (await s.w.q("select position from events.log where workspace_id = $1 and source = 'test' order by position", [s.w.ws])).map((r) => BigInt(String(r.position)));
    expect(positions.length).toBe(SCOPES * ACCOUNTS.length);
    for (let i = 1; i < positions.length; i++) expect(positions[i]).toBe(positions[i - 1]! + 1n);
  } finally {
    await s.w.close();
  }
}, 60_000);
