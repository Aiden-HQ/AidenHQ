// The host health loop (plan p7 Task 5), one `tick` per minute with its own due times: disk every 15 minutes (the reserve prune,
// then the monitoring module's DiskSpaceLow condition runs the no-age reclaim, then the reserve alert if still low), the Docker
// reclaim and the build cache every 4 hours (legacy prune-docker.timer), `/live` watched continuously (an alert after 5 minutes
// down; Docker's restart policy does the restarting) and, when the owner gave a dead-man URL, a GET every 5 minutes while
// `/ready` is ok. It works while the kernel is down.
import { z } from "zod";
import { RESERVED } from "./compose.ts";
import { publicIPv4Problem } from "./caddy.ts";
import { openEpisodes, type StateStore } from "./state.ts";
import { checkPhases, inDarkPhase } from "./overdue.ts";

const DISK_MS = 15 * 60_000;
/** The share of the disk used from which the breakdown is measured: where the monitoring module's DiskSpaceLow also fires on a disk that is filling fast. */
const CROWDED = 0.5;
/** DiskSpaceLow's clauses: over this share used, or a 6 h fit predicting no free space in 24 h while free is under half. */
const DISK_USED_ALERT = 0.8;
const FORECAST_FREE_LIMIT = 0.5;
const FORECAST_MS = 24 * 60 * 60_000;
/** DiskSpaceLow's `for: 15m`: the condition held that long (two disk ticks in a row) before the no-age sweep acts on it. */
const DISK_ALERT_FOR_MS = 15 * 60_000;
/** One sample per disk tick; 24 ticks cover the 6 h the alert's forecast reads. */
const DISK_SAMPLES = 24;
const USAGE_MS = 2 * 60_000;
const CACHE_MS = 4 * 60 * 60_000;
const LIVE_DOWN_MS = 5 * 60_000;
const DEADMAN_MS = 5 * 60_000;
const SERVICE_DOWN_MS = 5 * 60_000;


export type HealthDeps = {
  store: StateStore;
  now(): number;
  /** The data folder's filesystem: `fs` names it (its mount), so each filesystem's low-disk episode is its own alert. */
  disk(): Promise<{ free: number; reserve: number; total?: number; fs?: string }>;
  /** Where the used disk goes, by product area (`diskUsage`), so a disk alert names the area that grew. */
  usage?(): Promise<string>;
  /** Frees unused images and build cache outside the running and previous releases. */
  prune(): Promise<void>;
  /** Caps the build cache (app images build on the host daemon); `tight` skips the age window and the ceiling. */
  cache?(tight?: boolean): Promise<void>;
  /** The periodic Docker reclaim (one-off containers, images unused for 48 h); `tight` removes stopped one-offs and unused images regardless of age. Never throws, its failure is logged and the other steps still run. */
  reclaim?(tight?: boolean): Promise<void>;
  live(): Promise<boolean>;
  ready(): Promise<boolean>;
  deadman(): Promise<string | null>;
  ping(url: string): Promise<void>;
  /** Joins the kernel to the networks of the modules' own services again (a recreated kernel starts without them); a failure is logged, never fatal. */
  networks?(): Promise<void>;
  /** The release's containers (the kernel's own is `live`'s): `core` marks the core's, as the module services are not. */
  services?(): Promise<{ name: string; running: boolean; core: boolean }[]>;
  /** The board route's 15-minute check (overdue.ts routeWatch). */
  route?(now: number): Promise<void>;
  /** The host's idle reboot (reboot.ts `createReboot().step`): a failure is logged, never fatal. */
  reboot?(): Promise<unknown>;
};

/**
 * The monitoring module's DiskSpaceLow condition for the filesystem `disk()` reports: over 80% used, or a least-squares fit
 * over the last 6 h predicting no free space in 24 h while free is under half. Fewer than 24 samples leave the forecast inert
 * after a restart; the 80% clause needs no history.
 */
