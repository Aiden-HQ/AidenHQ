import type { AttemptId, AttemptRef, TaskId, WorkspaceId } from "../kinds/index.ts";
import { errText } from "../kinds/index.ts";

// Live text of a running model call and the tool a run is calling, in memory in the kernel process and never persisted: a preview for the Board and
// channels. A rerun of a step republishes its deltas; the final rendering is always the reply comment `finish` posts.
/** A tool call under way, by name only: its arguments are private and never travel. */
export type Step = { connection: string; tool: string; access: "read" | "write" | "destructive" };
type StreamEvent = { attempt: AttemptId; delta: string } | { attempt: AttemptId; done: true } | { attempt: AttemptId; step: Step | null };
export type StreamBus = {
  publish(ref: Pick<AttemptRef, "ws" | "task" | "attempt">, delta: string): void;
  done(ref: Pick<AttemptRef, "ws" | "task" | "attempt">): void;
  /** A call starts; the returned function ends it. A new subscriber hears the call still running. */
  step(ref: Pick<AttemptRef, "ws" | "task" | "attempt">, step: Step): () => void;
  subscribe(ws: WorkspaceId, task: TaskId, fn: (e: StreamEvent) => void): () => void;
};

export function createStream(log: (msg: string, fields?: Record<string, unknown>) => void = () => undefined): StreamBus {
  const subs = new Map<string, Set<(e: StreamEvent) => void>>();
  // The calls under way per task, oldest first: the newest is what is happening now.
  const running = new Map<string, { attempt: AttemptId; step: Step }[]>();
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
    done: (ref) => {
      // Only this attempt's calls: a follow-up may already be running its own.
      const key = `${ref.ws}:${ref.task}`;
      const left = (running.get(key) ?? []).filter((c) => c.attempt !== ref.attempt);
      if (left.length) running.set(key, left);
      else running.delete(key);
      send(ref, { attempt: ref.attempt, done: true });
    },
    step(ref, step) {
      const key = `${ref.ws}:${ref.task}`;
      const call = { attempt: ref.attempt, step };
      running.set(key, [...(running.get(key) ?? []), call]);
      send(ref, call);
      return () => {
        const left = (running.get(key) ?? []).filter((c) => c !== call);
        if (left.length) running.set(key, left);
        else running.delete(key);
        send(ref, left.at(-1) ?? { attempt: ref.attempt, step: null });
      };
    },
    subscribe(ws, task, fn) {
      const key = `${ws}:${task}`;
      const set = subs.get(key) ?? new Set();
      set.add(fn);
      subs.set(key, set);
      const now = running.get(key)?.at(-1);
      if (now) fn(now);
      return () => {
        set.delete(fn);
        if (!set.size) subs.delete(key);
      };
    },
  };
}
