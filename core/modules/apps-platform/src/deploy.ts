import { CLAIM_STALE_S, close, raise } from "./incidents.ts";
import { BUILD_ATTEMPTS, failedTry, isAuto, stillAuto } from "./reconcile.ts";
import type { HostApi } from "@aidenhq/core-sdk";
import { LIVE_KEPT_MS } from "./builds.ts";
import { summary } from "./checks.ts";
import { checkApp, NoRenderer } from "./render.ts";
import { awaiting, awaitingDetail, deployed, isNotReady } from "./unready.ts";

// Deploy, restart and rollback (ported from apps-mcp deploy.ts): each is a new generation on the kernel's deploy port.
// One operation per app runs at a time. A generation that never proves healthy within the app's grace is rolled back to
// the last healthy image; when nothing healthy can be restored, the failed generation is stopped and an incident raised.
// The kernel assembles every spec from the app's declaration, so this code names only an app, a generation and an image.

type Status = { gen: number; state: string; healthy: boolean; restarts: number; exitCode: number | null; oom: boolean };
// `run`: the compose file's container settings the generation started with (null: none), reused by a restart or rollback.
type Deploy = { gen: number; image: string; sha: string | null; kind: string; state: string; detail: string | null; at: string; run: unknown };
type Kind = "deploy" | "restart" | "rollback";
// `full`: a hard finding of any post-deploy check fails the generation (a deploy). `identity`: health decides and only the
// identity gate acts (a rollback target, whose pages may predate a newer check). `none`: health alone (a restart).
type Checks = "full" | "identity" | "none";
// `autoAsk`: the reconcile pass's ask the generation serves, recorded with it so a started one settles the ask.
type Gen = { image: string; sha: string | null; kind: Kind; checks: Checks; shorter?: number | undefined; endsAt: number; reserveS: number; autoAsk?: string | null; run: unknown };
// `hold`: a rollback target the identity gate refused: it answered without the platform's sign-in (or only with errors), so it is
// stopped and never a target again. A probe that could not run refuses nothing: the target is routed and recorded "not checked".
type Outcome = { gen: number; image: string; healthy: boolean; started: boolean; detail?: string; hold?: "unsafe" };

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" ? v : Number(v));
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const POLL_MS = 2_000;
// One operation's budget inside its tool call, counted once its image is built. A generation must cut over, and finish its
// health wait, early enough to leave `reserveS`: RESERVE_S for a rollback after it, CLEANUP_S to route or stop it (a stop may
// take 30 s) and record the outcome. A slow pull eats into the first wait.
const BUDGET_MS = 170_000;
const RESERVE_S = 90;
const CLEANUP_S = 35;
// The kernel's start may run this long past its cutover deadline (the launcher's stop and run).
const CUTOVER_S = 45;
// The post-deploy checks take what the call has left above the rollback reserve, at most CHECK_MAX_S (the longest a page check
// runs); under CHECK_MIN_S they are not started and the record says so.
const CHECK_MAX_S = 75;
const CHECK_MIN_S = 20;
// What the health wait leaves for the checks when they run: CHECK_MIN_S, postCheck's own 5 s margin and a poll's overshoot.
const CHECK_ROOM_S = CHECK_MIN_S + 5 + POLL_MS / 1000 + 3;

/**
 * The health wait: the app's grace (or a caller's shorter one), ending early enough to leave `reserveS`. An app with no health URL
 * (`liveness`) spends the whole wait proving itself, so its wait also leaves the checks their room; one with a health URL ends
 * its wait once healthy, and keeps its whole grace.
 */
export function graceFor(o: { grace: number; shorter?: number | undefined; leftS: number; reserveS: number; checks: Checks; liveness: boolean }): number {
  return Math.max(Math.min(o.grace, o.shorter ?? Infinity, o.leftS - o.reserveS - (o.liveness && o.checks !== "none" ? CHECK_ROOM_S : 0)), 1);
}
// How long a deploy waits for its image to build before it answers `building`: its own budget fits in the rest of the call.
const BUILD_WAIT_S = 100;
// An image built from source on this server: its local id.
const LOCAL = /^sha256:[0-9a-f]{64}$/;

