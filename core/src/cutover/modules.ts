import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { Cursor } from "@aidenhq/core-sdk";
import { z } from "zod";
import { KIND, listed } from "./idmap.ts";
import { importSourceState, type SourceScopeState } from "./cursors.ts";
import { STORES } from "./map.ts";
import type { Counts, ModuleImports, StepCtx } from "./step.ts";

// Module legacy state (plan Task 7). A module that carries state out of a legacy store declares `legacy_import: { files }` in
// its manifest and answers the op `legacy_import:<module>`. The importer copies each declared file into a directory the
// module's worker reads (read-only), calls the op with the staged paths and the legacy-to-new id maps, and carries what
// comes back: counts, source cursors, dropped tables with their reasons, and owed items. A re-run changes nothing, because
// the op is idempotent and every owed item is keyed.

/** The op namespace a module host registers for it: one op per module, named `legacy_import:<module>`. */
const LEGACY_IMPORT_OP = /^[a-z0-9][a-z0-9_-]*$/;
export const legacyImportOp = (module: string) => `legacy_import:${module}`;
/** Registers the op namespace on a module host, so a module's `legacy_import:<module>` call is accepted. */
export const registerLegacyImport = (host: { registerOpNamespace(prefix: string, rest: z.ZodType): void }) => host.registerOpNamespace("legacy_import", z.string().regex(LEGACY_IMPORT_OP));

const Result = z.object({
  counts: z.record(z.string(), z.number()),
  cursors: z
    .array(
      z.object({
        source: z.string(),
        account: z.string(),
        scope: z.string(),
        cursor: Cursor,
        liveSince: z.coerce.date(),
        everyMs: z.number().int().nonnegative(),
        historyDays: z.number().int().nonnegative(),
        retire: z.enum(["keep", "purge"]),
      }),
    )
    .default([]),
  dropped: z.array(z.object({ table: z.string(), why: z.string() })).default([]),
  obligations: z.array(z.object({ legacyRef: z.string(), key: z.string(), state: z.string(), dueAt: z.coerce.date().optional() })).default([]),
});

/** The modules the legacy map hands tables to, with each one's stores. */
function moduleStores(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [store, tables] of Object.entries(STORES))
    for (const fate of new Set(Object.values(tables)))
      if (fate.fate === "module") out.set(fate.module, [...(out.get(fate.module) ?? []), store]);
  return out;
}

async function idmaps(ctx: StepCtx): Promise<{ tasks: Record<string, string>; agents: Record<string, string> }> {
  const { rows } = await ctx.owner.pool.query("select kind, legacy_id, new_id from cutover.idmap where workspace_id = $1 and kind in ($2, $3)", [ctx.ws, KIND.task, KIND.agent]);
  const of = (kind: string) => Object.fromEntries(rows.filter((r) => r.kind === kind).map((r) => [String(r.legacy_id), String(r.new_id)]));
  return { tasks: of(KIND.task), agents: of(KIND.agent) };
}

/** Runs every loaded module's `legacy_import` over its staged legacy files. */
export async function importModuleStores(ctx: StepCtx): Promise<Counts> {
  const counts: Counts = { legacy: 0, imported: 0, dropped: {} };
  const port = ctx.modules;
  if (!port) return counts;
  const maps = await idmaps(ctx);
  for (const [module, stores] of moduleStores()) {
    const declared = port.files(module);
    if (!declared) continue;
    // Only what the module declared and the install has: a store legacy never created is nothing to import.
    const staged: { rel: string; path: string }[] = [];
    const dir = join(port.dir, module);
    rmSync(dir, { recursive: true, force: true });
    for (const rel of declared) {
      if (!stores.includes(rel)) throw new Error(`module ${module} declares legacy file ${rel}, which the legacy map does not hand it`);
      try {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        cpSync(join(ctx.src.root, rel), join(dir, rel));
        staged.push({ rel, path: `${port.at}/${module}/${rel}` });
      } catch (err) {
        if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
      }
    }
    if (!staged.length) continue;
    try {
      const out = await port.invoke(module, { files: staged, idmap: maps });
      if (!("ok" in out)) throw new Error(`module ${module}'s legacy import failed (${out.error}): ${out.why}`);
      const r = Result.parse(out.value);
      counts.legacy += Object.values(r.counts).reduce((a, b) => a + b, 0);
      counts.imported += Object.values(r.counts).reduce((a, b) => a + b, 0);
      await ctx.store.tx(async (tx) => {
        for (const d of r.dropped) {
          counts.dropped[`${module}.${d.table}`] = (counts.dropped[`${module}.${d.table}`] ?? 0) + 1;
          await listed(tx, ctx.ws, "tail", { kind: "module-table", ref: `${module}.${d.table}`, why: `dropped: ${d.why}` });
        }
        for (const o of r.obligations)
          await tx.query(
            `insert into cutover.obligations (workspace_id, key, store, legacy_state, disposition, payload) values ($1, $2, $3, $4, 'module', $5) on conflict do nothing`,
            [ctx.ws, `import:module:${module}:${o.key}`, module, o.state, JSON.stringify({ legacyRef: o.legacyRef, dueAt: o.dueAt?.toISOString() ?? null })],
          );
        // Each account's cursors, not live until the cutover turns it on.
        const accounts = new Map<string, { source: string; account: string; liveSince: Date; scopes: SourceScopeState[] }>();
        for (const c of r.cursors) {
          const k = `${c.source}\u0000${c.account}`;
          const a = accounts.get(k) ?? { source: c.source, account: c.account, liveSince: c.liveSince, scopes: [] };
          a.liveSince = c.liveSince < a.liveSince ? c.liveSince : a.liveSince;
          a.scopes.push({ scope: c.scope, cursor: c.cursor, liveSince: c.liveSince, everyMs: c.everyMs, historyDays: c.historyDays, retire: c.retire });
          accounts.set(k, a);
        }
        for (const a of accounts.values()) await importSourceState(tx, ctx.ws, a, ctx.now());
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return counts;
}
