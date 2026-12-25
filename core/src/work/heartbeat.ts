import { z } from "zod";
import type { Tx } from "../store/index.ts";

/** The scheduler records a host sleep when wall time outruns the monotonic clock by more than this. */
export const SUSPEND_GRACE_MS = 2 * 60_000;

/** How long the heartbeat keeps its events: suspend marks are complete from `at - HEARTBEAT_KEEP_MS` on. */
export const HEARTBEAT_KEEP_MS = 24 * 60 * 60_000;

/** A span `[at - ms, at]` that is not active idle time: a host sleep, or the gap before a kernel boot. */
export type Gap = { at: Date; ms: number };

type KernelHeartbeat = {
  at: Date;
  boot: Date;
  uptimeMs: number;
  writersAt: Date | null;
  suspends: Gap[];
  bootGaps: Gap[];
};

const GapRow = z.object({ at: z.coerce.date(), ms: z.coerce.number() });

/** The kernel's heartbeat facts as of `now`, or null when there is no row or it does not parse. */
export async function kernelHeartbeat(q: Pick<Tx, "query">, ws: string, now: Date): Promise<KernelHeartbeat | null> {
  const row = z
    .object({ at: z.coerce.date(), boot: z.coerce.date(), uptime_ms: z.coerce.number(), writers_at: z.coerce.date().nullable(), suspends: z.array(GapRow), boot_gaps: z.array(GapRow) })
    .safeParse(
      (
        await q.query(
          `select hb.at, hb.boot, hb.uptime_ms, hb.writers_at,
             coalesce((select jsonb_agg(jsonb_build_object('at', e->>'at', 'ms', coalesce((e->>'ms')::bigint, 0)) order by (e->>'at')::timestamptz)
                       from jsonb_array_elements(hb.events) e
                       where e->>'kind' = 'suspend' and (e->>'at')::timestamptz <= greatest($2::timestamptz, hb.at)), '[]'::jsonb) as suspends,
             coalesce((select jsonb_agg(jsonb_build_object('at', e->>'at', 'ms', (e->>'ms')::bigint) order by (e->>'at')::timestamptz)
                       from jsonb_array_elements(hb.events) e
                       where e->>'kind' = 'boot' and e->>'ms' is not null and (e->>'at')::timestamptz <= greatest($2::timestamptz, hb.at)), '[]'::jsonb) as boot_gaps
           from core.kernel_heartbeat hb where hb.workspace_id = $1`,
          [ws, now],
        )
      ).rows[0],
    );
  if (!row.success) return null;
  return { at: row.data.at, boot: row.data.boot, uptimeMs: row.data.uptime_ms, writersAt: row.data.writers_at, suspends: row.data.suspends, bootGaps: row.data.boot_gaps };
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
