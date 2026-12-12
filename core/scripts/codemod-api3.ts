import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { migrate } from "./api3/index.ts";

// Rewrites module manifests to module API 3 (docs/design/module-api-3.md). Usage:
//   bun core/scripts/codemod-api3.ts [--core "<range>"] [--check] <module dir | modules dir>...
// `--core` is the range written; `--check` writes nothing and exits 1 when a manifest would change.
const args = Bun.argv.slice(2);
let range: string | undefined;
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
for (const f of manifests) {
  const src = readFileSync(f, "utf8");
  const out = migrate(src, range);
  if (out.src === src) continue;
  changed++;
  console.log(`${f}: ${[...out.applied, ...(range ? ["core"] : [])].join(", ")}`);
  if (!check) writeFileSync(f, out.src);
}
console.log(`${changed} of ${manifests.length} manifest(s) ${check ? "would change" : "changed"}`);
process.exit(check && changed ? 1 : 0);
