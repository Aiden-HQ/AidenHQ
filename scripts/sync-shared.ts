#!/usr/bin/env node
// Copies shared files where a separate build context, a recipe folder or a skill needs its own byte-identical copy;
// scripts/lint/cross-file.ts (`bun run lint`) fails when one drifts.
//   node scripts/sync-shared.ts
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The canonicals and their copies, relative to the checkout. */
export const SHARED: Record<string, string[]> = {
  // The new core's check recipes run from their own folder alone (no imports across modules, no node_modules): the approval judge's
  // and Ship's repair's copies of code review's Responses reader sit beside their recipes; the computer image's ui-review (its own
  // build context) holds one too.
  "core/modules/code-review/recipe/responses.ts": ["core/modules/approval-carry/recipe/responses.ts", "core/modules/ship/recipe/responses.ts", "core/image/ui-review/responses.ts"],
  // The engineering rules every agent reads, in the standards skill (agents in other repositories have no product checkout). The
  // only copies of rule text outside docs/conventions-*.md; the rule-ids check skips them.
  ...Object.fromEntries(["code", "design", "core-store", "core-runtime", "core-modules", "core-sandbox"].map((p) => [`docs/conventions-${p}.md`, [`core/modules/engineering/skills/engineering-standards/references/conventions-${p}.md`]])),
  // A stored login's bounded vocabulary (spellings, unwrapping): the kernel's session check reads it by path, and the sign-in
  // job's request guard ships in the computer image (its own build context, so it holds a copy).
  "core/src/text/hidden.ts": ["core/image/ui-review/hidden.ts"],
  // What design_evidence_put takes: the design module's store and the box's `ui-review put` read one copy.
  "core/modules/design/src/evidence-limits.ts": ["core/image/ui-review/evidence-limits.ts"],
  // The live-app write rule: the apps gate's test door and the ui-review guard (its own build context) read one copy.
  "core/src/text/live-mode.ts": ["core/image/ui-review/live-mode.ts", "core/modules/apps-platform/gate/src/live-mode.ts"],
  // A person's id: the apps gate signs it into every app's identity, and the self-hosted Primer seeds the owner's row with it.
  "core/sdk/src/person-id.ts": ["core/modules/apps-platform/gate/src/person-id.ts", "core/modules/primer/server/person-id.ts"],
  // The app CI template installs Bun the way the product does: the same checksummed download (no copy of the pin or the sums elsewhere).
  "ops/lib/bun.sh": ["core/modules/ci/template/.github/supply-chain/bun.sh"],
};
const SKIP = new Set(["node_modules", "dist"]);

/** Files under a folder, relative and sorted, without node_modules and dist. */
export function listFiles(dir: string, sub = ""): string[] {
  return readdirSync(join(dir, sub), { withFileTypes: true })
    .filter((e) => !SKIP.has(e.name))
    .flatMap((e) => (e.isDirectory() ? listFiles(dir, join(sub, e.name)) : [join(sub, e.name)]))
    .sort();
}

/** Copy every canonical to its places; returns how many files were written. */
function syncShared() {
  let n = 0;
  for (const [canonical, places] of Object.entries(SHARED))
    for (const c of places) (mkdirSync(dirname(join(repo, c)), { recursive: true }), copyFileSync(join(repo, canonical), join(repo, c)), n++);
  return n;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const n = syncShared();
  console.log(`copied ${Object.keys(SHARED).length} shared files to ${n} places`);
}
