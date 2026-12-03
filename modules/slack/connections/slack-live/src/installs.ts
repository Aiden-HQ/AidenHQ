// One installation record per Slack app (`inst:<app id>`): the instance's own app, each dedicated agent app, each sign-in app for another workspace; joins apps.ts (made or updated, from which manifest) and reach.ts (token pair checked: workspace, bot user). The board's list and socket workers derive from these.
import type { Kv } from "@aidenhq/sdk/sqlite";

export type Install = {
  app_id: string;
  at: number;
  agent?: string;
  workspace?: true;
  part?: string;
  hash?: string;
  /** The manifest without its sign-in redirect URLs, hashed: a redirect-only change updates the app without a bot reinstall. */
  bot?: string;
  team_id?: string;
  bot_user?: string;
  fp?: string;
};

export const installs = (store: Kv) => {
  const get = (id: string): Install | undefined => {
    const v = store.get(`inst:${id}`);
    return v ? (JSON.parse(v) as Install) : undefined;
  };
  const all = (): Install[] => store.list("inst:").map(([, v]) => JSON.parse(v) as Install);
  return {
    get,
    all,
    put(id: string, patch: Partial<Install>): Install {
      const next = { ...(get(id) ?? { app_id: id, at: 0 }), ...patch, app_id: id, at: Date.now() };
      store.set(`inst:${id}`, JSON.stringify(next));
      return next;
    },
    del: (id: string) => store.del(`inst:${id}`),
    instance: (): Install | undefined => all().filter((i) => !i.agent && !i.workspace).sort((a, b) => b.at - a.at)[0],
    ofAgent: (agent: string): Install | undefined => all().filter((i) => i.agent === agent).sort((a, b) => b.at - a.at)[0],
  };
};
export type Installs = ReturnType<typeof installs>;

/** Carries the pre-per-app records (`app:last`, `app:<id>`) over once. */
export function adoptLegacy(store: Kv): void {
  const last = store.get("app:last");
  if (!last) return;
  const { id, part } = JSON.parse(last) as { id: string; part: string };
  // A record made since is newer than the one carried over.
  if (!installs(store).instance()) installs(store).put(id, { part, ...(store.get(`app:${id}`) ? { hash: store.get(`app:${id}`)! } : {}) });
  for (const [k] of store.list("app:")) store.del(k);
}
