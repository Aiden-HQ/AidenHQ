/**
 * Legacy write kinds (`<connection>.<kind>`) and the manifest tools that replace one. Legacy granted a code host's PR
 * writes as write kinds, never as tool names: a `github.pr` grant covered every PR tool the manifest declares, so the
 * cutover keeps them all (`github.create_repo` likewise keeps `repo_create`).
 */
export const LEGACY_WRITE_TOOLS: Record<string, readonly string[]> = {
  "github.pr": ["github.pr_open", "github.pr_update", "github.pr_state", "github.pr_merge", "github.pr_close", "github.pr_hold"],
  "github.merge": ["github.pr_merge"],
  "github.close": ["github.pr_close"],
  "github.create_repo": ["github.repo_create"],
};

/** The legacy write kinds a job profile held on a connection: legacy froze write kinds by profile at admission. */
export function legacyWriteKinds(connection: string, profile: string): string[] {
  if (profile !== "engineer" && profile !== "session") return [];
  return Object.keys(LEGACY_WRITE_TOOLS).filter(
    (kind) => kind.startsWith(`${connection}.`) && (profile === "engineer" || kind.endsWith(".merge") || kind.endsWith(".close")),
  );
}

/** The bare tool names in `tools` that replace one of `connection`'s legacy write kinds. */
export function legacyWriteReplacements(connection: string, tools: Iterable<string>): string[] {
  const named = new Set(Object.entries(LEGACY_WRITE_TOOLS).flatMap(([kind, replaced]) => (kind.startsWith(`${connection}.`) ? replaced : [])));
  return [...tools].filter((tool) => named.has(`${connection}.${tool}`));
}
