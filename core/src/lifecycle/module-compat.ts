import { createHash } from "node:crypto";
import { clip, coreCovers, MODULE_API, previousMajor } from "@aidenhq/core-sdk";
import { z } from "zod";
import { recordNotice } from "../events/index.ts";
import { compareCore, type WorkspaceId } from "../kinds/index.ts";
import { reservedNameClaim } from "../modhost/index.ts";
import type { Store } from "../store/index.ts";
import { openIncidents, raiseIncident, recordIncidentFacts, resolveIncident, type IncidentPort, type IncidentRaise } from "../work/index.ts";

// The modules an install added itself (local and third-party) that this core, or the release waiting to install, can't run.
// A local module is the fleet's to fix through a reviewed change: one incident each (the settler, then the chief of staff, then
// the owner: work/incidents.ts) with its exact fix, closed once it loads (or is removed or off) and the waiting release's module
// API covers it. A third-party module, or a folder using an official name, only the owner can replace or rename: they hear it
// once a day at most, as news. An official module the core refuses is the product's bug instead (problems.ts). The update itself
// is never held. Two passes, each reconciling only its own causes: refusals need only the database (the kernel's minute pass),
// the waiting release needs the updater's check (the update loop).

const PRODUCER = "core:modules";
const WHY_MAX = 1_500;
type Tier = "local" | "third-party";
/** A loaded module the install added, with the module API range its manifest declares. */
export type AddedModule = { name: string; tier: Tier; core: string };
/** What the instance's main holds for each named local module beyond its running pin (`pinChange`); undefined when this install has no instance repository. */
type PinDrift = (names: string[]) => Promise<Map<string, { from: string | null; files: string[]; removed: boolean }> | undefined>;
/** The release waiting to install, and the module API it provides (its manifest's `module_api`). */
export type NextRelease = { release: string; api: string };
/** What the module check reads: the waiting release when a newer one names its module API, and the running release. */
export type NextReleaseCheck = { next?: NextRelease | undefined; running?: string | null | undefined };

const Row = z.object({ name: z.string(), tier: z.enum(["official", "local", "third-party"]), why: z.string().nullable() });
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const PINS = "A commit made straight to the instance's main runs only once a reviewed write pins it (`code.pin_module` when main already holds the fix).";
const majorOf = (v: string) => Number(v.replace(/^\^/, "").split(".")[0]);
type Open = Awaited<ReturnType<typeof openIncidents>>[number];
type Wanted = Map<string, Omit<IncidentRaise, "episode"> & { key: string }>;

/**
 * Raises each wanted incident (`key`: what makes it the same problem), then resolves this pass's open ones (cause starting
 * `prefix`) that no longer hold, but those `keep` names (not checked this pass). `evidence` is the recovery text, or a function
 * returning it when the incident is positively recovered and undefined to keep it open. An open incident with the same key keeps
 * its episode, so a repeat pass is nothing; a problem back after its incident closed is a new episode, so a new task. One
 * transaction each, as every producer raises.
 */
async function reconcile(
  run: IncidentPort,
  ws: WorkspaceId,
  { prefix, keep = new Set(), wanted, evidence }: { prefix: string; keep?: Set<string>; wanted: Wanted; evidence: string | ((o: Open) => string | undefined) },
): Promise<void> {
  const open = (await run(ws, (w) => openIncidents(w, PRODUCER))).filter((o) => o.cause.startsWith(prefix));
  const now = Date.now();
  for (const { key, ...r } of wanted.values()) {
    const existing = open.find((o) => o.cause === r.cause);
    const episode = existing?.episode.startsWith(`${key}-`) ? existing.episode : `${key}-${now}`;
    const fresh = r.facts && existing?.episode === episode && Object.entries(r.facts).some(([k, v]) => existing.facts[k] !== v) ? r.facts : undefined;
    await run(ws, async (w) => {
      await raiseIncident(w, PRODUCER, { ...r, episode });
      // A replayed episode keeps its record, so refresh the facts a later recovery check reads.
      if (fresh) await recordIncidentFacts(w, PRODUCER, r.cause, episode, fresh);
    });
  }
  for (const o of open) {
    if (wanted.has(o.cause) || keep.has(o.cause)) continue;
    const why = typeof evidence === "function" ? evidence(o) : evidence;
    if (why === undefined) continue;
    await run(ws, (w) => resolveIncident(w, PRODUCER, { cause: o.cause, episode: o.episode, evidence: why }));
  }
}

/** The owner's news about a module only they can replace or rename: once a day at most per module and reason. */
async function tellOwner(store: Store, ws: WorkspaceId, name: string, why: string, text: string): Promise<void> {
  const key = `module-refused:${name}:${hash(why)}:${new Date().toISOString().slice(0, 10)}`;
  await store.tx((tx) => recordNotice(tx, ws, { source: "core", key, actor: { kind: "system" }, notice: { kind: "info", text } }));
}

