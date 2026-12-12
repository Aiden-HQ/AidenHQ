import { z } from "zod";
import { reserveBytes, CLOSED_TASK, log } from "../kinds/index.ts";
import { lockVolume, tryLockVolume, type Store, type Tx } from "../store/index.ts";
import { RECORD_DAYS } from "../kinds/index.ts";
import type { LauncherClient } from "./client.ts";
import type { GitCache } from "./git.ts";

// What the sandbox reconciler clears out of the disk and its own rows: finished sessions, checks and builds, agent volumes,
// the shared package cache and staged branches. Each runs from the reconciler's pass.
const RUN_DAYS = 14;
const DAY = 86_400_000;

// Retention (E7): a terminal work item's session rows go with its metadata (62 days), check rows after 14 days
// (their folders went when they finished), and the launcher purges any run folder left first.
export async function sandboxRetention(store: Store, launcher: LauncherClient, now: Date, batch = 500): Promise<boolean> {
  await retireRepoImages(store, launcher, batch);
  const { rows } = await store.pool.query(
    `select s.workspace_id, s.id, s.gen from core.sandboxes s left join core.work_items wi on wi.workspace_id = s.workspace_id and wi.id = s.work_item
     where s.state in ('exited', 'collected') and s.volume is null and (
       (s.kind = 'session' and wi.state in ('done', 'abandoned') and wi.ended_at < $1 and s.ended_at < $1)
       or (s.kind = 'check' and s.ended_at < $2))
     limit $3`,
    [new Date(now.getTime() - RECORD_DAYS * DAY), new Date(now.getTime() - RUN_DAYS * DAY), batch],
  );
  for (const r of rows) {
    await launcher.stop(z.string().parse(r.id), z.number().parse(r.gen), "purge");
    await store.pool.query("delete from core.sandboxes where workspace_id = $1 and id = $2", [r.workspace_id, r.id]);
  }
  return rows.length >= batch;
}

// Repo images went with coding sessions: each one recorded is removed from Docker (they carry the base image's keep label, so no
// prune takes them) and its record goes. One a container still uses stays for the next pass. The table is dropped by a later release.
async function retireRepoImages(store: Store, launcher: LauncherClient, batch: number): Promise<void> {
  const { rows } = await store.pool.query("select workspace_id, repo, cache_key, image from core.repo_images limit $1", [batch]);
  for (const r of rows) {
    try {
      if (typeof r.image === "string" && !(await launcher.removeImage(r.image))) continue;
      await store.pool.query("delete from core.repo_images where workspace_id = $1 and repo = $2 and cache_key = $3", [r.workspace_id, r.repo, r.cache_key]);
    } catch (e) {
      log("error", "sandbox", `repo image ${String(r.image)} could not be removed`, e);
    }
  }
}

// Agent volumes (legacy's engine homes, workspaces.ts): a task's volume goes 1 hour after its task closed with no run started
// since (a reopen usually comes within minutes), or after 3 idle days (its last box's end) whatever the task's state. Never while any of its boxes is launching,
// running or stopping: each is checked again under the volume's lock, which a launch on the volume takes too. The rows
// then lose their `volume`, so the task's next run starts a fresh thread (agent-run.ts threadOf).
// Under disk pressure those times no longer wait: with less than the updater's reserve free (kinds reserveBytes), volumes go
// at once, closed tasks first then the longest idle, until half the reserve more is free (so the pass does not run again
// for the next few volumes), without the batch limit. Where there is room they stand. The disk is the launcher's state
// folder's, the one the updater measures.
const VOLUME_IDLE_DAYS = 3;
const VOLUME_CLOSED_MS = 3_600_000;
const LIVE = "('launching', 'running', 'stopping')";
// `stop` ends a long pass between volumes (the kernel is shutting down). True when a full batch made progress (more may be due).
export async function reclaimVolumes(store: Store, launcher: LauncherClient, now: Date, batch: number | null = 500, stop: () => boolean = () => false): Promise<boolean> {
  type Ages = { idleMs: number; closedMs: number };
  const cutoff = (ms: number) => new Date(now.getTime() - ms);
  // The volumes no box uses whose idle or closed time has passed, closed tasks first and then the longest idle: asked for the
  // batch, and again for one volume under its lock.
  const due = (db: Pick<Tx, "query">, ages: Ages, volume?: string, limit: number | null = batch) =>
    db.query(
      `select v.workspace_id, v.volume, v.task_id from (
         select workspace_id, volume, task_id, bool_or(state in ${LIVE}) as live, max(created_at) as started, max(coalesce(ended_at, updated_at)) as ended
         from core.sandboxes where volume is not null and volume = coalesce($4, volume) group by workspace_id, volume, task_id) v
       left join core.tasks t on t.workspace_id = v.workspace_id and t.id = v.task_id
       where not v.live and (
         v.ended < $1
         or (${CLOSED_TASK("t")} and t.updated_at < $2 and v.started <= t.updated_at))
       order by (${CLOSED_TASK("t")} and v.started <= t.updated_at) desc, v.ended
       limit $3`,
      [cutoff(ages.idleMs), cutoff(ages.closedMs), limit, volume ?? null],
    );
  // One volume, if it is still due: a task reopened or a box queued since the batch was read keeps it. True when it went.
  const reclaim = async (r: Record<string, unknown>, ages: Ages): Promise<boolean> => {
    const volume = z.string().parse(r.volume);
    try {
      return await store.tx(async (tx) => {
        // A volume a trim or a launch holds is left for the next pass: waiting here would hold the reconciler's lock.
        if (!(await tryLockVolume(tx, volume))) return false;
        // The task row stays as read until the removal commits: a reopen waits for it, then finds the volume gone and starts afresh.
        if (r.task_id) await tx.query("select 1 from core.tasks where workspace_id = $1 and id = $2 for share", [r.workspace_id, r.task_id]);
        if (!(await due(tx, ages, volume, 1)).rowCount) return false;
        // Docker keeps a volume a container still mounts: left for the next pass.
        if (!(await launcher.removeVolume(volume))) return false;
        await tx.query("update core.sandboxes set volume = null where volume = $1", [volume]);
        return true;
      });
    } catch (e) {
      log("error", "sandbox", `volume ${volume} could not be reclaimed`, e);
      return false;
    }
  };
  const days = { idleMs: VOLUME_IDLE_DAYS * DAY, closedMs: VOLUME_CLOSED_MS };
  const batched = (await due(store.pool, days)).rows;
  let reclaimed = 0;
  for (const r of batched) {
    if (stop()) return false;
    if (await reclaim(r, days)) reclaimed++;
  }
  // Only a batch that made progress asks for another: one Docker keeps whole would be chosen again at once.
  const more = batch !== null && batched.length >= batch && reclaimed > 0;

  try {
    const left = async () => {
      const d = await launcher.disk();
      return { free: d.free, reserve: reserveBytes(d.total) };
    };
    const first = await left();
    if (first.free >= first.reserve) return more;
    const pressed = { idleMs: 0, closedMs: 0 };
    // Not in batches: this runs hourly, and a disk running out cannot wait 25 volumes an hour. A volume Docker keeps is passed over.
    for (const r of (await due(store.pool, pressed, undefined, null)).rows) {
      if (stop()) return more;
      if (!(await reclaim(r, pressed))) continue;
      const d = await left();
      if (d.free >= d.reserve * 1.5) return more;
    }
  } catch (e) {
    // The days above ran; a launcher that cannot say how much room is left is the next pass's to ask again.
    log("error", "sandbox", "the launcher's disk could not be read", e);
  }
  return more;
}