function statusOf(v: unknown): Status | null {
  if (!isMap(v)) return null;
  return { gen: num(v.gen), state: String(v.state), healthy: v.healthy === true, restarts: num(v.restarts ?? 0), exitCode: typeof v.exitCode === "number" ? v.exitCode : null, oom: v.oom === true };
}
function nameOf(input: unknown): string {
  const name = isMap(input) ? input.name : undefined;
  if (typeof name !== "string" || !name) throw new Error("pass { name }: the app's name, as app_list shows it");
  return name;
}
/** Whether the app's declaration says it keeps data (`stateful`). It throws when that can't be read: the caller refuses, never guesses. */
async function statefulApp(ctx: HostApi, name: string): Promise<boolean> {
  const facts = await ctx.host("apps.facts", { name });
  if (!isMap(facts) || typeof facts.stateful !== "boolean") throw new Error(`could not read whether ${name} keeps data`);
  return facts.stateful;
}
const unknownStateful = (name: string, err: unknown) => ({ ok: false, app: name, detail: `${message(err)}: nothing was started` });
// A caller may shorten the wait (never lengthen it past the app's own grace).
const shorterGrace = (input: unknown) => {
  const g = isMap(input) ? input.grace_sec : undefined;
  return typeof g === "number" && g > 0 ? g : undefined;
};
const status = async (ctx: HostApi, name: string) => statusOf(await ctx.host("apps.status", { name }));
const rowOf = (r: Record<string, unknown>): Deploy => ({ gen: num(r.gen), image: String(r.image), sha: strOrNull(r.sha), kind: String(r.kind), state: String(r.state), detail: strOrNull(r.detail), at: String(r.at), run: r.run ?? null });
const COLS = "gen, image, sha, kind, state, detail, at::text as at, run";

// What app_status and app_list show: never a generation's compose settings (its environment is the app's own configuration).
async function history(ctx: HostApi, name: string): Promise<Omit<Deploy, "run">[]> {
  const { rows } = await ctx.db.query(`select ${COLS} from deploys where app = $1 order by gen desc limit 10`, [name]);
  return rows.map((r) => {
    const { run: _run, ...d } = rowOf(r);
    return d;
  });
}
// A generation's images: its main service's and every other service's (its compose settings name them).
const imagesOf = (image: unknown, run: unknown): string[] => [
  ...(typeof image === "string" ? [image] : []),
  ...(isMap(run) && Array.isArray(run.services) ? run.services.flatMap((x) => (isMap(x) && typeof x.image === "string" ? [x.image] : [])) : []),
];

// The newest healthy generation below `before`, and (given `not`) another image or the same one with other compose settings.
const runJson = (run: unknown) => (run == null ? null : JSON.stringify(run));
async function healthy(ctx: HostApi, name: string, before?: number, not?: { image: string; run: unknown }): Promise<Deploy | undefined> {
  const { rows } = await ctx.db.query(
    `select ${COLS} from deploys where app = $1 and state = 'healthy' and ($2::int is null or gen < $2)
       and ($3::text is null or not (image = $3 and run is not distinct from $4::jsonb))
     order by gen desc limit 1`,
    [name, before ?? null, not?.image ?? null, runJson(not?.run)],
  );
  return rows[0] ? rowOf(rows[0]) : undefined;
}

/**
 * The status of an app with no generation on this core, from its deploy asks: pending while one is still going, and the failure once
 * its tries are spent (the reconcile pass has raised `build_failed`) — an exhausted first build is not "awaiting its first deploy".
 */
async function statusOfNoDeploy(ctx: HostApi, name: string): Promise<{ state: "pending" | "unknown"; detail: string }> {
  const ask = (await ctx.db.query("select sha, tries from auto_deploys where app = $1", [name])).rows[0];
  if (!ask || Number(ask.tries) < BUILD_ATTEMPTS) return awaiting(name);
  const what = ask.sha === null ? "its first deploy" : `the deploy of ${String(ask.sha).slice(0, 12)}`;
  return { state: "unknown" as const, detail: `app ${name} has no generation on this core yet: ${what} never got running after ${Number(ask.tries) || 1} tries (see app_deploy, or deploy a new commit)` };
}

export async function list(ctx: HostApi): Promise<unknown> {
  const apps = await ctx.host("apps.list", {});
  if (!Array.isArray(apps)) throw new Error("apps.list answered no list");
  // The Studio's build records ride along: on the app they build, and as their own entry (`build_only: true`) while nothing is deployed yet (or for
  // a new teammate). A finished build drops out a week after its last update.
  const { rows } = await ctx.db.query("select key, body from builds where stage <> 'live' or updated_at > $1", [Date.now() - LIVE_KEPT_MS]);
  const builds = new Map(rows.filter((r) => isMap(r.body)).map((r) => [String(r.key), r.body]));
  const listed = await Promise.all(
    apps.filter(isMap).map(async (a) => {
      const name = String(a.name);
      const build = builds.get(name);
      builds.delete(name);
      const open = (await ctx.db.query("select kind, detail, opened_at::text as opened_at from incidents where app = $1 and closed_at is null", [name])).rows[0];
      const past = await history(ctx, name);
      // No generation on this core yet (a cutover starts a fresh deploy history): say pending, never `status: null`. An app
      // whose module is not loaded is listed with its reason (the kernel's `state`/`detail`), unknown rather than missing.
      const now = isMap(a) && a.state === "unknown" ? { state: "unknown", detail: String(a.detail ?? "") } : past.length ? await status(ctx, name) : await statusOfNoDeploy(ctx, name);
      return { ...a, status: now, last: past[0] ?? null, ...(open ? { incident: { kind: String(open.kind), detail: String(open.detail), opened_at: String(open.opened_at) } } : {}), ...(build ? { build } : {}) };
    }),
  );
  return [...listed, ...[...builds.values()].map((build) => ({ name: isMap(build) ? build.name : "", status: null, last: null, build_only: true, build }))];
}

