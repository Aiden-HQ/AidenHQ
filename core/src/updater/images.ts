// The one image-retention policy: an unused image not named by the current or previous release and not built for an app
// goes once it is older than the caller's window. The reserve prune, the 4-hourly reclaim and the disk alert's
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

/** The label the launcher's app builds carry (core/launcher/appbuild.ts): an app's image exists only on this host. */
const APP_LABEL = "aidenhq.app-image";
/** The whole sweep's budget, as the `docker image prune` it replaced had: it runs under the updater lock. */
const SWEEP_MS = 10 * 60_000;
/** How long a removal waits for the launcher's marker lock: it holds it only while it publishes one. */
const LOCK_WAIT_MS = 2_000;
const LOCK_STEP_MS = 20;
// Docker's refusals for an image a container or a child image still uses: kept, and not a failure.
const IN_USE = /being used|is using|in use by|dependent child/i;
// Its refusal of an id that has several references, used or not.
const SEVERAL = /referenced in multiple repositories/i;

const ImageRow = z.object({ ID: z.string(), Digest: z.string() });
const Refs = z.object({ tags: z.array(z.string()).nullable(), digests: z.array(z.string()).nullable() });
/** The repository of a `repo@digest` or `repo:tag` reference. */
const repoOf = (ref: string) => (ref.includes("@") ? ref.slice(0, ref.indexOf("@")) : ref.slice(0, ref.lastIndexOf(":")));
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
 * Every unused image none of whose id and digests is in `keep`, not an app's build, and older than `minAgeMs` (at least
 * FRESH_MS, from its build or its last pull or tag here, whichever is later) goes, never forced. An image whose labels or age cannot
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
  // By id first: Docker keeps an image a container uses without touching its names. One with several references it refuses even
  // unused, so those are read again under the same lock and removed: a digest reference names this content whatever moves since,
  // and takes its repository's tags of this image with it.
  const drop = async (id: string): Promise<Result> => {
    const byId = await run(["docker", "image", "rm", id], { timeoutMs: left() });
    if (byId.code === 0 || !SEVERAL.test(byId.err)) return byId;
    // The classic store can say this before it says a container uses the image, and removing names would strip them from it.
    const users = await run(["docker", "ps", "-aq", "--filter", `ancestor=${id}`], { timeoutMs: left() });
    if (users.code !== 0) return users;
    if (users.out.trim()) return { code: 1, out: "", err: "image is being used by a container" };
    let last = byId;
    // The containerd store takes a repository's tags with its digest reference; the classic one leaves them for a second round.
    for (let round = 0; round < 2; round++) {
      const read = await run(["docker", "image", "inspect", "--format", '{"tags":{{json .RepoTags}},"digests":{{json .RepoDigests}}}', id], { timeoutMs: left() });
      // Gone after the first round: the references were all of it. Any other failure to read is no proof of that.
      if (read.code !== 0) return round && /no such image/i.test(read.err) ? last : read;
      const refs = Refs.parse(JSON.parse(read.out.trim()));
      const digests = refs.digests ?? [];
      const pinned = new Set(digests.map(repoOf));
      const names = [...digests, ...(refs.tags ?? []).filter((t) => !pinned.has(repoOf(t)))];
      // With no name left the id is all there is.
      last = await run(["docker", "image", "rm", ...(names.length ? names : [id])], { timeoutMs: left() });
      if (last.code !== 0) break;
    }
    return last;
  };
  // A removal runs under the launcher's lock and only with no marker: either it goes before the launch publishes one (and the
  // pull fetches it again), or the launch's marker is here and the rest waits for the next sweep.
  const remove = async (id: string): Promise<Result | null> => {
    if (!o.preparing) return drop(id);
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
        return await drop(id);
      } finally {
        lock.release();
      }
    }
    return null;
  };
  for (const [id, rows] of byId) {
    if (clock() >= end) break;
    // Any reference to a release digest keeps the whole image; so does its id, which is the digest a dev build's manifest
    // names and no registry can give back.
    if (keep.has(id) || rows.some((r) => keep.has(r.Digest))) continue;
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
    if (info.labels && APP_LABEL in info.labels) continue;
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
