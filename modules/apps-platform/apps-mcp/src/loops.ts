import { failed, summary } from "./checks.js";
import { ANONYMOUS_PENDING, NOTE, SAME_COMMIT, type Result } from "./deploy.js";
import { remoteHead } from "./git.js";
import type { Platform } from "./platform.js";
import type { App } from "./registry.js";
import { exposes } from "./tailnet.js";
import type { Deploy } from "./store.js";

type Log = { warn: (o: object, m: string) => void };

/**
 * Probes every deployed app; opens (coalesced) or closes incidents; caches each app's status. Skips probing apps mid-deploy or
 * inside their grace period. `now` is the clock (tests).
 */
export async function healthTick(p: Platform, log: Log, now: () => number = Date.now): Promise<void> {
  for (const app of p.apps()) {
    const last = p.store.lastDeploy(app.name);
    try {
      // A deploy that got nothing running (a failed first deploy, or one whose build never ran and had nothing to fall back
      // on) was stopped, so there is nothing to probe; anything with a good deploy behind it is probed.
      // A gate fault that stopped the app (fail closed: nothing verified to restore) is not an outage to probe: its `unknown`
      // row has no running commit, so a probe would read the intentional stop as the app's own failure.
      if (last && !(last.status === "unknown" && !p.store.running(app.name)) && ((last.status !== "failed" && last.status !== "build_failed") || p.store.goodDeploys(app.name).length) && !p.engine.locked(app) && now() - last.at >= app.health.grace_sec * 1000) {
        const probed = await p.probe(app);
        if (probed.ok) {
          streaks.delete(app.name);
          p.store.closeIncident(app.name, ["unhealthy", "exited"]); // healthy again; a deploy_failed or rolled_back incident waits for a fixed deploy
        } else if (probed.fault) {
          // The probe couldn't run (the platform's Docker client is broken): a platform fault, not this app's. It opens no
          // incident, leaves an existing one as it is, and starts or extends no rollback streak (a fault is not app-side
          // evidence). The app reads unknown in status until a probe runs again.
          streaks.delete(app.name);
        } else {
          // The webhook and incident carry only short text generated here, never app output (logs stay behind app_logs).
          // App-side evidence: a container down (exited, restarting), or its health answering an HTTP error. A probe that failed
          // before the app answered (refused, no DNS, no status in time, a helper that never started) names its class in `why`
          // but is an outage, never a reason to roll back.
          const exited = await p.engine.exitedContainer(app);
          const evidence = exited ?? p.healthFailure(app);
          const why = evidence ?? "health check failing (the probe recorded no reason)";
          const s = streaks.get(app.name);
          const deploy = `${last.id}@${last.at}`;
          const streak = exited || p.appAnswered(app) ? (s?.deploy === deploy ? { ...s, count: s.count + 1, why } : { deploy, first: now(), count: 1, why }) : undefined;
          if (streak) streaks.set(app.name, streak);
          else streaks.delete(app.name);
          if (!(streak && (await watchRollback(p, app, last, streak, now, log)))) {
            p.store.closeIncident(app.name, ["rolled_back"]); // a new outage after a watch rollback is its own incident
            await p.raise(app.name, evidence?.startsWith("container") ? "exited" : "unhealthy", why);
          }
        }
      }
      await p.refresh(app);
    } catch (err) {
      log.warn({ app: app.name, err: String(err) }, "health tick failed");
    }
  }
}

/** The post-deploy watch (watchRollback): its window after a healthy auto-deploy, and how much failing it takes. */
export const WATCH_MS = 30 * 60_000;
const WATCH_FAILS = 3;
const WATCH_SPAN_MS = 5 * 60_000;
type Streak = { deploy: string; first: number; count: number; why: string };
const streaks = new Map<string, Streak>(); // each app's consecutive failed probes with app-side evidence, at one deploy

/**
 * The post-deploy watch: a healthy auto-deploy that starts failing within WATCH_MS, with app-side evidence on WATCH_FAILS
 * consecutive probes over at least WATCH_SPAN_MS, is rolled back to the previous good deploy, marked rolled_back (so no later
 * rollback picks it) and raised as a `rolled_back` incident, which stays open until a healthy deploy (the fix) closes it. Once
 * per deploy: the rollback's own record is then the last deploy. A rollback target that is unhealthy too is raised as the
 * outage, never retried. Stateful apps keep the owner's approval, and a commit whose message carries a `No-Auto-Rollback:`
 * trailer (a security fix) is only raised. The rolled-back commit stays deployable: the next commit on the branch deploys
 * as usual, and app_deploy redeploys this one. Returns whether it handled the failure.
 */
