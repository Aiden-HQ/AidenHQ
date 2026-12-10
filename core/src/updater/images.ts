// The one image-retention policy: an unused image not named by the current or previous release and not carrying
// `aidenhq.keep` goes once it is older than the caller's window. The reserve prune, the 4-hourly reclaim and the disk alert's
// tight reclaim all use it, under the updater lock an upgrade's pulls hold, so a rollback target one path keeps is never
// removed by another and a freshly pulled image is never pruned mid-upgrade.
import { z } from "zod";

type Result = { code: number; out: string; err: string };
type Run = (argv: string[], o?: { timeoutMs?: number }) => Promise<Result>;

/** The label core/image/Dockerfile and the launcher's build images carry: a rollback target, never pruned. */
const KEEP_LABEL = "aidenhq.keep";

const ImageRow = z.object({ ID: z.string(), Digest: z.string() });
const Inspected = z.object({ labels: z.record(z.string(), z.string()).nullable(), created: z.string() });

/** The digests the release manifests name: every image a rollback may need. */
export function releaseDigests(manifests: { images: Record<string, string> }[]): string[] {
  return manifests.flatMap((m) => Object.values(m.images).map((i) => i.slice(i.indexOf("@") + 1)));
}

/**
 * Every unused image not in `keep`, not labelled `aidenhq.keep` and created more than `minAgeMs` before `now` goes; an image
 * whose labels or age cannot be read stays, and Docker itself keeps one a container still uses. Returns the images removed. A
 * listing that failed comes back as `listing`, so each caller reports it in its own terms.
 */
export async function pruneUnusedImages(run: Run, keep: ReadonlySet<string>, o: { minAgeMs?: number; now?: number } = {}): Promise<{ removed: number; listing?: Result }> {
  const listed = await run(["docker", "image", "ls", "-a", "--digests", "--no-trunc", "--format", "{{json .}}"]);
  if (listed.code !== 0) return { removed: 0, listing: listed };
  const minAge = o.minAgeMs ?? 0;
  const now = o.now ?? Date.now();
  let removed = 0;
  for (const line of listed.out.split("\n").filter(Boolean)) {
    const row = ImageRow.parse(JSON.parse(line));
    // Still in use (or shared with a kept tag): docker refuses and the image stays.
    if (keep.has(row.Digest)) continue;
    const inspected = await run(["docker", "image", "inspect", "--format", '{"labels":{{json .Config.Labels}},"created":{{json .Created}}}', row.ID]);
    if (inspected.code !== 0) continue;
    let info: z.infer<typeof Inspected>;
    try {
      info = Inspected.parse(JSON.parse(inspected.out.trim()));
    } catch {
      continue;
    }
    // Kept when the label's key exists, whatever its value, or while it is younger than the window.
    if (info.labels && KEEP_LABEL in info.labels) continue;
    const created = Date.parse(info.created);
    if (minAge > 0 && !(now - created >= minAge)) continue;
    if ((await run(["docker", "image", "rm", row.ID])).code === 0) removed += 1;
  }
  return { removed };
}