export async function show(input: unknown, ctx: HostApi): Promise<unknown> {
  const name = nameOf(input);
  // Its open PRs' previews: reviewers may open them; nothing depends on them.
  // With its CPU and memory now (legacy app_status's stats).
  let raw: unknown;
  try {
    raw = await ctx.host("apps.status", { name, stats: true });
  } catch (err) {
    // An app the registry knows whose module is not loaded yet is unknown, not missing: name that state and its reason.
    const why = message(err);
    if (isNotReady(why)) return { name, status: { state: "unknown", detail: why }, deploys: await history(ctx, name) };
    throw err;
  }
  const now = statusOf(raw);
  if (now && isMap(raw) && isMap(raw.stats)) Object.assign(now, { stats: { cpu_pct: num(raw.stats.cpu_pct), mem_bytes: num(raw.stats.mem_bytes), mem_limit_bytes: num(raw.stats.mem_limit_bytes) } });
  // A multi-service app's services one by one.
  if (now && isMap(raw) && Array.isArray(raw.services)) Object.assign(now, { services: raw.services });
  const live = await ctx.host("apps.previews", {});
  const previews = (isMap(live) && Array.isArray(live.previews) ? live.previews : []).flatMap((p) => (isMap(p) && p.app === name ? [{ pr: p.pr, sha: p.sha, state: p.state, ...(p.url ? { url: p.url } : {}), ...(p.reason ? { reason: p.reason } : {}) }] : []));
  const deploys = await history(ctx, name);
  // An app the registry knows but with no generation here yet: pending first deploy, never `status: null` beside an empty history.
  return { name, status: now ?? (deploys.length ? null : await statusOfNoDeploy(ctx, name)), deploys, ...(previews.length ? { previews } : {}) };
}

// One service's newest lines, or every service's (legacy app_logs: `service`, `tail` 1-1000).
export async function logs(input: unknown, ctx: HostApi): Promise<unknown> {
  const o = isMap(input) ? input : {};
  return ctx.host("apps.logs", { name: nameOf(input), ...(typeof o.service === "string" ? { service: o.service } : {}), ...(typeof o.tail === "number" ? { tail: o.tail } : {}) });
}

