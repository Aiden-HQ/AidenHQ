import { randomUUID } from "node:crypto";
import { z, type HostApi } from "@aidenhq/core-sdk";

// An app's incidents (migration 0005): at most one open per app. An incident wakes the app-incident routine through the
// event log with its kind; the maintainer reads the detail with `app_list`.

/**
 * Opens the app's incident unless one is already open (coalesced) and publishes its event, once: an incident whose event was never
 * appended (the worker stopped between the row and the event) is published here by the next look, under the same event id.
 * `seen`, a health look's generation: the row is written only while that is still the app's newest generation and no deploy claim is fresh,
 * in the one statement that inserts it (a look made before a redeploy never opens an incident for the healthy app).
 * Returns whether a new incident opened.
 */
export async function raise(ctx: HostApi, app: string, kind: string, detail: string, seen?: number): Promise<boolean> {
  // An outage of the app becomes the open failed update's incident (whose text says the previous generation serves): one open per
  // app, and the same incident, so an escalation of it carries on. Published again, its agent is woken with the outage.
  if (kind === "unhealthy" || kind === "exited")
    await ctx.db.query(
      `update incidents set kind = $4, detail = $5, published = false where app = $1 and closed_at is null and kind in ('deploy_failed', 'rollback_failed')
         and ($2::int is null or ((select max(gen) from deploys where app = $1) = $2 and not exists (select 1 from ops where app = $1 and since > now() - make_interval(secs => $3))))`,
      [app, seen ?? null, CLAIM_STALE_S, kind, detail.slice(0, 200)],
    );
  const { rows } = await ctx.db.query(
    `insert into incidents (app, kind, detail)
     select $1, $2, $3 where ($4::int is null or ((select max(gen) from deploys where app = $1) = $4 and not exists (select 1 from ops where app = $1 and since > now() - make_interval(secs => $5))))
     on conflict (app) where closed_at is null do nothing returning id`,
    [app, kind, detail.slice(0, 200), seen ?? null, CLAIM_STALE_S],
  );
  const open = rows[0] ?? (await ctx.db.query("select id, kind, detail from incidents where app = $1 and closed_at is null and not published", [app])).rows[0];
  if (!open) return false;
  const row = rows[0] ? { kind, detail: detail.slice(0, 200) } : { kind: String(open.kind), detail: String(open.detail) };
  // A distinct namespace from a failed deploy's event (`incident:<app>:<generation>`), stable across the retry.
  await ctx.events.append({ kind: "app.incident", sourceId: `health-incident:${app}:${String(open.id)}`, body: { app, ...row } });
  await ctx.db.query("update incidents set published = true where id = $1", [open.id]);
  return rows[0] !== undefined;
}

/**
 * The `app_incident` tool: the health tick's outage, or the reconcile pass's deploy that never got running, raised through a call
 * of the module's own so its event is the connection's. `gen` is the generation the tick saw: an app redeployed or mid-deploy
 * since is not judged on that look.
 */
export async function appIncident(input: unknown, ctx: HostApi): Promise<unknown> {
  const a = z
    .union([
      z.object({ app: z.string().min(1).max(64), kind: z.enum(["unhealthy", "exited"]), detail: z.string().min(1).max(200), gen: z.number().int() }),
      z.object({ app: z.string().min(1).max(64), kind: z.literal("build_failed"), detail: z.string().min(1).max(200), gen: z.undefined().optional() }),
      // A healthy look at generation `gen`: the outage is over (and, `healthy`: that generation is the newest, so a failed deploy's wait too).
      z.object({ app: z.string().min(1).max(64), kind: z.literal("recovered"), gen: z.number().int(), healthy: z.boolean() }),
      // A look saw the app differently than the last one (state, health, address check): the Apps page reads it again.
      z.object({ app: z.string().min(1).max(64), kind: z.literal("changed"), seen: z.string().min(1).max(80).optional() }),
    ])
    .parse(input);
  if (a.kind === "changed") {
    await ctx.events.append({ kind: "app.changed", sourceId: `look:${a.app}:${a.seen ?? randomUUID()}`, body: { app: a.app } });
    return { ok: true };
  }
  if (a.kind === "recovered") {
    const closed = await close(ctx, a.app, ["unhealthy", "exited", ...(a.healthy ? ["deploy_failed", "rollback_failed"] : [])], a.gen);
    if (closed) await ctx.events.append({ kind: "app.recovered", sourceId: `recovered:${a.app}:${closed}`, body: { app: a.app, gen: a.gen } });
    return { closed: closed !== null };
  }
  // The generation the look saw is checked in the insert itself: stale, nothing opens (a row already waiting to be published still is).
  const opened = await raise(ctx, a.app, a.kind, a.detail, a.gen);
  return opened ? { opened: true } : { opened: false };
}

/**
 * Closes the app's open incident, or only one of these kinds. `seen`, a health look's generation: closed only while that is still the app's
 * newest generation and no deploy claim is fresh, so a look made before a failed deploy never closes that deploy's incident.
 */
export async function close(ctx: HostApi, app: string, kinds?: string[], seen?: number): Promise<number | null> {
  const { rows } = await ctx.db.query(
    `update incidents set closed_at = now() where app = $1 and closed_at is null and ($2::text[] is null or kind = any($2))
       and ($3::int is null or ((select max(gen) from deploys where app = $1) = $3 and not exists (select 1 from ops where app = $1 and since > now() - make_interval(secs => $4))))
     returning id, kind, opened_at, round(extract(epoch from closed_at - opened_at)) as down_s`,
    [app, kinds ?? null, seen ?? null, CLAIM_STALE_S],
  );
  const row = rows[0];
  if (!row) return null;
  // A serving outage ended, however it closed (a healthy look, deploy, restart or rollback): said once with how long it was down
  // and when it began, for product telemetry's time to recovery. The recovered look's own event has this same key.
  // A fact for telemetry only: failing to say it never fails the deploy, restart or rollback that closed the outage.
  if (row.kind === "unhealthy" || row.kind === "exited")
    await ctx.events
      .append({ kind: "app.recovered", sourceId: `recovered:${app}:${Number(row.id)}`, body: { app, down_s: Number(row.down_s), opened_at: new Date(String(row.opened_at)).toISOString() } })
      .catch((err: unknown) => console.error(`apps: saying ${app}'s recovery failed`, err));
  return Number(row.id);
}

// A claim whose holder stopped renewing it this long ago is gone (a restart or a retired worker ended its call): the holder renews
// it every CLAIM_RENEW_MS while its operation runs (deploy.ts `exclusive`).
export const CLAIM_STALE_S = 30;
export const CLAIM_RENEW_MS = 10_000;
