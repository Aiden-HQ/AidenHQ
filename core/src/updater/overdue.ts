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
/** The board's route, wherever it is checked: settle raises it when an update's check fails, the watch below when two in a row do. */
export const ROUTE_CAUSE = "route:down";
/** The cause an older updater's settle raised: an episode it left open counts as the route's, and resolves with it. */
const OLD_ROUTE_CAUSE = "update:route";
/** Whether a route incident is open, under either cause. */
export const routeOpen = (open: Map<string, string>): boolean => open.has(ROUTE_CAUSE) || open.has(OLD_ROUTE_CAUSE);

/** The board's public route, verified every 15 minutes outside an update (which checks it itself): two failures in a row raise one
 *  incident naming the failing hop, and the first verified answer resolves it. A failing certificate renewal, DNS change, revoked
 *  tunnel or closed 443 is told before the owner cannot sign in; one flap of a tunnel is not. */
export function routeWatch(store: StateStore, verify: () => Promise<{ ok: true } | { ok: false; hop: string }>) {
  let lastAt = Number.NEGATIVE_INFINITY;
  let failedAt: number | null = null;
  return async (now: number): Promise<void> => {
    if (now - lastAt < ROUTE_EVERY_MS) return;
    const s = await store.read();
    if (s && !settled(s)) return;
    lastAt = now;
    const r = await verify().catch((e: unknown) => ({ ok: false as const, hop: String(e) }));
    // An update that started during the look took the board down on purpose: the look counts for nothing.
    const after = await store.read();
    if (after && (!settled(after) || after.attempt !== s?.attempt)) return;
    const open = openEpisodes(await store.alerts());
    if (r.ok) {
      failedAt = null;
      for (const cause of [ROUTE_CAUSE, OLD_ROUTE_CAUSE]) {
        const episode = open.get(cause);
        if (episode !== undefined) await store.alert(`${cause}:${episode}:resolved`, "The board's route verified again on its configured address.", "resolved", { cause, episode });
      }
      return;
    }
    if (failedAt === null) {
      failedAt = now;
      return;
    }
    if (routeOpen(open)) return;
    const episode = String(failedAt);
    await store.alert(`${ROUTE_CAUSE}:${episode}`, `The board's route has failed twice in a row (${r.hop}). The board keeps its configured address; the route is checked again every 15 minutes until it answers.`, "alert", { cause: ROUTE_CAUSE, episode });
  };
}
