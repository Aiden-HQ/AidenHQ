// An offline install (`install --mirror <dir>`): the release comes from a directory, never from GitHub. With no network the
// GitHub checks (tag on main, green CI, descent) cannot run, so the one anchor is the sha256 the installer was baked with: the
// manifest must match it byte for byte, and the manifest pins the updater binary and every image by digest.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CORE_NAME, CoreManifest, FORMAT, compareCore, untrustedImage } from "./decide.ts";
import { Refused, type ReleaseSource } from "./manifest.ts";

/** The release source of a mirror directory: its assets only; every check that needs GitHub is a mistake to call here. */
export function mirrorSource(dir: string): ReleaseSource {
  const offline = (what: string) => async (): Promise<never> => {
    throw new Error(`${what} needs GitHub: an offline mirror install does not use it`);
  };
  return {
    tagCommit: offline("a release's tag"),
    onMain: offline("a commit's branch"),
    descends: offline("a commit's history"),
    fileAt: offline("a file at a commit"),
    release: offline("a release record"),
    run: offline("a workflow run"),
    ciGreen: offline("a CI check"),
    graduated: offline("the list of releases"),
    async asset(_release, file) {
      if (file.includes("/") || file.startsWith(".")) throw new Error(`${file} is not a file name`);
      const path = join(dir, file);
      if (!existsSync(path)) throw new Error(`the mirror ${dir} has no ${file}`);
      return new Uint8Array(readFileSync(path));
    },
  };
}

/** The mirror's manifest for `release`, accepted only when its bytes are the baked sha256 and it is a fresh install, the same
 * release or a newer one (a downgrade, which only the descent check on GitHub could rule out, is refused). */
export function mirroredManifest(o: { dir: string; release: string; sha256: string; running: string | null }): { manifest: CoreManifest; sha256: string } {
  if (!/^[0-9a-f]{64}$/.test(o.sha256)) throw new Refused("a mirror install needs the release this installer was built for: its sha256 is not known here (use the installer published with the release)");
  if (!CORE_NAME.test(o.release)) throw new Refused(`${JSON.stringify(o.release.slice(0, 60))} is not a core release name`);
  const file = join(o.dir, `${o.release}.json`);
  if (!existsSync(file)) throw new Refused(`the mirror ${o.dir} has no ${o.release}.json`);
  const bytes = readFileSync(file);
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== o.sha256) throw new Refused(`${o.release}.json in the mirror has sha256 ${got}, not the ${o.sha256} this installer was built with`);
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Refused(`${o.release}.json in the mirror is not JSON`);
  }
  const parsed = CoreManifest.safeParse(raw);
  if (!parsed.success) throw new Refused(`${o.release}'s manifest is invalid for this updater (format ${FORMAT}): ${parsed.error.issues[0]?.message ?? "unknown shape"}`);
  const m = parsed.data;
  if (m.release !== o.release) throw new Refused(`the manifest in the mirror names ${m.release}, not ${o.release}`);
  const outside = untrustedImage(m);
  if (outside) throw new Refused(`${o.release}'s ${outside} is outside ghcr.io/aiden-hq/ and is not its pinned upstream repository`);
  if (o.running && compareCore(o.running, o.release) > 0) throw new Refused(`${o.release} is older than the running ${o.running}: an offline mirror cannot check a downgrade`);
  return { manifest: m, sha256: got };
}

/** The tags an image archive carries, from its OCI `index.json` (the containerd store's `docker save`). */
export function mirrorTags(indexJson: string): string[] {
  try {
    const idx: unknown = JSON.parse(indexJson);
    const manifests = typeof idx === "object" && idx !== null && "manifests" in idx && Array.isArray(idx.manifests) ? idx.manifests : [];
    const names: string[] = [];
    for (const m of manifests) {
      const a: unknown = typeof m === "object" && m !== null && "annotations" in m ? m.annotations : null;
      const name = typeof a === "object" && a !== null && "io.containerd.image.name" in a ? a["io.containerd.image.name"] : null;
      if (typeof name === "string") names.push(name);
    }
    return names;
  } catch {
    return [];
  }
}

/** The `RepoTags` of a classic `manifest.json` (a docker save's own list). */
export function classicTags(manifestJson: string): string[] {
  try {
    const list: unknown = JSON.parse(manifestJson);
    const names: string[] = [];
    for (const m of Array.isArray(list) ? list : []) {
      const tags: unknown = typeof m === "object" && m !== null && "RepoTags" in m ? m.RepoTags : null;
      if (Array.isArray(tags)) for (const t of tags) if (typeof t === "string") names.push(t);
    }
    return names;
  } catch {
    return [];
  }
}

/** The image archives of a mirror (`<dir>/images/*.tar`, `docker save` output), in name order. */
export const imageArchives = (dir: string): string[] => {
  const images = join(dir, "images");
  return existsSync(images) ? readdirSync(images).filter((f) => f.endsWith(".tar")).sort().map((f) => join(images, f)) : [];
};
