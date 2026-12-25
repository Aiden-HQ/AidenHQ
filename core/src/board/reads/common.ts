import { z } from "zod";

export const iso = (d: Date) => d.toISOString();
export const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
import { taskIdentifier as identifier } from "../../kinds/index.ts";
export { identifier };
export const Num = z.coerce.number();
export const Day = 86_400_000;
/** How many of a Home card's items are listed before the rest. */
export const PER_CARD = 10;
/** The rows a Home list reads: more than it shows, so the next one takes a closed row's place at once. */
export const HOME_ROWS = 3 * PER_CARD;
const ModelPause = z.object({ kind: z.literal("model"), state: z.enum(["quota", "auth"]), message: z.string() });
/** The provider plan pause a run's wait record carries (written by the attempt's `sleepUntil`), or none. */
export const modelPauseOf = (waiting: unknown) => {
  const w = z.object({ kind: z.string(), pause: ModelPause.optional() }).nullable().catch(null).parse(waiting);
  return w?.kind === "timer" ? w.pause : undefined;
};
/** A task as the Board names it: its id, `T-n` and title. */
export const taskRef = (t: { id: string; number: number; title: string }) => ({ id: t.id, identifier: identifier(t.number), title: t.title });
/** `taskRef` of a row read as `id, number, title`. */
export const taskRefOf = (row: unknown) => taskRef(z.object({ id: z.string(), number: Num, title: z.string() }).parse(row));
/** An agent as the Board names it. */
export const agentRef = (a: { key: string; name: string }) => ({ key: a.key, name: a.name });

/** The owner's weekdays after `from` up to and including `to` (YYYY-MM-DD): how long a task has been carried over. */
export function workdaysBetween(from: string, to: string): number {
  let n = 0;
  for (let d = Date.parse(`${from}T00:00:00Z`) + Day; d <= Date.parse(`${to}T00:00:00Z`); d += Day) {
    const dow = new Date(d).getUTCDay();
    if (dow !== 0 && dow !== 6) n++;
  }
  return n;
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

/** Not snoozed ($1 the workspace, $2 the user, $3 now): a snooze names `task:<id>`, `decision:<id>`, `question:<id>` or `write:<id>` until a time. */
export const awake = (ref: string) => `not exists (select 1 from core.snoozes z where z.workspace_id = $1 and z.user_id = $2 and z.ref = ${ref} and z.until > $3)`;
