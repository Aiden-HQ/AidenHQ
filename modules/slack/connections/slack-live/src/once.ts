import type { Store } from "./store.js";

/**
 * One addressed message is one event: Slack sends its `message` and its `app_mention` as two envelopes (and a gap replay may find
 * it again), all classified the same (map.ts) and sharing the id. `run` delivers the first; a second while it is in flight waits for
 * and shares its outcome (so a retry is acknowledged only once the message was taken, and fails with it); one already taken is
 * skipped. The taken mark is durable, so a restart doesn't repeat it. An id the earlier service marked under its own plain key
 * (the owner DM's `slack_chat:<ts>`) is taken too: its redelivery after an upgrade isn't a second post.
 */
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
