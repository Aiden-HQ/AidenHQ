// What happened, numbered from 1 since this start and held in memory only, for the kernel's long poll.
import type { z } from "zod";
import type { CallEvent, EventsReply } from "../../src/contract.ts";

type Event = z.infer<typeof CallEvent>;
export type NewEvent = Event extends infer E ? (E extends Event ? Omit<E, "n"> : never) : never;

const KEPT = 10_000;
const PER_REPLY = 500;

export function events() {
  const boot = crypto.randomUUID();
  let log: Event[] = [];
  let last = 0;
  let wake = Promise.withResolvers<void>();

  return {
    push(e: NewEvent): void {
      // A revised caption replaces its earlier wording: whoever has not read that yet needs only the newest.
      if (e.type === "caption") log = log.filter((o) => o.type !== "caption" || o.line !== e.line);
      log.push({ ...e, n: ++last });
      if (log.length > KEPT) log.shift();
      wake.resolve();
      wake = Promise.withResolvers();
    },
    async since(after: number, waitS: number): Promise<z.infer<typeof EventsReply>> {
      // A number this start never gave belongs to an earlier one.
      const from = after > last ? 0 : after;
      if (after === last) await Promise.race([wake.promise, Bun.sleep(waitS * 1_000)]);
      const out = log.filter((e) => e.n > from).slice(0, PER_REPLY);
      return { boot, next: out.at(-1)?.n ?? last, events: out };
    },
  };
}
