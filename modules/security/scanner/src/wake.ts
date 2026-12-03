// How the scanner wakes Security Watch: a `security.scan_done` event on the security connection, stored in a durable file first and
// posted to the kernel's log from there (removed once the kernel answered), so a failed post is retried, never lost.
import { fileStore, flushEvents, type EventPost, type SourceEventLike } from "@aidenhq/sdk/event-send";

export function scanDone(o: { path: string; post: EventPost; log: (msg: string, extra?: Record<string, unknown>) => void }) {
  const outbox = fileStore<SourceEventLike>(o.path);
  return {
    /** Stores the event for the pass that finished at `at`; `flush` sends it. */
    announce(at: string): void {
      const id = `scan:${at}`;
      const held = outbox.load();
      if (!held.some((e) => e.id === id)) outbox.save([...held, { connection: "security", resource: "scan", id, kind: "security.scan_done" }]);
    },
    flush: () => flushEvents(outbox, o.post, (r) => o.log("the kernel's log refused a security event; dropped", { id: r.id, why: r.why.slice(0, 200) })),
  };
}