function diskAlerting(samples: { at: number; free: number; total: number }[], now: number): boolean {
  const last = samples[samples.length - 1];
  if (!last || last.total <= 0) return false;
  if (1 - last.free / last.total > DISK_USED_ALERT) return true;
  if (samples.length < DISK_SAMPLES || last.free / last.total >= FORECAST_FREE_LIMIT) return false;
  const first = samples[0];
  if (!first) return false;
  const n = samples.length;
  let sumX = 0;
  let sumY = 0;
  for (const s of samples) {
    sumX += (s.at - first.at) / 3_600_000;
    sumY += s.free;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let cov = 0;
  let varX = 0;
  for (const s of samples) {
    const x = (s.at - first.at) / 3_600_000 - meanX;
    cov += x * (s.free - meanY);
    varX += x * x;
  }
  if (varX === 0) return false;
  const slope = cov / varX;
  const predicted = meanY + slope * ((now - first.at) / 3_600_000 + FORECAST_MS / 3_600_000 - meanX);
  return predicted <= 0;
}

export function createHealth(d: HealthDeps) {
  let diskAt = Number.NEGATIVE_INFINITY;
  let cacheAt = Number.NEGATIVE_INFINITY;
  let reclaimAt = Number.NEGATIVE_INFINITY;
  // One no-age sweep at a time: a disk tick that arrives while it runs starts no second one.
  let sweeping = false;
  let deadmanAt = Number.NEGATIVE_INFINITY;
  let downSince: number | null = null;
  let diskAlertSince: number | null = null;
  const diskSamples: { at: number; free: number; total: number }[] = [];
  const stopped = new Map<string, number>();
  const told = new Set<string>();
  // The last breakdown of a crowded disk (null while the disk is not crowded or it could not be read).
  let usedBy: string | null = null;
  // The breakdown in flight, so a slow measure is shared rather than started again by the next disk tick.
  let measuring: Promise<string | null> | undefined;
  // One alert per episode: the id carries the episode's start, so a long outage tells once and a later one tells again.
  const once = async (id: string, text: string) => {
    if (told.has(id)) return;
    told.add(id);
    // One that could not be recorded is tried again on the next tick (an episode keeps its id while it lasts).
    await d.store.alert(id, text).catch((e: unknown) => {
      told.delete(id);
      throw e;
    });
  };
  // The incidents this loop raised and has not seen recover, by cause, rebuilt from the spool after a restart, so a recovery seen
  // by a new updater still resolves the episode the old one raised.
  let open: Map<string, string> | undefined;
  // Outages read from entries spooled before causes existed: only a running service ends one; one still stopped is raised afresh.
  let spooledBefore: Set<string> | undefined;
  const opened = async () => {
    if (open) return open;
    const list = await d.store.alerts();
    open = openEpisodes(list);
    spooledBefore = new Set([...open.keys()].filter((c) => !list.some((a) => a.cause === c)));
    return open;
  };
  // An open cause is raised once: its episode is when it was first seen, kept until a recovery ends it.
  const raise = async (cause: string, episode: string, text: string, severity?: "critical") => {
    const o = await opened();
    if (o.has(cause)) return;
    await d.store.alert(`${cause}:${episode}`, text, "alert", { cause, episode, ...(severity ? { severity } : {}) });
    o.set(cause, episode);
  };
  /** Positive evidence the cause recovered (`text` says what was seen): the open episode resolves. */
  const recovered = async (cause: string, text: string) => {
    const o = await opened();
    const episode = o.get(cause);
    if (episode === undefined) return;
    await d.store.alert(`${cause}:${episode}:resolved`, text, "resolved", { cause, episode });
    o.delete(cause);
  };
  const mb = (n: number) => `${Math.round(n / 1e6)} MB`;
  return {
    usedBy: (): string | null => usedBy,
    async tick(): Promise<void> {
      const t = d.now();
      if (t - diskAt >= DISK_MS) {
        diskAt = t;
        let disk = await d.disk();
        // This tick's own sample: a sweep that outlasts the next tick updates its own reading rather than overwriting the
        // newer one that tick appended (the array's last element is no longer this tick's once another tick has run).
        const sample = { at: t, free: disk.free, total: disk.total ?? 0 };
        diskSamples.push(sample);
        // Only the last 6 h: missed ticks or a suspended host must not fit a trend to old readings.
        while (diskSamples.length > DISK_SAMPLES || (diskSamples[0] && diskSamples[0].at < t - DISK_SAMPLES * DISK_MS)) diskSamples.shift();
        // The reserve prune runs even while a sweep from an earlier tick is still going: the updater lock makes a busy
        // round skip rather than wait, and a long sweep must not postpone the prune a disk below the reserve needs.
        if (disk.free < disk.reserve) {
          // A prune that partly failed (one image Docker would not remove, or its time ran out) still lets the disk be read and the
          // alert below be raised.
          await d.prune().catch((e: unknown) => console.error("updater: the reserve prune failed", e));
          disk = await d.disk();
          sample.free = disk.free;
          sample.total = disk.total ?? 0;
        }
        diskAlertSince = diskAlerting(diskSamples, t) ? (diskAlertSince ?? t) : null;
        if (!sweeping && diskAlertSince !== null && t - diskAlertSince >= DISK_ALERT_FOR_MS) {
          // The same steps as the 4 h reclaim with no age window, plus the build cache, whether or not the reserve prune
          // above ran; they stand in for this slot's routine runs, so those do not repeat them.
          reclaimAt = t;
          cacheAt = t;
          sweeping = true;
          try {
            await d.reclaim?.(true).catch((e: unknown) => console.error("updater: reclaiming Docker failed", e));
            await d.cache?.(true).catch((e: unknown) => console.error("updater: capping the build cache failed", e));
          } finally {
            sweeping = false;
          }
          disk = await d.disk();
          sample.free = disk.free;
          sample.total = disk.total ?? 0;
          if (!diskAlerting(diskSamples, t)) diskAlertSince = null;
        }
        const low = disk.free < disk.reserve;
        // Measured whenever the disk is crowded, so the fleet's operator reads where it goes (`usedBy`, the fleet read) whatever raised the alarm.
        const crowded = low || (disk.total !== undefined && 1 - disk.free / disk.total > CROWDED);
        if (crowded) {
          // The measure never waits long: a slow disk goes without a breakdown, and an empty one is no breakdown.
          measuring ??= d.usage
            ? d.usage().then((s) => s.trim() || null).catch((e: unknown) => { console.error("updater: measuring disk usage failed", e); return null; }).finally(() => { measuring = undefined; })
            : Promise.resolve(null);
          usedBy = (await Promise.race([measuring, Bun.sleep(USAGE_MS).then(() => null)])) ?? null;
        } else usedBy = null;
        // One incident per filesystem while it stays low (its episode when first seen low), resolved when free space is back above the reserve.
        const fs = disk.fs ?? "data";
        if (low) await raise(`disk:${fs}`, String(t), `The disk is nearly full: ${mb(disk.free)} free, ${mb(disk.reserve)} needed for the next update.${usedBy ? ` Used by: ${usedBy}.` : ""} Free some space or grow the disk.`);
        else await recovered(`disk:${fs}`, `${mb(disk.free)} free, above the ${mb(disk.reserve)} the next update needs.`);
      }
      if (d.cache && !sweeping && t - cacheAt >= CACHE_MS) {
        cacheAt = t;
        await d.cache().catch((e: unknown) => console.error("updater: capping the build cache failed", e));
      }
      if (d.reclaim && !sweeping && t - reclaimAt >= CACHE_MS) {
        reclaimAt = t;
        await d.reclaim().catch((e: unknown) => console.error("updater: reclaiming Docker failed", e));
      }
      await d.networks?.().catch((e: unknown) => console.error("updater: joining the kernel to the module networks failed", e));
      // An update in progress: a phase stuck past its deadline is raised (overdue.ts), and the down alerts below wait while the
      // update has the kernel and services stopped on purpose.
      await checkPhases(d.store, t).catch((e: unknown) => console.error("updater: checking the update's phases failed", e));
      const updating = inDarkPhase(await d.store.read().catch(() => null));
      await d.route?.(t).catch((e: unknown) => console.error("updater: checking the route failed", e));
      if (updating) stopped.clear();
      if (updating || (await d.live())) downSince = null;
      else {
        downSince ??= t;
        if (t - downSince >= LIVE_DOWN_MS) await once(`live:${downSince}`, "The kernel has not answered for 5 minutes. Docker is restarting it; if it stays down, check `docker compose logs kernel`.");
      }
      // A service stopped for 5 minutes is one incident per episode (cause `service:<name>`, episode its stop time; a core service is
      // critical), resolved only when the listing shows it running again. A listing that fails changes nothing: an unknown state is
      // neither a stopped one nor a recovery. A service gone from the listing (a module turned off) is not a recovery either.
      const list = updating ? undefined : await d.services?.().catch(() => undefined);
      if (list) {
        for (const name of [...stopped.keys()]) if (!list.some((x) => x.name === name && !x.running)) stopped.delete(name);
        for (const x of list) {
          if (x.name === "kernel") continue;
          const cause = `service:${x.name}`;
          if (x.running) {
            await recovered(cause, `the ${x.name} service is running again.`);
            continue;
          }
          if (spooledBefore?.delete(cause)) (await opened()).delete(cause);
          const since = stopped.get(x.name) ?? t;
          stopped.set(x.name, since);
          if (t - since >= SERVICE_DOWN_MS) await raise(cause, String(since), `The ${x.name} service has been stopped for over 5 minutes. Docker restarts it unless it was stopped on purpose; check \`docker compose logs ${x.name}\`.`, x.core ? "critical" : undefined);
        }
      }
      const url = await d.deadman();
      if (url && t - deadmanAt >= DEADMAN_MS && (await d.ready())) {
        deadmanAt = t;
        // ignore: a dead-man ping that fails is itself the signal, noticed by the service that expects it
        await d.ping(url).catch(() => undefined);
      }
      // Last in the tick: a queued reboot holds the updater lock while the shutdown arrives, so it never delays the dead-man ping.
      await d.reboot?.().catch((e: unknown) => console.error("updater: the idle reboot check failed", e));
    },
  };
}

/** Runs `tick` every `ms`, one at a time (a recovery is never written beside the raise it ends); a tick that throws is logged and the loop goes on. */
export function startHealth(tick: () => Promise<void>, ms = 60_000): { stop(): void } {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void tick()
      .catch((e: unknown) => console.error("updater health tick failed", e))
      .finally(() => (busy = false));
  }, ms);
  return { stop: () => clearInterval(timer) };
}

