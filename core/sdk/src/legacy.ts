// A module's cutover import (phase 8 Task 7): the op `legacy_import:<module>` reads the legacy tables the cutover staged
// for it (read-only SQLite snapshots holding only the tables the module owns) and writes the module's own schema.
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { HostApi } from "./module.ts";
import { Cursor } from "./source.ts";

const Input = z.object({
  files: z.array(z.object({ rel: z.string(), path: z.string() })),
  idmap: z.object({ tasks: z.record(z.string(), z.string()), agents: z.record(z.string(), z.string()) }),
});

/** What an import returns: rows carried per table, source cursors, tables dropped with why, and the work still owed. */
export type LegacyResult = {
  counts: Record<string, number>;
  cursors?: { source: string; account: string; scope: string; cursor: z.infer<typeof Cursor>; liveSince: string; everyMs: number; historyDays: number; retire: "keep" | "purge" }[];
  dropped?: { table: string; why: string }[];
  obligations?: { legacyRef: string; key: string; state: string; file: string; dueAt?: string }[];
};

export type LegacyStore = {
  /** The file's path under the legacy root, as an obligation names it. */
  rel: string;
  has(table: string): boolean;
  rows(sql: string, ...params: (string | number)[]): Record<string, unknown>[];
};

export type LegacyRun = {
  db: HostApi["db"];
  call: HostApi["call"];
  /** Legacy task and agent ids to the new ones. */
  idmap: { tasks: Record<string, string>; agents: Record<string, string> };
  /** The staged store for a declared legacy file, or none when the install never had it. */
  store(rel: string): LegacyStore | undefined;
};

/** A legacy millisecond timestamp as an ISO time; a missing one is `undefined`. */
export const legacyTime = (ms: unknown): string | undefined => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined);

/** The `ops.legacy_import` handler of a module: `run` answers `legacy_import:<module>`. */
export function legacyImport(module: string, run: (r: LegacyRun) => Promise<LegacyResult>): (rest: string, input: unknown, ctx: HostApi) => Promise<LegacyResult> {
  return async (rest, input, ctx) => {
    if (rest !== module) throw new Error(`legacy_import:${rest} is not this module's op (${module})`);
    const { files, idmap } = Input.parse(input);
    const open: DatabaseSync[] = [];
    try {
      return await run({
        db: ctx.db,
        call: ctx.call,
        idmap,
        store(rel) {
          const f = files.find((x) => x.rel === rel);
          if (!f) return undefined;
          const db = new DatabaseSync(f.path, { readOnly: true });
          open.push(db);
          return {
            rel,
            has: (t) => db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(t) !== undefined,
            rows: (sql, ...p) => db.prepare(sql).all(...p),
          };
        },
      });
    } finally {
      for (const db of open) db.close();
    }
  };
}
