// Linear's cutover import (phase 8 Task 7): the legacy linear-sync.sqlite holds only its outbox, the queue of events the old sync
// service owed the kernel. The new source keeps no table of its own (its items are the core's), so nothing is carried and
// each undelivered row is reported as owed.
import { legacyImport, type LegacyResult } from "@aidenhq/core-sdk";

export const LINEAR_DB = "data/modules/linear/linear-sync/linear-sync.sqlite";

export default legacyImport("linear", async (run) => {
  const src = run.store(LINEAR_DB);
  if (!src) return { counts: {} };
  const obligations: NonNullable<LegacyResult["obligations"]> = [];
  // A dead row was given up on by legacy itself; only a live one was still owed.
  for (const r of src.rows("select seq, target from outbox where dead = 0")) obligations.push({ legacyRef: String(r.seq), key: `outbox:${String(r.seq)}`, state: `outbox.${String(r.target)}`, file: LINEAR_DB });
  return { counts: {}, obligations, dropped: [{ table: "outbox", why: "legacy's delivery queue to the kernel; the new source reads the window again, and each live row is reported as owed" }] };
});
