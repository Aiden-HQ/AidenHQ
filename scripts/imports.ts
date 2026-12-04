// The product files a script runs: itself and every relative import, transitively, one repo-relative path per line. The apply hashes these to skip a step whose inputs didn't change (ops/apply-config-work.sh setupInputs); an unresolvable import fails loudly so the step runs. `node scripts/imports.ts <script>`; the kernel imports `closureOf` directly (settings-change.ts compilerStamp), so the two agree by construction.
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Every file `script` (repo-relative) imports, transitively, by relative import: repo-relative paths, sorted. */
export function closureOf(repo: string, script: string): string[] {
  const seen = new Set<string>();
  const queue = [resolve(repo, script)];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)["'](\.\.?\/[^"']+)["']/g)) {
      const spec = m[1]!;
      const path = [spec, `${spec}.ts`, `${spec}.mjs`, `${spec}.js`].map((s) => resolve(dirname(file), s)).find((p) => existsSync(p));
      if (!path) throw new Error(`${relative(repo, file)}: cannot resolve ${spec}`);
      queue.push(path);
    }
  }
  return [...seen].map((f) => relative(repo, f)).sort();
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  console.log(closureOf(repo, process.argv[2] ?? "").join("\n"));
}
