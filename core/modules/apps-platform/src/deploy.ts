import { CLAIM_RENEW_MS, CLAIM_STALE_S, close, raise } from "./incidents.ts";
import { failedTry, isAuto, stillAuto } from "./reconcile.ts";
import type { HostApi } from "@aidenhq/core-sdk";
import { LIVE_KEPT_MS } from "./builds.ts";
import { neverDeployed, pendingFirstDeploy } from "./first-deploy.ts";
import { summary } from "./checks.ts";
import { checkApp, NoRenderer } from "./render.ts";

// Deploy, restart and rollback (ported from apps-mcp deploy.ts): each is a new generation on the kernel's deploy port.
// One operation per app runs at a time. A generation that never proves healthy within the app's grace is rolled back to
// the last healthy image; when nothing healthy can be restored, the failed generation is stopped and an incident raised.
// The kernel assembles every spec from the app's declaration, so this code names only an app, a generation and an image.

type Status = { gen: number; state: string; healthy: boolean; restarts: number; exitCode: number | null; oom: boolean };
// `run`: the compose file's container settings the generation started with (null: none), reused by a restart or rollback.
type Deploy = { gen: number; image: string; sha: string | null; kind: string; state: string; detail: string | null; at: string; run: unknown; config: string | null };
type Kind = "deploy" | "restart" | "rollback";
// `autoAsk`: the reconcile pass's ask the generation serves, recorded with it so a started one settles the ask.
type Gen = { image: string; sha: string | null; kind: Kind; shorter?: number | undefined; endsAt: number; autoAsk?: string | null; run: unknown };
// `restored`: the generation it replaced serves again; `forward`: that generation did not come back healthy (the failed start may
// have changed its data), so the fix goes forward, with a new deploy.
type Outcome = { gen: number; image: string; healthy: boolean; started: boolean; detail?: string; restored?: boolean; forward?: boolean; config?: string };

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" ? v : Number(v));
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const POLL_MS = 2_000;
// One operation's budget inside its tool call, counted once its image is built. The health wait ends early enough to leave
// RESTORE_S: a failed verdict stops the new generation (up to 30 s) and starts the one it replaced again.
const BUDGET_MS = 170_000;
const RESTORE_S = 45;
// How long a restored generation gets to answer healthy again before the failure is said to need a fix forward.
const RESTORED_LOOK_S = 30;
// The advisory page checks after the route: at most this long, and only with at least the minimum left in the call.
const CHECK_MAX_S = 75;
const CHECK_MIN_S = 20;

/** The health wait: the app's grace (or a caller's shorter one), ending early enough to leave the restore its time. */
export function graceFor(o: { grace: number; shorter?: number | undefined; leftS: number }): number {
  return Math.max(Math.min(o.grace, o.shorter ?? Infinity, o.leftS - RESTORE_S), 1);
}
// How long a deploy waits for its image to build before it answers `building`: its own budget fits in the rest of the call.
const BUILD_WAIT_S = 100;
// An image built from source on this server: its local id.
const LOCAL = /^sha256:[0-9a-f]{64}$/;
// This worker: a claim another worker took (one a kernel restart ended) is stale at once.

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
const rowOf = (r: Record<string, unknown>): Deploy => ({ gen: num(r.gen), image: String(r.image), sha: strOrNull(r.sha), kind: String(r.kind), state: String(r.state), detail: strOrNull(r.detail), at: String(r.at), run: r.run ?? null, config: strOrNull(r.config) });
const COLS = "gen, image, sha, kind, state, detail, at::text as at, run, config";

