// Instances of the fixture product (fixtures/mods) and of the real one, for the modules*.test.ts files.
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { BUNDLE } from "./bundle.ts";

export const here = dirname(fileURLToPath(import.meta.url));
export const mods = join(here, "fixtures/mods");
export const base = { timezone: "Europe/London", owner_name: "Sam", owner_email: "me@example.com" };

/** A throwaway instance dir: instance.yaml with these modules/settings/overrides, plus optional handbook additions. */
export function inst(modules, settings = base, extra = {}, agents = {}) {
  const dir = mkdtempSync(join(tmpdir(), "inst-"));
  writeFileSync(join(dir, "instance.yaml"), YAML.stringify({ product: "0".repeat(40), modules, settings, ...extra }));
  mkdirSync(join(dir, "agents"));
  for (const [k, v] of Object.entries(agents)) writeFileSync(join(dir, "agents", `${k}.md`), v);
  return dir;
}
/** An instance of the fixture product: its `core` module is ordinary, so it is listed. */
export const finst = (modules, ...rest) => inst(["core", ...modules], ...rest);
/** An instance of the real product: the default bundle (compile enables exactly what an instance lists) plus these modules. */
export const pinst = (modules, settings, ...rest) => inst([...BUNDLE, ...modules], { product_repo: "acme/aidenhq", ...settings }, ...rest);

// The real product: nothing needs Slack; the owner channel is its own module.
export const product = join(here, "../..");
export const owner = { timezone: "Europe/London", owner_name: "Sam", owner_email: "o@x" };