async function watchRollback(p: Platform, app: App, last: Deploy, s: Streak, now: () => number, log: Log): Promise<boolean> {
  if (app.stateful || last.by !== "auto-deploy" || last.status !== "healthy" || s.first - last.at > WATCH_MS) return false;
  if (s.count < WATCH_FAILS || now() - s.first < WATCH_SPAN_MS) return false;
  if (await p.noAutoRollback(app, last.sha)) return false;
  // A deploy landed during the awaits above: these failures are the superseded one's, so nothing is raised for them (they are not
  // this new deploy's outage) and the streak starts over on what is current now.
  if (p.store.lastDeploy(app.name)?.id !== last.id) {
    streaks.delete(app.name);
    return true;
  }
  let r: Result;
  try {
    r = await p.engine.rollback(app, { by: "watch-rollback" });
  } catch (err) {
    log.warn({ app: app.name, err: String(err) }, "watch rollback refused"); // e.g. no earlier good deploy: the plain incident
    return false;
  }
  streaks.delete(app.name);
  const mins = (ms: number) => Math.max(1, Math.round(ms / 60_000));
  const what = `${last.sha.slice(0, 8)}: ${s.why} on ${s.count} probes over ${mins(now() - s.first)} min, from ${mins(s.first - last.at)} min after its auto-deploy`;
  // A rollback whose rebuild failed before anything started (a local module's app in the build box) left the failing revision
  // running: nothing was rolled back, so the deploy stays as it is and the outage is raised as such.
  if (r.status === "build_failed" && !r.stopped) {
    // It stays the running deploy, but never a fallback again (none of its healthy records): a later failed deploy must not
    // roll back to it.
    for (const g of p.store.goodDeploys(app.name)) if (g.sha === last.sha) p.store.disqualify(g.id, `${s.why} on ${s.count} probes; its rollback to ${r.sha.slice(0, 8)} could not be built`);
    p.store.closeIncident(app.name, ["unhealthy", "exited"]); // the outage incident its first failures opened: this one says more
    await p.raise(app.name, "unhealthy", `${what}; rollback to ${r.sha.slice(0, 8)} could not be built, so ${last.sha.slice(0, 8)} still runs`);
    return true;
  }
  // The platform couldn't verify the rollback target: the engine stopped it (fail closed), so nothing verified is running
  // and this was no rollback. The history and the incident say that, rather than naming a target it restored.
  if (r.status === "unknown") {
    p.store.markRolledBack(last.id, `${s.why} on ${s.count} probes; its rollback to ${r.sha.slice(0, 8)} could not be verified (the platform's probe couldn't run)${r.stopped ? `; ${r.stopped}` : " and was stopped"}`);
    p.store.closeIncident(app.name, ["unhealthy", "exited"]); // the outage incident its first failures opened: this one says more
    await p.raise(app.name, "unhealthy", `${what}; no rollback was verified: the platform's probe couldn't run for ${r.sha.slice(0, 8)}${r.stopped ? `, and ${r.stopped}` : ", so it was stopped"}; nothing verified is running`);
    return true;
  }
  p.store.markRolledBack(last.id, `${s.why} on ${s.count} probes; rolled back by the post-deploy watch to ${r.sha.slice(0, 8)}`);
  p.store.closeIncident(app.name, ["unhealthy", "exited"]); // the outage incident its first failures opened: this one says more
  if (r.status === "build_failed") await p.raise(app.name, "unhealthy", `${what}; rollback to ${r.sha.slice(0, 8)} could not start (${r.stopped})`);
  else if (r.stopped) await p.raise(app.name, "unhealthy", `${what}; rollback target ${r.sha.slice(0, 8)} ${r.stopped}`);
  else if (r.status !== "healthy") await p.raise(app.name, "unhealthy", `${what}; rollback to ${r.sha.slice(0, 8)} also unhealthy`);
  else await p.raise(app.name, "rolled_back", `${what}; rolled back to ${r.sha.slice(0, 8)} (app_deploy redeploys it); ${NOTE}`);
  return true;
}

const paged = new Set<string>(); // app@sha already paged for a failure before anything started

/** The most attempts at one commit while every one of them fails to build (one per poll, then it counts as deployed). */
export const BUILD_ATTEMPTS = 3;