// Starts `image` as the app's next generation and waits for it to prove itself: recorded either way, routed when healthy.
async function run(ctx: HostApi, name: string, { image, sha, kind, checks, shorter, endsAt, reserveS, autoAsk = null, run: settings }: Gen): Promise<Outcome> {
  const { rows } = await ctx.db.query("select coalesce(max(gen), 0) + 1 as gen from deploys where app = $1", [name]);
  let running: Status | null;
  try {
    running = await status(ctx, name);
  } catch (err) {
    return { gen: num(rows[0]?.gen ?? 1), image, healthy: false, started: false, detail: message(err) };
  }
  // The running generation may be ahead of this table (a start whose record was lost): never reuse a generation.
  const gen = Math.max(num(rows[0]?.gen ?? 1), (running?.gen ?? 0) + 1);
  // Under the app's claim no other operation runs: a generation still `starting` was cut off by a kernel restart.
  await ctx.db.query("update deploys set state = 'failed', detail = 'cut off before it was routed (the kernel restarted)' where app = $1 and state = 'starting'", [name]);
  await ctx.db.query("insert into deploys (app, gen, image, sha, kind, state, auto_token, run) values ($1, $2, $3, $4, $5, 'starting', $6, $7)", [name, gen, image, sha, kind, autoAsk, runJson(settings)]);
  const fail = async (detail: string, started = true, hold?: Outcome["hold"]): Promise<Outcome> => {
    await ctx.db.query("update deploys set state = 'failed', detail = $3, started = $4 where app = $1 and gen = $2", [name, gen, detail.slice(0, 2000), started]);
    return { gen, image, healthy: false, started, detail, ...(hold ? { hold } : {}) };
  };
  let started: unknown;
  try {
    started = await ctx.host("apps.start", { name, gen, image, cutover_by: endsAt - (reserveS + CUTOVER_S + 1) * 1000, run: settings });
  } catch (err) {
    return fail(message(err), false);
  }
  if (!isMap(started) || !statusOf(started)) return fail("the launcher answered no status");
  const liveness = started.liveness === true;
  const first = statusOf(started);
  const graceS = graceFor({ grace: num(started.grace_sec) || 60, shorter, leftS: Math.floor((endsAt - Date.now()) / 1000), reserveS, checks, liveness });
  const deadline = Date.now() + graceS * 1000;
  // Judged by its health path, or (no health.url) by staying up, without a restart, through the whole grace.
  const proven = (s: Status | null) => s?.gen === gen && (liveness ? s.state === "running" && s.restarts === first?.restarts && Date.now() >= deadline : s.healthy);
  const crashing = (s: Status | null) => s?.gen === gen && s.state === "exited" && s.restarts > 3;
  let s = statusOf(started);
  while (!proven(s) && !crashing(s) && Date.now() < deadline) {
    await Bun.sleep(Math.min(POLL_MS, Math.max(deadline - Date.now(), 0) + 10));
    // ignore: a status read that fails mid-wait counts as not yet proven; the deadline decides.
    s = await status(ctx, name).catch(() => null);
  }
  if (!proven(s)) return fail(`not healthy after ${graceS}s (${s ? `${s.state}, restarts ${s.restarts}${s.oom ? ", out of memory" : ""}${s.exitCode !== null ? `, exit ${s.exitCode}` : ""}` : "no container"})`);
  // Checked before it takes the public route (the renderer and the agent probe reach the candidate directly): an app that answers
  // without sign-in is never publicly routed. A generation the checks refuse is recorded failed, never healthy, so it is never a
  // rollback target.
  const verdict = checks === "none" ? undefined : await postCheck(ctx, name, gen, checks, endsAt - reserveS * 1000);
  if (verdict && !verdict.ok) {
    // An image found open serves no more, however it came back: every healthy record of it goes, so neither the recovery after a
    // failed deploy nor a later restart picks it up unprobed.
    if (verdict.unsafe) {
      await ctx.db.query("update deploys set state = 'failed', detail = $3 where app = $1 and image = $2 and state = 'healthy'", [name, image, "answers without the platform's sign-in"]);
      // A deploy found open stops now, not when the rollback's image has been pulled and cuts over. A rollback target found open is stopped by `retire`.
      if (checks === "full") await ctx.host("apps.stop", { name, gen }).catch((err: unknown) => console.error(`apps: stopping ${name} generation ${gen} failed after its identity check failed`, err));
    }
    return fail(verdict.why, true, verdict.hold);
  }
  try {
    await ctx.host("apps.route", { name, gen, restarts: s?.restarts ?? 0 });
  } catch (err) {
    return fail(`healthy, but not routed: ${message(err)}`);
  }
  await ctx.db.query("update deploys set state = 'healthy', detail = $3 where app = $1 and gen = $2", [name, gen, verdict?.note ?? null]);
  // The app's images built from source but this one and the one a rollback returns to go (every service's of each).
  const back = await healthy(ctx, name, gen, { image, run: settings });
  // And the newest other image, should the rollback target share this one (only its settings differ).
  const other = (await ctx.db.query("select image, run from deploys where app = $1 and state = 'healthy' and gen < $2 and image <> $3 order by gen desc limit 1", [name, gen, image])).rows[0];
  const keep = [...imagesOf(image, settings), ...(back ? imagesOf(back.image, back.run) : []), ...(other ? imagesOf(other.image, other.run) : [])].filter((i) => LOCAL.test(i));
  await ctx.host("apps.image_keep", { name, keep }).catch((err: unknown) => console.error(`apps: removing ${name}'s old images failed`, err));
  return { gen, image, healthy: true, started: true };
}

// `unsafe`: the identity gate found it answering without the platform's sign-in (or only with errors): its image is never a target again.
type Verdict = { ok: true; note: string } | { ok: false; why: string; unsafe?: true; hold?: "unsafe" };

