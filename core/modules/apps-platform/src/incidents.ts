import { z, type HostApi } from "@aidenhq/core-sdk";
import { FIRST_DEPLOY_S } from "./unready.ts";

// An app's incidents (migration 0005): at most one open per app. An incident wakes the app-incident routine through the
// event log with its kind; the maintainer reads the detail with `app_list`.

/**
 * Opens the app's incident unless one is already open (coalesced) and publishes its event, once: an incident whose event was never
 * appended (the worker stopped between the row and the event) is published here by the next look, under the same event id.
 * `seen`, a health look's generation: the row is written only while that is still the app's newest generation and no deploy claim is fresh,
 * in the one statement that inserts it (a look made before a redeploy never opens an incident for the healthy app).
 * `stillDue`, a stalled first deploy's own condition, checked in the same insert: the app is still enabled and still due an automatic
 * first deploy. A look queued before the app was switched off, made stateful, or began its first deploy opens nothing. The insert also
 * holds the app's own pending window (`pending_first_deploy.since`, FIRST_DEPLOY_S): a call made before the window has run out — a
 * maintainer's app_incident, or a tick racing the app's first look — opens nothing.
 * Returns whether a new incident opened.
 */
export async function raise(ctx: HostApi, app: string, kind: string, detail: string, seen?: number): Promise<boolean> {
  // A stalled first deploy's own condition, read now (not when the look that queued it ran): the app is still due an automatic first
  // deploy. Switched off, made stateful, or with its module unloaded in between, it has nothing to wait on, so nothing opens.
  const stillDue = kind === "first_deploy_stalled" ? (await dueFirst(ctx, app)) : true;
  const { rows } = await ctx.db.query(
    `insert into incidents (app, kind, detail)
     select $1, $2, $3 where ($4::int is null or ((select max(gen) from deploys where app = $1) = $4 and not exists (select 1 from ops where app = $1 and since > now() - make_interval(secs => $5))))
       -- A stalled first deploy is raised only while there is still no deploy and nothing in progress: a look queued before the
       -- first one landed, or before its build started, must not wake the incident routine for an app that has since deployed or
       -- is building. Its guard is in the insert, as for a generation's seen.
       and ($2 <> 'first_deploy_stalled' or not exists (select 1 from deploys where app = $1))
       and ($2 <> 'first_deploy_stalled' or not exists (select 1 from pending_deploys where app = $1))
       and ($2 <> 'first_deploy_stalled' or not exists (select 1 from ops where app = $1 and since > now() - make_interval(secs => $5)))
       and ($2 <> 'first_deploy_stalled' or exists (select 1 from pending_first_deploy p where p.app = $1 and p.since <= now() - make_interval(secs => $6)))
       and ($2 <> 'first_deploy_stalled' or $7::boolean)
     on conflict (app) where closed_at is null do nothing returning id`,
    [app, kind, detail.slice(0, 200), seen ?? null, CLAIM_STALE_S, FIRST_DEPLOY_S, stillDue],
  );
  const open = rows[0] ?? (await ctx.db.query("select id, kind, detail from incidents where app = $1 and closed_at is null and not published", [app])).rows[0];
  if (!open) return false;
  const row = rows[0] ? { kind, detail: detail.slice(0, 200) } : { kind: String(open.kind), detail: String(open.detail) };
  // A distinct namespace from a failed deploy's event (`incident:<app>:<generation>`), stable across the retry.
  await ctx.events.append({ kind: "app.incident", sourceId: `health-incident:${app}:${String(open.id)}`, body: { app, ...row } });
  await ctx.db.query("update incidents set published = true where id = $1", [open.id]);
  return rows[0] !== undefined;
}

/** Whether the app is still one the reconcile pass owes an automatic first deploy (enabled, loaded, stateless with a repository). */
async function dueFirst(ctx: HostApi, app: string): Promise<boolean> {
  const due = await ctx.host("apps.auto_deploying", {}).catch((err: unknown) => {
    // A registry read that failed says nothing about the app: leave its incident to a later look, never raise for a switched-off one.
    console.error(`apps: reading what deploys itself to judge ${app}'s first deploy failed`, err);
    return undefined;
  });
  if (due === undefined) return false;
  const apps = z.array(z.object({ app: z.string(), first: z.boolean() }).loose()).safeParse(due);
  return apps.success && apps.data.some((a) => a.app === app && a.first);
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
      // A first deploy that never landed (the health tick past FIRST_DEPLOY_S): no generation to watch.
      z.object({ app: z.string().min(1).max(64), kind: z.literal("first_deploy_stalled"), detail: z.string().min(1).max(200), gen: z.undefined().optional() }),
    ])
    .parse(input);
  // The generation the look saw is checked in the insert itself: stale, nothing opens (a row already waiting to be published still is).
  const opened = await raise(ctx, a.app, a.kind, a.detail, a.gen);
  return opened ? { opened: true } : { opened: false };
}

/**
 * Closes the app's open incident, or only one of these kinds. `seen`, a health look's generation: closed only while that is still the app's
 * newest generation and no deploy claim is fresh, so a look made before a failed deploy never closes that deploy's incident.
 */
export async function close(ctx: HostApi, app: string, kinds?: string[], seen?: number): Promise<void> {
  await ctx.db.query(
    `update incidents set closed_at = now() where app = $1 and closed_at is null and ($2::text[] is null or kind = any($2))
       and ($3::int is null or ((select max(gen) from deploys where app = $1) = $3 and not exists (select 1 from ops where app = $1 and since > now() - make_interval(secs => $4))))`,
    [app, kinds ?? null, seen ?? null, CLAIM_STALE_S],
  );
}

// A claim older than this belongs to a call that is long gone (a tool call lasts at most 180 s): deploy.ts's own bound.
export const CLAIM_STALE_S = 300;
