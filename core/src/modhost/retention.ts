import pg from "pg";
import type { Registry } from "./registry.ts";
import { log } from "../kinds/index.ts";

const DAY = 86_400_000;
const BATCH = 2_000;
// A pass takes at most this many batches per table; the next hour's pass continues.
const BATCHES = 50;

// Deletes each loaded module's declared `retention` rows (a table's rows older than `days` by its time column), in short
// batches on the module's own login. One table failing is logged and leaves the others to run.
export async function moduleRetention(
  host: { registry: Pick<Registry, "modules">; ownRows(module: string, sql: string, params: unknown[]): Promise<Record<string, unknown>[]> },
  now: Date,
): Promise<void> {
  for (const m of host.registry.modules.values()) {
    for (const r of m.manifest.retention ?? []) {
      const [table, col] = [pg.escapeIdentifier(r.table), pg.escapeIdentifier(r.time_column)];
      const before = new Date(now.getTime() - r.days * DAY);
      try {
        for (let i = 0; i < BATCHES; i++) {
          const gone = await host.ownRows(m.name, `delete from ${table} where ${col} < $1 and ctid = any(array(select ctid from ${table} where ${col} < $1 limit ${BATCH})) returning 1 as gone`, [before]);
          if (gone.length < BATCH) break;
        }
      } catch (err) {
        log("error", "modules", `retention of ${m.name}.${r.table} failed`, err);
      }
    }
  }
}