// The light post-deploy checks on the candidate generation, before it is routed (app_check's: identity gate, front page, agent API; ported from
// apps-mcp's verify). One attempt. Record text is generated (`summary`), never the page's or the app's own words.
async function postCheck(ctx: HostApi, name: string, gen: number, mode: "full" | "identity", until: number): Promise<Verdict> {
  const seconds = Math.min(CHECK_MAX_S, Math.floor((until - Date.now()) / 1000) - 5);
  // A deploy is never routed unchecked: one whose start or health wait left the checks no time fails and rolls back; a rollback
  // target, checked when it was deployed, goes back as before.
  if (seconds < CHECK_MIN_S)
    return mode === "full" ? { ok: false, why: "the post-deploy checks had no time left in this call (a slow start, or health late in its grace): deploy again, or shorten its start" } : { ok: true, note: "checks not run: no time left in this call" };
  let result: Awaited<ReturnType<typeof checkApp>>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // One deadline over the queue for a renderer slot, the job and the agent probes: the call must keep its rollback reserve.
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the checks did not finish within ${seconds}s`)), seconds * 1000 + 3000);
    });
    result = await Promise.race([checkApp(ctx, name, seconds, mode === "identity", Date.now() + seconds * 1000, gen), late]);
  } catch (err) {
    // An install with no renderer has nothing to probe with; any other failure is a probe that could not run, which fails closed.
    if (err instanceof NoRenderer) return { ok: true, note: `checks not run: ${err.message}` };
    const why = `couldn't confirm the app refuses requests without the platform's sign-in (${message(err).slice(0, 160)})`;
    return mode === "identity" ? { ok: true, note: `not checked: ${why}` } : { ok: false, why };
  } finally {
    clearTimeout(timer);
  }
  const note = summary(result.checks);
  const hard = result.checks.find((c) => c.probe === "identity")?.findings.filter((f) => f.hard) ?? [];
  const open = hard.some((f) => f.verdict === "open" || f.verdict === "errored");
  // Health decides a rollback target as it does a deploy: one that stopped answering between the route and the check is not healthy.
  if (mode === "identity" && !open && result.checks.some((c) => c.probe === "health" && !c.ok)) return { ok: false, why: note };
  if (mode === "full") return result.checks.some((c) => !c.ok) ? { ok: false, why: note, ...(open ? { unsafe: true as const } : {}) } : { ok: true, note };
  if (open) return { ok: false, why: `${note}; stopped: it answers without the platform's sign-in, or its identity could not be confirmed`, unsafe: true, hold: "unsafe" };
  return { ok: true, note: hard.length ? `${note}; not checked: the identity probe could not run` : note };
}

// A failed generation goes back to the last healthy image. When that fails too, or there is none, the last generation
// (if it started) is stopped, its data kept, and an incident raised. A generation that never started replaced nothing:
// the running one still serves, so there is nothing to recover.
async function recover(ctx: HostApi, name: string, failed: Outcome, o: { shorter?: number | undefined; endsAt: number }): Promise<unknown> {
  if (!failed.started) return { ok: false, app: name, gen: failed.gen, detail: failed.detail };
  // A rollback the identity gate refused (answers without sign-in) is not rolled back again: it is stopped.
  if (failed.hold) {
    const stopped = await retire(ctx, name, failed);
    await incident(ctx, name, failed.gen, "rollback_failed", `${failed.detail ?? ""}${stopped}`);
    return { ok: false, app: name, gen: failed.gen, detail: failed.detail };
  }
  const good = await healthy(ctx, name, failed.gen);
  // Too little of the call left to judge a rollback: the failed generation stops and the incident says so.
  const time = (o.endsAt - Date.now()) / 1000 >= CLEANUP_S + CUTOVER_S + 5;
  const back = good && time ? await run(ctx, name, { image: good.image, sha: good.sha, kind: "rollback", checks: "identity", ...o, reserveS: CLEANUP_S, run: good.run }) : undefined;
  // The automatic rollback proved healthy: the app serves the last good image again, so an incident open from before is over.
  if (back?.healthy) await close(ctx, name);
  if (!back?.healthy) {
    // The last generation that started: a rollback the launcher refused leaves the failed one in place.
    const last = back?.started ? back : failed;
    const stopped = await retire(ctx, name, last);
    await incident(ctx, name, last.gen, back ? "rollback_failed" : "deploy_failed", `${back?.detail ?? failed.detail ?? ""}${good && !time ? " (no time left to roll back: run app_restart, which starts the last healthy image)" : ""}${stopped}`);
  }
  return { ok: false, app: name, gen: failed.gen, detail: failed.detail, rolled_back: back ? { gen: back.gen, to: good?.gen, healthy: back.healthy } : null };
}

// Stops a generation that must not keep serving (`apps.stop` withdraws its route first, so a container that will not stop is still not
// routed). Answers the note for the incident when
// stopping failed.
async function retire(ctx: HostApi, name: string, g: Outcome): Promise<string> {
  if (!g.started) return "";
  try {
    await ctx.host("apps.stop", { name, gen: g.gen });
    return "";
  } catch (err) {
    return ` (stopping generation ${g.gen} failed: ${message(err)})`;
  }
}
// The app's open incident (one at a time: the health tick's outage joins it), then the event every failed deploy sends; published only once the
// event is in the log, so a worker that stopped in between leaves it for the next health look to say.
async function incident(ctx: HostApi, name: string, gen: number, kind: string, detail: string): Promise<void> {
  await ctx.db.query("insert into incidents (app, kind, detail, published) values ($1, $2, $3, false) on conflict (app) where closed_at is null do update set kind = excluded.kind, detail = excluded.detail, published = false", [name, kind, detail.slice(0, 200)]);
  await ctx.events.append({ kind: "app.incident", sourceId: `incident:${name}:${gen}`, body: { app: name, kind, detail } });
  await ctx.db.query("update incidents set published = true where app = $1 and closed_at is null", [name]);
}

