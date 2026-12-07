import { z } from "@aidenhq/core-sdk";
import type { HostApi } from "@aidenhq/core-sdk";
import type { Effect } from "./previews.ts";
import { CLAIM_STALE_S, close } from "./incidents.ts";

// The periodic health tick (ported from apps-mcp loops.ts healthTick): every deployed app is looked at once a minute, an outage opens
// one incident (coalesced) and a healthy look closes it. The probe is the launcher's own status read; one that cannot be made at all
// (Docker or the launcher is down) is the platform's fault, not the app's: it opens no incident and leaves an open one as it is.

const Look = z.array(
  z.object({
    name: z.string(),
    grace_sec: z.number(),
    liveness: z.boolean(),
    fault: z.string().optional(),
    status: z.object({ gen: z.number(), state: z.string(), healthy: z.boolean(), restarts: z.number(), exitCode: z.number().nullable(), oom: z.boolean() }).loose().nullable().optional(),
  }),
);

/** What the tick says of an app's status: well, an outage the app itself shows (kind and a short line made here, never app output), or nothing to judge. */
export function judge(s: { state: string; healthy: boolean; restarts: number; exitCode: number | null; oom: boolean }, liveness: boolean): { ok: true } | { ok: false; kind: "exited" | "unhealthy"; why: string } {
  if (liveness ? s.state === "running" : s.healthy) return { ok: true };
  if (s.state !== "running") return { ok: false, kind: "exited", why: `container ${s.state}${s.exitCode !== null ? `, exit ${s.exitCode}` : ""}${s.oom ? ", out of memory" : ""}, restarts ${s.restarts}` };
  return { ok: false, kind: "unhealthy", why: `health check failing, restarts ${s.restarts}` };
}

/** A tick's calls, kept by its position: a redelivered tick answers with the calls it first owed (the kernel keys each call by its place in that list). */
export async function healthTick(ctx: HostApi, position: string, now = Date.now()): Promise<Effect[]> {
  const kept = (await ctx.db.query("select effects from health_effects where position = $1", [position])).rows[0];
  if (kept) return z.array(EffectRow).parse(kept.effects);
  const owed = await look(ctx, position, now);
  await ctx.db.query("insert into health_effects (position, effects) values ($1, $2) on conflict do nothing", [position, JSON.stringify(owed)]);
  await ctx.db.query("delete from health_effects where at < now() - interval '2 days'");
  return owed;
}
const EffectRow = z.object({ position: z.string(), kind: z.literal("call"), connection: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()), ref: z.string().optional() });

/** One pass over every app: the incidents it owes, as calls of the module's own (the event comes from a bound call). A deploy still going (a claim fresh enough to be a live one), or one inside its grace, is not judged; an app with no good generation behind a failed deploy has nothing running. */
async function look(ctx: HostApi, position: string, now: number): Promise<Effect[]> {
  const out: Effect[] = [];
  const looks = Look.parse(await ctx.host("apps.health", {}));
  for (const l of looks) {
    const { rows } = await ctx.db.query(
      `select gen, state, extract(epoch from at) * 1000 as at, exists (select 1 from deploys g where g.app = d.app and g.state = 'healthy') as good,
              (select max(gen) from deploys g where g.app = d.app and g.state = 'healthy') as served,
              exists (select 1 from ops o where o.app = d.app and o.since > now() - make_interval(secs => $2)) as busy
       from deploys d where d.app = $1 order by gen desc limit 1`,
      [l.name, CLAIM_STALE_S],
    );
    const last = rows[0];
    if (!last || last.busy === true || (last.state === "failed" && last.good !== true) || now - Number(last.at) < l.grace_sec * 1000) continue;
    // A platform fault: unknown, no incident, nothing closed.
    if (l.fault !== undefined) continue;
    // A container of another generation than the newest record or the one serving (a deploy landed between the launcher's answer and this read) says nothing about the app.
    // The one that stays in service after a refused deploy (the newest healthy record, below the failed one) is the generation to judge.
    if (l.status && l.status.gen !== Number(last.gen) && l.status.gen !== Number(last.served)) continue;
    // A liveness-only app (no health URL) shows only `running`: restarted since the last look, it is crash-looping.
    let crashLooping = false;
    if (l.status && l.liveness) {
      const prev = (await ctx.db.query("select gen, restarts from health_seen where app = $1", [l.name])).rows[0];
      crashLooping = prev !== undefined && Number(prev.gen) === l.status.gen && l.status.restarts > Number(prev.restarts);
      await ctx.db.query("insert into health_seen (app, gen, restarts) values ($1, $2, $3) on conflict (app) do update set gen = excluded.gen, restarts = excluded.restarts", [l.name, l.status.gen, l.status.restarts]);
    }
    // No container at all for an app that was deployed is an outage like any other (the launcher answered: nothing runs).
    const seen = !l.status
      ? { ok: false as const, kind: "exited" as const, why: "no container is running for it" }
      : crashLooping
      ? { ok: false as const, kind: "unhealthy" as const, why: `restarted since the last look, restarts ${l.status.restarts}` }
      : judge(l.status, l.liveness);
    if (seen.ok) {
      await close(ctx, l.name, ["unhealthy", "exited"], Number(last.gen));
      // The newest generation proved healthy (a restart or rollback after a failed deploy): that incident's wait is over.
      if (last.state === "healthy") await close(ctx, l.name, ["deploy_failed", "rollback_failed"], Number(last.gen));
    } else if ((await ctx.db.query("select 1 from incidents where app = $1 and closed_at is null and published", [l.name])).rowCount === 0) {
      out.push({ position, kind: "call", connection: "apps", tool: "app_incident", args: { app: l.name, kind: seen.kind, detail: seen.why, gen: Number(last.gen) }, ref: `incident:${l.name}:${position}` });
    }
  }
  return out;
}
