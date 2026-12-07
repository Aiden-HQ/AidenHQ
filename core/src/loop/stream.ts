import type { AttemptId, AttemptRef, TaskId, WorkspaceId } from "../kinds/index.ts";
import { errText } from "../kinds/index.ts";

// Live text of a running model call, in memory in the kernel process and never persisted: a preview for the Board and
// channels. A rerun of a step republishes its deltas; the final rendering is always the reply comment `finish` posts.
export type StreamEvent = { attempt: AttemptId; delta: string } | { attempt: AttemptId; done: true };
export type StreamBus = {
  publish(ref: Pick<AttemptRef, "ws" | "task" | "attempt">, delta: string): void;
  done(ref: Pick<AttemptRef, "ws" | "task" | "attempt">): void;
  subscribe(ws: WorkspaceId, task: TaskId, fn: (e: StreamEvent) => void): () => void;
};

export function createStream(log: (msg: string, fields?: Record<string, unknown>) => void = () => undefined): StreamBus {
  const subs = new Map<string, Set<(e: StreamEvent) => void>>();
  const send = (ref: Pick<AttemptRef, "ws" | "task">, e: StreamEvent) => {
    for (const fn of subs.get(`${ref.ws}:${ref.task}`) ?? []) {
      try {
        fn(e);
      } catch (err) {
        // A subscriber's failure is its own: the run and the other subscribers carry on.
        log("stream: a subscriber failed", { error: errText(err) });
      }
    }
  };
  return {
    publish: (ref, delta) => send(ref, { attempt: ref.attempt, delta }),
    done: (ref) => send(ref, { attempt: ref.attempt, done: true }),
    subscribe(ws, task, fn) {
      const key = `${ws}:${task}`;
      const set = subs.get(key) ?? new Set();
      set.add(fn);
      subs.set(key, set);
      return () => {
        set.delete(fn);
        if (!set.size) subs.delete(key);
      };
    },
  };
}