// One deploy, restart or rollback per app at a time: a second caller is told the app is busy.
async function exclusive(ctx: HostApi, name: string, op: (endsAt: number) => Promise<unknown>): Promise<unknown> {
  const endsAt = Date.now() + BUDGET_MS;
  // An unknown or switched-off app, or no deploy port on this install: refused before anything starts, an answer and
  // never an unknown write.
  try {
    await ctx.host("apps.status", { name });
  } catch (err) {
    return { ok: false, app: name, detail: message(err) };
  }
  const { rows } = await ctx.db.query(
    "insert into ops (app) values ($1) on conflict (app) do update set since = now() where ops.since < now() - make_interval(secs => $2) returning app",
    [name, CLAIM_STALE_S],
  );
  if (!rows[0]) return { ok: false, app: name, busy: true, detail: `another deploy, restart or rollback of ${name} is running: read app_status, then try again` };
  try {
    return await op(endsAt);
  } finally {
    await ctx.db.query("delete from ops where app = $1", [name]);
  }
}

// Every deploy ask is one `pending_deploys` row, the app's newest ask (`req`) replacing the one before, so an older ask whose
// build finished late never deploys over a newer one: it acts only while its row is the app's, and takes the row under the
// app's claim. An ask whose build outlasts its call is handed to the kernel (`apps.deploy_when_built`), which files it again
// as `waited` once the build has ended; the tick re-arms handed asks after a kernel restart (pending.ts).
export async function deploy(input: unknown, ctx: HostApi, o: { reviewed?: boolean } = {}): Promise<unknown> {
  const name = nameOf(input);
  const given = isMap(input) ? input.image : undefined;
  const sha = isMap(input) && typeof input.sha === "string" ? input.sha : undefined;
  if (given !== undefined && typeof given !== "string") throw new Error("image is a digest-pinned image reference");
  const shorter = shorterGrace(input);
  const waited = isMap(input) && input.waited === true && typeof input.req === "string" ? input.req : undefined;
  const req = waited ?? crypto.randomUUID();
  const superseded = { ok: false, app: name, superseded: true, detail: `a newer deploy of ${name} was asked for since: it runs instead` };
  // Whether this ask was still the app's newest (its row, now gone).
  const drop = async () => ((await ctx.db.query("delete from pending_deploys where app = $1 and req = $2 returning app", [name, req])).rows.length > 0);
  // Only a caller that may act on the app touches its asks (the kernel's check, before anything is recorded).
  try {
    await ctx.host("apps.status", { name });
  } catch (err) {
    // A waited ask goes on: the next minute's tick files it again (a new attempt), until it runs or is given up.
    if (waited) await ctx.db.query("update pending_deploys set tries = tries + 1 where app = $1 and req = $2", [name, req]);
    return { ok: false, app: name, detail: message(err) };
  }
  // A stateful app's deploy by an agent is the reviewed one (`app_deploy_stateful`: the AI reviewer reads the change first, as legacy's
  // executor raised it). A waited ask is that deploy carried on after its build, the Board's owner is its own approval.
  if (!o.reviewed && !waited && ctx.call.ref) {
    const stateful = await statefulApp(ctx, name).catch((err: unknown) => unknownStateful(name, err));
    if (typeof stateful !== "boolean") return stateful;
    if (stateful) return { ok: false, app: name, detail: `${name} is stateful: its deploy is reviewed first, with the change since the running commit: use app_deploy_stateful` };
  }
  // The reconcile pass's own ask (its token, carried through any build hand-off): what the post-deploy watch may roll back.
  let autoAsk: string | null = null;
  if (waited) {
    const ask = (await ctx.db.query("select auto from pending_deploys where app = $1 and req = $2", [name, req])).rows[0];
    if (!ask) return superseded;
    autoAsk = strOrNull(ask.auto);
  } else {
    const asked = isMap(input) && typeof input.auto === "string" ? input.auto : null;
    // The pass's filing of an ask a newer push (or the app's leaving auto-deploy) replaced since: it touches nothing.
    if (asked !== null && !(await isAuto(ctx.db.query, name, asked))) return superseded;
    autoAsk = asked;
    await ctx.db.query(
      "insert into pending_deploys (app, req, sha, grace, auto) values ($1, $2, null, $3, $4) on conflict (app) do update set req = excluded.req, sha = null, grace = excluded.grace, auto = excluded.auto, handed = false, since = now()",
      [name, req, shorter ?? null, autoAsk],
    );
  }
  let image = given;
  // A built image's compose settings (a digest-pinned image given as is has none).
  let settings: Record<string, unknown> | null = null;
  let commit = sha ?? null;
  // A build that failed, and any waited deploy that didn't run (no agent reads its answer), is the app's incident: open
  // until a healthy deploy closes it, where the app builder looks. An ask a newer one replaced says nothing.
  // An auto-deploy's failure counts against its ask instead: the reconcile pass raises it after its last try.
  const failed = async (kind: string, detail: string) => {
    const counted = await failedTry(ctx.db.query, name, autoAsk);
    const mine = await drop();
    // A superseded auto ask's failure says nothing: the newer ask runs.
    if (autoAsk && !counted) return superseded;
    if (mine && !counted && (waited || kind === "build_failed")) await raise(ctx, name, kind, detail);
    return { ok: false, app: name, detail };
  };
  // Handed to the kernel: deployed once built, in a call of its own (a full budget for health and rollback).
  const handOff = async (at: string) => {
    const { rows } = await ctx.db.query("update pending_deploys set handed = true, tries = tries + 1 where app = $1 and req = $2 returning tries", [name, req]);
    if (!rows[0]) return superseded;
    await ctx.host("apps.deploy_when_built", { name, sha: at, req, attempt: num(rows[0].tries), ...(shorter ? { grace_sec: shorter } : {}) });
    return { ok: true, app: name, building: true, sha: at, detail: `the image of ${at.slice(0, 12)} is still building: it deploys by itself once built (app_status shows the deploy; a build that fails raises an incident)` };
  };
  // The image first, built from the app's repository (legacy `compose up --build`), outside the deploy's own budget.
  if (image === undefined) {
    let answer: unknown;
    try {
      // The commit is pinned before anything builds.
      if (!waited) {
        const pinned = await ctx.host("apps.commit", { name, ...(sha ? { sha } : {}) });
        commit = isMap(pinned) && typeof pinned.sha === "string" ? pinned.sha : null;
        if (!commit) throw new Error("apps.commit answered no commit");
        await ctx.db.query("update pending_deploys set sha = $3 where app = $1 and req = $2", [name, req, commit]);
      }
      answer = await ctx.host("apps.image", { name, ...(commit ? { sha: commit } : {}), wait_s: BUILD_WAIT_S, ...(waited ? { retry: false } : {}) });
    } catch (err) {
      // Nothing started: an answer, never an unknown write.
      return failed("deploy_failed", message(err));
    }
    if (isMap(answer) && answer.failed === true) return failed("build_failed", String(answer.detail ?? "the build failed"));
    if (isMap(answer) && answer.building === true && typeof answer.sha === "string") return handOff(answer.sha);
    if (!isMap(answer) || typeof answer.image !== "string") return failed("deploy_failed", "apps.image answered no image");
    // Too little of this call left to judge the generation and roll it back: the kernel files it again with a call of its own.
    if (commit && ctx.call.deadline() - Date.now() < BUDGET_MS + 10_000) return handOff(commit);
    image = answer.image;
    settings = isMap(answer.run) ? answer.run : null;
    commit = strOrNull(answer.sha);
  }
  const built = image;
  const out = await exclusive(ctx, name, async (endsAt) => {
    const image = built;
    // Under the claim: this ask must still be the app's newest.
    const ask = (await ctx.db.query("delete from pending_deploys where app = $1 and req = $2 returning auto", [name, req])).rows[0];
    if (!ask) return superseded;
    // The reconcile pass's own deploy is what the post-deploy watch may roll back, unless its commit opts out. A trailer that
    // can't be read keeps the watch off.
    // An auto ask a newer push replaced (or whose app stopped auto-deploying) never goes live.
    if (autoAsk && !(await stillAuto(ctx, name, autoAsk))) return superseded;
    const auto = autoAsk !== null;
    const opt = auto && commit ? await ctx.host("apps.no_auto_rollback", { name, sha: commit }).catch((err: unknown) => (console.error(`apps: reading ${name}'s commit trailers failed`, err), { no_auto_rollback: true })) : undefined;
    const r = await run(ctx, name, { image, sha: commit, kind: "deploy", checks: "full", shorter, endsAt, reserveS: RESERVE_S, autoAsk, run: settings });
    if (!r.healthy) {
      // A start the launcher refused counts against the auto ask like a failed build (a started one settles it).
      if (!r.started) await failedTry(ctx.db.query, name, autoAsk);
      return recover(ctx, name, r, { shorter, endsAt });
    }
    if (auto) await ctx.db.query("update deploys set auto = true, no_auto_rollback = $3 where app = $1 and gen = $2", [name, r.gen, isMap(opt) && opt.no_auto_rollback === true]);
    // A deploy that proves healthy is the fix an open incident waits for.
    await close(ctx, name);
    await ctx.events.append({ kind: "app.deployed", sourceId: `deployed:${name}:${r.gen}`, body: { app: name, gen: r.gen, image, sha: commit } });
    return { ok: true, app: name, gen: r.gen, image };
  });
  // A waited deploy the claim turned away (busy) is re-armed by the next minute's tick (a new hand-off); any other ask that
  // didn't run goes.
  if (waited && isMap(out) && out.busy === true) await ctx.db.query("update pending_deploys set tries = tries + 1 where app = $1 and req = $2", [name, req]);
  else await drop();
  return out;
}

