// A module's cutover import (phase 8 Task 7): the op `legacy_import:<module>` reads the legacy tables the cutover staged
// for it (read-only SQLite snapshots holding only the tables the module owns) and writes the module's own schema.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { HostApi } from "./module.ts";
import { Cursor } from "./source.ts";

const Input = z.object({
  files: z.array(z.object({ rel: z.string(), path: z.string() })),
  // Each declared legacy warehouse table's staged file (SQLite, a table `rows` of JSON texts), by `src_<schema>.<table>`; a table
  // the install never had is absent.
  warehouse: z.record(z.string(), z.string()).default({}),
  idmap: z.object({ tasks: z.record(z.string(), z.string()), numbers: z.record(z.string(), z.string()), agents: z.record(z.string(), z.string()), markers: z.record(z.string(), z.string()).default({}), keys: z.record(z.string(), z.string()).default({}), identifiers: z.record(z.string(), z.string()).default({}) }),
});

/**
 * One kind of legacy row as an import accounted for it: `read` legacy rows, `carried` written or matched in the module's store
 * (a row already there counts), `skipped` left out by reason. The cutover's verification fails when `carried` and `skipped`
 * account for fewer rows than were read.
 */
export type LegacyCount = { read: number; carried: number; skipped?: Record<string, number> };

/** What an import returns: rows accounted per kind, source cursors, tables dropped with why, and the work still owed. */
export type LegacyResult = {
  counts: Record<string, LegacyCount>;
  cursors?: { source: string; account: string; scope: string; cursor: z.infer<typeof Cursor>; liveSince: string; everyMs: number; historyDays: number; retire: "keep" | "purge" }[];
  dropped?: { table: string; why: string }[];
  /** What the import should say that is neither carried nor lost (an input the cutover did not stage), listed in the report without reading as data loss. */
  notes?: string[];
  /** Work to file on an agent's event routine once the import is in (a backlog the new core would otherwise leave until a new item), filed as an external input of one of the module's own routines. */
  work?: { agent: string; routine: string; key: string; body: unknown }[];
  obligations?: { legacyRef: string; key: string; state: string; file: string; dueAt?: string }[];
};

/**
 * Counts an import's rows per kind: `read` what the legacy query returned, then `carried` or `skipped` (with why) each row it
 * handled. A row read and neither carried nor skipped is a shortfall the cutover's verification stops on.
 */
export function tally(): { counts: Record<string, LegacyCount>; read(kind: string, n: number): void; carried(kind: string, n?: number): void; skipped(kind: string, why: string, n?: number): void } {
  const counts: Record<string, LegacyCount> = {};
  const of = (kind: string) => (counts[kind] ??= { read: 0, carried: 0, skipped: {} });
  return {
    counts,
    read: (kind, n) => void (of(kind).read += n),
    carried: (kind, n = 1) => void (of(kind).carried += n),
    skipped: (kind, why, n = 1) => {
      const s = (of(kind).skipped ??= {});
      s[why] = (s[why] ?? 0) + n;
    },
  };
}

type LegacyStore = {
  /** The file's path under the legacy root, as an obligation names it. */
  rel: string;
  has(table: string): boolean;
  rows(sql: string, ...params: (string | number)[]): Record<string, unknown>[];
};

type LegacyRun = {
  db: HostApi["db"];
  call: HostApi["call"];
  /** Legacy task and agent ids to the new ones; `numbers` gives a task's number, by its legacy id; `markers` the number of the imported task carrying each marker (closed tasks too); `keys` an agent's new id by its key (legacy modules named agents by key); `identifiers` a task's new id by its legacy identifier (`<prefix>-<number>`). */
  idmap: { tasks: Record<string, string>; numbers: Record<string, string>; agents: Record<string, string>; markers: Record<string, string>; keys: Record<string, string>; identifiers: Record<string, string> };
  /** The staged store for a declared legacy file, or none when the install never had it. */
  store(rel: string): LegacyStore | undefined;
  /** The text of a staged state file (a module whose legacy state is a JSON file), or none when the install never had it. */
  file(rel: string): string | undefined;
  /** The rows of a declared legacy warehouse table (`legacy_import.warehouse`), or none when the install never had it. */
  warehouse(table: string): Record<string, unknown>[] | undefined;
};

/** A legacy millisecond timestamp as an ISO time; a missing one is `undefined`. */
export const legacyTime = (ms: unknown): string | undefined => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined);

/** The `ops.legacy_import` handler of a module: `run` answers `legacy_import:<module>`. */
export function legacyImport(module: string, run: (r: LegacyRun) => Promise<LegacyResult>): (rest: string, input: unknown, ctx: HostApi) => Promise<LegacyResult> {
  return async (rest, input, ctx) => {
    if (rest !== module) throw new Error(`legacy_import:${rest} is not this module's op (${module})`);
    const { files, idmap, warehouse } = Input.parse(input);
    const open: DatabaseSync[] = [];
    try {
      return await run({
        db: ctx.db,
        call: ctx.call,
        idmap,
        warehouse(table) {
          const path = warehouse[table];
          if (!path) return undefined;
          const db = new DatabaseSync(path, { readOnly: true });
          try {
            return db.prepare("select row from rows").all().map((r) => z.record(z.string(), z.unknown()).parse(JSON.parse(String(r.row))));
          } finally {
            db.close();
          }
        },
        file: (rel) => {
          const f = files.find((x) => x.rel === rel);
          return f ? readFileSync(f.path, "utf8") : undefined;
        },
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
