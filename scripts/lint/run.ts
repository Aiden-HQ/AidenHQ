// Runs every check in this folder (a file that calls `check` from lib.ts) and fails with each failure's message. deps-advisory.ts is a report, run by hand.
import { readdirSync } from "node:fs";
import { failures } from "./lib.ts";

const here = new URL("./", import.meta.url);
const names = readdirSync(here).filter((f) => f.endsWith(".ts") && !["lib.ts", "run.ts", "deps-advisory.ts"].includes(f)).sort();
for (const f of names) await import(new URL(f, here).href).catch((e) => failures.push(`${f}: ${e.message}`));
if (failures.length) {
  console.error(`${failures.length} check(s) failed:\n${failures.map((m) => `- ${m}`).join("\n")}`);
  process.exit(1);
}
