#!/usr/bin/env node
// Copies shared files where a separate build context, a recipe folder or a skill needs its own byte-identical copy;
// scripts/lint/cross-file.ts (`bun run lint`) fails when one drifts. Every copy is in the live product (core/, docs/, the CI
// template): the retired legacy tree (kernel/, modules/, services/) is frozen and gets none (CLAUDE.md, "Where the product lives").
//   node scripts/sync-shared.ts
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The canonicals and their copies under `root` (a product checkout). The whole-tree entries depend on which modules are
 * materialised there, so it is computed per root: the product's own, or a scratch checkout at a new modules pin.
 */
function sharedCopies(root = repo) {
  const files = {
  // The new core's check recipes run from their own folder alone (no imports across modules, no node_modules): the approval judge's
  // and Ship's repair's copies of code review's Responses reader and provider words sit beside their recipes.
  ...Object.fromEntries(["responses.ts", "provider.ts"].map((f) => [`core/modules/code-review/recipe/${f}`, [`core/modules/approval-carry/recipe/${f}`, `core/modules/ship/recipe/${f}`]])),
  // The app CI template (the workflow and the supply-chain checks every app repo starts from) in the new core: the module carries
  // its own copy. CI's policy job runs the checks from modules/ci/template at the base commit, so that copy stays the canonical.
  ...Object.fromEntries(
    (existsSync(join(root, "modules/ci/template")) ? readdirSync(join(root, "modules/ci/template"), { recursive: true, withFileTypes: true }) : [])
      .filter((d) => d.isFile())
      .map((d) => relative(root, join(d.parentPath, d.name)))
      .map((f) => [f, [`core/${f}`]]),
  ),
  // The version picker (canonical in the app CI template, with the supply-chain checks): the engineering skill runs the same file.
  "modules/ci/template/.github/supply-chain/best-version.ts": ["core/modules/engineering/skills/supply-chain/best-version.ts", "core/modules/ci/template/.github/supply-chain/best-version.ts"],
  // The engineering rules every agent reads, in the standards skill (agents in other repositories have no product checkout). The
  // only copies of rule text outside docs/conventions-*.md; the rule-ids check skips them. write-code carries the code and design
  // rules too: an agent granted write-code only through an instance override still gets the rules it cites.
  ...Object.fromEntries(["code", "design"].map((p) => [`docs/conventions-${p}.md`, ["engineering-standards", "write-code"].map((s) => `core/modules/engineering/skills/${s}/references/conventions-${p}.md`)])),
  "docs/conventions-core.md": ["core/modules/engineering/skills/engineering-standards/references/conventions-core.md"],
  // A stored login's bounded vocabulary (spellings, unwrapping): the kernel's session check reads it by path, and the sign-in
  // job's request guard ships in the computer image (its own build context, so it holds a copy).
  "core/src/text/hidden.ts": ["core/image/ui-review/hidden.ts"],
  // The host's daily kernel updates: the new core's updater carries this copy (embedded in its binary).
  "ops/vm/kernel-updates.sh": ["core/src/updater/kernel-updates.sh"],
  };

  return { files };
}

export const { files: SHARED } = sharedCopies(repo);
const SKIP = new Set(["node_modules", "dist"]);

/** Files under a folder, relative and sorted, without node_modules and dist. */
export function listFiles(dir: string, sub = ""): string[] {
  return readdirSync(join(dir, sub), { withFileTypes: true })
    .filter((e) => !SKIP.has(e.name))
    .flatMap((e) => (e.isDirectory() ? listFiles(dir, join(sub, e.name)) : [join(sub, e.name)]))
    .sort();
}

/** Copy every canonical to its places under `root`; returns how many files were written. */
function syncShared(root = repo, copies = sharedCopies(root)) {
  let n = 0;
  for (const [canonical, places] of Object.entries(copies.files))
    for (const c of places) (mkdirSync(dirname(join(root, c)), { recursive: true }), copyFileSync(join(root, canonical), join(root, c)), n++);
  return n;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const n = syncShared();
  console.log(`copied ${Object.keys(SHARED).length} shared files to ${n} places`);
}
