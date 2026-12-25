// The one image-retention policy: an unused image not named by the current or previous release and not carrying
// `aidenhq.keep` goes once it is older than the caller's window. The reserve prune, the 4-hourly reclaim and the disk alert's
// tight reclaim all use it, under the updater lock an upgrade's pulls hold, so a rollback target one path keeps is never
// removed by another and a freshly pulled image is never pruned mid-upgrade. The launcher's own pulls are not under that lock:
// it publishes a marker while an image has no container yet, and each removal runs under the lock those markers are written
// with (core/launcher/preparing.ts), so a launch's image is never taken between its pull and its container.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CoreManifest } from "./decide.ts";
import { Busy, holdLock } from "./state.ts";

type Result = { code: number; out: string; err: string };
type Run = (argv: string[], o?: { timeoutMs?: number }) => Promise<Result>;

/** The label core/image/Dockerfile and the launcher's build images carry: a rollback target, never pruned. */
const KEEP_LABEL = "aidenhq.keep";
/** The whole sweep's budget, as the `docker image prune` it replaced had: it runs under the updater lock. */
const SWEEP_MS = 10 * 60_000;
/** How long a removal waits for the launcher's marker lock: it holds it only while it publishes one. */
const LOCK_WAIT_MS = 2_000;
const LOCK_STEP_MS = 20;
// Docker refuses an image a container still uses, or one tagged in several repositories (it would have to be forced): kept, and
// not a failure. Removal goes by id only, so a tag moved to a fresh image since the listing is never touched.
const IN_USE = /conflict|is being used|in use by|image is referenced|must be forced|referenced in multiple repositories/i;

const ImageRow = z.object({ ID: z.string(), Digest: z.string() });
const Inspected = z.object({ labels: z.record(z.string(), z.string()).nullable(), created: z.string(), tagged: z.string().nullable().optional() });
/** Every sweep spares an image pulled, built or tagged on this host within this window: the launcher pulls an app's images
 * before it creates their containers, outside the updater lock, and an image in that gap is in use by nothing yet. */
export const FRESH_MS = 60 * 60_000;

/** The launcher's in-flight preparations: one marker per launch under `dir`, published under `lock`. */
export type Preparing = { dir: string; lock: string };
/** Where the launcher keeps them, in the state it shares with this host program. */
export const launcherPreparing = (data: string): Preparing => ({ dir: join(data, "launcher", "preparing"), lock: join(data, "launcher", "preparing.lock") });

/** The current and previous release manifests in `opt` (the previous is absent on a first install). Without the current one the
 * images a rollback needs are unknown: a throw, so nothing is pruned; a manifest that does not parse throws too. */
export function rollbackManifests(opt: string): CoreManifest[] {
  if (!existsSync(join(opt, "manifest.json"))) throw new Error(`${join(opt, "manifest.json")} is missing: the release images to keep are unknown`);
  return ["manifest.json", "manifest.prev.json"].flatMap((f) => {
    const p = join(opt, f);
    return existsSync(p) ? [CoreManifest.parse(JSON.parse(readFileSync(p, "utf8")))] : [];
  });
}

/** The digests the release manifests name: every image a rollback may need. */
export function releaseDigests(manifests: { images: Record<string, string> }[]): string[] {
  return manifests.flatMap((m) => Object.values(m.images).map((i) => i.slice(i.indexOf("@") + 1)));
}

/** An image a launch pulled and no container names yet. A folder that cannot be read keeps the images: an unknown preparation
 * is not a missing one. */
