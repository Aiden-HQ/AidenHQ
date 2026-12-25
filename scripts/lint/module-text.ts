// A module is written for any owner: nothing a shipped module carries (its tests and eval cases aside) names the owner. The aria
// module is stricter: it is the assistant for one person, so it names no place or employer either. A licence names its copyright holder.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { check as test, assert, root } from "./lib.ts";

const modules = fileURLToPath(new URL("core/modules/", root));
const owner = new RegExp("mu" + "dit", "i");
const aria = new RegExp(["mu" + "dit", "du" + "bai", "poly" + "gon"].join("|"), "i");

test("nothing a module ships is written for one owner", () => {
  const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? (["node_modules", "test", "evals", "cases", "vendor", "dist"].includes(f) ? [] : walk(join(d, f))) : [join(d, f)]));
  const hits = walk(modules).filter((f) => {
    const rel = relative(modules, f);
    return !/\.test\.tsx?$|(^|\/)LICENSE/.test(rel) && (rel.startsWith("aria/") ? aria : owner).test(readFileSync(f, "utf8"));
  });
  assert.deepEqual(hits.map((f) => relative(modules, f)), []);
});
