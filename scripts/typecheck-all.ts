// `bun run typecheck` at the product root: each package's own `typecheck` script, for the packages whose dependencies are installed
// (the others are listed, and CI typechecks them in their suites).
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const manifests = execFileSync("git", ["ls-files", "--", "*/package.json"], { cwd: root, encoding: "utf8" }).split("\n").filter((m) => m && existsSync(`${root}/${m}`));
const packages = manifests.filter((m) => JSON.parse(readFileSync(`${root}/${m}`, "utf8")).scripts?.typecheck).map(dirname);

const failed: string[] = [];
const skipped: string[] = [];
for (const pkg of packages) {
  if (!existsSync(`${root}/${pkg}/node_modules`)) { skipped.push(pkg); continue; }
  console.log(`typecheck ${pkg}`);
  if (spawnSync("bun", ["run", "--silent", "typecheck"], { cwd: `${root}/${pkg}`, stdio: "inherit" }).status !== 0) failed.push(pkg);
}
if (skipped.length) console.log(`not installed, skipped: ${skipped.join(", ")}`);
if (failed.length) { console.error(`typecheck failed: ${failed.join(", ")}`); process.exit(1); }
