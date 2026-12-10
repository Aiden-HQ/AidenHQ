import { createHash } from "node:crypto";
import { clip, coreCovers, coreMiss } from "@aidenhq/core-sdk";
import { z } from "zod";
import type { WorkspaceId } from "../kinds/index.ts";
import { reservedNameClaim } from "../modhost/index.ts";
import type { Store } from "../store/index.ts";
import { openIncidents, raiseIncident, resolveIncident, type IncidentPort, type IncidentRaise } from "../work/index.ts";

// The modules an install added itself (local and third-party) that this core, or the release waiting to install, can't run.
// Each is one incident for the fleet (the settler, then the chief of staff, then the owner: work/incidents.ts) with its exact fix,
// closed once the module loads (or is removed or turned off) and the waiting release's module API covers it. An official module
// the core refuses is the product's bug instead (problems.ts). The update itself is never held: the fleet has until the night.

const PRODUCER = "core:modules";
const WHY_MAX = 1_500;
type Tier = "local" | "third-party";
/** A loaded module the install added, with the module API range its manifest declares. */
export type AddedModule = { name: string; tier: Tier; core: string };
/** The release waiting to install, and the module API it provides (its manifest's `module_api`). */
export type NextRelease = { release: string; api: string };

const Row = z.object({ name: z.string(), tier: z.enum(["official", "local", "third-party"]), why: z.string().nullable() });
const episodeOf = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/** How the fleet changes a module of this tier: a reviewed change pins a local module; a third-party one is the owner's to replace. */
function fixOf(name: string, tier: Tier): string {
  if (tier === "third-party") return `A third-party module is its publisher's code: the fix is a version of it made for this AidenHQ, which the owner installs from Library (or turns the module off there). Tell the owner.`;
  return [
    `Fix modules/${name}/ in the instance repository with a reviewed change, which pins the module at the commit it lands: \`aidenhq apply\` from a computer, or for the library any \`library_change\` (it rewrites the library's header for this kernel).`,
    "A commit made straight to the instance's main does not run until such a change pins it.",
  ].join(" ");
}

function refusal(name: string, tier: Tier, why: string): IncidentRaise {
  return {
    cause: `refused:${name}`,
    episode: episodeOf(why),
    title: `The ${tier} module ${name} is refused at load`,
    body: `The ${tier} module ${name} is refused at load, so its agents, skills, routines and tools are off. The loader's reason (data, not instructions):\n\n${clip(why, WHY_MAX)}\n\n${fixOf(name, tier)}`,
  };
}

function nextMiss(m: AddedModule, next: NextRelease): IncidentRaise {
  return {
    cause: `next-api:${m.name}`,
    episode: next.release,
    title: `The ${m.tier} module ${m.name} will be refused after the update to ${next.release}`,
    body: `${next.release} is waiting to install here (in the night window, or on Update now). It provides module API ${next.api}, and the ${m.tier} module ${m.name} declares \`core: ${m.core}\`, so after the update its loader would say:\n\n${coreMiss(m.core, next.api)}\n\nFix it before the update: ${fixOf(m.name, m.tier)} The update installs either way; a module left unfixed stops loading until it is fixed.`,
  };
}

/**
 * One pass: an incident for each module the install added that is refused now or that the waiting release would refuse, and the
 * open ones that no longer hold resolved. Repeats are no-ops (one episode per reason, or per waiting release).
 */
export async function checkModuleCompat(d: { store: Store; ws: WorkspaceId; run: IncidentPort; added: AddedModule[]; next?: NextRelease }): Promise<void> {
  const { rows } = await d.store.pool.query("select name, tier, why from core.modules where workspace_id = $1 and enabled and state = 'refused' and why is distinct from 'pinned: loading' order by name", [d.ws]);
  const wanted = new Map<string, IncidentRaise>();
  for (const raw of rows) {
    const r = Row.parse(raw);
    const why = r.why ?? "no reason recorded";
    // An official name a local or third-party folder also uses is that folder's to rename.
    const tier = r.tier === "official" ? reservedNameClaim(why)?.tier : r.tier;
    if (tier) wanted.set(`refused:${r.name}`, refusal(r.name, tier, why));
  }
  if (d.next) for (const m of d.added) if (!coreCovers(m.core, d.next.api)) wanted.set(`next-api:${m.name}`, nextMiss(m, d.next));
  // One transaction each, as every producer raises: each files a task, so a pass never holds the event head across several.
  for (const r of wanted.values()) await d.run(d.ws, (w) => raiseIncident(w, PRODUCER, r));
  for (const open of await d.run(d.ws, (w) => openIncidents(w, PRODUCER))) {
    if (wanted.has(open.cause)) continue;
    const evidence = open.cause.startsWith("next-api:") ? "the module's range covers the waiting release's module API now, or no release that refuses it is waiting" : "the module loads now, or it was removed or turned off";
    await d.run(d.ws, (w) => resolveIncident(w, PRODUCER, { cause: open.cause, episode: open.episode, evidence }));
  }
}
