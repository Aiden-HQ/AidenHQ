import type { Store } from "./store.js";

/** One addressed message is one event: Slack sends `message` and `app_mention` as two envelopes (a gap replay may find it again), classified the same (map.ts) with one id. `run` delivers the first; a second in flight shares its outcome; one already taken is skipped. The taken mark is durable, so a restart does not repeat it; an id the earlier service marked under its own key (`slack_chat:<ts>`) counts too. */
export function once(store: Pick<Store, "getKv" | "setKv">) {
  const flying = new Map<string, Promise<void>>();
  return (id: string, deliver: () => Promise<void>): Promise<void> => {
    if (store.getKv(`reach_seen:${id}`) || store.getKv(id)) return Promise.resolve();
    const running = flying.get(id);
    if (running) return running;
    const p = deliver().then(() => void store.setKv(`reach_seen:${id}`, "1")).finally(() => void flying.delete(id));
    flying.set(id, p);
    return p;
  };
}