function preparing(dir: string): boolean {
  try {
    return readdirSync(dir).length > 0;
  } catch (e) {
    // as: readdirSync's thrown error carries the code that tells an absent folder from an unreadable one
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/**
 * Every unused image none of whose references is in `keep`, not labelled `aidenhq.keep`, and older than `minAgeMs` (at least
 * FRESH_MS, from its build or its last pull or tag here, whichever is later) goes, by id and never forced. An image whose labels or age cannot
 * be read stays, and Docker itself keeps one a container still uses. A listing that failed comes back as `listing`; other
 * failures (and running out of time) as `problems`, so each caller reports them in its own terms.
 */
export async function pruneUnusedImages(run: Run, keep: ReadonlySet<string>, o: { minAgeMs?: number; now?: number; clock?: () => number; preparing?: Preparing } = {}): Promise<{ removed: number; listing?: Result; problems: string[] }> {
  const clock = o.clock ?? Date.now;
  const end = clock() + SWEEP_MS;
  const left = () => Math.max(1, end - clock());
  const problems: string[] = [];
  const listed = await run(["docker", "image", "ls", "-a", "--digests", "--no-trunc", "--format", "{{json .}}"], { timeoutMs: left() });
  if (listed.code !== 0) return { removed: 0, listing: listed, problems };
  const minAge = o.minAgeMs ?? 0;
  const now = o.now ?? clock();
  const byId = new Map<string, z.infer<typeof ImageRow>[]>();
  for (const line of listed.out.split("\n").filter(Boolean)) {
    const row = ImageRow.parse(JSON.parse(line));
    byId.set(row.ID, [...(byId.get(row.ID) ?? []), row]);
  }
  let removed = 0;
  // A removal runs under the launcher's lock and only with no marker: either it goes before the launch publishes one (and the
  // pull fetches it again), or the launch's marker is here and the rest waits for the next sweep.
  const remove = async (id: string): Promise<Result | null> => {
    if (!o.preparing) return run(["docker", "image", "rm", id], { timeoutMs: left() });
    for (const stop = performance.now() + LOCK_WAIT_MS; performance.now() < stop; await Bun.sleep(LOCK_STEP_MS)) {
      let lock: { release(): void };
      try {
        lock = holdLock(o.preparing.lock, "a launch is publishing its image marker");
      } catch (e) {
        if (!(e instanceof Busy)) throw e;
        continue;
      }
      try {
        if (preparing(o.preparing.dir)) return null;
        return await run(["docker", "image", "rm", id], { timeoutMs: left() });
      } finally {
        lock.release();
      }
    }
    return null;
  };
  for (const [id, rows] of byId) {
    if (clock() >= end) break;
    // Any reference to a release digest keeps the whole image.
    if (rows.some((r) => keep.has(r.Digest))) continue;
    const inspected = await run(["docker", "image", "inspect", "--format", '{"labels":{{json .Config.Labels}},"created":{{json .Created}},"tagged":{{json .Metadata.LastTagTime}}}', id], { timeoutMs: left() });
    if (inspected.code !== 0) {
      if (clock() >= end) break;
      continue;
    }
    let info: z.infer<typeof Inspected>;
    try {
      info = Inspected.parse(JSON.parse(inspected.out.trim()));
    } catch {
      continue;
    }
    // Kept when the label's key exists, whatever its value, or while it is younger than the window.
    if (info.labels && KEEP_LABEL in info.labels) continue;
    // Its age is from the later of its build and its last pull or tag here (a zero time reads as never): an old image pulled a
    // minute ago is fresh.
    const tagged = info.tagged ? Date.parse(info.tagged) : Number.NaN;
    const since = Math.max(Date.parse(info.created), Number.isFinite(tagged) && tagged > 0 ? tagged : Number.NEGATIVE_INFINITY);
    if (!(now - since >= Math.max(minAge, FRESH_MS))) continue;
    const r = await remove(id);
    if (r === null) break;
    if (r.code === 0) removed += 1;
    else if (!IN_USE.test(r.err)) problems.push(`removing image ${id.slice(0, 19)}: ${(r.err || r.out).trim().slice(0, 200)}`);
  }
  if (clock() >= end) problems.push("the image sweep ran out of time; the rest waits for the next one");
  return { removed, problems };
}
