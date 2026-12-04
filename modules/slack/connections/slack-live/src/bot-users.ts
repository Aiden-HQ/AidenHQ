// Which people of a workspace are bots (src_slack.users.is_bot), kept in memory: the live classifier asks synchronously, so a
// mention's answer never waits on the warehouse. People change at most daily, so a workspace's set is read once a day; until
// then, and for an id the table has no row for, nothing is known and the caller must not read that as "another bot". A set
// with no bots is read again shortly: a fresh install's first read can land before the people sync has filled the table.
import type { Logger } from "pino";
import type { SourceStore } from "@aidenhq/sdk/source-store";

const DAY = 86_400_000, EMPTY_MS = 60_000;

export function botsOf(store: SourceStore | undefined, log: Pick<Logger, "warn">, now = Date.now) {
  const known = new Map<string, { at: number; complete: boolean; bots: Set<string> }>();
  /** How long a read stands: an unfinished people sync, or one with no bots, may just not have been written yet. */
  const fresh = (k: { at: number; complete: boolean; bots: Set<string> }) => now() - k.at <= (k.complete && k.bots.size ? DAY : EMPTY_MS);
  const loading = new Set<string>();
  const refresh = (team: string) => {
    if (!store || loading.has(team)) return;
    loading.add(team);
    // A people sync that hasn't finished writing its baseline is read again after EMPTY_MS, never kept for a day: the day's read
    // starts only once `<team>:users` is baselined, so a half-written table never stands as the workspace's people.
    Promise.all([
      store.pool.query(`SELECT user_id FROM src_slack.users WHERE team_id = $1 AND coalesce(is_bot, false)`, [team]),
      store.pool.query(`SELECT 1 FROM src_slack.scope WHERE scope = $1 AND baselined_at IS NOT NULL`, [`${team}:users`]),
    ])
      .then(([r, s]) => void known.set(team, { at: now(), complete: s.rows.length > 0, bots: new Set((r.rows as { user_id: string }[]).map((x) => String(x.user_id))) }))
      .catch((err: unknown) => log.warn({ team, err: String(err).slice(0, 200) }, "src_slack users couldn't be read; a mention of an unknown bot suppresses nothing"))
      .finally(() => void loading.delete(team));
  };
  return {
    /** Whether `id` is a bot of `team`; false while nothing is known, or when the workspace's people table has no such row. */
    isBot(team: string | undefined, id: string): boolean {
      if (!team) return false;
      const k = known.get(team);
      if (!k || !fresh(k)) refresh(team);
      return k?.bots.has(id) ?? false;
    },
    /** Reads each workspace's people now (at start, then daily): the first live message knows its bots without a wait. */
    warm(teams: (string | undefined)[]) {
      for (const t of new Set(teams.filter((x): x is string => Boolean(x)))) if (!known.has(t) || !fresh(known.get(t)!)) refresh(t);
    },
  };
}
