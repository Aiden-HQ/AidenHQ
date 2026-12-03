import { expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanDone } from "../src/wake.js";

// A finished pass posts one `security.scan_done` event through the durable outbox; a failed post leaves it for the next flush.
it("keeps the event until the kernel answers, then sends it once", async () => {
  const posted: { id: string; kind: string }[] = [];
  let up = false;
  const wake = scanDone({
    path: join(mkdtempSync(join(tmpdir(), "wake-")), "outbox.json"),
    post: async ({ events }) => {
      if (!up) return { status: 503 };
      posted.push(...events.map((e) => ({ id: e.id, kind: e.kind })));
      return { status: 200, json: { results: events.map((e, i) => ({ id: e.id, index: i, seq: i + 1 })) } };
    },
    log: () => {},
  });
  wake.announce("2026-12-03T10:00:00.000Z");
  wake.announce("2026-12-03T10:00:00.000Z"); // the same pass twice is one event
  expect(await wake.flush()).toMatchObject({ sent: 0, left: 1 });
  up = true;
  expect(await wake.flush()).toMatchObject({ sent: 1, left: 0 });
  expect(posted).toEqual([{ id: "scan:2026-12-03T10:00:00.000Z", kind: "security.scan_done" }]);
});
