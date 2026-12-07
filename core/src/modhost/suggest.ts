// Which official modules fit what the owner has connected: the Library's suggestions, read from manifests alone (nothing is
// loaded or run: an off module is not in the registry). "Official" is the catalogue the product ships (`ModuleDirs.official`),
// never a marketplace listing, so a local or third-party module is never suggested however its manifest reads.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/** What a suggestion reads from a manifest. */
export type Facts = { name: string; title: string; description: string; needs: string[]; connections: string[] };
/** One suggested module: what it does, and the connected modules that make it fit. */
export type Suggestion = { name: string; title: string; description: string; because: string[] };

const Raw = z.object({
  name: z.string(),
  title: z.string().catch(""),
  description: z.string().catch(""),
  needs: z.array(z.string()).catch([]),
  connections: z.record(z.string(), z.unknown()).catch({}),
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
      if (m.success && m.data.name === e.name) out.push({ ...m.data, title: m.data.title || m.data.name, connections: Object.keys(m.data.connections) });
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
 * The catalogue's modules that are off and whose every required need is connected, at most three. A need names a module or
 * one of its connections (`name?` is optional); a module with no required need is never suggested, since nothing connected
 * makes it fit. `on`: the enabled module names; `connected`: the enabled modules with a working connection.
 */
export function suggestions(catalogue: readonly Facts[], on: ReadonlySet<string>, connected: ReadonlySet<string>): Suggestion[] {
  const moduleOf = (need: string) => catalogue.find((m) => m.name === need || m.connections.includes(need))?.name;
  const out: Suggestion[] = [];
  for (const m of catalogue) {
    const required = m.needs.filter((n) => !n.endsWith("?")).map((n) => moduleOf(bare(n)));
    if (on.has(m.name) || !required.length || !required.every((n): n is string => n !== undefined && connected.has(n))) continue;
    const because = [...new Set(required)].map((n) => catalogue.find((x) => x.name === n)?.title ?? n);
    out.push({ name: m.name, title: m.title, description: m.description, because });
  }
  return out.slice(0, MOST);
}
