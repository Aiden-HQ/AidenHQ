import type { HostApi } from "@aidenhq/core-sdk";
import { isPassCut, passRead, z } from "@aidenhq/core-sdk";
import { passTx } from "@aidenhq/core-sdk/official";
import { CLAIM_STALE_S } from "./incidents.ts";
import { inPass, WRITE_RESERVE_MS } from "./pass.ts";
import { due, type DueEffect } from "./util.ts";

// The reconcile pass: an app deploys itself when its branch moves, and once it is
// first declared. The code hosts announce a branch move (`push`, the change feed's and the local code host's), which leaves the
// app's ask here; the minute tick files each ask as the module's own `app_deploy`, the one deploy path. A deploy that ran,
// healthy or not, settles its commit; one that never got running (a build or host error) is filed again at the next tick, BUILD_ATTEMPTS
// in all, then raised once and left alone until a new commit arrives. A branch reset to a commit that ever ran
// deploys nothing (that commit's deploys settle it). Stateful apps deploy only when asked (their `auto_deploy` turns it on).

type Query = HostApi["db"]["query"];
/** The failed deploys of one commit (none of them got running) after which the app's incident is raised, once, and the commit is not tried again. */
const BUILD_ATTEMPTS = 3;
// A filed deploy's call lasts at most five minutes (the tool cap); it is filed again only after that.
const REFILE_MIN = 6;

const Auto = z.array(z.object({ app: z.string(), repo: z.string(), branch: z.string(), auto: z.boolean(), first: z.boolean() }));
const Push = z.object({ position: z.string(), kind: z.literal("push"), body: z.object({ resource: z.string(), data: z.object({ ref: z.string(), after: z.string().regex(/^[0-9a-f]{40}$/) }).loose() }).loose() });

/** The code hosts' branch moves, database only: each app built from that repository and branch asks to deploy the new head (a
 * newer move replaces an older ask; the same commit announced again, by the feed and by the app's own branch read, leaves it as it is).
 * The asks are filed by the next `reconcileTick`, which the `apps-platform.due` it returns asks for (none when no push was recorded). */
export async function onPush(events: unknown[], ctx: HostApi): Promise<DueEffect[]> {
  const pushes = events.flatMap((e) => {
    const p = Push.safeParse(e);
    return p.success ? [p.data] : [];
  });
  const last = pushes.at(-1);
  if (!last) return [];
  const apps = Auto.parse(await ctx.host("apps.auto_deploying", {}));
  await recordPushes(pushes, apps, ctx);
  return [due(last.position)];
}

async function recordPushes(pushes: z.infer<typeof Push>[], apps: z.infer<typeof Auto>, ctx: HostApi): Promise<void> {
  await ctx.db.tx(async ({ query: q }) => {
    // Never between a tick's read of an ask and its write.
    await q("select pg_advisory_xact_lock(hashtext('apps-platform:reconcile'))");
    for (const p of pushes) {
      const repo = p.body.resource.toLowerCase();
      // Each app's route lock (the kernel's, held while it checks a generation's ask and routes it): an ask is never replaced in
      // between, so a generation whose ask this push replaces is not routed.
      for (const a of apps.filter((x) => x.repo === repo && `refs/heads/${x.branch}` === p.body.data.ref)) await q("select pg_advisory_xact_lock(hashtext($1))", [`apps-route:${a.app}`]);
      // A first deploy's ask (no sha) starts over when its branch moves, also while a build of the old head is under way (that one is
      // superseded, also one already starting): the new head is a new commit. Once a generation of the app got running, a move deploys nothing.
      for (const a of apps.filter((x) => !x.auto && x.first && x.repo === repo && `refs/heads/${x.branch}` === p.body.data.ref)) {
        await q("update auto_deploys set token = $2, tries = 0, filings = 0, filed_at = null where app = $1 and sha is null and not exists (select 1 from deploys where app = $1 and started and state <> 'starting')", [a.app, crypto.randomUUID()]);
      }
      for (const a of apps.filter((x) => x.auto && x.repo === repo && `refs/heads/${x.branch}` === p.body.data.ref)) {
        // A commit that got running before (healthy or not, rolled back or not) settles itself: the same
        // move announced twice, a reset to an older commit, and a rolled-back commit are nothing to deploy. The reset also ends the
        // ask a newer head had made, which the deploy would otherwise read the branch's (now older) head for.
        // (A stale announcement ends no newer ask. The ask of the commit itself stays while its generation is still starting, for that
        // deploy to mark; one for another head would deploy the reset branch's head again, so it goes.)
        const ran = (await q("select state from deploys where app = $1 and sha = $2 and started", [a.app, p.body.data.after])).rows;
        if (ran.length) {
          const settled = ran.some((d) => d.state !== "starting");
          await q(`delete from auto_deploys where app = $1 and sha is not null and position < $2${settled ? "" : " and sha <> $3"}`, settled ? [a.app, p.position] : [a.app, p.position, p.body.data.after]);
          continue;
        }
        await q(
          `insert into auto_deploys (app, sha, position, token) values ($1, $2, $3, gen_random_uuid()::text)
           on conflict (app) do update set sha = excluded.sha, position = excluded.position, token = excluded.token, tries = 0, filings = 0, filed_at = null
           where auto_deploys.position < excluded.position and auto_deploys.sha is distinct from excluded.sha`,
          [a.app, p.body.data.after, p.position],
        );
      }
    }
  });
}

