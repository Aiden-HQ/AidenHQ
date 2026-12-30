// The host health jobs (plan p7 Task 5), each run on its own interval by `serve`'s job list: disk every 15 minutes (the reserve
// prune, then the disk condition below runs the ladder's tight rung, then the reserve alert if still low),
// `/live` and the services watched every minute (an alert after 5 minutes down; Docker's restart policy does the restarting, and a
// stopped Caddy is also started here) and,
// when the owner gave a dead-man URL, a GET every 5 minutes while `/ready` is ok. They work while the kernel is down.
import { z } from "zod";
import { RESERVED } from "./compose.ts";
import { publicIPv4Problem } from "./caddy.ts";
import { openEpisodes, type StateStore } from "./state.ts";
import { inDarkPhase } from "./overdue.ts";

/** The share of the disk used from which the breakdown is measured: where a disk that is filling fast is also measured. */
const CROWDED = 0.5;
/** The disk condition's clauses: over this share used, or a 6 h fit predicting no free space in 24 h while free is under half. */
const DISK_USED_ALERT = 0.8;
const FORECAST_FREE_LIMIT = 0.5;
const FORECAST_MS = 24 * 60 * 60_000;
/** The condition's 15 minutes: the condition held that long (two disk runs in a row) before the tight sweep acts on it. */
const DISK_ALERT_FOR_MS = 15 * 60_000;
/** One sample per disk run (every 15 minutes); 24 cover the 6 h the alert's forecast reads. */
const DISK_SAMPLES = 24;
const DISK_MS = 15 * 60_000;
const USAGE_MS = 2 * 60_000;
const LIVE_DOWN_MS = 5 * 60_000;
const SERVICE_DOWN_MS = 5 * 60_000;
/** The dead-man's 5 minutes, less half the minute it is asked on: a tick that comes a little early still pings. */
const DEADMAN_MS = 4.5 * 60_000;

type HealthDeps = {
  store: StateStore;
  now(): number;
  /** The data folder's filesystem: `fs` names it (its mount), so each filesystem's low-disk episode is its own alert. */
  disk(): Promise<{ free: number; reserve: number; total?: number; fs?: string }>;
  /** Where the used disk goes, by product area (`diskUsage`), so a disk alert names the area that grew. */
  usage?(): Promise<string>;
  /** The ladder's reserve rung: unused images and build cache outside the running and previous releases. */
  prune(): Promise<void>;
  /** The ladder's tight rung, while the disk alert's condition holds: never throws, its failure is logged and the disk still read. */
  tight?(): Promise<void>;
  live(): Promise<boolean>;
  ready(): Promise<boolean>;
  deadman(): Promise<string | null>;
  ping(url: string): Promise<void>;
  /** The release's containers (the kernel's own is `live`'s): `core` marks the core's, as the module services are not. */
  services?(): Promise<{ name: string; running: boolean; core: boolean }[]>;
  /** Starts Caddy's stopped container where that is safe; never throws. */
  startCaddy?(): Promise<void>;
};

/**
 * Free bytes 24 h from now on a least-squares fit over the last 6 h of samples; null with fewer than 24 samples (after a restart)
 * or no spread in time.
 */
function forecastFree(samples: { at: number; free: number }[], now: number): number | null {
  const first = samples[0];
  if (samples.length < DISK_SAMPLES || !first) return null;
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
  if (varX === 0) return null;
  return meanY + (cov / varX) * ((now - first.at) / 3_600_000 + FORECAST_MS / 3_600_000 - meanX);
}

/**
 * The disk condition for the filesystem `disk()` reports: over 80% used, or the 6 h fit (`forecastFree`) predicting no free space in
 * 24 h while free is under half. Fewer than 24 samples leave the forecast inert after a restart; the 80% clause needs no history.
 */
function diskAlerting(samples: { at: number; free: number; total: number }[], now: number): boolean {
  const last = samples[samples.length - 1];
  if (!last || last.total <= 0) return false;
  if (1 - last.free / last.total > DISK_USED_ALERT) return true;
  if (last.free / last.total >= FORECAST_FREE_LIMIT) return false;
  const predicted = forecastFree(samples, now);
  return predicted !== null && predicted <= 0;
}