// What app_status and app_list show: never a generation's compose settings (its environment is the app's own configuration).
async function history(ctx: HostApi, name: string): Promise<Omit<Deploy, "run" | "config">[]> {
  const { rows } = await ctx.db.query(`select ${COLS} from deploys where app = $1 order by gen desc limit 10`, [name]);
  return rows.map((r) => {
    const { run: _run, config: _config, ...d } = rowOf(r);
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

// What a reader who may not act on the app learns of its open incident: its kind, never the detail (a failed build's is its log,
// and the app's own configuration is nobody else's to read through a list).
function incidentSummary(kind: string): string {
  switch (kind) {
    case "build_failed": return "its build failed; the build log is visible to the app's owner";
    case "rolled_back": return "its deploy failed and it was rolled back";
    case "unhealthy": return "it is not answering its health check";
    case "exited": return "its container is not running";
    default: return "it has an open incident";
  }
}

/**
 * Every app with where it stands, read from the platform's own records in a few queries (never the launcher: the health tick's last
 * look is the app's status): its newest generation (`last`, with why it failed), the one serving (`serving`), a deploy under way
 * (`phase`: `deploying` under a live claim, `building` while its image builds), its open incident, and where it opens: `url` only
 * once the door check saw it open, else `door` says why not.
 */
export async function list(ctx: HostApi): Promise<unknown> {
  const apps = await ctx.host("apps.list", {});
  if (!Array.isArray(apps)) throw new Error("apps.list answered no list");
  const names = apps.filter(isMap).map((a) => String(a.name));
  // The Studio's build records ride along: on the app they build, and as their own entry (`build_only: true`) while nothing is deployed yet (or for
  // a new teammate). A finished build drops out a week after its last update.
  const { rows } = await ctx.db.query("select key, body from builds where stage <> 'live' or updated_at > $1", [Date.now() - LIVE_KEPT_MS]);
  const builds = new Map(rows.filter((r) => isMap(r.body)).map((r) => [String(r.key), r.body]));
  const by = <T,>(rs: Record<string, unknown>[], f: (r: Record<string, unknown>) => T) => new Map(rs.map((r) => [String(r.app), f(r)]));
  const [last, serving, claims, asks, open, seen] = await Promise.all([
    ctx.db.query(`select distinct on (app) app, ${COLS} from deploys where app = any($1::text[]) order by app, gen desc`, [names]),
    ctx.db.query(`select distinct on (app) app, ${COLS} from deploys where app = any($1::text[]) and state = 'healthy' order by app, gen desc`, [names]),
    ctx.db.query("select app from ops where app = any($1::text[]) and since > now() - make_interval(secs => $2)", [names, CLAIM_STALE_S]),
    ctx.db.query("select app from pending_deploys where app = any($1::text[])", [names]),
    ctx.db.query("select app, kind, detail, opened_at::text as at from incidents where app = any($1::text[]) and closed_at is null", [names]),
    ctx.db.query("select app, gen, state, healthy, restarts, at::text as at, door_ok, door_why, door_url from health_seen where app = any($1::text[])", [names]),
  ]);
  const lastOf = by(last.rows, (r) => { const { run: _r, config: _c, ...d } = rowOf(r); return d; });
  const servingOf = by(serving.rows, (r) => { const { run: _r, config: _c, ...d } = rowOf(r); return d; });
  const claimed = new Set(claims.rows.map((r) => String(r.app)));
  const asked = new Set(asks.rows.map((r) => String(r.app)));
  const incidentOf = by(open.rows, (r) => ({ kind: String(r.kind), detail: String(r.detail), at: String(r.at) }));
  const seenOf = by(seen.rows, (r) => r);
  const listed = apps.filter(isMap).map((a) => {
    const name = String(a.name);
    const build = builds.get(name);
    builds.delete(name);
    // Its module isn't loaded right now: nothing of it can be read, and that says nothing of the app.
    if (typeof a.unavailable === "string") return { ...a, status: null, last: null, ...(build ? { build } : {}) };
    const l = seenOf.get(name);
    const newest = lastOf.get(name) ?? null;
    const { url, ...rest } = a;
    // The address shows once it was seen opening; until then (or when it doesn't open) the row says why. A verdict on another address
    // (before a share or an exposure change) is no verdict on this one.
    const verdict = typeof url === "string" && l?.door_url === url ? l.door_ok : null;
    const door = typeof url === "string" ? (verdict === true ? undefined : { checking: verdict !== false, ...(verdict === false ? { why: String(l?.door_why ?? "it doesn't open") } : {}) }) : undefined;
    return {
      ...rest,
      ...(verdict === true ? { url } : {}),
      ...(door ? { door } : {}),
      status: l ? { gen: num(l.gen), state: String(l.state ?? "unknown"), healthy: l.healthy === true, restarts: num(l.restarts), seen_at: String(l.at ?? "") } : null,
      last: newest,
      serving: servingOf.get(name) ?? null,
      ...(claimed.has(name) || newest?.state === "starting" ? { phase: "deploying" } : asked.has(name) ? { phase: "building" } : {}),
      ...(newest === null ? { pending_first_deploy: true } : {}),
      // apps.list keeps `owner` only on apps this caller may act on, and only that caller reads an incident's raw detail.
      ...(incidentOf.has(name) ? { incident: typeof a.owner === "string" ? incidentOf.get(name) : { ...incidentOf.get(name), detail: incidentSummary(incidentOf.get(name)?.kind ?? "") } } : {}),
      ...(build ? { build } : {}),
    };
  });
  const out = await ctx.host("apps.hidden", {});
  const hidden = isMap(out) ? num(out.count) : 0;
  // Named, never dropped: apps this caller can't read aren't listed, and an empty answer must not read as "no apps".
  const note = hidden > 0 ? [{ not_listed: hidden, why: `${hidden} more app${hidden === 1 ? " exists" : "s exist"} outside this caller's read scope: a granted reader sees every enabled app, while an app's own call reads only itself; the board's Apps page shows them all` }] : [];
  return [...listed, ...[...builds.values()].map((build) => ({ name: isMap(build) ? build.name : "", status: null, last: null, build_only: true, build })), ...note];
}

export async function show(input: unknown, ctx: HostApi): Promise<unknown> {
  const name = nameOf(input);
  // Its open PRs' previews: reviewers may open them; nothing depends on them.
  // With its CPU and memory now (legacy app_status's stats).
  const raw = await ctx.host("apps.status", { name, stats: true });
  const now = statusOf(raw);
  if (now && isMap(raw) && isMap(raw.stats)) Object.assign(now, { stats: { cpu_pct: num(raw.stats.cpu_pct), mem_bytes: num(raw.stats.mem_bytes), mem_limit_bytes: num(raw.stats.mem_limit_bytes) } });
  // A multi-service app's services one by one.
  if (now && isMap(raw) && Array.isArray(raw.services)) Object.assign(now, { services: raw.services });
  const live = await ctx.host("apps.previews", {});
  const previews = (isMap(live) && Array.isArray(live.previews) ? live.previews : []).flatMap((p) => (isMap(p) && p.app === name ? [{ pr: p.pr, sha: p.sha, state: p.state, ...(p.url ? { url: p.url } : {}), ...(p.reason ? { reason: p.reason } : {}) }] : []));
  const deploys = await history(ctx, name);
  return { name, status: now, deploys, ...(deploys.length === 0 ? { pending_first_deploy: true } : {}), ...(previews.length ? { previews } : {}) };
}

// One service's newest lines, or every service's (legacy app_logs: `service`, `tail` 1-1000).
export async function logs(input: unknown, ctx: HostApi): Promise<unknown> {
  const o = isMap(input) ? input : {};
  return ctx.host("apps.logs", { name: nameOf(input), ...(typeof o.service === "string" ? { service: o.service } : {}), ...(typeof o.tail === "number" ? { tail: o.tail } : {}) });
}

// Starts `image` as the app's next generation and judges it: health (or, with no health path, staying up through its grace), then
// the kernel's route, which proves the exact generation refuses a request without the platform's sign-in before people reach it.
// A failed verdict brings back the generation it replaced (the launcher kept it stopped, with its address and credential), in this
// same call. The record stays `starting` until the outcome is durable, so a restart in between is settled by `settleCutOff`.
async function run(ctx: HostApi, name: string, { image, sha, kind, shorter, endsAt, autoAsk = null, run: settings }: Gen): Promise<Outcome> {
  const { rows } = await ctx.db.query("select coalesce(max(gen), 0) + 1 as gen from deploys where app = $1", [name]);
  let running: Status | null;
  try {
    running = await status(ctx, name);
  } catch (err) {
    return { gen: num(rows[0]?.gen ?? 1), image, healthy: false, started: false, detail: message(err) };
  }
  // The running generation may be ahead of this table (a start whose record was lost): never reuse a generation.
  const gen = Math.max(num(rows[0]?.gen ?? 1), (running?.gen ?? 0) + 1);
  // What a failed verdict restores: the generation running now, which the launcher keeps stopped through the verdict.
  const prev = running?.state === "running" ? running.gen : null;
  await ctx.db.query("insert into deploys (app, gen, image, sha, kind, state, auto_token, run, prev_gen) values ($1, $2, $3, $4, $5, 'starting', $6, $7, $8)", [name, gen, image, sha, kind, autoAsk, runJson(settings), prev]);
  let started: unknown;
  try {
    started = await ctx.host("apps.start", { name, gen, image, run: settings });
  } catch (err) {
    // Refused before the cutover: the running generation never stopped.
    await ctx.db.query("update deploys set state = 'failed', detail = $3, started = false where app = $1 and gen = $2", [name, gen, message(err).slice(0, 2000)]);
    return { gen, image, healthy: false, started: false, detail: message(err) };
  }
  if (!isMap(started) || !statusOf(started)) return settleFailed(ctx, name, gen, "the launcher answered no status");
  const first = statusOf(started);
  const graceS = graceFor({ grace: num(started.grace_sec) || 60, shorter, leftS: Math.floor((endsAt - Date.now()) / 1000) });
  const config = strOrNull(started.config);
  await ctx.db.query("update deploys set baseline = $3, judge_by = now() + make_interval(secs => $4), config = $5 where app = $1 and gen = $2", [name, gen, first?.restarts ?? 0, graceS, config]);
  return judge(ctx, name, gen, { liveness: started.liveness === true, baseline: first?.restarts ?? 0, deadline: Date.now() + graceS * 1000, graceS, image, settings, ...(config ? { config } : {}) });
}

// The verdict on a started generation: proven by its deadline, then routed by the kernel; otherwise failed and the replaced one restored.
async function judge(ctx: HostApi, name: string, gen: number, o: { liveness: boolean; baseline: number; deadline: number; graceS: number; image: string; settings: unknown; config?: string }): Promise<Outcome> {
  // Judged by its health path, or (no health.url) by staying up, without a restart, through the whole grace.
  const proven = (s: Status | null) => s?.gen === gen && (o.liveness ? s.state === "running" && s.restarts === o.baseline && Date.now() >= o.deadline : s.healthy);
  const crashing = (s: Status | null) => s?.gen === gen && s.state === "exited" && s.restarts > 3;
  // ignore: a status read that fails mid-wait counts as not yet proven; the deadline decides.
  let s = await status(ctx, name).catch(() => null);
  while (!proven(s) && !crashing(s) && Date.now() < o.deadline) {
    await Bun.sleep(Math.min(POLL_MS, Math.max(o.deadline - Date.now(), 0) + 10));
    s = await status(ctx, name).catch(() => null);
  }
  if (!proven(s)) return settleFailed(ctx, name, gen, `not healthy after ${o.graceS}s (${s ? `${s.state}, restarts ${s.restarts}${s.oom ? ", out of memory" : ""}${s.exitCode !== null ? `, exit ${s.exitCode}` : ""}` : "no container"})`);
  let routed: unknown;
  const route = () => ctx.host("apps.route", { name, gen, restarts: s?.restarts ?? 0 });
  try {
    // A lost answer is asked once more: a route that already happened answers routed.
    routed = await route().catch(route);
  } catch (err) {
    return settleFailed(ctx, name, gen, `healthy, but not routed: ${message(err)}`);
  }
  if (isMap(routed) && typeof routed.refused === "string") {
    // An image found serving without sign-in is never routed again, whatever brought it back: every healthy record of it goes.
    if (routed.open === true) await ctx.db.query("update deploys set state = 'failed', detail = $3 where app = $1 and image = $2 and state = 'healthy'", [name, o.image, "answers without the platform's sign-in"]);
    return settleFailed(ctx, name, gen, routed.refused);
  }
  const note = isMap(routed) && typeof routed.identity === "string" && routed.identity ? routed.identity : null;
  await ctx.db.query("update deploys set state = 'healthy', detail = $3 where app = $1 and gen = $2", [name, gen, note]);
  await looked(ctx, name, s, true);
  // The app's images built from source but this one and the one a rollback returns to go (every service's of each).
  const back = await healthy(ctx, name, gen, { image: o.image, run: o.settings });
  // And the newest other image, should the rollback target share this one (only its settings differ).
  const other = (await ctx.db.query("select image, run from deploys where app = $1 and state = 'healthy' and gen < $2 and image <> $3 order by gen desc limit 1", [name, gen, o.image])).rows[0];
  const keep = [...imagesOf(o.image, o.settings), ...(back ? imagesOf(back.image, back.run) : []), ...(other ? imagesOf(other.image, other.run) : [])].filter((i) => LOCAL.test(i));
  await ctx.host("apps.image_keep", { name, keep }).catch((err: unknown) => console.error(`apps: removing ${name}'s old images failed`, err));
  return { gen, image: o.image, healthy: true, started: true, ...(o.config ? { config: o.config } : {}) };
}

// A started generation that failed its verdict: it goes, and the generation it replaced (kept by the launcher) serves again, checked
// for a short while. Only then is the record failed: a restart in between leaves it `starting`, for `settleCutOff` to finish.
async function settleFailed(ctx: HostApi, name: string, gen: number, detail: string): Promise<Outcome> {
  const row = (await ctx.db.query("select image, prev_gen from deploys where app = $1 and gen = $2", [name, gen])).rows[0];
  const image = String(row?.image ?? "");
  const prev = row?.prev_gen === null || row?.prev_gen === undefined ? null : num(row.prev_gen);
  let restored = false;
  let forward = false;
  let note = "";
  if (prev !== null) {
    try {
      await ctx.host("apps.restore", { name, gen: prev, from: gen });
      restored = true;
      // Back at its own address, under its own credential: it must answer as it did.
      const liveness = await ctx.host("apps.facts", { name }).then((f) => isMap(f) && f.health_path === null, () => false);
      const until = Date.now() + RESTORED_LOOK_S * 1000;
      let s = await status(ctx, name).catch(() => null);
      while (!(s?.gen === prev && (liveness ? s.state === "running" : s.healthy)) && Date.now() < until) {
        await Bun.sleep(POLL_MS);
        s = await status(ctx, name).catch(() => null);
      }
      const back = s?.gen === prev && (liveness ? s.state === "running" : s.healthy);
      if (s) await looked(ctx, name, s, back);
      if (back) note = `; generation ${prev} serves again`;
      else {
        forward = true;
        note = `; generation ${prev} was started again but isn't answering healthy (the failed start may have changed the app's data): the fix goes forward, with a new deploy`;
      }
    } catch (err) {
      // Nothing kept to restore (an app whose two generations don't fit its network), or the restore failed: the new one stops.
      note = `; the previous generation could not be restored (${message(err).slice(0, 200)})${await retire(ctx, name, gen)}`;
    }
  } else note = await retire(ctx, name, gen);
  const full = `${detail}${note}`;
  await ctx.db.query("update deploys set state = 'failed', detail = $3 where app = $1 and gen = $2", [name, gen, full.slice(0, 2000)]);
  return { gen, image, healthy: false, started: true, detail: full, restored, forward };
}

/**
 * A generation still `starting` under a claim taken now was cut off (a kernel or worker restart) before its outcome was recorded: it is
 * settled as its own call would have. Routed already (only the record was lost) → healthy; running and proven by its grace → routed;
 * anything else → failed, the replaced generation restored. Answers the outcome, or undefined when nothing was cut off.
 */
async function settleCutOff(ctx: HostApi, name: string, endsAt: number): Promise<Outcome | undefined> {
  const row = (await ctx.db.query("select gen, image, run, baseline, config, prev_gen, extract(epoch from judge_by) * 1000 as judge_by from deploys where app = $1 and state = 'starting' order by gen desc limit 1", [name])).rows[0];
  if (!row) return undefined;
  const gen = num(row.gen);
  const s = await status(ctx, name).catch(() => null);
  if (s?.gen !== gen || row.baseline === null) {
    // It never got a container (or its start never answered), and the generation it would replace still runs: nothing replaced it.
    // One the launcher already stopped for it is restored, as a failed verdict would.
    const prevRuns = row.prev_gen === null || (s?.gen === num(row.prev_gen) && s.state === "running");
    if (s?.gen !== gen && row.baseline === null && prevRuns) {
      await ctx.db.query("update deploys set state = 'failed', detail = 'cut off before it started (the kernel restarted)', started = false where app = $1 and gen = $2", [name, gen]);
      return { gen, image: String(row.image), healthy: false, started: false, detail: "cut off before it started" };
    }
    return settleFailed(ctx, name, gen, "cut off before it was judged (the kernel restarted)");
  }
  const liveness = await ctx.host("apps.facts", { name, gen }).then((f) => isMap(f) && f.health_path === null, () => false);
  // Its own grace, if still running; never past what this call can wait while keeping the restore its time.
  const judgeBy = Math.min(num(row.judge_by) || Date.now(), endsAt - RESTORE_S * 1000);
  return judge(ctx, name, gen, { liveness, baseline: num(row.baseline), deadline: Math.max(judgeBy, Date.now()), graceS: Math.max(1, Math.round((judgeBy - Date.now()) / 1000)), image: String(row.image), settings: row.run ?? null, ...(typeof row.config === "string" ? { config: row.config } : {}) });
}

/** What a deploy saw of the app, as the health tick's last look (the Apps page reads it): no stale "not running" until the next tick. */
async function looked(ctx: HostApi, name: string, s: Status | null, healthy: boolean): Promise<void> {
  if (!s) return;
  await ctx.db.query(
    `insert into health_seen (app, gen, restarts, state, healthy, at) values ($1, $2, $3, $4, $5, now())
     on conflict (app) do update set gen = excluded.gen, restarts = excluded.restarts, state = excluded.state, healthy = excluded.healthy, at = now()`,
    [name, s.gen, s.restarts, s.state, healthy],
  );
}

// Stops a generation that must not keep serving (`apps.stop` withdraws its route first, so a container that will not stop is still not
// routed). Answers the note for the incident when stopping failed.
async function retire(ctx: HostApi, name: string, gen: number): Promise<string> {
  try {
    await ctx.host("apps.stop", { name, gen });
    return "";
  } catch (err) {
    return ` (stopping generation ${gen} failed: ${message(err)})`;
  }
}
// The app's open incident (one at a time: the health tick's outage joins it), then the event every failed deploy sends; published only once the
// event is in the log, so a worker that stopped in between leaves it for the next health look to say.
async function incident(ctx: HostApi, name: string, gen: number, kind: string, detail: string): Promise<void> {
  await ctx.db.query("insert into incidents (app, kind, detail, published) values ($1, $2, $3, false) on conflict (app) where closed_at is null do update set kind = excluded.kind, detail = excluded.detail, published = false", [name, kind, detail.slice(0, 200)]);
  await ctx.events.append({ kind: "app.incident", sourceId: `incident:${name}:${gen}`, body: { app: name, kind, detail } });
  await ctx.db.query("update incidents set published = true where app = $1 and closed_at is null", [name]);
}
// A failed operation's incident: what failed and whether the old generation serves again.
// A failed start is the app's incident (its agent is woken). Only an agent's own call, whose answer says it all, with the generation it
// replaced serving healthy again, raises none (as the legacy rollback); an auto-deploy, a resumed one or the owner's press always does.
const failedIncident = (ctx: HostApi, name: string, r: Outcome, kind: "deploy_failed" | "rollback_failed", answered = false) =>
  r.started && !(answered && r.restored && !r.forward) ? incident(ctx, name, r.gen, kind, r.detail ?? "") : Promise.resolve();
const failedAnswer = (name: string, r: Outcome) => ({ ok: false, app: name, gen: r.gen, detail: r.detail, ...(r.started ? { restored: r.restored === true } : {}) });

// The advisory page checks on a routed generation (the owner's decision: a failure files a task for the app's agent, never a rollback):
// its pages and agent API through the renderer, when this install has one and the call has the time. Recorded on the generation.
async function advise(ctx: HostApi, name: string, gen: number): Promise<void> {
  const seconds = Math.min(CHECK_MAX_S, Math.floor((ctx.call.deadline() - Date.now()) / 1000) - 10);
  const cause = `app:${name}:checks`;
  let note: string;
  try {
    if (seconds < CHECK_MIN_S) throw new Error("no time left in this call");
    const r = await checkApp(ctx, name, seconds, Date.now() + seconds * 1000);
    note = summary(r.checks);
    if (r.checks.some((c) => !c.ok)) {
      const owner = await ownerOf(ctx, name);
      await incidentHost(ctx, "incident.raise", { cause, episode: String(gen), title: `App checks found a problem: ${name}`, body: `After its deploy, generation ${gen} of ${name} serves, but its page checks found a problem. It stays live; fix it with a new deploy. Findings (generated by the platform): ${note}`, ...(owner ? { to: owner } : {}) });
    } else await resolveOpen(ctx, cause, `generation ${gen}'s page checks passed`);
  } catch (err) {
    note = err instanceof NoRenderer ? "page checks not run: this install renders no pages" : `page checks not run: ${message(err).slice(0, 160)}`;
  }
  await ctx.db.query("update deploys set detail = concat_ws('; ', detail, $3::text) where app = $1 and gen = $2", [name, gen, note.slice(0, 600)]);
}

/** The app's owning agent (its builder), whom its incidents go to. */
export async function ownerOf(ctx: HostApi, name: string): Promise<string | undefined> {
  const apps = await ctx.host("apps.list", {}).catch(() => []);
  const a = Array.isArray(apps) ? apps.find((x) => isMap(x) && x.name === name) : undefined;
  return isMap(a) && typeof a.owner === "string" ? a.owner : undefined;
}
/** Lane H's incident host functions; a kernel without them (before its update) logs instead of failing the caller. */
export async function incidentHost(ctx: HostApi, fn: "incident.raise" | "incident.resolve" | "incident.open", args: Record<string, unknown>): Promise<unknown> {
  return ctx.host(fn, args).catch((err: unknown) => (console.error(`apps: ${fn} failed`, err), undefined));
}
/** Resolves this module's open episode of `cause`, if any, with what was observed. */
async function resolveOpen(ctx: HostApi, cause: string, evidence: string): Promise<void> {
  const open = await incidentHost(ctx, "incident.open", {});
  const list = isMap(open) && Array.isArray(open.open) ? open.open.filter(isMap) : [];
  for (const o of list) if (o.cause === cause && typeof o.episode === "string") await incidentHost(ctx, "incident.resolve", { cause, episode: o.episode, evidence });
}

// One deploy, restart or rollback per app at a time: a second caller is told the app is busy. The holder renews its claim while it
// runs; one left unrenewed (a restart ended its call) is taken over, and what it left `starting` is settled first.
async function exclusive(ctx: HostApi, name: string, op: (endsAt: number, cut: Outcome | undefined) => Promise<unknown>): Promise<unknown> {
  const endsAt = Date.now() + BUDGET_MS;
  // An unknown or switched-off app, or no deploy port on this install: refused before anything starts, an answer and
  // never an unknown write.
  try {
    await ctx.host("apps.actionable", { name });
  } catch (err) {
    return { ok: false, app: name, detail: message(err) };
  }
  const holder = crypto.randomUUID();
  const { rows } = await ctx.db.query(
    "insert into ops (app, holder) values ($1, $3) on conflict (app) do update set since = now(), holder = excluded.holder where ops.since < now() - make_interval(secs => $2) returning app",
    [name, CLAIM_STALE_S, holder],
  );
  if (!rows[0]) return { ok: false, app: name, busy: true, detail: `another deploy, restart or rollback of ${name} is running: read app_status, then try again` };
  const renew = setInterval(() => {
    ctx.db.query("update ops set since = now() where app = $1 and holder = $2", [name, holder]).catch((err: unknown) => console.error(`apps: renewing ${name}'s claim failed`, err));
  }, CLAIM_RENEW_MS);
  try {
    await ctx.events.append({ kind: "app.deploying", sourceId: `deploying:${name}:${crypto.randomUUID()}`, body: { app: name } });
    const cut = await settleCutOff(ctx, name, endsAt);
    if (cut?.healthy) {
      await close(ctx, name);
      await ctx.events.append({ kind: "app.deployed", sourceId: `deployed:${name}:${cut.gen}`, body: { app: name, gen: cut.gen, image: cut.image } });
    } else if (cut?.started) await failedIncident(ctx, name, cut, "deploy_failed");
    return await op(endsAt, cut);
  } finally {
    clearInterval(renew);
    // Only this call's claim: a successor that took it over keeps its own. The Apps page reads the settled state again.
    const { rowCount } = await ctx.db.query("delete from ops where app = $1 and holder = $2", [name, holder]);
    if (rowCount) await ctx.events.append({ kind: "app.changed", sourceId: `released:${name}:${holder}`, body: { app: name } });
  }
}

/** The serving generation, when a deploy of `image` with these settings would run exactly it again and it answers now: its number. */
async function unchanged(ctx: HostApi, name: string, image: string, settings: unknown): Promise<number | undefined> {
  const serving = await healthy(ctx, name);
  if (!serving?.config || serving.image !== image) return undefined;
  const want = await ctx.host("apps.config", { name, image, run: settings }).catch(() => undefined);
  if (!isMap(want) || want.config !== serving.config) return undefined;
  const s = await status(ctx, name).catch(() => null);
  const liveness = await ctx.host("apps.facts", { name }).then((f) => isMap(f) && f.health_path === null, () => false);
  return s?.gen === serving.gen && s.state === "running" && (liveness || s.healthy) ? serving.gen : undefined;
}

// Every deploy ask is one `pending_deploys` row, the app's newest ask (`req`) replacing the one before, so an older ask whose
// build finished late never deploys over a newer one: it acts only while its row is the app's, and takes the row under the
// app's claim. An ask whose build outlasts its call is handed to the kernel (`apps.deploy_when_built`), which files it again
// as `waited` once the build has ended; the tick re-arms handed asks after a kernel restart (pending.ts).
export async function deploy(input: unknown, ctx: HostApi, o: { reviewed?: boolean } = {}): Promise<unknown> {
  const out = await deployAsk(input, ctx, o);
  // A waited ask is the deploy an agent's call handed to the kernel when its build outlasted the call: the wait that call armed ends
  // with the ask's outcome, at the same point the incident decision above is made (`failed`, the claim's own failure). Busy and
  // `building` asks go on and are filed again, so their wait stays.
  if (isMap(input) && input.waited === true && typeof input.req === "string" && !(isMap(out) && (out.busy === true || out.building === true))) {
    await endDeployWait(ctx, nameOf(input), input.req, out);
  }
  return out;
}

const deployWaitKey = (app: string, req: string) => `deploy:${app}:${req}`;
const deploySummary = (app: string, out: unknown): string => {
  if (!isMap(out)) return `the deploy of ${app} ended`;
  if (out.ok === true) return `${app} deployed${typeof out.gen === "number" ? ` as generation ${out.gen}` : ""}`;
  if (out.superseded === true) return `the deploy of ${app} was replaced by a newer one`;
  return `the deploy of ${app} did not run: ${String(out.detail ?? "it failed").slice(0, 300)}`;
};
/** The app's newest ask becomes `req`, and the ask it displaced is named by that same statement: `null` when there was none to
 *  displace. A waited deploy that claimed (deleted) its own row first is no longer in conflict, so its running deploy is never
 *  ended as superseded by a newer call; one this call did replace can no longer start. */
export async function replaceAsk(db: Pick<HostApi["db"], "query">, app: string, req: string, grace: number | null, auto: string | null): Promise<string | null> {
  const { rows } = await db.query(
    "insert into pending_deploys (app, req, sha, grace, auto) values ($1, $2, null, $3, $4) on conflict (app) do update set req = excluded.req, sha = null, grace = excluded.grace, auto = excluded.auto, handed = false, since = now() returning old.req as replaced",
    [app, req, grace, auto],
  );
  const replaced = rows[0]?.replaced;
  return typeof replaced === "string" ? replaced : null;
}

/** Ends the wait a deploy's hand-off armed (an ask the kernel gave up on ends it too: pending.ts). */
export async function endDeployWait(ctx: HostApi, app: string, req: string, out: unknown): Promise<void> {
  await ctx.host("waits.end", { key: deployWaitKey(app, req), outcome: typeof out === "string" ? out : deploySummary(app, out) }).catch((err: unknown) => console.error(`apps: ending the wait on the deploy of ${app} failed`, err));
}

async function deployAsk(input: unknown, ctx: HostApi, o: { reviewed?: boolean }): Promise<unknown> {
  const name = nameOf(input);
  // The health tick's filing for a deploy a restart cut off: it is settled under the claim, and nothing new is deployed.
  if (isMap(input) && input.resume === true)
    return exclusive(ctx, name, async (_endsAt, cut) => (cut ? (cut.healthy ? { ok: true, app: name, gen: cut.gen, resumed: true } : { ...failedAnswer(name, cut), resumed: true }) : { ok: true, app: name, detail: "nothing was cut off" }));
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
    await ctx.host("apps.actionable", { name });
  } catch (err) {
    // A waited ask goes on: the next minute's tick files it again (a new attempt), until it runs or is given up.
    if (waited) await ctx.db.query("update pending_deploys set tries = tries + 1 where app = $1 and req = $2", [name, req]);
    return { ok: false, app: name, detail: message(err), ...(waited ? { busy: true } : {}) };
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
    // The ask this one replaces ends with it: its waiting task is told it was superseded, whether or not its build watch survives a restart.
    const replaced = await replaceAsk(ctx.db, name, req, shorter ?? null, autoAsk);
    if (replaced !== null && replaced !== req) await endDeployWait(ctx, name, replaced, superseded);
  }
  let image = given;
  // A built image's compose settings (a digest-pinned image given as is has none).
  let settings: Record<string, unknown> | null = null;
  let commit = sha ?? null;
  // A build that failed, and any waited deploy that didn't run (no agent reads its answer), is the app's incident: open
  // until a healthy deploy closes it, where the app builder looks. An ask a newer one replaced says nothing.
  // An auto-deploy's failure counts against its ask instead: the reconcile pass raises it after its last try.
  // `deterministic`: the build's own step failed, the same on every try: an auto ask is spent at once and raised by this pass.
  const failed = async (kind: string, detail: string, deterministic = false) => {
    const counted = await failedTry(ctx.db.query, name, autoAsk, deterministic);
    const mine = await drop();
    // A superseded auto ask's failure says nothing: the newer ask runs.
    if (autoAsk && !counted) return superseded;
    if (mine && !counted && (waited || kind === "build_failed")) await raise(ctx, name, kind, detail);
    return { ok: false, app: name, detail };
  };
  // Handed to the kernel: deployed once built, in a call of its own (a full budget for health and rollback).
  const handOff = async (at: string) => {
    // The calling task waits for the deploy, armed before the ask becomes eligible for the tick (`handed`) so its end can never come first;
    // the waited ask ends it, and an ask found replaced ends it here.
    const armed = !waited && ctx.call.ref
      ? await ctx.host("waits.arm", { key: deployWaitKey(name, req), label: `deploy of ${name} at ${at.slice(0, 12)}` }).then(() => true, (err: unknown) => (console.error(`apps: arming the wait on the deploy of ${name} failed`, err), false))
      : false;
    const { rows } = await ctx.db.query("update pending_deploys set handed = true, tries = tries + 1 where app = $1 and req = $2 returning tries", [name, req]);
    if (!rows[0]) {
      if (armed) await endDeployWait(ctx, name, req, superseded);
      return superseded;
    }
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
    if (isMap(answer) && answer.failed === true) return failed("build_failed", String(answer.detail ?? "the build failed"), answer.deterministic === true);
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
    // What already serves, unchanged (the same image and the same effective settings, secrets included), while it answers: nothing
    // to do. A restart is the way to start it again.
    const same = await unchanged(ctx, name, image, settings);
    if (same) {
      if (autoAsk) await ctx.db.query("delete from auto_deploys where app = $1 and token = $2", [name, autoAsk]);
      return { ok: true, app: name, gen: same, image, unchanged: true, detail: `generation ${same} already runs this image with these settings: nothing to deploy (app_restart starts it again)` };
    }
    const opt = auto && commit ? await ctx.host("apps.no_auto_rollback", { name, sha: commit }).catch((err: unknown) => (console.error(`apps: reading ${name}'s commit trailers failed`, err), { no_auto_rollback: true })) : undefined;
    const r = await run(ctx, name, { image, sha: commit, kind: "deploy", shorter, endsAt, autoAsk, run: settings });
    if (!r.healthy) {
      // A start the launcher refused counts against the auto ask like a failed build (a started one settles it).
      if (!r.started) await failedTry(ctx.db.query, name, autoAsk);
      await failedIncident(ctx, name, r, "deploy_failed", !!ctx.call.ref && !auto && !waited);
      return failedAnswer(name, r);
    }
    if (auto) await ctx.db.query("update deploys set auto = true, no_auto_rollback = $3 where app = $1 and gen = $2", [name, r.gen, isMap(opt) && opt.no_auto_rollback === true]);
    // A deploy that proves healthy is the fix an open incident waits for.
    await close(ctx, name);
    await ctx.events.append({ kind: "app.deployed", sourceId: `deployed:${name}:${r.gen}`, body: { app: name, gen: r.gen, image, sha: commit } });
    await advise(ctx, name, r.gen);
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
    if (!current) return { ok: false, app: name, detail: (await neverDeployed(ctx, name)) ? `app ${name} ${await pendingFirstDeploy(ctx, name)}` : `app ${name} has no healthy generation to restart: deploy it` };
    const r = await run(ctx, name, { image: current.image, sha: current.sha, kind: "restart", shorter, endsAt, run: current.run });
    if (!r.healthy) {
      await failedIncident(ctx, name, r, "deploy_failed", !!ctx.call.ref);
      return failedAnswer(name, r);
    }
    await close(ctx, name);
    await ctx.events.append({ kind: "app.deployed", sourceId: `deployed:${name}:${r.gen}`, body: { app: name, gen: r.gen, image: current.image, sha: current.sha } });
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
    const r = await run(ctx, name, { image: before.image, sha: before.sha, kind: "rollback", shorter, endsAt, run: before.run });
    // A rollback that replaced nothing (refused before it started) or whose failure brought the judged generation back: that one
    // serves again, recorded as it was.
    if (watch && !r.healthy && (!r.started || (r.restored && !r.forward))) await ctx.db.query("update deploys set state = 'healthy', detail = null where app = $1 and image = $2 and run is not distinct from $3::jsonb and state = 'rolled_back' and detail like 'rolled back by the post-deploy watch%'", [name, current.image, runJson(current.run)]);
    if (!r.healthy) {
      await failedIncident(ctx, name, r, "rollback_failed", !!ctx.call.ref && !byWatch);
      return failedAnswer(name, r);
    }
    await close(ctx, name);
    await ctx.events.append({ kind: "app.deployed", sourceId: `deployed:${name}:${r.gen}`, body: { app: name, gen: r.gen, image: before.image, sha: before.sha } });
    if (watch) {
      const what = `${at(current.sha)}: ${String(watch.why)} on ${String(watch.count)} looks over ${Math.max(1, Math.round(Number(watch.span) / 60))} min after its auto-deploy`;
      await incident(ctx, name, r.gen, "rolled_back", `${what}; rolled back to ${at(before.sha)} (app_deploy redeploys it)`);
    }
    return { ok: true, app: name, gen: r.gen, image: before.image };
  });
}
