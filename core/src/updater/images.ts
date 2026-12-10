// The one image-retention policy: an unused image not named by the current or previous release and not carrying
// `aidenhq.keep` goes once it is older than the caller's window. The reserve prune, the 4-hourly reclaim and the disk alert's
// tight reclaim all use it, under the updater lock an upgrade's pulls hold, so a rollback target one path keeps is never
// removed by another and a freshly pulled image is never pruned mid-upgrade.
import { z } from "zod";

type Result = { code: number; out: string; err: string };
type Run = (argv: string[], o?: { timeoutMs?: number }) => Promise<Result>;

/** The label core/image/Dockerfile and the launcher's build images carry: a rollback target, never pruned. */
const KEEP_LABEL = "aidenhq.keep";
/** The whole sweep's budget, as the `docker image prune` it replaced had: it runs under the updater lock. */
const SWEEP_MS = 10 * 60_000;
// Docker refuses an image a container still uses: kept, and not a failure.
const IN_USE = /conflict|is being used|in use by|image is referenced/i;

const ImageRow = z.object({ ID: z.string(), Digest: z.string(), Repository: z.string(), Tag: z.string() });
const Inspected = z.object({ labels: z.record(z.string(), z.string()).nullable(), created: z.string() });

/** The digests the release manifests name: every image a rollback may need. */
export function releaseDigests(manifests: { images: Record<string, string> }[]): string[] {
  return manifests.flatMap((m) => Object.values(m.images).map((i) => i.slice(i.indexOf("@") + 1)));
}

/**
 * Every unused image none of whose references is in `keep`, not labelled `aidenhq.keep` and created more than `minAgeMs`
 * before `now` goes (each of its tags, so a multi-tagged image goes too; never forced). An image whose labels or age cannot
 * be read stays, and Docker itself keeps one a container still uses. A listing that failed comes back as `listing`; other
 * failures (and running out of time) as `problems`, so each caller reports them in its own terms.
 */
export async function pruneUnusedImages(run: Run, keep: ReadonlySet<string>, o: { minAgeMs?: number; now?: number; clock?: () => number } = {}): Promise<{ removed: number; listing?: Result; problems: string[] }> {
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
  for (const [id, rows] of byId) {
    if (clock() >= end) {
      problems.push("the image sweep ran out of time; the rest waits for the next one");
      break;
    }
    // Any reference to a release digest keeps the whole image.
    if (rows.some((r) => keep.has(r.Digest))) continue;
    const inspected = await run(["docker", "image", "inspect", "--format", '{"labels":{{json .Config.Labels}},"created":{{json .Created}}}', id], { timeoutMs: left() });
    if (inspected.code !== 0) continue;
    let info: z.infer<typeof Inspected>;
    try {
      info = Inspected.parse(JSON.parse(inspected.out.trim()));
    } catch {
      continue;
    }
    // Kept when the label's key exists, whatever its value, or while it is younger than the window.
    if (info.labels && KEEP_LABEL in info.labels) continue;
    if (minAge > 0 && !(now - Date.parse(info.created) >= minAge)) continue;
    // Each tag is a reference Docker counts: removing them all (never forced) removes the image. An untagged one goes by id.
    const refs = rows.filter((r) => r.Repository !== "<none>" && r.Tag !== "<none>").map((r) => `${r.Repository}:${r.Tag}`);
    const r = await run(["docker", "image", "rm", ...(refs.length ? [...new Set(refs)] : [id])], { timeoutMs: left() });
    if (r.code === 0) removed += 1;
    else if (!IN_USE.test(r.err)) problems.push(`removing image ${id.slice(0, 19)}: ${(r.err || r.out).trim().slice(0, 200)}`);
  }
  return { removed, problems };
}