/** The work pass (the health tick, or `apps-platform.due`; called once, by `on_previews`): an app never deployed asks for its first deploy; each ask not yet settled is filed (in the background, so
 * no subscriber pass waits on a build), until BUILD_ATTEMPTS of its deploys failed before getting running, then raised once.
 * Returns whether more asks remain for the next pass. */
export async function reconcileTick(ctx: HostApi): Promise<boolean> {
  if (!inPass(ctx)) return true;
  let apps: z.infer<typeof Auto>;
  try {
    apps = Auto.parse(await passRead(ctx, "reading the apps to deploy", () => ctx.host("apps.auto_deploying", {})));
  } catch (err) {
    if (isPassCut(err)) return true;
    throw err;
  }
  try {
    await passTx(ctx, "syncing the deploy asks", async (q) => {
      // One pass at a time: two ticks never file the same ask.
      await q("select pg_advisory_xact_lock(hashtext('apps-platform:reconcile'))");
      const names = apps.map((a) => a.app);
      // An app no longer auto-deploying (switched off, removed, made stateful) keeps no ask.
      // A branch move's ask goes too once the app stops deploying on moves; a first deploy's stays while the app is stateless.
      await q("delete from auto_deploys where not (app = any($1::text[])) or (sha is not null and not (app = any($2::text[])))", [names, apps.filter((a) => a.auto).map((a) => a.app)]);
      // First deploy (every stateless app): declared, never deployed, no deploy asked for now.
      await q(
        `insert into auto_deploys (app, sha, token) select x, null, gen_random_uuid()::text from unnest($1::text[]) x
         where not exists (select 1 from deploys d where d.app = x) and not exists (select 1 from pending_deploys p where p.app = x)
         on conflict (app) do nothing`,
        [apps.filter((a) => a.first).map((a) => a.app)],
      );
    });
  } catch (err) {
    if (isPassCut(err)) return true;
    throw err;
  }
  let after = "";
  try {
    after = String((await passRead(ctx, "reading the reconcile sweep's cursor", () => ctx.db.query("select after from reconcile_cursor where id"))).rows[0]?.after ?? "");
  } catch (err) {
    if (isPassCut(err)) return true;
    throw err;
  }
  let rows: Record<string, unknown>[];
  try {
    rows = (await passRead(ctx, "reading the deploy asks", () => ctx.db.query("select app from auto_deploys where app > $1 order by app", [after]))).rows;
  } catch (err) {
    if (isPassCut(err)) return true;
    throw err;
  }
  let more = false;
  let cursor = after;
  for (const r of rows) {
    if (!inPass(ctx)) {
      more = true;
      break;
    }
    const app = String(r.app);
    type Picked =
      | { kind: "none" }
      | { kind: "file"; file: { tool: "app_incident" | "app_deploy"; args: Record<string, unknown>; key: string }; claim?: { token: string; previous: number; next: number } };
    let picked: Picked;
    try {
      picked = await passTx(ctx, `checking ${app}'s deploy ask`, async (q) => {
        await q("select pg_advisory_xact_lock(hashtext('apps-platform:reconcile'))");
        const current = (await q("select sha, token, tries, filings, filed_at is not null and filed_at > now() - make_interval(mins => $2) as recent from auto_deploys where app = $1", [app, REFILE_MIN])).rows[0];
        if (!current) return { kind: "none" as const };
        const sha = current.sha === null ? null : String(current.sha);
        const token = z.string().parse(current.token);
        const tries = Number(current.tries);
        const filings = Number(current.filings);
        if (await settled(q, app, token)) {
          await q("delete from auto_deploys where app = $1 and token = $2", [app, token]);
          return { kind: "none" as const };
        }
        if (tries >= BUILD_ATTEMPTS) {
          // Once per ask: the kernel files each key once. A new commit is a new ask and tries again.
          return {
            kind: "file" as const,
            file: { tool: "app_incident" as const, args: { app, kind: "build_failed", detail: `the deploy of ${sha ? sha.slice(0, 12) : "its branch head"} never got running (its build failed the same way every try, or the host refused it): run app_deploy to see why` }, key: `auto-deploy-failed:${app}:${token}` },
          };
        }
        // Under way: a deploy asked and building (an older auto ask's is replaced by this one), a claim fresh enough to be a live
        // operation, or a filing still in its time.
        const busy = await q(
          `select exists (select 1 from pending_deploys where app = $1 and (auto is null or auto = $3)) or exists (select 1 from ops where app = $1 and since > now() - make_interval(secs => $2)) as busy`,
          [app, CLAIM_STALE_S, token],
        );
        if (busy.rows[0]?.busy === true || current.recent === true) return { kind: "none" as const };
        const nextFilings = filings + 1;
        return {
          kind: "file" as const,
          file: { tool: "app_deploy" as const, args: { name: app, auto: token }, key: `auto-deploy:${app}:${token}:${nextFilings}` },
          claim: { token, previous: filings, next: nextFilings },
        };
      });
    } catch (err) {
      if (isPassCut(err)) {
        more = true;
        break;
      }
      throw err;
    }
    if (picked.kind === "none") {
      cursor = app;
      continue;
    }
    try {
      await passRead(ctx, `filing ${picked.file.tool} for ${app}`, () => ctx.host("apps.file", picked.file));
    } catch (err) {
      if (isPassCut(err)) {
        more = true;
        break;
      }
      console.error(`apps: filing ${picked.file.tool} (${picked.file.key}) failed`, err);
      cursor = app;
      continue;
    }
    if (picked.claim) {
      const claim = picked.claim;
      try {
        const claimed = await passTx(ctx, `claiming ${app}'s deploy ask`, async (q) => {
          await q("select pg_advisory_xact_lock(hashtext('apps-platform:reconcile'))");
          return (await q("update auto_deploys set filed_at = now(), filings = $4 where app = $1 and token = $2 and filings = $3 returning app", [app, claim.token, claim.previous, claim.next])).rows.length > 0;
        }, { reserve: WRITE_RESERVE_MS });
        if (!claimed) {
          more = true;
          break;
        }
      } catch (err) {
        if (isPassCut(err)) {
          more = true;
          break;
        }
        throw err;
      }
    }
    cursor = app;
  }
  try {
    if (more) await passTx(ctx, "recording the reconcile sweep's cursor", (q) => q("insert into reconcile_cursor (id, after) values (true, $1) on conflict (id) do update set after = excluded.after", [cursor]), { reserve: WRITE_RESERVE_MS });
    else await passTx(ctx, "finishing the reconcile sweep", (q) => q("delete from reconcile_cursor where id"), { reserve: WRITE_RESERVE_MS });
  } catch (err) {
    if (isPassCut(err)) return true;
    throw err;
  }
  return more;
}

