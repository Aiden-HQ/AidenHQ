import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The `legacy-tree` check's rule: the live product is core/, so a change to the retired legacy tree must be a deliberate patch of a
// legacy release, which the `legacy` label says. Reads the changed paths on stdin (a JSON array) and the PR's labels in LABELS
// (JSON array of names); prints the legacy paths and exits 1 when there are some and the label is missing.
const LEGACY_TREE = ["kernel/", "modules/", "services/"] as const;
// Sources under the legacy tree that current CI and scripts/sync-shared.ts still read (the supply-chain scripts, the published SDK): editing them is not a legacy edit.
// Also the Dockerfiles of images core pins by digest (core/release-pins.json) that no core workflow builds: they are the live build source, so a security fix edits them.
const SHARED = ["modules/ci/template/", "kernel/sdk/", "modules/voice/whisper/", "modules/primer/db/"] as const;
export const LABEL = "legacy";

export const legacyPaths = (files: readonly string[]): string[] => files.filter((f) => LEGACY_TREE.some((p) => f.startsWith(p)) && !SHARED.some((p) => f.startsWith(p)));

export function verdict(files: readonly string[], labels: readonly string[]): { ok: boolean; paths: string[] } {
  const paths = legacyPaths(files);
  return { ok: paths.length === 0 || labels.includes(LABEL), paths };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const parsed: unknown = JSON.parse(readFileSync(0, "utf8"));
  const files = Array.isArray(parsed) ? parsed.filter((f): f is string => typeof f === "string") : [];
  const labels: unknown = JSON.parse(process.env.LABELS ?? "[]");
  const v = verdict(files, Array.isArray(labels) ? labels.filter((l): l is string => typeof l === "string") : []);
  if (!v.ok) {
    console.error(`::error::This PR edits the retired legacy tree (${LEGACY_TREE.join(", ")}); the live product is core/. Fix the same code under core/. If it patches a legacy release on purpose, a maintainer adds the \`${LABEL}\` label and this check re-runs. Legacy paths:\n${v.paths.slice(0, 20).join("\n")}`);
    process.exit(1);
  }
}
