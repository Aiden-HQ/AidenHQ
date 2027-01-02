import { z } from "zod";
import type { Store, Tx } from "../store/index.ts";

/** The scheduler records a host sleep when wall time outruns the monotonic clock by more than this. */
export const SUSPEND_GRACE_MS = 2 * 60_000;

/** How long the heartbeat keeps its events: suspend marks are complete from `at - HEARTBEAT_KEEP_MS` on. */
export const HEARTBEAT_KEEP_MS = 24 * 60 * 60_000;

/** A kernel event loop blocked at least this long is recorded as a stall mark for fleet_status. */
export const KERNEL_STALL_MS = 15_000;

/** A span `[at - ms, at]` that is not active idle time: a host sleep, or the gap before a kernel boot. */
export type Gap = { at: Date; ms: number };

/** A kernel event loop stall: the process or its watchdog saw the loop stop answering. `by`: who recorded it. */
export type Stall = Gap & { by: string | null; killed: boolean };

type KernelHeartbeat = {
  at: Date;
  boot: Date;
  uptimeMs: number;
  writersAt: Date | null;
  suspends: Gap[];
  bootGaps: Gap[];
  stalls: Stall[];
};

const GapRow = z.object({ at: z.coerce.date(), ms: z.coerce.number() });
const StallRow = GapRow.extend({ by: z.string().nullable(), killed: z.boolean().default(false) });

/**
 * Records a kernel stall on the heartbeat row of every workspace, kept for the heartbeat's events window. The watchdog calls
 * this after it kills a silent kernel, and the kernel calls it when its own event loop recovers from a block, so the fleet
 * reads the stall from fleet_status without waiting for another kernel beat or a deploy.
 */
export async function recordKernelStall(store: Pick<Store, "pool">, a: { at: Date; ms: number; by: "kernel" | "watchdog"; killed?: boolean }): Promise<void> {
  const mark = JSON.stringify({ at: a.at.toISOString(), kind: "stall", ms: Math.round(a.ms), by: a.by, ...(a.killed ? { killed: true } : {}) });
  await store.pool.query(
    `insert into core.kernel_heartbeat (workspace_id, at, boot, uptime_ms, events, writers_at, scheduler_at)
     select w.id, $1::timestamptz, $1::timestamptz, 0, jsonb_build_array($2::jsonb), null, null from core.workspaces w
     on conflict (workspace_id) do update set events = (
       with kept as (select e from jsonb_array_elements(core.kernel_heartbeat.events) e where (e->>'at')::timestamptz > $1::timestamptz - make_interval(secs => $3::double precision)),
            added as (select $2::jsonb as e)
       select coalesce(jsonb_agg(e order by e->>'at'), '[]'::jsonb) from (select e from kept union all select e from added) u
     )`,
    [a.at, mark, HEARTBEAT_KEEP_MS / 1000],
  );
}

/** The kernel's heartbeat facts as of `now`, or null when there is no row or it does not parse. */
export async function kernelHeartbeat(q: Pick<Tx, "query">, ws: string, now: Date): Promise<KernelHeartbeat | null> {
  const row = z
    .object({ at: z.coerce.date(), boot: z.coerce.date(), uptime_ms: z.coerce.number(), writers_at: z.coerce.date().nullable(), suspends: z.array(GapRow), boot_gaps: z.array(GapRow), stalls: z.array(StallRow) })
    .safeParse(
      (
        await q.query(
          `select hb.at, hb.boot, hb.uptime_ms, hb.writers_at,
             coalesce((select jsonb_agg(jsonb_build_object('at', e->>'at', 'ms', coalesce((e->>'ms')::bigint, 0)) order by (e->>'at')::timestamptz)
                       from jsonb_array_elements(hb.events) e
                       where e->>'kind' = 'suspend' and (e->>'at')::timestamptz <= greatest($2::timestamptz, hb.at)), '[]'::jsonb) as suspends,
             coalesce((select jsonb_agg(jsonb_build_object('at', e->>'at', 'ms', (e->>'ms')::bigint) order by (e->>'at')::timestamptz)
                       from jsonb_array_elements(hb.events) e
                       where e->>'kind' = 'boot' and e->>'ms' is not null and (e->>'at')::timestamptz <= greatest($2::timestamptz, hb.at)), '[]'::jsonb) as boot_gaps,
             coalesce((select jsonb_agg(jsonb_build_object('at', e->>'at', 'ms', coalesce((e->>'ms')::bigint, 0), 'by', e->>'by', 'killed', coalesce((e->>'killed')::boolean, false)) order by (e->>'at')::timestamptz)
                       from jsonb_array_elements(hb.events) e
                       where e->>'kind' = 'stall' and (e->>'at')::timestamptz <= greatest($2::timestamptz, hb.at)), '[]'::jsonb) as stalls
           from core.kernel_heartbeat hb where hb.workspace_id = $1`,
          [ws, now],
        )
      ).rows[0],
    );
  if (!row.success) return null;
  return { at: row.data.at, boot: row.data.boot, uptimeMs: row.data.uptime_ms, writersAt: row.data.writers_at, suspends: row.data.suspends, bootGaps: row.data.boot_gaps, stalls: row.data.stalls };
}

/**
 * How much of [from, now] the host may have slept through: the recorded gaps, the one since the last beat that its next beat will
 * record (a wake's first pass runs before that beat), and all before the kept marks, since a sleep there is no longer known.
 */
export async function sleptMs(q: Pick<Tx, "query">, ws: string, from: Date, now: Date): Promise<number> {
  const hb = await kernelHeartbeat(q, ws, now);
  if (!hb) return 0;
  const to = now.getTime();
  const known = Math.max(from.getTime(), Math.min(to, hb.at.getTime() - HEARTBEAT_KEEP_MS));
  const sinceBeat = to - hb.at.getTime();
  // A restart sends uptime back down: the whole time since the last beat is then unobserved.
  const unrecorded = Math.min(sinceBeat, sinceBeat - (process.uptime() * 1000 - hb.uptimeMs));
  const slept = gapMs([...hb.suspends, ...hb.bootGaps], known, to) + (unrecorded > SUSPEND_GRACE_MS ? unrecorded : 0);
  return known - from.getTime() + Math.min(slept, to - known);
}

/** Non-idle time inside [from, to] from `[at - ms, at]` spans; consecutive beats make the spans non-overlapping. */
export function gapMs(gaps: readonly Gap[], from: number, to: number): number {
  let ms = 0;
  for (const g of gaps) {
    const end = Math.min(g.at.getTime(), to);
    const start = Math.max(g.at.getTime() - g.ms, from);
    if (end > start) ms += end - start;
  }
  return ms;
}
