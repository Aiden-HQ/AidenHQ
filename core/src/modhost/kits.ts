import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// A module's build kits (`kits/<kind>/`): the starting files `build_kit` serves for one module archetype, each a
// complete module named `kit`. Served under the builder's chosen name, so a template proposed unchanged loads as that
// module: the name `kit` is replaced as a whole word in every path and text (`kit-bot`, `kit.kit-howto`, connection
// `kit`), and never inside a longer name (`kit_note`, a tool's id). A setting key is global to the install, so a kit's own start
// `kitkey_` and take the module's name with `_` for `-` (`kitkey_url` in module `my-mod` is `my_mod_url`).
// Archetypes first, then the named teammate templates (the Agent Architect starts a teammate from the closest): every kind is a
// folder `kits/<kind>/`, served by the one mechanism.
export const KIT_KINDS = ["connection", "agent", "feature", "app", "service", "recipe", "pr-review-chaser", "digest-writer", "triage-bot"] as const;
export type KitKind = (typeof KIT_KINDS)[number];
const NAME = /^[a-z][a-z0-9-]{0,40}$/;
// The shared page kit's `/*kit:css*/` and `/*kit:js*/` markers (core/src/board/pages.ts) are the frame's, never the module's name.
const TOKEN = /(?<![A-Za-z0-9_])kit(?![A-Za-z0-9_]|:(?:css|js)\*\/)/g;
const KEY = /(?<![A-Za-z0-9_])kitkey_(?=[a-z0-9])/g;

/** The kit of `kind` in module folder `dir`, renamed to `name`, or why not. */
export function kitFiles(dir: string, kind: KitKind, name: string, o: { org?: string } = {}): { files: { path: string; text: string }[] } | { refused: string } {
  if (!NAME.test(name)) return { refused: "name: a module name (lowercase letters, digits and hyphens, at most 41 characters)" };
  const root = join(dir, "kits", kind);
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return { refused: `there is no ${kind} kit yet` };
  const files: { path: string; text: string }[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      // `AGENTS_ORG`: where an app's repository lives (the install's agents org), when it has one.
      else if (e.isFile()) files.push({ path: relative(root, p).replace(TOKEN, name), text: readFileSync(p, "utf8").replace(KEY, `${name.replaceAll("-", "_")}_`).replace(TOKEN, name).replaceAll("AGENTS_ORG", o.org ?? "AGENTS_ORG") });
    }
  };
  walk(root);
  return { files };
}