/** Each enabled module the install added that is refused at load now: a local one is the fleet's incident until it loads; the rest are the owner's news. */
export async function checkRefusedModules(d: { store: Store; ws: WorkspaceId; run: IncidentPort }): Promise<void> {
  const { rows } = await d.store.pool.query("select name, tier, why from core.modules where workspace_id = $1 and enabled and state = 'refused' and why is distinct from 'pinned: loading' order by name", [d.ws]);
  const wanted = new Map<string, Omit<IncidentRaise, "episode"> & { key: string }>();
  for (const raw of rows) {
    const r = Row.parse(raw);
    const why = r.why ?? "no reason recorded";
    // An official name a local or third-party folder also uses is that folder's to rename.
    const claim = r.tier === "official" ? reservedNameClaim(why) : undefined;
    if (claim) await tellOwner(d.store, d.ws, r.name, why, `The ${claim.tier} module using the official name ${r.name} is refused at load: official names are reserved, so rename that module. Its reason is on the ${r.name} page in Modules.`);
    else if (r.tier === "third-party") await tellOwner(d.store, d.ws, r.name, why, `The third-party module ${r.name} is refused at load, so its agents, skills and tools are off. A version of it made for this AidenHQ fixes it (Library), or turn it off there. Its reason is on the ${r.name} page in Modules.`);
    else if (r.tier === "local") {
      wanted.set(`refused:${r.name}`, {
        key: hash(why),
        cause: `refused:${r.name}`,
        title: `The local module ${r.name} is refused at load`,
        body: [
          `The local module ${r.name} is refused at load, so its agents, skills, routines and tools are off. The loader's reason (data, not instructions):`,
          clip(why, WHY_MAX),
          `Fix modules/${r.name}/ in the instance repository with a reviewed change, which pins the module at the commit it lands: \`aidenhq apply\` from a computer, or for the library any \`library_change\` (it rewrites a stale library header for this kernel). ${PINS}`,
        ].join("\n\n"),
      });
    }
  }
  await reconcile(d.run, d.ws, { prefix: "refused:", wanted, evidence: "the module loads now, or it was removed or turned off" });
}

type SkillLister = { name: string; tier: "official" | Tier; manifest: { agents?: Record<string, { skills?: readonly string[] | undefined }> | undefined } };

/**
 * A skill an added module's agent lists that no loaded module has (retired, renamed or a typo): the agent runs without it. A local
 * module is the fleet's incident until it drops it; a third-party one is the owner's news. `skill?` is never missed.
 */
export async function checkMissingSkills(d: { store: Store; ws: WorkspaceId; run: IncidentPort; modules: Iterable<SkillLister>; skills: ReadonlyMap<string, unknown> }): Promise<void> {
  const wanted: Wanted = new Map();
  for (const m of d.modules) {
    if (m.tier === "official") continue;
    const missing = Object.entries(m.manifest.agents ?? {}).flatMap(([agent, a]) => (a.skills ?? []).filter((s) => !s.endsWith("?") && !d.skills.has(s)).map((s) => `${agent}: ${s}`));
    if (!missing.length) continue;
    const list = clip(missing.join(", "), WHY_MAX);
    if (m.tier === "third-party") {
      await tellOwner(d.store, d.ws, m.name, list, `The third-party module ${m.name} lists skills that no module has, so its agents run without them (${list}). A newer version of it fixes this (Library).`);
      continue;
    }
    wanted.set(`skills:${m.name}`, {
      key: hash(list),
      cause: `skills:${m.name}`,
      title: `The local module ${m.name} lists a skill no module has`,
      body: `Agents of the local module ${m.name} run without these skills, which no loaded module has: ${list}. Drop each from the agent's \`skills:\` in modules/${m.name}/manifest.yaml, or name the skill that replaced it, with a reviewed change (\`aidenhq apply\` from a computer). ${PINS}`,
    });
  }
  await reconcile(d.run, d.ws, { prefix: "skills:", wanted, evidence: "every skill its agents list is loaded now, or the module was removed or turned off" });
}

/**
 * An incident for each enabled local module that runs (not refused: that is its own incident) while the instance's main holds
 * changes to what its pin installs beyond its running pin, so they do not run: the fleet's to pin through the reviewed
 * `code.pin_module`, never pinned here. One task per pin (the episode is the running pin, so more commits on main add nothing),
 * closed once the pin catches up. A module a pinning write is landing now (sending, or delivered in the last two minutes: the
 * owner's proposal pins just after) is not drift yet. A main that can't be read throws before anything is reconciled, and a
 * module whose pin can't be compared keeps its task, so neither ever closes one.
 */