export function createHealth(d: HealthDeps) {
  let downSince: number | null = null;
  let diskAlertSince: number | null = null;
  const diskSamples: { at: number; free: number; total: number }[] = [];
  const stopped = new Map<string, number>();
  const told = new Set<string>();
  // The last breakdown of a crowded disk (null while the disk is not crowded or it could not be read).
  let usedBy: string | null = null;
  let pingedAt = Number.NEGATIVE_INFINITY;
  // One alert per episode: the id carries the episode's start, so a long outage tells once and a later one tells again.
  const once = async (id: string, text: string) => {
    if (told.has(id)) return;
    told.add(id);
    // One that could not be recorded is tried again on the next run (an episode keeps its id while it lasts).
    await d.store.alert(id, text).catch((e: unknown) => {
      told.delete(id);
      throw e;
    });
  };
  // The incidents these jobs raised and have not seen recover, by cause, rebuilt from the spool after a restart, so a recovery seen
  // by a new updater still resolves the episode the old one raised. One read shared by the jobs that start together.
  // Outages read from entries spooled before causes existed: only a running service ends one; one still stopped is raised afresh.
  let open: Promise<{ episodes: Map<string, string>; spooledBefore: Set<string> }> | undefined;
  const opened = () =>
    (open ??= d.store.alerts().then((list) => {
      const episodes = openEpisodes(list);
      return { episodes, spooledBefore: new Set([...episodes.keys()].filter((c) => !list.some((a) => a.cause === c))) };
    }).catch((e: unknown) => {
      open = undefined;
      throw e;
    }));
  // An open cause is raised once: its episode is when it was first seen, kept until a recovery ends it.
  const raise = async (cause: string, episode: string, text: string, severity?: "critical") => {
    const o = (await opened()).episodes;
    if (o.has(cause)) return;
    await d.store.alert(`${cause}:${episode}`, text, "alert", { cause, episode, ...(severity ? { severity } : {}) });
    o.set(cause, episode);
  };
  /** Positive evidence the cause recovered (`text` says what was seen): the open episode resolves. */
  const recovered = async (cause: string, text: string) => {
    const o = (await opened()).episodes;
    const episode = o.get(cause);
    if (episode === undefined) return;
    await d.store.alert(`${cause}:${episode}:resolved`, text, "resolved", { cause, episode });
    o.delete(cause);
  };
  const updating = async () => inDarkPhase(await d.store.read().catch(() => null));
  const mb = (n: number) => `${Math.round(n / 1e6)} MB`;
  return {
    usedBy: (): string | null => usedBy,
    /** The last disk reading and its 24 h forecast, for product telemetry (null before the first disk run). */
    diskNow(): { free: number; total: number; forecast: number | null } | null {
      const last = diskSamples[diskSamples.length - 1];
      return last ? { free: last.free, total: last.total, forecast: forecastFree(diskSamples, last.at) } : null;
    },
    async disk(): Promise<void> {
      const t = d.now();
      let disk = await d.disk();
      const sample = { at: t, free: disk.free, total: disk.total ?? 0 };
      diskSamples.push(sample);
      // Only the last 6 h: missed runs or a suspended host must not fit a trend to old readings.
      while (diskSamples.length > DISK_SAMPLES || (diskSamples[0] && diskSamples[0].at < t - DISK_SAMPLES * DISK_MS)) diskSamples.shift();
      const reread = async () => {
        disk = await d.disk();
        sample.free = disk.free;
        sample.total = disk.total ?? 0;
      };
      if (disk.free < disk.reserve) {
        // A prune that partly failed (one image Docker would not remove, or its time ran out) still lets the disk be read and the
        // alert below be raised.
        await d.prune().catch((e: unknown) => console.error("updater: the reserve prune failed", e));
        await reread();
      }
      diskAlertSince = diskAlerting(diskSamples, t) ? (diskAlertSince ?? t) : null;
      if (d.tight && diskAlertSince !== null && t - diskAlertSince >= DISK_ALERT_FOR_MS) {
        await d.tight();
        await reread();
        if (!diskAlerting(diskSamples, t)) diskAlertSince = null;
      }
      const low = disk.free < disk.reserve;
      // Measured whenever the disk is crowded, so the fleet's operator reads where it goes (`usedBy`, the fleet read) whatever raised the alarm.
      const crowded = low || (disk.total !== undefined && 1 - disk.free / disk.total > CROWDED);
      if (crowded && d.usage) {
        // The measure never waits long: a slow disk goes without a breakdown, and an empty one is no breakdown.
        const measured = d.usage().then((s) => s.trim() || null).catch((e: unknown) => {
          console.error("updater: measuring disk usage failed", e);
          return null;
        });
        usedBy = await Promise.race([measured, Bun.sleep(USAGE_MS).then(() => null)]);
      } else usedBy = null;
      // One incident per filesystem while it stays low (its episode when first seen low), resolved when free space is back above the reserve.
      const fs = disk.fs ?? "data";
      if (low) await raise(`disk:${fs}`, String(t), `The disk is nearly full: ${mb(disk.free)} free, ${mb(disk.reserve)} needed for the next update.${usedBy ? ` Used by: ${usedBy}.` : ""} Free some space or grow the disk.`);
      else await recovered(`disk:${fs}`, `${mb(disk.free)} free, above the ${mb(disk.reserve)} the next update needs.`);
    },
    // While an update has the kernel stopped on purpose (overdue.ts `inDarkPhase`), no down alert fires.
    async live(): Promise<void> {
      const t = d.now();
      if ((await updating()) || (await d.live())) {
        downSince = null;
        return;
      }
      downSince ??= t;
      if (t - downSince >= LIVE_DOWN_MS) await once(`live:${downSince}`, "The kernel has not answered for 5 minutes. Docker is restarting it; if it stays down, check `docker compose logs kernel`.");
    },
    // A service stopped for 5 minutes is one incident per episode (cause `service:<name>`, episode its stop time; a core service is
    // critical), resolved only when the listing shows it running again. A listing that fails changes nothing: an unknown state is
    // neither a stopped one nor a recovery. A service gone from the listing (a module turned off) is not a recovery either.
    async services(): Promise<void> {
      const t = d.now();
      if (await updating()) {
        stopped.clear();
        return;
      }
      const list = await d.services?.().catch(() => undefined);
      if (!list) return;
      for (const name of [...stopped.keys()]) if (!list.some((x) => x.name === name && !x.running)) stopped.delete(name);
      const o = await opened();
      for (const x of list) {
        if (x.name === "kernel") continue;
        const cause = `service:${x.name}`;
        if (x.running) {
          await recovered(cause, `the ${x.name} service is running again.`);
          continue;
        }
        if (o.spooledBefore.delete(cause)) o.episodes.delete(cause);
        const since = stopped.get(x.name) ?? t;
        stopped.set(x.name, since);
        if (t - since >= SERVICE_DOWN_MS) {
          const next = x.name === "caddy"
            ? "The updater keeps trying to start it while the kernel runs; check `journalctl -u aidenhq-updater` and `docker compose logs caddy`."
            : `Docker restarts it unless it was stopped on purpose; check \`docker compose logs ${x.name}\`.`;
          await raise(cause, String(since), `The ${x.name} service has been stopped for over 5 minutes. ${next}`, x.core ? "critical" : undefined);
        }
        // Only Caddy: other stops can be on purpose (the launcher's firewall hold).
        if (x.name === "caddy") await d.startCaddy?.();
      }
    },
    // Every 5 minutes while the kernel is ready; asked each minute, so a kernel briefly not ready is pinged once it is again.
    async deadman(): Promise<void> {
      const t = d.now();
      const url = await d.deadman();
      if (!url || t - pingedAt < DEADMAN_MS || !(await d.ready())) return;
      pingedAt = t;
      // ignore: a dead-man ping that fails is itself the signal, noticed by the service that expects it
      await d.ping(url).catch(() => undefined);
    },
  };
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
