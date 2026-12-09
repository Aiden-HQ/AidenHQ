// The cutover's import of what legacy kept outside its `finding` table: Security Watch's verdicts (`src_security.verdict`, which the
// new core has no table of, so the warehouse copy leaves it to this module). They wait in `legacy_verdicts` until `seedRows` carries
// the findings in and applies each verdict that still stands (src/seed.ts); an import run after the seed (`aidenhq import --module`)
// applies them to the findings already carried. Its retry clock (`src_security.scan_attempt`) is left behind, counted with why.
import { legacyImport, type HostApi } from "@aidenhq/core-sdk";
import { applyLegacyVerdicts, seedState } from "./seed.ts";

const TABLE = "src_security.verdict";
const ATTEMPTS = "src_security.scan_attempt";
const CHUNK = 1000;

export default (rest: string, input: unknown, ctx: HostApi) =>
  legacyImport("security", async (r) => {
    // Legacy's per-target retry clock is left behind: the new scanner keeps its own rounds.
    const attempts = r.warehouse(ATTEMPTS)?.length;
    const left = attempts === undefined ? {} : { scan_attempt: { read: attempts, carried: 0, skipped: { "legacy's per-target retry clock: the new scanner keeps its own rounds": attempts } } };
    const rows = r.warehouse(TABLE);
    // Not staged: the cutover stops before this when legacy's source was set up, so this install never had the table.
    if (!rows) return { counts: left };
    const { n, applied, seeded } = await r.db.tx(async ({ query }) => {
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
      return { n: written, applied: await applyLegacyVerdicts(query), seeded: (await seedState(query)).done };
    });
    // At the cutover the findings are not carried yet (the seed applies each verdict as it carries its finding); a later run says how
    // many it applied, none included, and while the seed is still running that the rest wait for it.
    const others = seeded ? "the rest no longer stand: the finding is gone or changed since, has a newer verdict, or the not-affected is over 30 days old" : "the seed applies the rest as it carries their findings";
    return { counts: { ...left, verdict: { read: rows.length, carried: n } }, ...(seeded || applied ? { notes: [`${applied} of the ${n} verdicts applied to findings already carried (${others})`] } : {}) };
  })(rest, input, ctx);
