// Ship's status read (`ship_status`, also the Fleet page's view): paused, each listed repo's headline settings, and the adoptions on hold.
import { effective, presetOf, PRESETS, removable, type Scope } from "./settings.ts";
import { ended } from "./adopted.ts";
import type { Kept } from "./handoff.ts";
import type { State } from "./state.ts";

type Dict = Record<string, unknown>;
const own = (e: unknown): Dict => (e && typeof e === "object" && !Array.isArray(e) ? Object.fromEntries(Object.entries(e).filter(([k]) => k !== "preset")) : {});

export function status(raw: Dict, scope: Scope, state: State, repo?: string) {
  const same = (r: string) => !repo || r.toLowerCase() === repo.toLowerCase();
  return {
    paused: raw.paused === true,
    repos: [...new Set([...Object.keys((raw.repos as Dict) ?? {}), ...scope.fleet.filter((f) => !f.includes("*"))])].filter(same).map((r) => {
      const s = effective(raw, r, scope), entry = Object.entries((raw.repos as Dict) ?? {}).find(([k]) => k.toLowerCase() === r.toLowerCase())?.[1];
      return { repo: r, removable: removable(r, scope, !!entry), preset: presetOf(raw, r), enabled: !!s?.enabled, handoff: s?.handoff, by_tier: s?.by_tier, unwatched: s?.unwatched, actions: s?.actions ?? {}, settings: s, own: own(entry), inherits: !(entry && typeof entry === "object" && "preset" in entry) && typeof entry !== "string", over: entry && typeof entry === "object" ? Object.keys(entry).filter((k) => k !== "preset") : [] };
    }),
    defaults: { preset: presetOf(raw, "*/*"), own: own(raw.defaults), inherits: false, settings: effective(raw, "*/*", { fleet: ["*/*"], listed: [] }) },
    // An adoption whose PR closed or merged is over: it waits on nobody, so it is not a hold.
    held: state.all().filter((a) => a.hold && !ended(a as Kept) && same(a.repo)).slice(0, 100),
  };
}
