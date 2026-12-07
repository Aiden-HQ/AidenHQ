import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest, type Manifest } from "@aidenhq/core-sdk";

// The release's own module manifests, read from disk: `import --check` runs in a one-shot with no module host, and the
// connections map and the preflight read the same declarations the held kernel will load.

/** The release's bundled module directory (the kernel's own default when the topology names none). */
export const modulesDir = (env: Record<string, string | undefined>): string => env.AIDENHQ_MODULES_DIR ?? new URL("../../modules/", import.meta.url).pathname;

/** Every bundled module's manifest, by name; one that does not parse is named in `refused`. */
export function bundledManifests(dir: string): { manifests: Map<string, Manifest>; refused: string[] } {
  const manifests = new Map<string, Manifest>();
  const refused: string[] = [];
  for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
    const file = join(dir, name, "manifest.yaml");
    if (!existsSync(file)) continue;
    const p = parseManifest(Bun.YAML.parse(readFileSync(file, "utf8")), "official");
    if (p.ok) manifests.set(p.manifest.name, p.manifest);
    else refused.push(`${name}: ${p.errors.join("; ")}`);
  }
  return { manifests, refused };
}
