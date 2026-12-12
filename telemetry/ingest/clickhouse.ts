// Inserts over ClickHouse's HTTP interface as the insert-only `ingest` user. Async inserts with a wait: an answer means stored.
import type { Table } from "./server.ts";

export function clickhouse(o: { url: string; user: string; password: string; fetch?: typeof fetch }) {
  const doFetch = o.fetch ?? fetch;
  const headers = { "x-clickhouse-user": o.user, "x-clickhouse-key": o.password };
  const query = async (sql: string, body?: string) => {
    const u = new URL(o.url);
    u.searchParams.set("query", sql);
    for (const [k, v] of Object.entries({ async_insert: "1", wait_for_async_insert: "1", date_time_input_format: "best_effort", input_format_skip_unknown_fields: "0" })) u.searchParams.set(k, v);
    const r = await doFetch(u, { method: "POST", headers, body: body ?? "", signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`ClickHouse answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
    return r.text();
  };
  return {
    async insert(table: Table, rows: Record<string, unknown>[]) {
      await query(`INSERT INTO telemetry.${table} FORMAT JSONEachRow`, rows.map((r) => JSON.stringify(r)).join("\n"));
    },
    async healthy() {
      return (await query("SELECT 1")).trim() === "1";
    },
  };
}
