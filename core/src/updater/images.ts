// The one image-retention policy: every unused image not named by the current or previous release and not carrying
// `aidenhq.keep` goes, whatever its age. The reserve prune and the disk alert's tight reclaim both use it, so a rollback
// target one path keeps is never removed by the other.
import { z } from "zod";

type Result = { code: number; out: string; err: string };
type Run = (argv: string[], o?: { timeoutMs?: number }) => Promise<Result>;

/** The label core/image/Dockerfile and the launcher's build images carry: a rollback target, never pruned. */
const KEEP_LABEL = "aidenhq.keep";

const ImageRow = z.object({ ID: z.string(), Digest: z.string() });

/** The digests the release manifests name: every image a rollback may need. */
export function releaseDigests(manifests: { images: Record<string, string> }[]): string[] {
  return manifests.flatMap((m) => Object.values(m.images).map((i) => i.slice(i.indexOf("@") + 1)));
}

/**
 * Every unused image not in `keep` and not labelled `aidenhq.keep` goes, with no age window; an image whose labels cannot be
 * read stays, and Docker itself keeps one a container still uses. Returns the images removed. A listing that failed comes
 * back as `listing`, so each caller reports it in its own terms.
 */
export async function pruneUnusedImages(run: Run, keep: ReadonlySet<string>): Promise<{ removed: number; listing?: Result }> {
  const listed = await run(["docker", "image", "ls", "-a", "--digests", "--no-trunc", "--format", "{{json .}}"]);
  if (listed.code !== 0) return { removed: 0, listing: listed };
  let removed = 0;
  for (const line of listed.out.split("\n").filter(Boolean)) {
    const row = ImageRow.parse(JSON.parse(line));
    // Still in use (or shared with a kept tag): docker refuses and the image stays.
    if (keep.has(row.Digest)) continue;
    const inspected = await run(["docker", "image", "inspect", "--format", "{{json .Config.Labels}}", row.ID]);
    if (inspected.code !== 0) continue;
    const labels = z.record(z.string(), z.string()).nullable().safeParse(JSON.parse(inspected.out.trim() || "null"));
    // Kept only when the label's key exists, whatever its value; an unreadable inspection keeps the image.
    if (!labels.success || (labels.data && KEEP_LABEL in labels.data)) continue;
    if ((await run(["docker", "image", "rm", row.ID])).code === 0) removed += 1;
  }
  return { removed };
}
