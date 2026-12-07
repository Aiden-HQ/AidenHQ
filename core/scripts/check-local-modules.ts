import { join, resolve } from "node:path";
import { checkLocalModules } from "../src/cutover/check-local.ts";

// Checks an instance checkout's local modules against the product's official ones. Usage: bun core/scripts/check-local-modules.ts <instance dir>
const instance = Bun.argv[2];
if (!instance) {
  console.error("usage: bun core/scripts/check-local-modules.ts <instance dir>");
  process.exit(1);
}
const r = checkLocalModules(join(resolve(instance), "modules"), resolve(import.meta.dir, "../modules"));
console.log(`local modules: ${r.modules.join(", ") || "none"}`);
console.log(`apps: ${r.apps.join(", ") || "none"}`);
for (const p of r.problems) console.log(`problem: ${p}`);
console.log(r.problems.length ? `${r.problems.length} problem(s)` : "all local modules pass");
process.exit(r.problems.length ? 1 : 0);
