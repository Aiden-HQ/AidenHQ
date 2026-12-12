import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { migrate } from "../src/modhost/index.ts";

// Rewrites module manifests to module API 3 (docs/design/module-api-3.md). Usage:
//   bun core/scripts/codemod-api3.ts [--core "<range>"] [--check] <module dir | modules dir>...
// `--core` is the `core:` range written (default ^3.0.0; `"^2.0.0 || ^3.0.0"` for a manifest that must load on both majors);
// `--check` writes nothing and exits 1 when a manifest would change.
const args = Bun.argv.slice(2);
let range = "^3.0.0";
let check = false;
const dirs: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i] ?? "";
  if (a === "--core") range = args[++i] ?? range;
  else if (a === "--check") check = true;
  else dirs.push(resolve(a));
}
if (!dirs.length) {
  console.error('usage: bun core/scripts/codemod-api3.ts [--core "<range>"] [--check] <module dir | modules dir>...');
  process.exit(2);
}
const manifests = dirs.flatMap((d) => (existsSync(join(d, "manifest.yaml")) ? [join(d, "manifest.yaml")] : readdirSync(d).map((m) => join(d, m, "manifest.yaml")).filter((f) => existsSync(f) && statSync(f).isFile())));
let changed = 0;
let failed = 0;
for (const f of manifests) {
  const src = readFileSync(f, "utf8");
  let out: ReturnType<typeof migrate>;
  try {
    out = migrate(src, range);
  } catch (err) {
    // A layout the text edits don't handle (a whole manifest written as one flow map): the loader still reads it through
    // its translation; the manifest is moved by hand.
    failed++;
    console.log(`${f}: not rewritten (${err instanceof Error ? err.message : String(err)}): move it by hand (docs/design/module-api-3.md)`);
    continue;
  }
  if (out.src === src) continue;
  changed++;
  console.log(`${f}: ${[...out.applied, "core"].join(", ")}`);
  if (!check) writeFileSync(f, out.src);
}
console.log(`${changed} of ${manifests.length} manifest(s) ${check ? "would change" : "changed"}`);
process.exit(failed || (check && changed) ? 1 : 0);