/**
 * Whether these (all of one app's attempts at one commit, newest first) settle it. A deploy that never got running (its `up`
 * failed: a build error, a missing docker plugin) says nothing about the commit, so it is tried again; a deploy that ran,
 * healthy or not, settles it at once.
 */
const settled = (tries: Deploy[]): boolean => tries.some((d) => d.status !== "build_failed") || tries.length >= BUILD_ATTEMPTS;

/**
 * Makes the registry true. Declared apps never deployed get deployed (stateful ones wait for the owner's approval); apps whose
 * origin/<branch> moved auto-deploy (polled; no inbound webhook), a bad commit is rolled back and raised once; a commit whose
 * deploy never built is retried a bounded number of times; apps running but no longer declared are stopped (volumes kept);
 * the apps' tailnet node serves exactly the exposed apps.
 */
export async function reconcileTick(p: Platform, log: Log): Promise<void> {
  if (p.engine.draining()) return; // shutting down: no new deploys
  const all = p.apps();
  for (const app of all) {
    const last = p.store.lastDeploy(app.name);
    if (p.engine.locked(app) || (!last && app.stateful) || (last && !app.auto_deploy)) continue;
    let head = "";
    try {
      head = await remoteHead(p.cfg.git, app);
      if (p.engine.locked(app)) continue; // a manual deploy started during the read: not ours to race or page
      if (settled(p.store.deploysOf(app.name, head))) continue;
      const r = await p.engine.deploy(app, { sha: head, by: last ? "auto-deploy" : "reconcile" });
      p.errors.delete(app.name);
      // The failed checks' generated reasons (never page text): the maintainer sees why it rolled back.
      const why = r.checks && failed(r.checks).length ? `: ${summary(r.checks)}` : "";
      // A stopped app says so first (the incident keeps 200 characters), and replaces an incident an earlier refused commit
      // opened ("rolled back"): the app is down now. A build_failed commit is retried, so do not close and re-raise the
      // same teardown failure on every attempt: it stands while that incident is open. Once it closes (the app recovered)
      // a teardown failure raises a new one, even for the same commit. A retry whose outcome is no longer that teardown
      // replaces the incident too: the teardown warning must not outlive the teardown it named.
      const detail = r.stopped ? `deploy of ${head.slice(0, 8)} refused; ${r.stopped}${r.previous ? ` (as does the rollback target ${r.previous.slice(0, 8)})` : ""}${why}` : undefined;
      const open = p.store.openIncident(app.name);
      if (open?.detail.includes("teardown failed") && open.detail !== detail?.slice(0, 200)) p.store.closeIncident(app.name);
      if (detail) {
        const cur = p.store.openIncident(app.name);
        if (!(cur?.kind === "deploy_failed" && cur.detail === detail.slice(0, 200))) {
          p.store.closeIncident(app.name);
          await p.raise(app.name, "deploy_failed", detail);
        }
      } else if (r.status !== "healthy" && r.status !== "unknown") await p.raise(app.name, "deploy_failed", `deploy of ${head.slice(0, 8)} ${r.status}${r.previous ? `, rolled back to ${r.previous.slice(0, 8)}` : ""}${why}; ${NOTE}`);
    } catch (err) {
      // Nothing started (fetch, checkout, policy, secrets): retried next tick, not recorded as a deploy, paged once per commit.
      p.errors.set(app.name, String((err as Error).message ?? err).slice(0, 300));
      log.warn({ app: app.name, err: String(err) }, "reconcile failed");
      if (head && !paged.has(`${app.name}@${head}`)) {
        paged.add(`${app.name}@${head}`);
        await p.raise(app.name, "deploy_failed", `deploy of ${head.slice(0, 8)} refused or failed before starting (run app_deploy to see why)`);
      }
    }
  }
  // First: the apps node leaves removed apps' networks, which reap's `compose down` removes.
  await p.syncEdge().catch((err) => log.warn({ err: String(err) }, "apps node sync failed"));
  // Whether an app takes anonymous callers (AIDENHQ_ANONYMOUS) is baked in at deploy and follows the apps node's login: an
  // exposed app running from the other state is deployed again at the commit it runs (stateful ones too: same commit, same
  // data), so a node that just signed in opens its apps and one that signed out stops taking anonymous callers, with no hand
  // step. A failure keeps the app's routes withheld and raises one incident.
  for (const app of all) {
    const last = p.store.lastDeploy(app.name);
    const sha = p.store.running(app.name);
    // A same-commit redeploy that never got running (a build or host error) is tried again, BUILD_ATTEMPTS in all; its prepare
    // already rewrote the Compose file, so the anonymous comparison below can't tell it apart. A host that restarted between
    // that prepare and the healthy record left the route hold (withheld, ANONYMOUS_PENDING) behind: the hold is what resumes
    // the attempt, since the Compose file already carries the new setting and the comparison would skip it.
    const recent = p.store.recentDeploys(app.name, BUILD_ATTEMPTS);
    let built = 0;
    for (const d of recent) if (d.status === "build_failed" && d.sha === sha && d.detail.startsWith(SAME_COMMIT)) built++; else break;
    const retry = built > 0 && built < BUILD_ATTEMPTS;
    // A host restart after prepare() wrote the new Compose file but before redeploy() recorded a healthy row leaves that hold
    // behind with nothing recorded: the Compose file already carries the new setting, so only the hold says an attempt is
    // unfinished. Resume it (below), the same BUILD_ATTEMPTS in all (its own records count too).
    const tried = recent.filter((d) => d.sha === sha && d.detail.startsWith(SAME_COMMIT)).length;
    const interrupted = last?.status === "healthy" && p.store.withheld(app.name) === ANONYMOUS_PENDING && tried < BUILD_ATTEMPTS;
    if (!exposes(app) || app.host !== "local" || !(last?.status === "healthy" || retry) || !sha || p.engine.locked(app) || !p.engine.deployed(app)) continue;
    const anonymous = Object.values<any>(p.engine.compose(app).services ?? {}).some((svc) => svc.environment?.AIDENHQ_ANONYMOUS);
    if (!retry && !interrupted && anonymous === p.node()) continue;
    const what = `${SAME_COMMIT} of ${sha.slice(0, 8)} for the apps node's sign-in`;
    let detail: string;
    try {
      const r = await p.engine.redeploy(app, { sha, by: "reconcile" });
      if (r.status === "healthy") {
        if (p.store.openIncident(app.name)?.detail.startsWith(SAME_COMMIT)) p.store.closeIncident(app.name);
        continue;
      }
      // The platform couldn't run the gate: not the app's failure, so no incident for the fault itself. A teardown that failed
      // still pages, since the unverified container may remain reachable on the shared network behind the withheld edge.
      if (r.status === "unknown") {
        if (r.stopped) await p.raise(app.name, "deploy_failed", `${what}: the platform fault stopped it, but ${r.stopped}; routes stay withheld`);
        continue;
      }
      detail = `${what} ${r.status}${r.checks && failed(r.checks).length ? `: ${summary(r.checks)}` : ""}; its routes stay withheld until a deploy is healthy`;
    } catch (err) {
      log.warn({ app: app.name, err: String(err) }, "same-commit redeploy failed");
      detail = `${what} could not start (app_deploy shows why); its routes stay withheld until a deploy is healthy`;
    }
    await p.raise(app.name, "deploy_failed", detail);
  }
  try {
    await p.engine.reap(new Set(all.map((a) => a.name)));
  } catch (err) {
    log.warn({ err: String(err) }, "reap failed");
  }
}

/** The reconcile and health loops, every `everyMs`. */
export function startLoops(p: Platform, log: Log, everyMs = 120_000): void {
  const tick = async () => {
    await reconcileTick(p, log).catch((err) => log.warn({ err: String(err) }, "reconcile loop failed"));
    // After reconcile: a warehouse it just deployed (a first start) gets its sources in the same tick.
    await p.provisionSources().catch((err) => log.warn({ err: String(err) }, "warehouse sources setup failed"));
    // Every tick: the grants follow the registry's declarations, new views and removed apps included (app-sources.ts).
    await p.provisionAppSources().catch((err) => log.warn({ err: String(err) }, "app source grants failed"));
  };
  // Health runs on its own: a deploy waiting on a build box (a local module's app) never holds up another app's health check
  // and its rollback.
  let inflight: Promise<void> | undefined, checking: Promise<void> | undefined;
  const run = () => (inflight ??= tick().finally(() => (inflight = undefined)));
  const health = () => (checking ??= healthTick(p, log).catch((err) => log.warn({ err: String(err) }, "health loop failed")).finally(() => (checking = undefined)));
  void run().then(health);
  setInterval(() => { void run(); void health(); }, everyMs).unref();
}
