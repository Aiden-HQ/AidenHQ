// Which official modules fit what the owner has connected: the Library's suggestions, read from the manifests as the loader
// parses them (nothing is loaded or run: an off module is not in the registry). "Official" is the catalogue the product ships (`ModuleDirs.official`),
// never a marketplace listing, so a local or third-party module is never suggested however its manifest reads.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest, type Manifest } from "@aidenhq/core-sdk";

/** What a suggestion reads from a manifest. */
export type Facts = { requires: string[]; agents: { key: string; name: string; teammate: unknown }[]; name: string; title: string; description: string; turnOnNote: string | undefined; needs: string[]; connections: string[]; /** Some routine of it is not shipped paused: turning it on starts something. */ runs: boolean; /** It declares a page. */ feature: boolean; /** Not offered yet. */ unlisted: boolean; /** It declares `tools.owner_granted`: only the owner turns it on. */ ownerGranted: boolean };
/** One suggested module: what it does, and the connected modules that make it fit. */
export type Suggestion = { name: string; title: string; description: string; because: string[] };

/** Whether a module has tools that run with no review on the owner's own grant (`tools.owner_granted`): only the owner turns it on. */
export const declaresOwnerGranted = (m: Manifest): boolean => Object.values(m.connections ?? {}).some((c) => c.tools.owner_granted !== undefined);

/** The facts of every module folder in a catalogue directory; a folder whose manifest would not load is left out. */
export function catalogue(dir: string): Facts[] {
  if (!existsSync(dir)) return [];
  const out: Facts[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true }).filter((x) => x.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = join(dir, e.name, "manifest.yaml");
    try {
      if (!lstatSync(file).isFile()) continue;
      const r = parseManifest(Bun.YAML.parse(readFileSync(file, "utf8")), "official");
      if (!r.ok || r.manifest.name !== e.name) continue;
      const m = r.manifest;
      out.push({
        requires: m.requires ?? [],
        agents: Object.entries(m.agents ?? {}).map(([key, a]) => ({ key, name: a.name, teammate: a.teammate })),
        name: m.name,
        title: m.title,
        description: m.description,
        turnOnNote: m.turn_on_note,
        needs: m.recipe?.needs ?? [],
        connections: Object.keys(m.connections ?? {}),
        ownerGranted: declaresOwnerGranted(m),
        feature: Object.keys(m.pages ?? {}).length > 0,
        runs: Object.values(m.routines ?? {}).some((x) => x.status !== "paused"),
        unlisted: m.unlisted === true,
      });
    } catch {
      // ignore: a folder with no readable manifest is the loader's to report; here it is simply not offered
      continue;
    }
  }
  return out;
}

const MOST = 3;

/**
 * The catalogue's modules that are off, have a routine that runs, and whose needs are all connected, at most three. A need
 * names a connection or a module (all its connections), as the scheduler reads it. A required need must be connected; an
 * optional one (`name?`) never holds a routine, so it is not read. A module with no required need is never suggested:
 * nothing connected makes it fit. `off`: the catalogue modules switched off; `connected`: the connections that work now.
 */
export function suggestions(catalogue: readonly Facts[], off: ReadonlySet<string>, connected: ReadonlySet<string>): Suggestion[] {
  const resolve = (need: string) => {
    const owner = catalogue.find((m) => m.connections.includes(need)) ?? catalogue.find((m) => m.name === need);
    return { module: owner?.name, conns: owner?.connections.includes(need) ? [need] : (owner?.connections ?? []) };
  };
  const out: Suggestion[] = [];
  for (const m of catalogue) {
    if (!off.has(m.name) || !m.runs) continue;
    const needs = m.needs.filter((n) => !n.endsWith("?")).map(resolve);
    if (!needs.length || needs.some((n) => !n.conns.length || !n.conns.every((c) => connected.has(c)))) continue;
    const because = [...new Set(needs.flatMap((n) => n.conns).map((c) => catalogue.find((x) => x.connections.includes(c))?.title ?? c))];
    out.push({ name: m.name, title: m.title, description: m.description, because });
  }
  return out.slice(0, MOST);
}