// A closed task's volume is trimmed once its boxes are done (reclaimVolumes removes it an hour after it closed): dependencies, package caches
// and build output go, the checkouts and their changes stay. Each volume once per closing: a run started later (the task reopened)
// leaves rows not yet trimmed, so the next closing trims again. Under the volume's lock, like a launch and a removal.
export async function trimClosedVolumes(store: Store, launcher: LauncherClient, image: string, now: Date, batch = 5): Promise<void> {
  // The closed volumes whose boxes are done and that no trim has covered since: asked for the batch, and again for one volume under its lock.
  const due = (db: Pick<Tx, "query">, volume: string | null, limit: number) =>
    db.query(
      `select v.volume from (
         select task_id, volume, workspace_id, bool_or(state in ${LIVE}) as live, max(created_at) as started, bool_or(volume_trimmed_at is null) as untrimmed
         from core.sandboxes where volume is not null and volume = coalesce($2, volume) group by workspace_id, volume, task_id) v
       join core.tasks t on t.workspace_id = v.workspace_id and t.id = v.task_id
       where not v.live and v.untrimmed and ${CLOSED_TASK("t")} and v.started <= t.updated_at
       order by v.started, v.volume
       limit $1`,
      [limit, volume],
    );
  for (const r of (await due(store.pool, null, batch)).rows) {
    try {
      const volume = z.string().parse(r.volume);
      await store.tx(async (tx) => {
        await lockVolume(tx, volume);
        // A task reopened or a box queued since the read keeps its dependencies. A run admitted after this check waits on the lock
        // above and finds the volume trimmed, with the note to install again.
        if (!(await due(tx, volume, 1)).rowCount) return;
        await launcher.trimVolume(volume, image);
        await tx.query("update core.sandboxes set volume_trimmed_at = $2 where volume = $1 and volume_trimmed_at is null", [volume, now]);
      });
    } catch (e) {
      log("error", "sandbox", `volume ${String(r.volume)} could not be trimmed`, e);
    }
  }
}

// The shared package cache is wiped once it passes this size: it only saves downloads, and holds every version any task installed.
const PKG_CACHE_MAX_BYTES = 20e9;
// The cap costs a container run, and the cache fills over hours: once an hour is enough, not every pass.
export const CAP_EVERY_MS = 60 * 60_000;
// Only while no session runs on it: one installing from it would lose files mid-run. A session with its own cache (the plan
// login, or untrusted code) does not hold the shared one back. True when the launcher was asked.
export async function capPackageCache(store: Store, launcher: LauncherClient, image: string): Promise<boolean> {
  const shared = `select 1 from core.sandboxes s where s.kind = 'session' and s.state in ${LIVE}
    and not (s.spec ? 'plan' or exists (select 1 from core.code_untrusted u where u.workspace_id = s.workspace_id and u.task_id = s.task_id)) limit 1`;
  if ((await store.pool.query(shared)).rowCount) return false;
  await launcher.capPackageCache(image, PKG_CACHE_MAX_BYTES);
  return true;
}

// The branches agent boxes uploaded for `code.publish` and left staged in the kernel's cache go with the box's volume (legacy's bundles lived
// in the workspace): those of a box whose volume is gone, or that has no row. Read from the rows each pass, so a pass lost to a restart is made up.
export async function sweepStaged(store: Store, git: Pick<GitCache, "sweepStaged">): Promise<void> {
  // Asked per ref after it was found, so a box that started and uploaded during the walk is never taken for gone.
  await git.sweepStaged(async (id) => (await store.pool.query("select 1 from core.sandboxes where id = $1 and volume is not null and spec->>'mode' = 'agent'", [id])).rowCount !== 0);
}