/** The dead-man ping: the URL's name is resolved first and every address must be a public unicast IPv4, so a name pointed at an
 * internal service is refused; redirects are never followed. (A name that changes its answer between this lookup and the connect
 * is not caught: the URL is the owner's own setting, and only https reaches here.) */
export function publicPing(d: { lookup(host: string): Promise<string[]>; get(url: string, init: { redirect: "manual"; signal: AbortSignal }): Promise<unknown> }): (url: string) => Promise<void> {
  return async (url) => {
    const u = new URL(url);
    if (u.protocol !== "https:") throw new Error("the dead-man URL must be https");
    const addresses = await d.lookup(u.hostname);
    if (!addresses.length) throw new Error(`${u.hostname} does not resolve`);
    for (const a of addresses) {
      const problem = publicIPv4Problem(a);
      if (problem) throw new Error(`${u.hostname} resolves to ${problem}`);
    }
    await d.get(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  };
}

const PsRow = z.object({ Service: z.string(), State: z.string() });
/**
 * The services in `docker compose ps --all --format json` (one JSON array, or one object per line, as the Docker version writes
 * it), and each `configured` service (`docker compose config --services`) that has no container at all, which is a stopped one too.
 */
export function composeServices(out: string, configured: string[] = []): { name: string; running: boolean; core: boolean }[] {
  const text = out.trim();
  const rows = z.array(PsRow.loose()).parse(text.startsWith("[") ? JSON.parse(text) : text ? text.split("\n").map((l) => JSON.parse(l)) : []);
  const listed = rows.map((r) => ({ name: r.Service, running: r.State === "running", core: RESERVED.has(r.Service) }));
  return [...listed, ...configured.filter((n) => !rows.some((r) => r.Service === n)).map((name) => ({ name, running: false, core: RESERVED.has(name) }))];
}
