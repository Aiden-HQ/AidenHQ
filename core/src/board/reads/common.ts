import { z } from "zod";

export const iso = (d: Date) => d.toISOString();
export const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
export { taskIdentifier as identifier } from "../../kinds/index.ts";
export const Num = z.coerce.number();
export const Day = 86_400_000;

/** The owner's weekdays after `from` up to and including `to` (YYYY-MM-DD): how long a task has been carried over. */
export function workdaysBetween(from: string, to: string): number {
  let n = 0;
  for (let d = Date.parse(`${from}T00:00:00Z`) + Day; d <= Date.parse(`${to}T00:00:00Z`); d += Day) {
    const dow = new Date(d).getUTCDay();
    if (dow !== 0 && dow !== 6) n++;
  }
  return n;
}

/** Today's date in `tz` as YYYY-MM-DD. */
export function dayIn(tz: string, at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

/** SQL for one subject's settings revisions by field (`prefix` is an SQL expression such as `'agent:' || g.id`): a JSON
 * object, with a field never saved absent. Ids print in lowercase, as `subjectKey` keys them. */
export const revsSql = (ws: string, prefix: string, fields: readonly string[]) =>
  `(select jsonb_object_agg(split_part(r.subject_key, ':', 3), r.rev) from core.subject_revs r where r.workspace_id = ${ws} and r.subject_key = any(array[${fields.map((f) => `${prefix} || ':${f}'`).join(", ")}]))`;
/** Parses `revsSql`'s object: a field never saved is at revision 0. */
export const revsOf = <K extends string>(fields: readonly K[]) =>
  z
    .record(z.string(), Num)
    .nullable()
    // as: fromEntries over exactly `fields` builds every key of the record.
    .transform((r) => Object.fromEntries(fields.map((f) => [f, r?.[f] ?? 0])) as Record<K, number>);

/** SQL: the connections a schedule (alias `s`) needs that are not connected, by name: the same test that keeps it quiet (lifecycle/problems.ts), so a routine that skips says why. */
export const waitingSql = (s: string) =>
  `coalesce((select array_agg(n order by n) from unnest(${s}.needs) n where not exists (select 1 from core.connections c where c.workspace_id = ${s}.workspace_id and c.name = n and c.status = 'connected')), '{}')`;
