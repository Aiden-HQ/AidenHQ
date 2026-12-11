import { expect } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { hostWorld } from "./modhost-world.ts";

// Every official module loaded the way the live loader loads it (the real folders, the real publish with its declaration checks),
// optionally without some of them. A load publishes some sixty modules one after another, so each test boots one (official-modules-load, and -off for the runs with a module off).
const official = new URL("../modules/", import.meta.url).pathname;
const Man = z.looseObject({ requires: z.array(z.string()).optional(), kind: z.string().optional(), needs: z.array(z.string()).optional() });
export const SOURCES = ["slack", "google", "telegram", "whatsapp", "microsoft", "notion", "linear", "primer", "glean"];

// What may refuse because a module it hard-depends on is off: the modules that `requires` it (transitively), and the recipes that
// `need` a connection only it provides. Everything else is refused by a bug.
function dependents(off: string[]): Set<string> {
  const man = new Map(readdirSync(official).filter((n) => !n.includes(".")).map((n) => [n, Man.parse(Bun.YAML.parse(readFileSync(join(official, n, "manifest.yaml"), "utf8")))]));
  const out = new Set(off);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [n, m] of man) if (!out.has(n) && ((m.requires ?? []).some((r) => out.has(r)) || (m.kind === "recipe" && (m.needs ?? []).some((c) => !c.endsWith("?") && out.has(c))))) grew = !!out.add(n);
  }
  return out;
}

export async function loadWithout(off: string[]) {
  const root = mkdtempSync(join(tmpdir(), "ahq-official-"));
  for (const n of readdirSync(official)) if (!n.endsWith(".md") && !n.endsWith(".json") && !off.includes(n)) cpSync(join(official, n), join(root, n), { recursive: true });
  const h = await hostWorld({ dirs: { official: root } });
  return { h, refused: Object.fromEntries(h.host.registry.refused), loaded: new Set(h.host.registry.modules.keys()) };
}

/** What a load without `off` must show: no module refused for a reason other than a dependency on an off module, Intake and the chief of staff running, and the skill an off module held gone from the agent that held it. */
export async function expectLoadsWithout(off: string[]) {
  const { h, refused, loaded } = await loadWithout(off);
  try {
    const allowed = dependents(off);
    expect(Object.fromEntries(Object.entries(refused).filter(([n]) => !allowed.has(n)))).toEqual({});
    for (const m of ["intake", "chief-of-staff"]) expect(loaded.has(m)).toBe(true);
    // The agent that would have held the off module's skill holds the rest.
    const skills = (await h.db.owner.pool.query("select skills from core.agents where key = 'assistant'")).rows[0]?.skills as string[];
    expect(skills.includes("microsoft.outlook-writes")).toBe(off.includes("microsoft") ? false : true);
  } finally {
    await h.close();
  }
}

/** A copy of just `names` of the official modules and what they `requires` (transitively): a test of a few modules loads those, not sixty. */
export function officialOnly(names: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "ahq-official-"));
  const want = new Set(names);
  for (const n of want) {
    const m = Man.parse(Bun.YAML.parse(readFileSync(join(official, n, "manifest.yaml"), "utf8")));
    for (const r of m.requires ?? []) want.add(r);
  }
  for (const n of want) cpSync(join(official, n), join(root, n), { recursive: true, filter: (p) => !p.includes("node_modules") });
  return root;
}