/** Whether a deploy ask is still the pass's: its token is the app's current ask's, and the app still deploys itself. */
export async function stillAuto(ctx: HostApi, app: string, token: string): Promise<boolean> {
  const ask = (await ctx.db.query("select sha from auto_deploys where app = $1 and token = $2", [app, token])).rows[0];
  if (!ask) return false;
  const now = Auto.parse(await ctx.host("apps.auto_deploying", {})).find((a) => a.app === app);
  return now !== undefined && (ask.sha === null ? now.first : now.auto);
}

/** A failed auto-deploy that never got running (a build or host error), counted against its ask; true when the ask was the pass's.
 * `spent`: the build's own step failed, the same on every try: the ask uses up its tries at once, so the next pass raises it. */
export async function failedTry(q: Query, app: string, token: unknown, spent = false): Promise<boolean> {
  if (typeof token !== "string" || !token) return false;
  // The filing is over: the next tick files it again (a filing that never reports back is filed again after REFILE_MIN).
  return (await q("update auto_deploys set tries = case when $3 then greatest(tries + 1, $4) else tries + 1 end, filed_at = null where app = $1 and token = $2 returning app", [app, token, spent, BUILD_ATTEMPTS])).rows.length > 0;
}

/** Whether a deploy of this ask got running (healthy or not): it pinned the branch's head after the ask was made, so a move
 * since replaced the ask (its token) and is deployed in turn. */
async function settled(q: Query, app: string, token: string): Promise<boolean> {
  // A generation still starting has not settled anything yet (its deploy is under way).
  const { rows } = await q("select 1 from deploys where app = $1 and kind = 'deploy' and started and state <> 'starting' and auto_token = $2 limit 1", [app, token]);
  return rows.length > 0;
}

/** Whether a deploy ask is the pass's current one (its token is the app's ask's): what the post-deploy watch may roll back. */
export async function isAuto(q: Query, app: string, token: unknown): Promise<boolean> {
  if (typeof token !== "string" || !token) return false;
  const { rows } = await q("select 1 from auto_deploys where app = $1 and token = $2", [app, token]);
  return rows.length > 0;
}
