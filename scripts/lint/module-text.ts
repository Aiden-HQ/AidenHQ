// A module is written for any owner: nothing the aria module ships (its tests and eval cases aside) names one owner, their place or employer.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { check as test, assert, root } from "./lib.ts";

const aria = fileURLToPath(new URL("core/modules/aria/", root));

test("nothing in the aria module is written for one owner", () => {
  const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? (["node_modules", "test", "evals"].includes(f) ? [] : walk(join(d, f))) : [join(d, f)]));
  for (const f of walk(aria)) assert.doesNotMatch(readFileSync(f, "utf8"), new RegExp(["mu" + "dit", "du" + "bai", "poly" + "gon"].join("|"), "i"), f);
});