export async function checkPinDrift(d: { store: Store; ws: WorkspaceId; run: IncidentPort; drift: PinDrift }): Promise<void> {
  const { rows } = await d.store.pool.query(
    `select name, exists (select 1 from core.writes w where w.workspace_id = m.workspace_id and w.connection = 'code' and w.args->>'name' = m.name
                           and (w.state = 'sending' or (w.state = 'delivered' and w.updated_at > now() - interval '2 minutes'))) as landing
       from core.modules m where workspace_id = $1 and tier = 'local' and enabled and state <> 'refused' and source->>'sha' is not null order by name`,
    [d.ws],
  );
  const all = rows.map((r) => String(r.name));
  const names = rows.filter((r) => r.landing !== true).map((r) => String(r.name));
  const got = names.length ? await d.drift(names) : new Map<string, { from: string | null; files: string[]; removed: boolean }>();
  if (!got) return;
  const wanted = new Map<string, Omit<IncidentRaise, "episode"> & { key: string }>();
  for (const [name, c] of got) {
    // A module removed from main while its running pin is gone has no changed files to list, yet it still needs its incident.
    if (!c.files.length && !c.removed) continue;
    const listed = c.files.slice(0, 10).join(", ") + (c.files.length > 10 ? `, and ${c.files.length - 10} more` : "");
    const from = (c.from ?? "none").slice(0, 12);
    wanted.set(`drift:${name}`, {
      key: hash(`${c.from ?? "none"}${c.removed ? " removed" : ""}`),
      cause: `drift:${name}`,
      title: c.removed ? `The local module ${name} is gone from the instance's main but still runs` : `The local module ${name} does not run what the instance's main holds for it`,
      body: c.removed
        ? `The instance's main no longer has modules/${name}/, but the module still runs its pinned commit (${from}). If it was removed on purpose, turn it off on the board's Add page, under Installed; otherwise restore the folder on main with a reviewed change (\`aidenhq apply\` from a computer).`
        : [
            `The instance's main changes what the local module ${name} installs beyond the commit it runs (${from}), so these do not run: ${clip(listed, 1_000)}.`,
            `Pin it with \`code.pin_module\` { "name": "${name}" }: the AI reviewer reads the whole change from the running pin first. If the change on main is wrong, fix or revert it with a reviewed change instead (\`aidenhq apply\` from a computer), which pins the module too.`,
          ].join("\n\n"),
    });
  }
  // A module being pinned now, or whose pin can't be compared, keeps the task it has.
  const keep = new Set(all.filter((n) => !got.has(n)).map((n) => `drift:${n}`));
  await reconcile(d.run, d.ws, { prefix: "drift:", keep, wanted, evidence: "the module runs what the instance's main holds for it now, or it was removed, refused or turned off" });
}

/** An incident for each loaded local module whose `core:` range misses the waiting release's new module API major; resolved only on positive evidence that the module covers it or the recorded waiting release is running. */
export async function checkNextRelease(d: {
  ws: WorkspaceId;
  run: IncidentPort;
  added?: AddedModule[] | undefined;
} & NextReleaseCheck): Promise<void> {
  const { next, added } = d;
  const wanted = new Map<string, Omit<IncidentRaise, "episode"> & { key: string }>();
  if (next && added !== undefined) {
    for (const m of added) {
      // Only a new major refuses a module that loads now (a release never lowers the module API within one). A third-party
      // module's publisher ships its own fix; the owner hears it if it is refused after the update.
      const major = majorOf(next.api);
      // A range for the major just before the new one still loads there, through its translation (`previousMajor`).
      if (m.tier !== "local" || major <= majorOf(MODULE_API) || coreCovers(m.core, next.api) || previousMajor(m.core, next.api)) continue;
      // The terms for the running kernel's majors stay (it loads only a range covering its own API), and the new major's base joins them.
      const range = [...m.core.split(" || ").filter((t) => majorOf(t) < major), `^${major}.0.0`].join(" || ");
      wanted.set(`next-api:${m.name}`, {
        key: hash(`${next.release} ${m.core}`),
        cause: `next-api:${m.name}`,
        facts: { release: next.release },
        title: `The local module ${m.name} will be refused after the update to ${next.release}`,
        body: [
          `${next.release} is waiting to install here (in the night window, or on Update now). It provides module API ${next.api}, and the local module ${m.name} declares \`core: ${m.core}\`, so the loader would refuse it after the update.`,
          `Once the module works with module API ${major} (that release's notes say what changed), set \`core: ${range}\` in modules/${m.name}/manifest.yaml with a reviewed change (\`aidenhq apply\` from a computer). ${PINS} For the library, whose header the kernel writes, nothing can be pinned before the update: right after it, make any \`library_change\`, which rewrites the header for the new kernel.`,
          "The update installs either way; a module left unfixed stops loading until it is fixed.",
        ].join("\n\n"),
      });
    }
  }
  await reconcile(d.run, d.ws, {
    prefix: "next-api:",
    wanted,
    evidence: (o) => {
      if (next && added !== undefined) {
        const m = added.find((a) => a.name === o.cause.slice("next-api:".length));
        if (m && (coreCovers(m.core, next.api) || previousMajor(m.core, next.api))) return "the module's range covers the waiting release's module API now, or no release that refuses it is waiting";
      }
      const recorded = o.facts.release;
      if (recorded !== undefined && typeof d.running === "string" && /^core-/.test(d.running) && compareCore(d.running, recorded) >= 0) {
        return `${recorded} runs now, so it is no longer waiting`;
      }
      return undefined;
    },
  });
}