export async function restart(input: unknown, ctx: HostApi): Promise<unknown> {
  const name = nameOf(input);
  const shorter = shorterGrace(input);
  return exclusive(ctx, name, async (endsAt) => {
    const current = await healthy(ctx, name);
    if (!current) {
      // Nothing here yet is not the same as nothing healthy: an app awaiting its first deploy says so.
      if (!(await deployed(ctx, name))) return { ok: false, app: name, detail: `${awaitingDetail(name)}: app_restart starts once its first deploy lands` };
      return { ok: false, app: name, detail: `app ${name} has no healthy generation to restart: deploy it` };
    }
    const r = await run(ctx, name, { image: current.image, sha: current.sha, kind: "restart", checks: "none", shorter, endsAt, reserveS: RESERVE_S, run: current.run });
    if (!r.healthy) return recover(ctx, name, r, { shorter, endsAt });
    await close(ctx, name);
    return { ok: true, app: name, gen: r.gen };
  });
}

export async function rollback(input: unknown, ctx: HostApi): Promise<unknown> {
  const name = nameOf(input);
  // A stateful app's data may not fit the earlier image: an agent never rolls it back (legacy), the owner does, from the Board.
  if (ctx.call.ref) {
    const stateful = await statefulApp(ctx, name).catch((err: unknown) => unknownStateful(name, err));
    if (typeof stateful !== "boolean") return stateful;
    if (stateful) return { ok: false, app: name, detail: `${name} is stateful: rollback needs the owner's approval` };
  }
  const shorter = shorterGrace(input);
  const expected = isMap(input) && typeof input.gen === "number" ? input.gen : undefined;
  const byWatch = isMap(input) && input.watch === true;
  return exclusive(ctx, name, async (endsAt) => {
    const current = await healthy(ctx, name);
    // `gen`: roll back only while that generation is the one serving (the post-deploy watch names the one it judged, so a fix
    // that landed since is never undone).
    if (expected !== undefined && current?.gen !== expected) return { ok: false, app: name, detail: `app ${name} no longer serves generation ${expected}: nothing to roll back` };
    const before = current ? await healthy(ctx, name, current.gen, current) : undefined;
    if (!before || !current) return { ok: false, app: name, detail: `app ${name} has no earlier healthy image to roll back to` };
    // The post-deploy watch's rollback (health.ts): its streak on the generation serving now.
    const watch = byWatch && expected !== undefined ? (await ctx.db.query("select why, count, extract(epoch from now() - first) as span from watch_streaks where app = $1 and gen = $2 and filed_at is not null", [name, current.gen])).rows[0] : undefined;
    // The watch's filing whose streak a healthy look cleared since: the app recovered, nothing is rolled back.
    if (byWatch && !watch) return { ok: false, app: name, detail: `app ${name}'s generation ${expected} looked healthy since the watch filed its rollback: nothing to roll back` };
    const at = (s: string | null) => (s ? s.slice(0, 12) : "its image");
    // Never a rollback target again, nor what a failed rollback recovers to; its commit stays deployable (the next one on its
    // branch deploys as usual, app_deploy redeploys it).
    if (watch) await ctx.db.query("update deploys set state = 'rolled_back', detail = $3 where app = $1 and image = $2 and run is not distinct from $4::jsonb and state = 'healthy'", [name, current.image, `rolled back by the post-deploy watch to ${at(before.sha)}`, runJson(current.run)]);
    const r = await run(ctx, name, { image: before.image, sha: before.sha, kind: "rollback", checks: "identity", shorter, endsAt, reserveS: RESERVE_S, run: before.run });
    // A rollback the launcher refused before it started replaced nothing: the judged generation still serves, recorded as it was.
    if (watch && !r.started) await ctx.db.query("update deploys set state = 'healthy', detail = null where app = $1 and image = $2 and run is not distinct from $3::jsonb and state = 'rolled_back' and detail like 'rolled back by the post-deploy watch%'", [name, current.image, runJson(current.run)]);
    if (!r.healthy) return recover(ctx, name, r, { shorter, endsAt });
    await close(ctx, name);
    if (watch) {
      const what = `${at(current.sha)}: ${String(watch.why)} on ${String(watch.count)} looks over ${Math.max(1, Math.round(Number(watch.span) / 60))} min after its auto-deploy`;
      await incident(ctx, name, r.gen, "rolled_back", `${what}; rolled back to ${at(before.sha)} (app_deploy redeploys it)`);
    }
    return { ok: true, app: name, gen: r.gen, image: before.image };
  });
}
