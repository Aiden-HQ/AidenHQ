// An update phase that runs past its deadline is an incident for the fleet (incident-contract.md: cause `phase:<phase>`, the
// attempt its episode), raised by the updater's own health loop so it is seen while the kernel is down and delivered when it is
// back. It resolves once state.json records the phase ended (the next phase started, or the run settled). The deadlines are upper
// bounds from the steps' own timeouts: a phase past one is stuck, not slow.
import { type UpdaterState, settled } from "./decide.ts";
import { openEpisodes, type StateStore } from "./state.ts";

const MIN = 60_000;
export const DEADLINE: Record<string, number> = {
  verified: 10 * MIN,
  preflight: 10 * MIN,
  pulled: 45 * MIN,
  stopped: 5 * MIN,
  dumped: 45 * MIN,
  migrated: 30 * MIN,
  started: 10 * MIN,
  prepared: 5 * MIN,
  reopening: 5 * MIN,
  good: 30 * MIN,
  rollback: 45 * MIN,
  restored: 10 * MIN,
  reverting: 10 * MIN,
};

/** The phases in which the old release no longer serves and the new one does not yet: the kernel and services are down on
 * purpose, so the health loop's down alerts wait (this check covers a run that stays there). */
const DARK = new Set(["stopped", "dumped", "migrated", "started", "prepared", "reopening", "rollback", "restored", "reverting"]);

export const inDarkPhase = (s: UpdaterState | null): boolean => Boolean(s && !settled(s) && DARK.has(s.phase));

const cause = (phase: string) => `phase:${phase}`;

/** One look at state.json: raise the current phase when it is overdue, and resolve every open phase incident whose phase has ended
 * (this attempt's, recorded in `phases`) or whose attempt a newer one replaced. */
export async function checkPhases(store: StateStore, now: number): Promise<void> {
  const s = await store.read();
  if (!s) return;
  const all = await store.alerts();
  const open = openEpisodes(all);
  const done = settled(s);
  for (const [c, episode] of open) {
    if (!c.startsWith("phase:")) continue;
    const phase = c.slice("phase:".length);
    if (episode !== s.attempt) {
      await store.alert(`${c}:${episode}:resolved`, `That update attempt is over: a newer one (${s.to.release}) started at ${s.attempt}.`, "resolved", { cause: c, episode });
    } else if (done || phase !== s.phase) {
      // The phase ending is the recovery the state records.
      const how = s.phase === "rollback" || s.phase === "reverting" || s.phase.startsWith("failed") ? `the update left it (now ${s.phase})` : `it finished (now ${s.phase})`;
      await store.alert(`${c}:${episode}:resolved`, `The update to ${s.to.release} is no longer stuck at ${phase}: ${how}.`, "resolved", { cause: c, episode });
    }
  }
  if (done) return;
  const at = s.phases?.[s.phase];
  const limit = DEADLINE[s.phase];
  const id = `${cause(s.phase)}:${s.attempt}`;
  if (!at || limit === undefined || !(now - Date.parse(at) > limit) || all.some((a) => a.id === id)) return;
  await store.alert(id, `The update to ${s.to.release} has been at ${s.phase} for ${Math.round((now - Date.parse(at)) / MIN)} minutes (since ${at}), longer than it ever should: it may be stuck. \`journalctl -u aidenhq-updater\` on the host shows where.`, "alert", { cause: cause(s.phase), episode: s.attempt });
}

const ROUTE_EVERY_MS = 15 * MIN;

/** While an update's route incident is open (`update:route`, raised by settle), the route is checked again every 15 minutes, and
 * the first verified answer resolves it. The exposure was never changed, so a fixed certificate, DNS name or tunnel is all it takes. */
export function routeWatch(store: StateStore, verify: () => Promise<{ ok: true } | { ok: false; hop: string }>) {
  let lastAt = Number.NEGATIVE_INFINITY;
  return async (now: number): Promise<void> => {
    if (now - lastAt < ROUTE_EVERY_MS) return;
    const episode = openEpisodes(await store.alerts()).get("update:route");
    if (episode === undefined) return;
    lastAt = now;
    const r = await verify().catch((e: unknown) => ({ ok: false as const, hop: String(e) }));
    if (!r.ok) return;
    await store.alert(`update:route:${episode}:resolved`, "The board's route verified again on its configured address.", "resolved", { cause: "update:route", episode });
  };
}
