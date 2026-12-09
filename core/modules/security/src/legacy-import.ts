// The cutover's import of what legacy kept outside its `finding` table: Security Watch's verdicts (`src_security.verdict`, which the
// new core has no table of, so the warehouse copy leaves it to this module). They wait in `legacy_verdicts` until `seedRows` carries
// the findings in and applies each verdict that still stands (src/seed.ts). Its retry clock (`src_security.scan_attempt`) is left
// behind, said with why.
import { legacyImport, type HostApi } from "@aidenhq/core-sdk";

const TABLE = "src_security.verdict";
const ATTEMPTS = "src_security.scan_attempt";
const CHUNK = 1000;

export default (rest: string, input: unknown, ctx: HostApi) =>
  legacyImport("security", async (r) => {
    // Legacy's per-target retry clock is left behind: the new scanner keeps its own rounds.
    const attempts = r.warehouse(ATTEMPTS)?.length;
    const left = attempts === undefined ? {} : { scan_attempt: { read: attempts, carried: 0, skipped: { "legacy's per-target retry clock: the new scanner keeps its own rounds": attempts } } };
    const rows = r.warehouse(TABLE);
    // Not staged: the cutover stops before this when legacy set its source up, so this install never had the table.
    if (!rows) return { counts: left };
    const n = await r.db.tx(async ({ query }) => {
      await query("delete from legacy_verdicts");
      let written = 0;
      for (let i = 0; i < rows.length; i += CHUNK)
        written += (await query(
          `insert into legacy_verdicts (finding_id, verdict, reason, by_agent, decided_at, at_severity, at_fixed_version, at_fix_state, at_present)
           select finding_id, verdict, reason, by_agent, decided_at, at_severity, at_fixed_version, at_fix_state, at_present
           from jsonb_to_recordset($1::jsonb) as x(finding_id text, verdict text, reason text, by_agent text, decided_at timestamptz, at_severity text, at_fixed_version text, at_fix_state text, at_present boolean)`,
          [JSON.stringify(rows.slice(i, i + CHUNK))],
        )).rowCount;
      // Each row is written or the import fails: a count short of legacy's stops the cutover by name.
      if (written !== rows.length) throw new Error(`verdicts: wrote ${written} of ${rows.length}`);
      return written;
    });
    return { counts: { ...left, verdict: { read: rows.length, carried: n } } };
  })(rest, input, ctx);
