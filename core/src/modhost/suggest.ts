// Which official modules fit what the owner has connected: the Library's suggestions, read from manifests alone (nothing is
// loaded or run: an off module is not in the registry). "Official" is the catalogue the product ships (`ModuleDirs.official`),
// never a marketplace listing, so a local or third-party module is never suggested however its manifest reads.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/** What a suggestion reads from a manifest. */
export type Facts = { requires: string[]; agents: { key: string; name: string; teammate: unknown }[]; name: string; title: string; description: string; needs: string[]; connections: string[]; /** Some routine of it is not shipped paused: turning it on starts something. */ runs: boolean };
/** One suggested module: what it does, and the connected modules that make it fit. */
export type Suggestion = { name: string; title: string; description: string; because: string[] };

const Raw = z.object({
  name: z.string(),
  title: z.string().catch(""),
  description: z.string().catch(""),
  needs: z.array(z.string()).catch([]),
  connections: z.record(z.string(), z.unknown()).catch({}),
  requires: z.array(z.string()).catch([]),
  agents: z.record(z.string(), z.object({ name: z.string(), teammate: z.unknown().optional() })).catch({}),
  routines: z.record(z.string(), z.object({ status: z.string().optional() })).catch({}),
});

/** The facts of every module folder in a catalogue directory; a folder with no readable manifest is left out. */
export function catalogue(dir: string): Facts[] {
  if (!existsSync(dir)) return [];
  const out: Facts[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true }).filter((x) => x.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = join(dir, e.name, "manifest.yaml");
    try {
      if (!lstatSync(file).isFile()) continue;
      const m = Raw.safeParse(Bun.YAML.parse(readFileSync(file, "utf8")));
      if (m.success && m.data.name === e.name) out.push({ requires: m.data.requires, agents: Object.entries(m.data.agents).map(([key, a]) => ({ key, name: a.name, teammate: a.teammate })), name: m.data.name, title: m.data.title || m.data.name, description: m.data.description, needs: m.data.needs, connections: Object.keys(m.data.connections), runs: Object.values(m.data.routines).some((r) => r.status !== "paused") });
    } catch {
      // ignore: a folder with no readable manifest is the loader's to report; here it is simply not offered
      continue;
    }
  }
  return out;
}

const MOST = 3;
const bare = (need: string) => need.replace(/\?$/, "");

/**
 * The catalogue's modules that are off, have a routine that runs, and whose needs are all connected, at most three. A need
 * names a connection or a module (all its connections), as the scheduler reads it. A required need must be connected; an
 * optional one (`name?`) counts only while its provider is on, since the scheduler then waits for it too. A module with no
 * required need is never suggested: nothing connected makes it fit. `off`: the catalogue modules switched off; `on`: the
 * modules that are on and loaded; `connected`: the connections that work now.
 */
export function suggestions(catalogue: readonly Facts[], off: ReadonlySet<string>, on: ReadonlySet<string>, connected: ReadonlySet<string>): Suggestion[] {
  const resolve = (need: string) => {
    const owner = catalogue.find((m) => m.connections.includes(need)) ?? catalogue.find((m) => m.name === need);
    return { module: owner?.name, conns: owner?.connections.includes(need) ? [need] : (owner?.connections ?? []) };
  };
  const out: Suggestion[] = [];
  for (const m of catalogue) {
    if (!off.has(m.name) || !m.runs) continue;
    const needs = m.needs.map((n) => ({ optional: n.endsWith("?"), ...resolve(bare(n)) }));
    const waits = needs.filter((n) => !n.optional || (n.module !== undefined && on.has(n.module)));
    if (!needs.some((n) => !n.optional) || waits.some((n) => !n.conns.length || !n.conns.every((c) => connected.has(c)))) continue;
    const because = [...new Set(needs.filter((n) => !n.optional).flatMap((n) => n.conns).map((c) => catalogue.find((x) => x.connections.includes(c))?.title ?? c))];
    out.push({ name: m.name, title: m.title, description: m.description, because });
  }
  return out.slice(0, MOST);
}
