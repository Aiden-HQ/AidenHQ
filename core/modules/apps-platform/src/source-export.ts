import type { HostApi } from "@aidenhq/core-sdk";
import { z } from "@aidenhq/core-sdk";
import { checkScopes, cursorKeys, cursorToken, exportRowsSql, Filter, pick, readCursor, recordServed, SOURCE_VIEW_MAX } from "./warehouse.ts";
import { parse, who } from "./util.ts";

// The bulk path for a large backlog: one call writes a bounded batch of a filtered view to a JSON Lines file in the calling
// agent attempt's own workspace, and returns a manifest whose cursor one source_ack covers. The rows go to that file, never
// through the model's tool result; source_new's delivered-page contract is untouched and no cursor advances past an unwritten row.

// The batch bounds: rows first, then bytes (the warehouse keeps a row boundary, so the last written seq is exact).
const EXPORT_ROWS = 5_000;
const EXPORT_BYTES = 16 * 1024 * 1024;
const EXPORT_ROWS_MAX = 20_000;
// The smallest byte bound a caller may ask for the batch; the first row always goes, so even a larger row cannot stall it.
const EXPORT_BYTES_MIN = 256 * 1024;
const EXPORT_BYTES_MAX = 32 * 1024 * 1024;

const ExportArgs = Filter.extend({
  view: z.string().max(SOURCE_VIEW_MAX),
  rows: z.number().int().min(1).max(EXPORT_ROWS_MAX).optional(),
  bytes: z.number().int().min(EXPORT_BYTES_MIN).max(EXPORT_BYTES_MAX).optional(),
}).strict();

const Manifest = z.object({
  file: z.string().nullable(),
  rows: z.number().int().nonnegative(),
  first_seq: z.number().int().nonnegative().nullable(),
  last_seq: z.number().int().nonnegative().nullable(),
  bytes: z.number().int().nonnegative(),
});

/**
 * Writes the next batch of a filtered view after the caller's own cursor as JSON Lines to a file in the calling attempt's
 * workspace. The file is complete before the returned cursor exists; an interrupted or retried call writes nothing over and
 * advances nothing, so it repeats rows at worst. One source_ack of the cursor advances this agent's cursor for this filter
 * across exactly the exported rows.
 */
export async function sourceExport(input: unknown, ctx: HostApi): Promise<unknown> {
  const { view, rows: askedRows, bytes: askedBytes, ...filter } = parse(ExportArgs, input, "source_export");
  const rows = askedRows ?? EXPORT_ROWS;
  const bytes = askedBytes ?? EXPORT_BYTES;
  const agent = (await who(ctx)).key;
  const { stream: s, siblings } = await pick(ctx, view);
  const canonical = `${s.schema}.${s.view}`;
  const { key, keys } = cursorKeys(s, filter);
  // Validate the filter against the view before any work (an unknown scope is refused with the real ones).
  exportRowsSql({ s, f: filter, cursor: null, limit: 1, bytes });
  await checkScopes(ctx, s, filter, siblings);
  // The same start source_new uses: the later of this filter's own cursor and the unfiltered one, else a day back.
  const { cursor, newest } = await readCursor(ctx, { agent, s, view: canonical, keys });
  const q = exportRowsSql({ s, f: filter, cursor, limit: rows, bytes });
  const got = Manifest.parse(await ctx.host("apps.workspace_export", { sql: q.text, params: q.values, rows, bytes }));
  if (got.rows === 0 || got.last_seq === null) return { file: null, rows: 0, first_seq: null, last_seq: null, cursor: null, bytes: 0 };
  // Only a complete file records what was served; the ack gate reads this, and an interrupted export never wrote it.
  await recordServed(ctx, { agent, view: canonical, key, seq: got.last_seq, newest });
  return { ...got, cursor: cursorToken(canonical, String(got.last_seq), key) };
}
